local ScriptMappingState = require("../connector-src/mapping/state")
local UploadSession = require("../connector-src/mapping/upload-session")
local DecompilerAttemptState = require("../connector-src/decompiler/attempt-state")
local PreparedScript = require("../connector-src/decompiler/prepared-script")
local WorkerPool = require("../connector-src/utils/worker")
local Concurrency = require("../connector-src/mapping/concurrency")
local JobStatus = require("../connector-src/mapping/job-status")
local FailedResync = require("../connector-src/mapping/failed-resync")
local DecompilerClientFactory = require("../connector-src/decompiler/client")
local AutoRejoin = require("../connector-src/utils/auto-rejoin")

local state = ScriptMappingState.new()
state.configuredWorkers = 24
local firstSession = UploadSession.new("first", 100, 1)
local equalTimestampSession = UploadSession.new("same-time", 100, 2)
assert(equalTimestampSession.startedAt > firstSession.startedAt, "session epochs must be strictly monotonic")
state:Reset("client", firstSession)
assert(next(state.sourceCacheByHash) == nil, "mapping reset must drop cached sources")

local firstJob = state:TrackJob("script-a")
assert(firstJob ~= nil and firstJob.state == "queued")
assert(state:TryStartMapping(firstJob))
assert(not state:TryStartMapping(firstJob), "only one worker may claim a queued job")
assert(not state:CanDeferScanJob(firstJob, state.generation), "active mapping work must survive scan recovery")
state:SetJobState(firstJob, "awaiting_upload")
state:SetJobState(firstJob, "mapped")
assert(state.total == 1 and state.processed == 1 and state.skipped == 0)

local invalidTransitionOk = pcall(function()
    state:SetJobState(firstJob, "queued")
end)
assert(not invalidTransitionOk, "mapped jobs must not transition back to queued")

local capturedSession = state.session
local capturedGeneration = state.generation
state.sourceCacheByHash["poison"] = "-- failed to decompile script or decompiler server not active"
local secondSession = UploadSession.new("second", 200, 2)
state:Reset("client", secondSession)
assert(not state:IsActiveSession(capturedSession, capturedGeneration, "client"))
assert(state:IsActiveSession(secondSession, state.generation, "client"))
assert(capturedSession:NextRevision() == 1)
capturedSession:MarkStarted()
assert(not secondSession.started, "an old upload response must not start the new session")
assert(next(state.sourceCacheByHash) == nil, "a new mapping session must not reuse cached sources")
local recoveryJob = state:TrackJob("recovery")
assert(not state:IsFinished(), "mapping cannot finish before the initial scan")
assert(state:CanDeferScanJob(recoveryJob, state.generation))
state:SetJobState(recoveryJob, "awaiting_upload")
assert(not state:CanDeferScanJob(recoveryJob, state.generation))
state.initialScanFinished = true
assert(state:IsFinished(state.total), "projected uploaded sources complete the scan")

local ownerState = ScriptMappingState.new()
local ownerSession = UploadSession.new("owners", 300, 1)
ownerState:Reset("client", ownerSession)
local statusOwner = JobStatus.new(ownerState)
local ownerJob = ownerState:TrackJob("owned-job")
ownerState:SetJobState(ownerJob, "mapping")
ownerState:SetJobState(ownerJob, "awaiting_upload")
assert(statusOwner:MarkMapped("owned-job"))
assert(ownerState.processed == 1 and ownerState.statusDirty)

local concurrencyWorkerLimit
ownerState.workers = {
    SetMaxConcurrent = function(_, limit)
        concurrencyWorkerLimit = limit
    end,
}
local concurrency = Concurrency.new(ownerState, 24)
concurrency:Reduce()
assert(ownerState.currentWorkers == 12 and concurrencyWorkerLimit == 12)
ownerState.successesSinceWorkerAdjustment = 99
concurrency:RecordSuccess()
assert(ownerState.currentWorkers == 13 and concurrencyWorkerLimit == 13)

local retryNow = 100
local retryState = ScriptMappingState.new()
retryState.configuredWorkers = 4
retryState:Reset("retry-client", UploadSession.new("retry", 400, 1))
local failedResync = FailedResync.new(retryState, {
    Clock = function() return retryNow end,
    IntervalSeconds = 30,
    MaxDelaySeconds = 120,
    BatchSize = 1,
})
local retryStatus = JobStatus.new(retryState, failedResync)
local retryJob = retryState:TrackJob("retry-script")
retryJob.initialProviderId = "luaexpert"
retryState:SetJobState(retryJob, "mapping")
assert(retryStatus:MarkFailed("retry-script", "first failure"))
assert(retryJob.nextResyncAt == 130 and retryState.skipped == 1)
assert(#failedResync:GetDue(129) == 0 and failedResync:GetDue(130)[1] == retryJob)

retryNow = 130
assert(failedResync:Claim(retryJob, retryNow))
assert(retryJob.state == "queued" and retryState.skipped == 0)
assert(retryJob.resyncRounds == 1 and retryJob.initialProviderId == "luaexpert")
retryState:SetJobState(retryJob, "mapping")
assert(retryStatus:MarkFailed("retry-script", "second failure"))
assert(retryJob.nextResyncAt == 190, "failed resyncs should back off exponentially")
retryNow = 190
assert(failedResync:Claim(retryJob, retryNow))
retryState:SetJobState(retryJob, "mapping")
retryState:SetJobState(retryJob, "awaiting_upload")
assert(retryStatus:MarkMapped("retry-script"))
assert(retryJob.nextResyncAt == nil and retryJob.resyncRounds == nil)

local cronThread
local cronWaits = {}
local cronTicks = 0
local fakeCronTask = {
    spawn = function(callback)
        cronThread = coroutine.create(callback)
        assert(coroutine.resume(cronThread))
        return cronThread
    end,
    wait = function(seconds)
        table.insert(cronWaits, seconds)
        coroutine.yield()
    end,
}
local cronResync = FailedResync.new(retryState, {
    TaskLibrary = fakeCronTask,
    IntervalSeconds = 15,
})
cronResync:Start(function()
    cronTicks += 1
end)
cronResync:Start(function()
    error("a second cron must not start")
end)
assert(#cronWaits == 1 and cronTicks == 0)
assert(coroutine.resume(cronThread))
assert(#cronWaits == 2 and cronTicks == 1, "the cron should run once per interval")

local batchState = ScriptMappingState.new()
batchState.configuredWorkers = 2
batchState:Reset("batch-client", UploadSession.new("batch", 450, 1))
local batchNow = 500
local batchResync = FailedResync.new(batchState, {
    Clock = function() return batchNow end,
    IntervalSeconds = 30,
    BatchSize = 2,
})
local firstBatchJob = batchState:TrackJob("a-broken")
local secondBatchJob = batchState:TrackJob("b-healthy")
batchState:SetJobState(firstBatchJob, "mapping")
batchState:SetJobState(secondBatchJob, "mapping")
batchState:SetJobState(firstBatchJob, "failed")
batchState:SetJobState(secondBatchJob, "failed")
batchResync:Schedule(firstBatchJob)
batchResync:Schedule(secondBatchJob)
batchNow = 530
local processedBatchJobs = {}
batchResync:ProcessDue(function(job)
    if job == firstBatchJob then error("unreadable script") end
    table.insert(processedBatchJobs, job.debugId)
end, function(job)
    batchResync:Defer(job)
end)
assert(processedBatchJobs[1] == "b-healthy", "one bad script must not starve later failed retries")
assert(firstBatchJob.nextResyncAt == 560)

local poisonPipeline = {
    generation = 1,
    clientId = "client",
    sourceCacheByHash = {
        h = "-- failed to decompile script or decompiler server not active",
    },
    sourceCacheCheckedByHash = {},
    scriptHashByDebugId = { d1 = "h" },
}
local poisonClient = DecompilerClientFactory({
    ScriptMappingPipeline = poisonPipeline,
    GetScriptHash = function()
        return "h"
    end,
})
local preparedFromPoison, poisonError = poisonClient.PrepareScriptForMapping({
    GetDebugId = function()
        return "d1"
    end,
}, false, 1, "client")
assert(poisonPipeline.sourceCacheByHash.h == nil, "unusable cached source must be dropped")
assert(not (preparedFromPoison and preparedFromPoison.source), poisonError)

local RetryOptions = DecompilerClientFactory({})
local ordinaryPrepared = {}
assert(RetryOptions.TakeRetryServerOptions(ordinaryPrepared) == nil)
local retryPrepared = { retryProviderId = "oracle" }
local firstRetryOptions = RetryOptions.TakeRetryServerOptions(retryPrepared)
assert(firstRetryOptions.requestedProvider == "oracle")
assert(retryPrepared.retryProviderId == nil)
assert(RetryOptions.TakeRetryServerOptions(retryPrepared) == nil, "retry preference must be one-shot")

local prepared = { useDirectBuiltin = true }
assert(DecompilerAttemptState.CanAttemptBuiltIn(prepared, 0, 1))
DecompilerAttemptState.MarkBuiltInAttempted(prepared)
assert(not DecompilerAttemptState.CanAttemptBuiltIn(prepared, 0, 1))
DecompilerAttemptState.DisableBuiltIn(prepared)
assert(prepared.builtinDisabled == true and prepared.useDirectBuiltin == false)

local invalidatedDirect = { useDirectBuiltin = true }
assert(not DecompilerAttemptState.CanAttemptBuiltIn(invalidatedDirect, 10, 1))
local bytecodeReads = 0
local fallbackReady = PreparedScript.MaterializeServerFallback(invalidatedDirect, function()
    bytecodeReads += 1
    return true, "server-bytecode"
end)
assert(fallbackReady and bytecodeReads == 1)
assert(invalidatedDirect.bytecode == "server-bytecode")
assert(invalidatedDirect.builtinDisabled == true and invalidatedDirect.useDirectBuiltin == false)
assert(PreparedScript.MaterializeServerFallback(invalidatedDirect, function()
    bytecodeReads += 1
    return false, "must not re-read"
end))
assert(bytecodeReads == 1, "retries must retain materialized bytecode")

local scheduled = {}
local fakeTask = {
    defer = function(callback)
        table.insert(scheduled, callback)
    end,
}
local ran = {}
local pool = WorkerPool.new({
    MaxConcurrent = 1,
    TaskLibrary = fakeTask,
    MainCallback = function(value)
        table.insert(ran, value)
    end,
})
pool:QueueOperation("old")
assert(pool.ActiveWorkers == 1 and #scheduled == 1)
pool:Reset()
pool:QueueOperation("new")
assert(pool.ActiveWorkers == 1 and #scheduled == 1, "reset must retain active capacity")
table.remove(scheduled, 1)()
assert(pool.ActiveWorkers == 1 and #scheduled == 1, "new work starts only after stale work releases capacity")
table.remove(scheduled, 1)()
assert(pool.ActiveWorkers == 0 and ran[1] == "new" and ran[2] == nil)

local function makeSignal()
    local listeners = {}
    return {
        Connect = function(_, fn)
            table.insert(listeners, fn)
            return {
                Disconnect = function()
                    for i = #listeners, 1, -1 do
                        if listeners[i] == fn then
                            table.remove(listeners, i)
                        end
                    end
                end,
            }
        end,
        Fire = function(_, ...)
            for _, fn in ipairs(table.clone(listeners)) do
                fn(...)
            end
        end,
    }
end

local queuedScripts = {}
local teleportCalls = {}
local fakeEnv = {}
local fakeClock = 0
local errorChangedSignal = makeSignal()
local initFailedSignal = makeSignal()
local fakeTaskSync = {
    spawn = function(fn)
        fn()
    end,
    wait = function(dt)
        fakeClock += (dt or 0)
    end,
}
local fakeTeleportService = {
    TeleportInitFailed = initFailedSignal,
    Teleport = function(_, placeId, player)
        table.insert(teleportCalls, { method = "Teleport", placeId = placeId, player = player })
    end,
    TeleportToPlaceInstance = function(_, placeId, jobId, player)
        table.insert(teleportCalls, { method = "TeleportToPlaceInstance", placeId = placeId, jobId = jobId, player = player })
    end,
}
local autoRejoin = AutoRejoin.new({
    TeleportService = fakeTeleportService,
    GuiService = { ErrorMessageChanged = errorChangedSignal },
    Players = { LocalPlayer = { Name = "Tester" } },
    Game = { PlaceId = 12345, JobId = "job-1" },
    TaskLibrary = fakeTaskSync,
    Clock = function() return fakeClock end,
    GetGenv = function() return fakeEnv end,
    QueueOnTeleport = function(code) table.insert(queuedScripts, code) end,
    BridgeURL = "ws://localhost:16384/",
    DefaultKickDelay = 0,
    InitFailWindow = 0,
})
assert(autoRejoin.getAutoRejoin() == true, "autoRejoin should default to enabled")
errorChangedSignal:Fire("You were kicked | CODE BAC-101910")
assert(#queuedScripts == 1, "kick must queue connector reload")
assert(string.find(queuedScripts[1], "http://localhost:16384/script.luau", 1, true) ~= nil, "queued script must normalize ws:// to http://")
assert(#teleportCalls == 1 and teleportCalls[1].method == "Teleport" and teleportCalls[1].placeId == 12345, "kick must rejoin fresh server")

autoRejoin.setAutoRejoin(false)
assert(autoRejoin.getAutoRejoin() == false and fakeEnv.MCP_AutoRejoin == false)
errorChangedSignal:Fire("Second kick while disabled")
assert(#teleportCalls == 1, "disabled autoRejoin must not teleport on kick")

local okManual = autoRejoin.triggerRejoin({ sameServer = true, delaySeconds = 0 })
assert(okManual == true and #teleportCalls == 2 and teleportCalls[2].method == "TeleportToPlaceInstance" and teleportCalls[2].jobId == "job-1")
autoRejoin.destroy()

print("connector module lifecycle tests passed")
