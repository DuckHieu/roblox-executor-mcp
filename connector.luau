local __MCP_CONNECTOR_MODULES = { cache = {} :: any }
do
    -- module: connector-src/bridge/client.luau
    do
        local function __modImpl()
return function(context)
local HttpService = context.HttpService
local BridgeURL = context.BridgeURL
local WebSocketAvailable = context.WebSocketAvailable
local GetRegistrationInfo = context.GetRegistrationInfo
local SanitizeForOutput = context.SanitizeForOutput
local LuaEncode = context.LuaEncode
local WebSocketConnectTimeout = 5
local WebSocketRegisterTimeout = 5
local WebSocketPingInterval = 5
local WebSocketStaleTimeout = 20
local WebSocketShortSessionSeconds = 30
local WebSocketMaxFailures = 3
local WebSocketRetryAfterSeconds = 300
local HttpMaxPollFailures = 5
local TransportState = { webSocketFailures = 0, httpOnlyUntil = 0 }

--// Base Bridge Class \\--
local BaseBridge = {}; do
    BaseBridge.__index = BaseBridge
    
    function BaseBridge:BindToType(type, callback)
        self.Callbacks[type] = callback
    end

    function BaseBridge:BindToTypeRaw(type, callback)
        self.Callbacks[type] = callback
        self.RawCallbacks = self.RawCallbacks or {}
        self.RawCallbacks[type] = true
    end

    function BaseBridge:CreateAlias(type, aliases)
        for _, alias in aliases do
            self.Callbacks[alias] = self.Callbacks[type]
            if self.RawCallbacks and self.RawCallbacks[type] then
                self.RawCallbacks[alias] = true
            end
        end
    end

    function BaseBridge:HandleMessage(data)
        if self.Callbacks[data.type] then
            local success, result = pcall(function()
                return self.Callbacks[data.type](data)
            end)

            if success and result == nil then
                return nil
            end

            if not success then
                return self:FormatResponse(result, data.id, true)
            end

            if self.RawCallbacks and self.RawCallbacks[data.type] then
                return {
                    output = tostring(result),
                    success = true,
                    id = data.id
                }
            end

            return self:FormatResponse(result, data.id, false)
        end
        return nil
    end
    
    function BaseBridge:FormatResponse(message, id, isError)
        if isError then
            return {
                error = tostring(message),
                success = false,
                id = id
            }
        end
        
        local output = SanitizeForOutput(message)
        if typeof(output) ~= "table" then
            output = { output }
        end
    
        return {
            output = LuaEncode(output, {
                Prettify = false
            }),
            success = true,
            id = id
        }
    end
    
    function BaseBridge:IsAlive()
        local success, result = pcall(function()
            local response
            local thread = task.spawn(function()
                local success, data = pcall(request, {
                    Url = "http://" .. BridgeURL,
                    Method = "GET"
                })

                if success then
                    response = data
                end
            end)

            local start = os.clock()
            repeat task.wait(0.05) until response ~= nil or os.clock() - start > 5

            if response == nil then
                task.cancel(thread)
                return false
            end
    
            -- 426 = Upgrade Required (WebSocket), 200 = HTTP mode
            if response.StatusCode == 426 or response.StatusCode == 200 then
                return true
            end
    
            return false
        end)
    
        if not success then
            return false
        end
    
        return result
    end
end

local function WaitForServer(bridge)
    local retryDelay = 0.5
    local maxRetryDelay = 5
    local maxAttempts = 10
    local attempts = 0

    while not bridge:IsAlive() do
        attempts += 1
        if attempts >= maxAttempts then
            error("Failed to connect to bridge server after " .. maxAttempts .. " attempts")
        end
        task.wait(retryDelay)
        retryDelay = math.min(retryDelay * 1.5, maxRetryDelay)
    end
end

--// WebSocket Bridge \\--
local WebSocketBridge = setmetatable({}, {__index = BaseBridge}); do
    WebSocketBridge.__index = WebSocketBridge

    function WebSocketBridge.new()
        local self = setmetatable({}, WebSocketBridge)
        WaitForServer(self)

        --// Connect to the server with timeout \\--
        local wsConnection = nil
        local connectionThread = task.spawn(function()
            local success, result = pcall(function()
                return WebSocket.connect("ws://" .. BridgeURL)
            end)
            if success then
                wsConnection = result
            end
        end)

        local connectionStart = os.clock()
        repeat
            task.wait(0.05)
        until wsConnection ~= nil or os.clock() - connectionStart > WebSocketConnectTimeout

        if wsConnection == nil then
            pcall(task.cancel, connectionThread)
            error("WebSocket connection timed out after " .. WebSocketConnectTimeout .. " seconds")
        end

        self.WebSocket = wsConnection
        self.Connected = true
        self.Callbacks = {}
        self.ClientId = nil
        self.Transport = "ws"
        self.ConnectedAt = os.clock()
        self.LastReceivedAt = os.clock()
        self.HeartbeatSupported = false

        --// On Message \\--
        self.MessageConnection = self.WebSocket.OnMessage:Connect(function(message)
            self.LastReceivedAt = os.clock()

            local decodedOk, data = pcall(HttpService.JSONDecode, HttpService, message)
            if not decodedOk or type(data) ~= "table" then
                return
            end

            if data.type == "registered" then
                self.ClientId = data.clientId
                return
            end

            if data.type == "pong" then
                self.HeartbeatSupported = true
                return
            end

            task.spawn(function()
                local response = self:HandleMessage(data)
                if response then
                    self:Send(response)
                end
            end)
        end)

        --// On Close \\--
        self.CloseConnection = self.WebSocket.OnClose:Connect(function()
            self.Connected = false
        end)

        --// Send registration \\--
        if not self:Send(GetRegistrationInfo()) then
            self:Close()
            error("Failed to send WebSocket registration.")
        end

        local registerStart = os.clock()
        repeat
            task.wait(0.05)
        until (
            self.ClientId ~= nil or
            not self.Connected or
            os.clock() - registerStart > WebSocketRegisterTimeout
        )

        if self.ClientId == nil then
            self:Close()
            error("WebSocket registration was not acknowledged.")
        end

        --// Heartbeat \\--
        self.HeartbeatThread = task.spawn(function()
            local consecutiveFailures = 0
            while self.Connected do
                task.wait(WebSocketPingInterval)
                if not self.Connected then
                    break
                end

                if not self:Send({ type = "ping" }) then
                    self.Connected = false
                    break
                end

                if self.HeartbeatSupported then
                    if os.clock() - self.LastReceivedAt > WebSocketStaleTimeout then
                        self.Connected = false
                        break
                    end
                elseif os.clock() - self.LastReceivedAt > WebSocketStaleTimeout then
                    if self:IsAlive() then
                        consecutiveFailures = 0
                    else
                        consecutiveFailures += 1
                        if consecutiveFailures >= 3 then
                            self.Connected = false
                            break
                        end
                    end
                end
            end
        end)

        return self
    end

    function WebSocketBridge:Send(payload)
        if not self.Connected then
            return false
        end

        local encodedOk, encoded = pcall(HttpService.JSONEncode, HttpService, payload)
        if not encodedOk then
            return false
        end

        local sentOk = pcall(function()
            self.WebSocket:Send(encoded)
        end)
        if not sentOk then
            self.Connected = false
        end

        return sentOk
    end

    function WebSocketBridge:Close()
        self.Connected = false

        if self.HeartbeatThread and coroutine.running() ~= self.HeartbeatThread then
            pcall(task.cancel, self.HeartbeatThread)
        end

        if self.MessageConnection then
            pcall(function()
                self.MessageConnection:Disconnect()
            end)
        end

        if self.CloseConnection then
            pcall(function()
                self.CloseConnection:Disconnect()
            end)
        end

        pcall(function()
            self.WebSocket:Close()
        end)
    end

    function WebSocketBridge:WaitForDisconnect()
        while self.Connected do
            task.wait(0.1)
        end
        self:Close()
    end
end

--// HTTP Polling Bridge \\--
local HTTPBridge = setmetatable({}, {__index = BaseBridge}); do
    HTTPBridge.__index = HTTPBridge
    
    function HTTPBridge.new()
        local self = setmetatable({}, HTTPBridge)
        WaitForServer(self)

        self.Connected = true
        self.Callbacks = {}
        self.PollInterval = 0.1
        self.ClientId = nil
        self.Transport = "http"

        if not self:Register() then
            self.Connected = false
            error("Failed to register with the bridge server over HTTP.")
        end

        --// Start polling thread \\--
        self.PollThread = task.spawn(function()
            local consecutiveFailures = 0

            while self.Connected do
                local gotCommands = false
                local success, statusCode = pcall(function()
                    local response = request({
                        Url = "http://" .. BridgeURL .. "/poll?clientId=" .. HttpService:UrlEncode(self.ClientId),
                        Method = "GET"
                    })

                    if response.StatusCode ~= 204 and response.StatusCode ~= 200 then
                        return response.StatusCode
                    end

                    if response.Body and response.Body ~= "" then
                        local data = HttpService:JSONDecode(response.Body)
                        local commands = {}
                        if typeof(data) == "table" and data.type == nil and #data > 0 then
                            commands = data
                        elseif typeof(data) == "table" and data.type ~= nil then
                            commands = { data }
                        end

                        for _, command in ipairs(commands) do
                            gotCommands = true
                            task.spawn(function()
                                local result = self:HandleMessage(command)
                                if result == nil then
                                    return
                                end

                                self:Respond(result)
                            end)
                        end
                    end

                    return response.StatusCode
                end)

                if success and (statusCode == 200 or statusCode == 204) then
                    consecutiveFailures = 0
                elseif success and statusCode == 404 then
                    self.Connected = false
                    break
                else
                    consecutiveFailures += 1
                    if consecutiveFailures >= HttpMaxPollFailures then
                        self.Connected = false
                        break
                    end

                    task.wait(math.min(0.25 * 2 ^ consecutiveFailures, 4))
                end

                if self.RetryWebSocketAt and os.clock() >= self.RetryWebSocketAt then
                    self.Connected = false
                    break
                end

                if not gotCommands then
                    task.wait(self.PollInterval)
                end
            end
        end)

        return self
    end

    function HTTPBridge:Register()
        local ok, clientId = pcall(function()
            local regResponse = request({
                Url = "http://" .. BridgeURL .. "/register",
                Method = "POST",
                Headers = { ["Content-Type"] = "application/json" },
                Body = HttpService:JSONEncode(GetRegistrationInfo()),
            })
            if regResponse.StatusCode ~= 200 or not regResponse.Body then
                return nil
            end

            local regData = HttpService:JSONDecode(regResponse.Body)
            if type(regData) ~= "table" or type(regData.clientId) ~= "string" then
                return nil
            end

            return regData.clientId
        end)

        if not ok or clientId == nil then
            return false
        end

        self.ClientId = clientId
        return true
    end

    function HTTPBridge:Respond(result)
        local body = HttpService:JSONEncode(result)

        for attempt = 1, 3 do
            local ok, response = pcall(request, {
                Url = "http://" .. BridgeURL .. "/respond",
                Method = "POST",
                Headers = { ["Content-Type"] = "application/json" },
                Body = body,
            })
            if ok and type(response) == "table" and response.StatusCode == 200 then
                return true
            end

            task.wait(0.25 * attempt)
        end

        return false
    end

    function HTTPBridge:WaitForDisconnect()
        while self.Connected do
            task.wait(0.1)
        end
    end
end

--// Create Bridge \\--
local function CanUseWebSocket()
    return WebSocketAvailable and os.clock() >= TransportState.httpOnlyUntil
end

local function RecordWebSocketFailure()
    TransportState.webSocketFailures += 1

    if TransportState.webSocketFailures >= WebSocketMaxFailures then
        TransportState.webSocketFailures = 0
        TransportState.httpOnlyUntil = os.clock() + WebSocketRetryAfterSeconds
    end
end

local function RecordBridgeEnded(bridge)
    if bridge.Transport ~= "ws" then
        return
    end

    if os.clock() - bridge.ConnectedAt < WebSocketShortSessionSeconds then
        RecordWebSocketFailure()
    else
        TransportState.webSocketFailures = 0
    end
end

local function CreateBridge()
    if CanUseWebSocket() then
        local success, bridge = pcall(WebSocketBridge.new)
        if success then
            return bridge
        end

        RecordWebSocketFailure()
    end

    local bridge = HTTPBridge.new()
    if WebSocketAvailable then
        bridge.RetryWebSocketAt = math.max(TransportState.httpOnlyUntil, os.clock() + 60)
    end

    return bridge
end

return {
    CreateBridge = CreateBridge,
    RecordBridgeEnded = RecordBridgeEnded,
}
end

        end
        function __MCP_CONNECTOR_MODULES.m1()
            local v = __MCP_CONNECTOR_MODULES.cache.m1
            if not v then
                v = { c = __modImpl() }
                __MCP_CONNECTOR_MODULES.cache.m1 = v
            end
            return v.c
        end
    end
    -- module: connector-src/utils/worker.luau
    do
        local function __modImpl()
local WorkerPool = {}
WorkerPool.__index = WorkerPool

function WorkerPool.new(options)
    local self = setmetatable(options, WorkerPool)
    self.Queue = {}
    self.QueueHead = 1
    self.QueueTail = 0
    self.ActiveWorkers = 0
    self.ManagerGeneration = 0
    self.IsDestroyed = false
    self.TaskLibrary = options.TaskLibrary or task
    self:Reset()
    return self
end

function WorkerPool:QueueOperation(...)
    if self.IsDestroyed then return end
    self.QueueTail += 1
    self.Queue[self.QueueTail] = table.pack(...)
    self:DrainQueue()
end

function WorkerPool:DrainQueue(expectedGeneration)
    if self.IsDestroyed then return end
    if expectedGeneration ~= nil and self.ManagerGeneration ~= expectedGeneration then return end

    local managerGeneration = self.ManagerGeneration
    while self.ActiveWorkers < self.MaxConcurrent and self.QueueHead <= self.QueueTail do
        local taskData = self.Queue[self.QueueHead]
        self.Queue[self.QueueHead] = nil
        self.QueueHead += 1
        if not taskData then continue end

        self.ActiveWorkers += 1
        self.TaskLibrary.defer(function()
            local currentTask = taskData
            while currentTask do
                if not self.IsDestroyed and self.ManagerGeneration == managerGeneration then
                    local callbackOk, callbackError = pcall(
                        self.MainCallback,
                        table.unpack(currentTask, 1, currentTask.n)
                    )
                    if not callbackOk then
                        if self.OnError then
                            pcall(
                                self.OnError,
                                callbackError,
                                table.unpack(currentTask, 1, currentTask.n)
                            )
                        end
                    end
                end

                if self.IsDestroyed or self.ManagerGeneration ~= managerGeneration or self.ActiveWorkers > self.MaxConcurrent then
                    break
                end

                if self.QueueHead <= self.QueueTail then
                    currentTask = self.Queue[self.QueueHead]
                    self.Queue[self.QueueHead] = nil
                    self.QueueHead += 1
                else
                    currentTask = nil
                end
            end

            -- Reset invalidates queued work but active callbacks retain their
            -- capacity slot until they actually finish.
            self.ActiveWorkers = math.max(0, self.ActiveWorkers - 1)
            self:DrainQueue()
        end)
    end
end

function WorkerPool:Reset()
    if self.IsDestroyed then return end
    self.Queue = {}
    self.QueueHead = 1
    self.QueueTail = 0
    self.ManagerGeneration += 1
    self:DrainQueue()
end

function WorkerPool:SetMaxConcurrent(maxConcurrent)
    self.MaxConcurrent = math.max(1, math.floor(tonumber(maxConcurrent) or 1))
    self:DrainQueue()
end

function WorkerPool:Destroy()
    if self.IsDestroyed then return end
    self.IsDestroyed = true
    table.clear(self.Queue)
    self.QueueHead = 1
    self.QueueTail = 0
end

WorkerPool.Stop = WorkerPool.Destroy

return WorkerPool

        end
        function __MCP_CONNECTOR_MODULES.m2()
            local v = __MCP_CONNECTOR_MODULES.cache.m2
            if not v then
                v = { c = __modImpl() }
                __MCP_CONNECTOR_MODULES.cache.m2 = v
            end
            return v.c
        end
    end
    -- module: connector-src/mapping/state.luau
    do
        local function __modImpl()
local ScriptMappingState = {}
ScriptMappingState.__index = ScriptMappingState

local TERMINAL_STATES = {
    mapped = true,
    failed = true,
}

local ALLOWED_TRANSITIONS = {
    queued = { mapping = true, deferred = true, awaiting_upload = true, failed = true, removed = true },
    mapping = { queued = true, deferred = true, awaiting_upload = true, failed = true, removed = true },
    deferred = { queued = true, awaiting_upload = true, failed = true, removed = true },
    awaiting_upload = { mapped = true, failed = true, removed = true },
    mapped = { removed = true },
    failed = { queued = true, removed = true },
    removed = {},
}

function ScriptMappingState.new()
    return setmetatable({
        jobs = {},
        instances = setmetatable({}, { __mode = "v" }),
        total = 0,
        processed = 0,
        skipped = 0,
        disabled = false,
        statusDirty = false,
        clientId = nil,
        workers = nil,
        configuredWorkers = 0,
        currentWorkers = 0,
        successesSinceWorkerAdjustment = 0,
        descendantConnection = nil,
        initialScanRunning = false,
        initialScanFinished = false,
        generation = 0,
        session = nil,
        stateVersion = 0,
        upload = {
            queue = {},
            head = 1,
            tail = 0,
            bytes = 0,
            thread = nil,
        },
        bridge = nil,
        sourceCacheByHash = {},
        sourceCacheCheckedByHash = {},
        scriptHashByDebugId = {},
    }, ScriptMappingState)
end

function ScriptMappingState:IsActiveSession(session, generation, clientId)
    return (
        self.session == session and
        self.generation == generation and
        self.clientId == clientId
    )
end

function ScriptMappingState:IsFinished(processedOverride)
    local processed = processedOverride == nil and self.processed or processedOverride
    return self.disabled or (
        self.initialScanFinished and
        processed >= self.total
    )
end

function ScriptMappingState:Reset(clientId, session)
    self.generation += 1
    self.session = session
    self.stateVersion = 0
    self.currentWorkers = self.configuredWorkers
    self.successesSinceWorkerAdjustment = 0
    self.jobs = {}
    self.instances = setmetatable({}, { __mode = "v" })
    self.total = 0
    self.processed = 0
    self.skipped = 0
    self.statusDirty = true
    self.disabled = false
    self.clientId = clientId
    self.scriptHashByDebugId = {}
    self.sourceCacheByHash = {}
    self.sourceCacheCheckedByHash = {}
    self.initialScanRunning = false
    self.initialScanFinished = false
end

function ScriptMappingState:EnsureJob(debugId)
    local job = self.jobs[debugId]
    if job then return job, false end

    job = { debugId = debugId, generation = self.generation }
    self.jobs[debugId] = job
    self.total += 1
    self.stateVersion += 1
    self.statusDirty = true
    return job, true
end

function ScriptMappingState:TrackJob(debugId)
    local job = self.jobs[debugId]
    if job and job.state ~= "failed" then return nil end

    if not job then
        job = self:EnsureJob(debugId)
    else
        job.generation = self.generation
    end
    job.mappingAttempts = 0
    self:SetJobState(job, "queued")
    return job
end

function ScriptMappingState:TryStartMapping(job)
    if self.jobs[job.debugId] ~= job or job.generation ~= self.generation then return false end
    if job.state ~= "queued" then return false end
    self:SetJobState(job, "mapping")
    return true
end

function ScriptMappingState:CanDeferScanJob(job, generation)
    return (
        job ~= nil and
        job.generation == generation and
        generation == self.generation and
        job.state == "queued"
    )
end

function ScriptMappingState:SetJobState(job, nextState)
    local previousState = job.state
    if previousState == nextState then return false end
    if previousState ~= nil and not ALLOWED_TRANSITIONS[previousState][nextState] then
        error("Invalid script mapping transition: " .. tostring(previousState) .. " -> " .. tostring(nextState))
    end

    if previousState == "mapped" then
        self.processed = math.max(0, self.processed - 1)
    elseif previousState == "failed" then
        self.processed = math.max(0, self.processed - 1)
        self.skipped = math.max(0, self.skipped - 1)
    end

    if nextState == "mapped" then
        self.processed += 1
    elseif nextState == "failed" then
        self.processed += 1
        self.skipped += 1
    elseif nextState == "removed" then
        self.total = math.max(0, self.total - 1)
    end

    job.state = nextState
    if TERMINAL_STATES[previousState] or TERMINAL_STATES[nextState] or nextState == "removed" then
        self.stateVersion += 1
        self.statusDirty = true
    end
    return true
end

return ScriptMappingState

        end
        function __MCP_CONNECTOR_MODULES.m3()
            local v = __MCP_CONNECTOR_MODULES.cache.m3
            if not v then
                v = { c = __modImpl() }
                __MCP_CONNECTOR_MODULES.cache.m3 = v
            end
            return v.c
        end
    end
    -- module: connector-src/mapping/upload-session.luau
    do
        local function __modImpl()
local UploadSession = {}
UploadSession.__index = UploadSession
local lastStartedAt = 0

function UploadSession.new(id, startedAt, generation)
    local candidate = math.max(0, math.floor(tonumber(startedAt) or 0))
    local orderedStartedAt = math.max(candidate, lastStartedAt + 1)
    lastStartedAt = orderedStartedAt
    return setmetatable({
        id = id,
        startedAt = orderedStartedAt,
        generation = generation,
        revision = 0,
        started = false,
    }, UploadSession)
end

function UploadSession:NextRevision()
    self.revision += 1
    return self.revision
end

function UploadSession:MarkStarted()
    self.started = true
end

return UploadSession

        end
        function __MCP_CONNECTOR_MODULES.m4()
            local v = __MCP_CONNECTOR_MODULES.cache.m4
            if not v then
                v = { c = __modImpl() }
                __MCP_CONNECTOR_MODULES.cache.m4 = v
            end
            return v.c
        end
    end
    -- module: connector-src/decompiler/attempt-state.luau
    do
        local function __modImpl()
local DecompilerAttemptState = {}

function DecompilerAttemptState.CanAttemptBuiltIn(prepared, blockedBuiltinUntil, now)
    return (
        prepared.builtinAttempted ~= true and
        prepared.builtinDisabled ~= true and
        blockedBuiltinUntil <= now
    )
end

function DecompilerAttemptState.MarkBuiltInAttempted(prepared)
    prepared.builtinAttempted = true
end

function DecompilerAttemptState.DisableBuiltIn(prepared)
    prepared.builtinAttempted = true
    prepared.builtinDisabled = true
    prepared.useDirectBuiltin = false
end

return DecompilerAttemptState

        end
        function __MCP_CONNECTOR_MODULES.m5()
            local v = __MCP_CONNECTOR_MODULES.cache.m5
            if not v then
                v = { c = __modImpl() }
                __MCP_CONNECTOR_MODULES.cache.m5 = v
            end
            return v.c
        end
    end
    -- module: connector-src/decompiler/prepared-script.luau
    do
        local function __modImpl()
local DecompilerAttemptState = __MCP_CONNECTOR_MODULES.m5()

local PreparedScript = {}

function PreparedScript.MaterializeServerFallback(prepared, readBytecode)
    DecompilerAttemptState.DisableBuiltIn(prepared)
    if type(prepared.bytecode) == "string" then
        return true
    end

    local ok, bytecodeOrError = readBytecode()
    if not ok then
        return false, bytecodeOrError
    end

    prepared.bytecode = bytecodeOrError
    return true
end

return PreparedScript

        end
        function __MCP_CONNECTOR_MODULES.m6()
            local v = __MCP_CONNECTOR_MODULES.cache.m6
            if not v then
                v = { c = __modImpl() }
                __MCP_CONNECTOR_MODULES.cache.m6 = v
            end
            return v.c
        end
    end
    -- module: connector-src/mapping/concurrency.luau
    do
        local function __modImpl()
local Concurrency = {}
Concurrency.__index = Concurrency

function Concurrency.new(pipeline, configuredWorkers)
    pipeline.configuredWorkers = configuredWorkers
    pipeline.currentWorkers = configuredWorkers
    return setmetatable({ pipeline = pipeline }, Concurrency)
end

function Concurrency:Reduce()
    local pipeline = self.pipeline
    local nextLimit = math.max(4, math.floor(pipeline.currentWorkers / 2))
    if nextLimit >= pipeline.currentWorkers then return end

    pipeline.currentWorkers = nextLimit
    pipeline.successesSinceWorkerAdjustment = 0
    if pipeline.workers then
        pipeline.workers:SetMaxConcurrent(nextLimit)
    end
end

function Concurrency:RecordSuccess()
    local pipeline = self.pipeline
    if pipeline.currentWorkers >= pipeline.configuredWorkers then return end

    pipeline.successesSinceWorkerAdjustment += 1
    if pipeline.successesSinceWorkerAdjustment < 100 then return end

    pipeline.successesSinceWorkerAdjustment = 0
    pipeline.currentWorkers += 1
    if pipeline.workers then
        pipeline.workers:SetMaxConcurrent(pipeline.currentWorkers)
    end
end

return Concurrency

        end
        function __MCP_CONNECTOR_MODULES.m7()
            local v = __MCP_CONNECTOR_MODULES.cache.m7
            if not v then
                v = { c = __modImpl() }
                __MCP_CONNECTOR_MODULES.cache.m7 = v
            end
            return v.c
        end
    end
    -- module: connector-src/mapping/failed-resync.luau
    do
        local function __modImpl()
local FailedResync = {}
FailedResync.__index = FailedResync

function FailedResync.new(pipeline, options)
    options = options or {}
    return setmetatable({
        pipeline = pipeline,
        clock = options.Clock or os.clock,
        taskLibrary = options.TaskLibrary or task,
        intervalSeconds = options.IntervalSeconds or 30,
        maxDelaySeconds = options.MaxDelaySeconds or 300,
        batchSize = options.BatchSize or 8,
        thread = nil,
    }, FailedResync)
end

function FailedResync:Schedule(job)
    local rounds = math.max(0, job.resyncRounds or 0)
    local delaySeconds = math.min(
        self.intervalSeconds * (2 ^ rounds),
        self.maxDelaySeconds
    )
    job.nextResyncAt = self.clock() + delaySeconds
end

function FailedResync:Cancel(job)
    job.nextResyncAt = nil
    job.resyncRounds = nil
end

function FailedResync:Defer(job)
    job.nextResyncAt = self.clock() + self.intervalSeconds
end

function FailedResync:GetDue(now)
    now = now or self.clock()
    local due = {}
    for _, job in self.pipeline.jobs do
        if (
            job.generation == self.pipeline.generation and
            job.state == "failed" and
            type(job.nextResyncAt) == "number" and
            job.nextResyncAt <= now
        ) then
            table.insert(due, job)
        end
    end

    table.sort(due, function(left, right)
        if left.nextResyncAt == right.nextResyncAt then
            return left.debugId < right.debugId
        end
        return left.nextResyncAt < right.nextResyncAt
    end)
    while #due > self.batchSize do
        table.remove(due)
    end
    return due
end

function FailedResync:Claim(job, now)
    now = now or self.clock()
    if self.pipeline.jobs[job.debugId] ~= job then return false end
    if job.generation ~= self.pipeline.generation or job.state ~= "failed" then return false end
    if type(job.nextResyncAt) ~= "number" or job.nextResyncAt > now then return false end

    job.resyncRounds = (job.resyncRounds or 0) + 1
    job.nextResyncAt = nil
    job.errorMessage = nil
    return self.pipeline:TrackJob(job.debugId) == job
end

function FailedResync:Start(onTick)
    if self.thread then return end
    self.thread = self.taskLibrary.spawn(function()
        while true do
            self.taskLibrary.wait(self.intervalSeconds)
            pcall(onTick)
        end
    end)
end

function FailedResync:ProcessDue(onJob, onError)
    for _, job in self:GetDue() do
        local ok, errorMessage = pcall(onJob, job)
        if not ok then
            if onError then
                onError(job, errorMessage)
            else
                self:Defer(job)
            end
        end
    end
end

return FailedResync

        end
        function __MCP_CONNECTOR_MODULES.m8()
            local v = __MCP_CONNECTOR_MODULES.cache.m8
            if not v then
                v = { c = __modImpl() }
                __MCP_CONNECTOR_MODULES.cache.m8 = v
            end
            return v.c
        end
    end
    -- module: connector-src/mapping/job-status.luau
    do
        local function __modImpl()
local JobStatus = {}
JobStatus.__index = JobStatus
local emitWarning = warn or print

function JobStatus.new(pipeline, failedResync)
    return setmetatable({
        pipeline = pipeline,
        failedResync = failedResync,
    }, JobStatus)
end

function JobStatus:Publish()
    self.pipeline.statusDirty = true
end

function JobStatus:MarkMapped(debugId, shouldPublish)
    local pipeline = self.pipeline
    local job = pipeline.jobs[debugId]
    if job and (job.state == "mapped" or job.state == "failed" or job.state == "removed") then
        return false
    end

    if not job then
        job = pipeline:EnsureJob(debugId)
    end

    pipeline:SetJobState(job, "mapped")
    if self.failedResync then self.failedResync:Cancel(job) end
    job.prepared = nil
    job.script = nil
    if shouldPublish ~= false then self:Publish() end
    return true
end

function JobStatus:MarkFailed(debugId, errorMessage, shouldPublish)
    local pipeline = self.pipeline
    local job = pipeline.jobs[debugId]
    if job and (job.state == "mapped" or job.state == "failed" or job.state == "removed") then
        return false
    end

    if not job then
        job = pipeline:EnsureJob(debugId)
    end

    pipeline:SetJobState(job, "failed")
    if self.failedResync then self.failedResync:Schedule(job) end
    job.errorMessage = tostring(errorMessage or "unknown error")
    job.prepared = nil
    job.script = nil
    -- emitWarning("[Roblox Executor MCP] Script mapping skipped " .. tostring(debugId) .. ": " .. tostring(errorMessage or "unknown error"))
    if shouldPublish ~= false then self:Publish() end
    return true
end

return JobStatus

        end
        function __MCP_CONNECTOR_MODULES.m9()
            local v = __MCP_CONNECTOR_MODULES.cache.m9
            if not v then
                v = { c = __modImpl() }
                __MCP_CONNECTOR_MODULES.cache.m9 = v
            end
            return v.c
        end
    end
    -- module: connector-src/mapping/upload-client.luau
    do
        local function __modImpl()
return function(dependencies)
local ScriptMappingPipeline = dependencies.ScriptMappingPipeline
local HttpService = dependencies.HttpService
local BridgeURL = dependencies.BridgeURL
local JobStatus = dependencies.JobStatus
local UploadBatchMax = 64
local UploadBatchMaxBytes = 8 * 1024 * 1024
local UploadFlushInterval = 0.5
local UploadMaxAttempts = 5
local UploadRetryMaxSeconds = 8

local function IsScriptMappingTransportReady(clientId)
    return (
        ScriptMappingPipeline.bridge ~= nil and
        ScriptMappingPipeline.bridge.Connected == true and
        ScriptMappingPipeline.bridge.ClientId ~= nil and
        ScriptMappingPipeline.bridge.ClientId == clientId
    )
end

local function UploadScriptSourceBatch(clientId, items)
    if not clientId then return false end
    if not IsScriptMappingTransportReady(clientId) then return false end
    local generation = ScriptMappingPipeline.generation
    local session = ScriptMappingPipeline.session
    if not session then return false end

    local scripts = {}
    local removedScriptIds = {}
    for _, item in items or {} do
        if item.kind == "remove" then
            table.insert(removedScriptIds, item.debugId)
        else
            table.insert(scripts, {
                debugId = item.debugId,
                path = item.path,
                source = item.source,
                scriptHash = item.scriptHash,
            })
        end
    end

    local scriptCount = #scripts
    local projectedProcessedSources = math.min(ScriptMappingPipeline.total, ScriptMappingPipeline.processed + scriptCount)
    local projectedFinished = ScriptMappingPipeline:IsFinished(projectedProcessedSources)
    local revision = session:NextRevision()

    local ok, response = pcall(request, {
        Url = "http://" .. BridgeURL .. "/script-sources",
        Method = "POST",
        Headers = {
            ["Content-Type"] = "application/json"
        },
        Body = HttpService:JSONEncode({
            clientId = clientId,
            scripts = scripts,
            removedScriptIds = removedScriptIds,
            hasFinishedMapping = projectedFinished,
            sourcesToMap = ScriptMappingPipeline.total,
            processedSources = projectedProcessedSources,
            skippedSources = ScriptMappingPipeline.skipped,
            mappingSessionId = session.id,
            mappingSessionStartedAt = session.startedAt,
            mappingRevision = revision,
            beginMappingSession = not session.started,
        })
    })

    if not ok or not response or response.StatusCode ~= 200 then return false, revision end

    if (
        not ScriptMappingPipeline:IsActiveSession(session, generation, clientId)
    ) then
        return false, revision, "stale_session"
    end

    local acceptedRevision = revision
    if type(response.Body) == "string" and response.Body ~= "" then
        local decodedOk, decoded = pcall(function()
            return HttpService:JSONDecode(response.Body)
        end)
        if decodedOk and type(decoded) == "table" and type(decoded.acceptedMappingRevision) == "number" then
            acceptedRevision = decoded.acceptedMappingRevision
        end
    end
    if acceptedRevision ~= revision then return false, revision end

    session:MarkStarted()
    return true, revision
end

local function EnqueueScriptSourceUpload(item)
    item.queuedBytes = if type(item.source) == "string" then #item.source else 0
    ScriptMappingPipeline.upload.tail += 1
    ScriptMappingPipeline.upload.queue[ScriptMappingPipeline.upload.tail] = item
    ScriptMappingPipeline.upload.bytes += item.queuedBytes
end

local function DequeueScriptSourceUpload()
    if ScriptMappingPipeline.upload.head > ScriptMappingPipeline.upload.tail then return nil end
    local item = ScriptMappingPipeline.upload.queue[ScriptMappingPipeline.upload.head]
    ScriptMappingPipeline.upload.queue[ScriptMappingPipeline.upload.head] = nil
    ScriptMappingPipeline.upload.head += 1
    if item then ScriptMappingPipeline.upload.bytes = math.max(0, ScriptMappingPipeline.upload.bytes - (item.queuedBytes or 0)) end
    return item
end

local function ResetScriptSourceUploadQueue()
    ScriptMappingPipeline.upload.queue = {}
    ScriptMappingPipeline.upload.head = 1
    ScriptMappingPipeline.upload.tail = 0
    ScriptMappingPipeline.upload.bytes = 0
end

local function StartUploadQueue()
    if ScriptMappingPipeline.upload.thread then return end

    ScriptMappingPipeline.upload.thread = task.spawn(function()
        while true do
            if not IsScriptMappingTransportReady(ScriptMappingPipeline.clientId) then
                task.wait(UploadFlushInterval)
                continue
            end
            if ScriptMappingPipeline.upload.head > ScriptMappingPipeline.upload.tail then
                if ScriptMappingPipeline.statusDirty then
                    local stateVersion = ScriptMappingPipeline.stateVersion
                    local uploaded = UploadScriptSourceBatch(
                        ScriptMappingPipeline.clientId,
                        {}
                    )
                    if uploaded and ScriptMappingPipeline.stateVersion == stateVersion then
                        ScriptMappingPipeline.statusDirty = false
                    end
                end
                task.wait(UploadFlushInterval)
                continue
            end

            local batch = {}
            local batchBytes = 0
            while ScriptMappingPipeline.upload.head <= ScriptMappingPipeline.upload.tail and #batch < UploadBatchMax do
                local nextItem = ScriptMappingPipeline.upload.queue[ScriptMappingPipeline.upload.head]
                local nextBytes = if nextItem and type(nextItem.source) == "string" then #nextItem.source else 0
                if #batch > 0 and batchBytes + nextBytes > UploadBatchMaxBytes then break end

                local item = DequeueScriptSourceUpload()
                if not item then continue end
                local job = ScriptMappingPipeline.jobs[item.debugId]
                local itemIsCurrent = item.generation == ScriptMappingPipeline.generation and job ~= nil
                local itemIsReady = itemIsCurrent and (
                    (item.kind == "source" and job.state == "awaiting_upload") or
                    (item.kind == "remove" and job.state == "removed")
                )
                if itemIsReady then
                    table.insert(batch, item)
                    batchBytes += nextBytes
                end
            end
            if #batch == 0 then continue end

            local stateVersion = ScriptMappingPipeline.stateVersion
            local uploaded = UploadScriptSourceBatch(ScriptMappingPipeline.clientId, batch)
            if uploaded then
                local changedCount = 0
                for _, item in batch do
                    if item.kind == "source" and item.generation == ScriptMappingPipeline.generation then
                        if JobStatus:MarkMapped(item.debugId, false) then
                            changedCount += 1
                        end
                    end
                end
                ScriptMappingPipeline.statusDirty =
                    ScriptMappingPipeline.stateVersion ~= stateVersion + changedCount
            else
                local mappingStateChanged = false
                for idx = #batch, 1, -1 do
                    local item = batch[idx]
                    if item.generation ~= ScriptMappingPipeline.generation then
                        continue
                    end

                    item.attempts = (item.attempts or 0) + 1
                    if item.kind == "source" and item.attempts >= UploadMaxAttempts then
                        mappingStateChanged = JobStatus:MarkFailed(
                            item.debugId,
                            "Source upload failed after " .. tostring(item.attempts) .. " attempts.",
                            false
                        ) or mappingStateChanged
                    else
                        EnqueueScriptSourceUpload(item)
                    end
                end
                if mappingStateChanged then JobStatus:Publish() end
                local attempts = batch[1] and batch[1].attempts or 1
                task.wait(math.min(2 ^ math.max(0, attempts - 1), UploadRetryMaxSeconds))
            end

            task.wait()
        end
    end)
end

return {
    EnqueueScriptSourceUpload = EnqueueScriptSourceUpload,
    IsScriptMappingTransportReady = IsScriptMappingTransportReady,
    ResetScriptSourceUploadQueue = ResetScriptSourceUploadQueue,
    StartUploadQueue = StartUploadQueue,
    UploadQueueMaxBytes = 32 * 1024 * 1024,
}
end

        end
        function __MCP_CONNECTOR_MODULES.m10()
            local v = __MCP_CONNECTOR_MODULES.cache.m10
            if not v then
                v = { c = __modImpl() }
                __MCP_CONNECTOR_MODULES.cache.m10 = v
            end
            return v.c
        end
    end
    -- module: connector-src/decompiler/client.luau
    do
        local function __modImpl()
return function(dependencies)
local ScriptMappingPipeline = dependencies.ScriptMappingPipeline
local HttpService = dependencies.HttpService
local BridgeURL = dependencies.BridgeURL
local StripDecompilerBanner = dependencies.StripDecompilerBanner
local base64_encode = dependencies.base64_encode
local BuiltInDecompile = dependencies.BuiltInDecompile
local GetScriptHash = dependencies.GetScriptHash
local DecompilerAttemptState = dependencies.DecompilerAttemptState
local PreparedScript = dependencies.PreparedScript
local Concurrency = dependencies.Concurrency
local SourceCacheLookupBatchMax = 256
local ScriptHashTimeoutSeconds = 2
local BytecodeTimeoutSeconds = 3
local BuiltInDecompileTimeoutSeconds = 8
local ServerDecompileTimeoutSeconds = 65
local UnusableSourceScanChars = 1024
local DecompilerPlan = {
    providerId = nil,
    expiresAt = 0,
    refreshToken = nil,
    blockedBuiltinUntil = 0,
}
local BuiltInObservations = {
    startedAt = nil,
    lastAt = nil,
    samples = 0,
    lastReportAt = 0,
    revision = 0,
}

local function RunWithTimeout(timeoutSeconds, callback)
    local completed = false
    local success = false
    local result = nil

    local worker = task.spawn(function()
        success, result = pcall(callback)
        completed = true
    end)

    local deadline = os.clock() + timeoutSeconds
    while not completed and os.clock() < deadline do
        task.wait(0.05)
    end

    if not completed then
        pcall(task.cancel, worker)
        return false, "Timed out after " .. tostring(timeoutSeconds) .. "s."
    end

    if not success then
        return false, result
    end

    return true, result
end

local function IsUnusableDecompiledSource(source)
    if type(source) ~= "string" then
        return true
    end

    local firstContent = string.find(source, "%S")
    if not firstContent then
        return true
    end

    local scanEnd = firstContent + UnusableSourceScanChars - 1
    local lowered = string.lower(string.sub(source, firstContent, scanEnd))

    if string.find(lowered, "failed to decompile", 1, true) then
        return true
    end

    if string.find(lowered, "decompiler server not active", 1, true) then
        return true
    end

    if string.find(lowered, "decompiler is not active", 1, true) then
        return true
    end

    return false
end

local function RememberScriptSourceForHash(scriptHash, source)
    if type(scriptHash) ~= "string" or scriptHash == "" then return false end
    if IsUnusableDecompiledSource(source) then return false end

    ScriptMappingPipeline.sourceCacheByHash[scriptHash] = source
    ScriptMappingPipeline.sourceCacheCheckedByHash[scriptHash] = true
    return true
end

local function ReadScriptHash(script)
    if type(GetScriptHash) ~= "function" then return nil end

    local success, result = RunWithTimeout(ScriptHashTimeoutSeconds, function()
        return GetScriptHash(script)
    end)

    if not success or type(result) ~= "string" or result == "" then
        return nil
    end

    return result
end

local function GetScriptHashForInstance(script)
    local debugId = script:GetDebugId()
    if ScriptMappingPipeline.scriptHashByDebugId[debugId] ~= nil then
        return ScriptMappingPipeline.scriptHashByDebugId[debugId] or nil
    end

    local scriptHash = ReadScriptHash(script)
    ScriptMappingPipeline.scriptHashByDebugId[debugId] = scriptHash or false
    return scriptHash
end

local function FetchCachedScriptSourceBatch(clientId, hashesToFetch)
    if #hashesToFetch == 0 then return true end

    local ok, response = pcall(request, {
        Url = "http://" .. BridgeURL .. "/script-source-cache",
        Method = "POST",
        Headers = {
            ["Content-Type"] = "application/json",
            ["Accept"] = "application/json",
        },
        Body = HttpService:JSONEncode({
            clientId = clientId,
            hashes = hashesToFetch,
        }),
    })

    if not ok or type(response) ~= "table" or response.StatusCode ~= 200 or type(response.Body) ~= "string" then
        return false
    end

    local decodedOk, decoded = pcall(function()
        return HttpService:JSONDecode(response.Body)
    end)
    if not decodedOk or type(decoded) ~= "table" or type(decoded.sources) ~= "table" then
        return false
    end

    for _, item in ipairs(decoded.sources) do
        if type(item) == "table" then
            RememberScriptSourceForHash(item.scriptHash, item.source)
        end
    end

    return true
end

local function FetchCachedScriptSources(clientId, scriptHashes)
    if type(request) ~= "function" then return end
    if type(clientId) ~= "string" or clientId == "" then return end
    if type(scriptHashes) ~= "table" then return end

    local hashesToFetch = {}
    local seen = {}
    local function flush()
        local fetched = FetchCachedScriptSourceBatch(clientId, hashesToFetch)
        if fetched then
            for _, scriptHash in hashesToFetch do
                ScriptMappingPipeline.sourceCacheCheckedByHash[scriptHash] = true
            end
        end
        table.clear(hashesToFetch)
    end

    for _, scriptHash in ipairs(scriptHashes) do
        if (
            type(scriptHash) == "string" and
            scriptHash ~= "" and
            not ScriptMappingPipeline.sourceCacheByHash[scriptHash] and
            not ScriptMappingPipeline.sourceCacheCheckedByHash[scriptHash] and
            not seen[scriptHash]
        ) then
            seen[scriptHash] = true
            table.insert(hashesToFetch, scriptHash)
            if #hashesToFetch >= SourceCacheLookupBatchMax then
                flush()
            end
        end
    end

    flush()
end

local function ReadScriptBytecode(script)
    local success, bytecode = RunWithTimeout(BytecodeTimeoutSeconds, function()
        return getscriptbytecode(script)
    end)
    if not success or bytecode == nil then
        return false, bytecode or "Failed to read script bytecode."
    end
    return true, bytecode
end

local function TryBuiltInDecompile(script)
    if type(BuiltInDecompile) ~= "function" then
        return nil, 0, "Executor built-in decompile is unavailable.", false
    end

    local startedAt = os.clock()
    local success, source = RunWithTimeout(BuiltInDecompileTimeoutSeconds, function()
        return BuiltInDecompile(script)
    end)
    local latencyMs = math.floor((os.clock() - startedAt) * 1000)
    if not success then
        local errorMessage = tostring(source or "Built-in decompile failed.")
        return nil, latencyMs, errorMessage, string.find(errorMessage, "Timed out", 1, true) ~= nil
    end
    if type(source) ~= "string" or source == "" or IsUnusableDecompiledSource(source) then
        return nil, latencyMs, "Built-in decompile returned no source.", false
    end

    return StripDecompilerBanner(source), latencyMs
end

local function IsActiveMappingContext(generation, clientId)
    return (
        generation == ScriptMappingPipeline.generation and
        clientId ~= nil and
        clientId == ScriptMappingPipeline.clientId
    )
end

local function RefreshDecompilerPlan(force, generation, clientId)
    generation = generation or ScriptMappingPipeline.generation
    clientId = clientId or ScriptMappingPipeline.clientId
    if not IsActiveMappingContext(generation, clientId) then return nil end
    local now = os.clock()
    if not force and DecompilerPlan.expiresAt > now then
        return DecompilerPlan.providerId
    end
    if DecompilerPlan.refreshToken then
        local deadline = now + 2
        repeat task.wait() until not DecompilerPlan.refreshToken or os.clock() >= deadline
        return DecompilerPlan.providerId
    end
    if type(request) ~= "function" then return nil end

    local refreshToken = {}
    DecompilerPlan.refreshToken = refreshToken

    local success, response = RunWithTimeout(5, function()
        return request({
            Url = "http://" .. BridgeURL .. "/decompile-plan?clientId=" .. HttpService:UrlEncode(clientId),
            Method = "GET",
            Headers = {
                ["Accept"] = "application/json",
            },
        })
    end)
    if DecompilerPlan.refreshToken ~= refreshToken then return nil end
    DecompilerPlan.refreshToken = nil
    if not IsActiveMappingContext(generation, clientId) then return nil end
    if not success or type(response) ~= "table" or response.StatusCode ~= 200 or type(response.Body) ~= "string" then
        DecompilerPlan.providerId = nil
        DecompilerPlan.expiresAt = now + 0.25
        return nil
    end

    local decodedOk, plan = pcall(function()
        return HttpService:JSONDecode(response.Body)
    end)
    if not decodedOk or type(plan) ~= "table" then
        DecompilerPlan.providerId = nil
        DecompilerPlan.expiresAt = now + 0.25
        return nil
    end

    DecompilerPlan.providerId = if type(plan.providerId) == "string" then plan.providerId else nil
    local ttlSeconds = math.max(0.25, math.min((tonumber(plan.ttlMs) or 1000) / 1000, 5))
    DecompilerPlan.expiresAt = os.clock() + ttlSeconds
    return DecompilerPlan.providerId
end

local function ShouldUseDirectBuiltIn(providerId, generation, clientId)
    if providerId ~= "builtin" then return false end
    if DecompilerPlan.blockedBuiltinUntil > os.clock() then return false end
    return type(BuiltInDecompile) == "function" and RefreshDecompilerPlan(false, generation, clientId) == "builtin"
end

local function PostBuiltInObservation(body, generation, clientId)
    if not IsActiveMappingContext(generation, clientId) then return end
    local session = ScriptMappingPipeline.session
    if not session then return end
    BuiltInObservations.revision += 1
    body.clientId = clientId
    body.providerId = "builtin"
    body.observationSessionId = session.id
    body.observationSessionStartedAt = session.startedAt
    body.observationRevision = BuiltInObservations.revision
    body.beginObservationSession = true
    task.defer(function()
        if not IsActiveMappingContext(generation, clientId) then return end
        pcall(request, {
            Url = "http://" .. BridgeURL .. "/decompiler-observations",
            Method = "POST",
            Headers = {
                ["Content-Type"] = "application/json",
                ["Accept"] = "application/json",
            },
            Body = HttpService:JSONEncode(body),
        })
    end)
end

local function ReportBuiltInDecompileSuccess(latencyMs, generation, clientId)
    if not IsActiveMappingContext(generation, clientId) then return end
    local now = os.clock()
    if BuiltInObservations.lastAt == nil or now - BuiltInObservations.lastAt > 2 then
        BuiltInObservations.startedAt = now
        BuiltInObservations.samples = 0
    end

    BuiltInObservations.lastAt = now
    BuiltInObservations.startedAt = BuiltInObservations.startedAt or now
    BuiltInObservations.samples += 1
    if now - BuiltInObservations.startedAt < 0.25 then return end
    if now - BuiltInObservations.lastReportAt < 0.5 then return end
    BuiltInObservations.lastReportAt = now

    local windowSeconds = math.max(0.001, now - BuiltInObservations.startedAt)
    PostBuiltInObservation({
        latencyMs = latencyMs,
        successCount = BuiltInObservations.samples,
        throughputPerSecond = BuiltInObservations.samples / windowSeconds,
        throughputWindowMs = windowSeconds * 1000,
        throughputSamples = BuiltInObservations.samples,
    }, generation, clientId)
end

local function ReportBuiltInDecompileFailure(errorMessage, latencyMs, timedOut, generation, clientId)
    if not IsActiveMappingContext(generation, clientId) then return end
    DecompilerPlan.providerId = nil
    DecompilerPlan.expiresAt = 0
    DecompilerPlan.blockedBuiltinUntil = os.clock() + 5
    if timedOut == true then Concurrency:Reduce() end
    PostBuiltInObservation({
        latencyMs = latencyMs,
        errorMessage = tostring(errorMessage or "Built-in decompile failed."),
        timedOut = timedOut == true,
    }, generation, clientId)
end

local function RequestServerDecompile(bytecode, options, generation, clientId)
    if type(request) ~= "function" then
        return nil, "request function is unavailable"
    end

    options = if type(options) == "table" then options else {}
    local body = {
        clientId = clientId,
        bytecode = base64_encode(bytecode),
        builtinAvailable = type(BuiltInDecompile) == "function",
    }
    if type(options.builtinSource) == "string" then
        body.builtinSource = options.builtinSource
    end
    if type(options.builtinLatencyMs) == "number" then
        body.builtinLatencyMs = options.builtinLatencyMs
    end
    if type(options.requestedProvider) == "string" then
        body.requestedProvider = options.requestedProvider
    end
    if type(options.disabledProviders) == "table" then
        body.disabledProviders = options.disabledProviders
    end

    local success, response = RunWithTimeout(ServerDecompileTimeoutSeconds, function()
        return request({
            Url = "http://" .. BridgeURL .. "/decompile",
            Method = "POST",
            Headers = {
                ["Content-Type"] = "application/json",
                ["Accept"] = "application/json",
            },
            Body = HttpService:JSONEncode(body),
        })
    end)
    if not success then
        return nil, tostring(response)
    end

    if type(response) ~= "table" or type(response.Body) ~= "string" then
        return nil, "Decompile server returned no response body."
    end

    local decodedOk, decoded = pcall(function()
        return HttpService:JSONDecode(response.Body)
    end)
    if not decodedOk or type(decoded) ~= "table" then
        return nil, "Decompile server returned invalid JSON."
    end

    local firstAttemptedProvider
    if type(decoded.attemptedProviders) == "table" and type(decoded.attemptedProviders[1]) == "string" then
        firstAttemptedProvider = decoded.attemptedProviders[1]
    end

    if decoded.ok == true and type(decoded.source) == "string" and decoded.source ~= "" then
        if IsUnusableDecompiledSource(decoded.source) then
            return nil, decoded.source, false, firstAttemptedProvider
        end
        return StripDecompilerBanner(decoded.source), nil, false, firstAttemptedProvider
    end
    if decoded.needsBuiltin == true and decoded.providerId == "builtin" then
        return nil, nil, true, firstAttemptedProvider
    end

    if type(decoded.error) == "string" and decoded.error ~= "" then
        return nil, decoded.error, false, firstAttemptedProvider
    end
    if type(decoded.attempts) == "table" then
        return nil, table.concat(decoded.attempts, "\n\n"), false, firstAttemptedProvider
    end

    return nil, "Decompile server failed without a detailed error.", false, firstAttemptedProvider
end

local function PrepareScriptForMapping(script, fetchCache, generation, clientId, retryProviderId)
    generation = generation or ScriptMappingPipeline.generation
    clientId = clientId or ScriptMappingPipeline.clientId
    local debugId = script:GetDebugId()
    local scriptHash = GetScriptHashForInstance(script)
    if fetchCache and scriptHash then
        FetchCachedScriptSources(clientId, { scriptHash })
    end

    local cachedSource = scriptHash and ScriptMappingPipeline.sourceCacheByHash[scriptHash] or nil
    if cachedSource then
        if IsUnusableDecompiledSource(cachedSource) then
            ScriptMappingPipeline.sourceCacheByHash[scriptHash] = nil
        else
            return {
                debugId = debugId,
                scriptHash = scriptHash,
                source = cachedSource,
            }
        end
    end

    local plannedProvider = RefreshDecompilerPlan(false, generation, clientId)
    local selectedProvider = retryProviderId or plannedProvider
    local retryDirectBuiltin = retryProviderId == "builtin"
    if retryDirectBuiltin or ShouldUseDirectBuiltIn(selectedProvider, generation, clientId) then
        return {
            debugId = debugId,
            scriptHash = scriptHash,
            retryProviderId = retryProviderId,
            useDirectBuiltin = true,
            forceDirectBuiltinRetry = retryDirectBuiltin,
        }
    end

    local okBytecode, bytecodeOrError = ReadScriptBytecode(script)
    if not okBytecode then
        return nil, bytecodeOrError
    end

    return {
        debugId = debugId,
        scriptHash = scriptHash,
        bytecode = bytecodeOrError,
        retryProviderId = retryProviderId,
    }
end

local function BuildServerOptions(prepared, overrides)
    local options = {}
    if type(prepared.retryProviderId) == "string" then
        options.requestedProvider = prepared.retryProviderId
    end
    if type(overrides) == "table" then
        for name, value in overrides do
            options[name] = value
        end
    end
    return if next(options) == nil then nil else options
end

local function TakeRetryServerOptions(prepared, overrides)
    local options = BuildServerOptions(prepared, overrides)
    prepared.retryProviderId = nil
    return options
end

local function DecompileScriptSource(script, prepared, generation, clientId)
    generation = generation or ScriptMappingPipeline.generation
    clientId = clientId or ScriptMappingPipeline.clientId
    local prepareError
    if not prepared then
        prepared, prepareError = PrepareScriptForMapping(script, true, generation, clientId)
    end
    if not prepared then
        return nil, prepareError or "Failed to prepare script for decompile.", nil, nil
    end

    if type(prepared.source) == "string" and prepared.source ~= "" then
        return prepared.source, nil, prepared.scriptHash, prepared
    end
    if prepared.useDirectBuiltin == true then
        local canAttemptDirectBuiltin = prepared.forceDirectBuiltinRetry == true or
            DecompilerAttemptState.CanAttemptBuiltIn(
                prepared,
                DecompilerPlan.blockedBuiltinUntil,
                os.clock()
            )
        if canAttemptDirectBuiltin then
            prepared.retryProviderId = nil
            prepared.forceDirectBuiltinRetry = nil
            prepared.initialProviderId = prepared.initialProviderId or "builtin"
            DecompilerAttemptState.MarkBuiltInAttempted(prepared)
            local builtinSource, builtinLatencyMs, builtinError, builtinTimedOut = TryBuiltInDecompile(script)
            if builtinSource then
                ReportBuiltInDecompileSuccess(builtinLatencyMs, generation, clientId)
                if prepared.scriptHash then
                    RememberScriptSourceForHash(prepared.scriptHash, builtinSource)
                end
                return builtinSource, nil, prepared.scriptHash, prepared
            end

            DecompilerAttemptState.DisableBuiltIn(prepared)
            ReportBuiltInDecompileFailure(builtinError, builtinLatencyMs, builtinTimedOut, generation, clientId)
        end
        local okBytecode, bytecodeOrError = PreparedScript.MaterializeServerFallback(prepared, function()
            return ReadScriptBytecode(script)
        end)
        if not okBytecode then
            return nil, bytecodeOrError, prepared.scriptHash, prepared
        end
    end

    if type(prepared.bytecode) ~= "string" then
        return nil, "Prepared script is missing bytecode.", prepared.scriptHash, prepared
    end

    local serverOptions = TakeRetryServerOptions(
        prepared,
        if prepared.builtinDisabled == true then { disabledProviders = { "builtin" } } else nil
    )
    local source, errorMessage, needsBuiltin, firstAttemptedProvider = RequestServerDecompile(
        prepared.bytecode,
        serverOptions,
        generation,
        clientId
    )
    if not prepared.initialProviderId and type(firstAttemptedProvider) == "string" then
        prepared.initialProviderId = firstAttemptedProvider
    end
    if needsBuiltin then
        local canAttemptBuiltin = DecompilerAttemptState.CanAttemptBuiltIn(
            prepared,
            DecompilerPlan.blockedBuiltinUntil,
            os.clock()
        )
        if canAttemptBuiltin then
            DecompilerAttemptState.MarkBuiltInAttempted(prepared)
            local builtinSource, builtinLatencyMs, builtinError, builtinTimedOut = TryBuiltInDecompile(script)
            if builtinSource then
                ReportBuiltInDecompileSuccess(builtinLatencyMs, generation, clientId)
                source, errorMessage = RequestServerDecompile(prepared.bytecode, BuildServerOptions(prepared, {
                    requestedProvider = "builtin",
                    builtinSource = builtinSource,
                    builtinLatencyMs = builtinLatencyMs,
                }), generation, clientId)
            else
                DecompilerAttemptState.DisableBuiltIn(prepared)
                ReportBuiltInDecompileFailure(builtinError, builtinLatencyMs, builtinTimedOut, generation, clientId)
                source, errorMessage = RequestServerDecompile(prepared.bytecode, BuildServerOptions(prepared, {
                    disabledProviders = { "builtin" },
                }), generation, clientId)
            end
        else
            DecompilerAttemptState.DisableBuiltIn(prepared)
            source, errorMessage = RequestServerDecompile(prepared.bytecode, BuildServerOptions(prepared, {
                disabledProviders = { "builtin" },
            }), generation, clientId)
        end
    end
    if not source then
        return nil, errorMessage, prepared.scriptHash, prepared
    end

    if prepared.scriptHash then
        RememberScriptSourceForHash(prepared.scriptHash, source)
    end
    return source, nil, prepared.scriptHash, prepared
end

local function ResetDecompilerClient()
    DecompilerPlan.providerId = nil
    DecompilerPlan.expiresAt = 0
    DecompilerPlan.refreshToken = nil
    DecompilerPlan.blockedBuiltinUntil = 0
    BuiltInObservations.startedAt = nil
    BuiltInObservations.lastAt = nil
    BuiltInObservations.samples = 0
    BuiltInObservations.lastReportAt = 0
    BuiltInObservations.revision = 0
end

return {
    DecompileScriptSource = DecompileScriptSource,
    FetchCachedScriptSources = FetchCachedScriptSources,
    GetScriptHashForInstance = GetScriptHashForInstance,
    PrepareScriptForMapping = PrepareScriptForMapping,
    RefreshDecompilerPlan = RefreshDecompilerPlan,
    ResetDecompilerClient = ResetDecompilerClient,
    TakeRetryServerOptions = TakeRetryServerOptions,
}
end

        end
        function __MCP_CONNECTOR_MODULES.m11()
            local v = __MCP_CONNECTOR_MODULES.cache.m11
            if not v then
                v = { c = __modImpl() }
                __MCP_CONNECTOR_MODULES.cache.m11 = v
            end
            return v.c
        end
    end
    -- module: connector-src/mapping/lifecycle.luau
    do
        local function __modImpl()
return function(dependencies)
local ScriptMappingPipeline = dependencies.ScriptMappingPipeline
local WorkerPool = dependencies.WorkerPool
local UploadSession = dependencies.UploadSession
local GenerateSessionGuid = dependencies.GenerateSessionGuid
local CoreGui = dependencies.CoreGui
local CorePackages = dependencies.CorePackages
local ScriptContext = dependencies.ScriptContext
local getnilinstances = dependencies.getnilinstances
local ScriptMappingWorkerCount = dependencies.WorkerCount
local Concurrency = dependencies.Concurrency
local JobStatus = dependencies.JobStatus
local FailedResync = dependencies.FailedResync
local UploadClient = dependencies.UploadClient
local DecompilerClient = dependencies.DecompilerClient
local EnqueueScriptSourceUpload = UploadClient.EnqueueScriptSourceUpload
local IsScriptMappingTransportReady = UploadClient.IsScriptMappingTransportReady
local ResetScriptSourceUploadQueue = UploadClient.ResetScriptSourceUploadQueue
local DecompileScriptSource = DecompilerClient.DecompileScriptSource
local FetchCachedScriptSources = DecompilerClient.FetchCachedScriptSources
local GetScriptHashForInstance = DecompilerClient.GetScriptHashForInstance
local PrepareScriptForMapping = DecompilerClient.PrepareScriptForMapping
local RefreshDecompilerPlan = DecompilerClient.RefreshDecompilerPlan
local ResetDecompilerClient = DecompilerClient.ResetDecompilerClient
local MappingMaxAttempts = 4
local MappingRetryMaxSeconds = 8
local SourceCacheLookupBatchMax = 256
local HandleMappingWorkerError

local function PublishCurrentMappingStatus()
    JobStatus:Publish()
end

local function RemoveScriptFromMapping(debugId, generation)
    local job = ScriptMappingPipeline.jobs[debugId]
    if generation ~= ScriptMappingPipeline.generation or not job or job.state == "removed" then return end

    ScriptMappingPipeline.instances[debugId] = nil
    ScriptMappingPipeline:SetJobState(job, "removed")
    job.script = nil
    job.prepared = nil
    EnqueueScriptSourceUpload({
        kind = "remove",
        debugId = debugId,
        generation = generation,
        attempts = 0,
    })
end

local function AttachScriptToMappingJob(job, script)
    job.script = script
    ScriptMappingPipeline.instances[job.debugId] = script
    if job.destroyingConnection then return end
    local generation = job.generation
    job.destroyingConnection = script.Destroying:Once(function()
        RemoveScriptFromMapping(job.debugId, generation)
    end)
end

local function TrackScriptForMapping(debugId)
    return ScriptMappingPipeline:TrackJob(debugId) ~= nil
end

local function DeferScriptMappingUntilTransport(script, prepared, generation, knownDebugId)
    local debugId = knownDebugId or script:GetDebugId()
    local job = ScriptMappingPipeline.jobs[debugId]
    if generation ~= ScriptMappingPipeline.generation or not job then return end
    if job.state == "mapped" or job.state == "failed" or job.state == "removed" then return end

    ScriptMappingPipeline:SetJobState(job, "deferred")
    AttachScriptToMappingJob(job, script)
    job.prepared = prepared
end

local function RetryScriptMapping(script, prepared, generation, errorMessage, knownDebugId)
    local debugId = knownDebugId or script:GetDebugId()
    local job = ScriptMappingPipeline.jobs[debugId]
    if generation ~= ScriptMappingPipeline.generation or not job then return end
    if job.state == "mapped" or job.state == "failed" or job.state == "removed" then return end
    if string.find(tostring(errorMessage), "Timed out", 1, true) then
        Concurrency:Reduce()
    end

    job.mappingAttempts = (job.mappingAttempts or 0) + 1
    if job.mappingAttempts >= MappingMaxAttempts then
        JobStatus:MarkFailed(debugId, errorMessage or "Failed to prepare or decompile script source.")
        return
    end

    ScriptMappingPipeline:SetJobState(job, "queued")
    AttachScriptToMappingJob(job, script)
    job.prepared = prepared
    local retryDelay = math.min(2 ^ math.max(0, job.mappingAttempts - 1), MappingRetryMaxSeconds)
    task.delay(retryDelay, function()
        if generation ~= ScriptMappingPipeline.generation or job.generation ~= generation then return end
        if job.state ~= "queued" then return end
        if not IsScriptMappingTransportReady(ScriptMappingPipeline.clientId) then
            DeferScriptMappingUntilTransport(script, prepared, generation, debugId)
            return
        end

        ScriptMappingPipeline.workers:QueueOperation(script, prepared, generation, debugId)
    end)
end

local function QueueMappedScriptSource(script, source, scriptHash, generation, knownDebugId)
    local debugId = knownDebugId or script:GetDebugId()
    local job = ScriptMappingPipeline.jobs[debugId]
    if not job then
        TrackScriptForMapping(debugId)
        job = ScriptMappingPipeline.jobs[debugId]
    elseif job.state == "failed" then
        TrackScriptForMapping(debugId)
    elseif job.state == "mapped" or job.state == "awaiting_upload" or job.state == "removed" then
        return false
    end

    local path = script:GetFullName()
    AttachScriptToMappingJob(job, script)

    ScriptMappingPipeline:SetJobState(job, "awaiting_upload")
    EnqueueScriptSourceUpload({
        kind = "source",
        debugId = debugId,
        path = path,
        source = source,
        scriptHash = scriptHash,
        attempts = 0,
        generation = generation,
    })
    return true
end

local function MapScriptSource(script, prepared, generation, knownDebugId)
    if generation ~= ScriptMappingPipeline.generation then return end

    local debugId = knownDebugId or script:GetDebugId()
    local job = ScriptMappingPipeline.jobs[debugId]
    if not job or job.state ~= "queued" then return end
    if not IsScriptMappingTransportReady(ScriptMappingPipeline.clientId) then
        DeferScriptMappingUntilTransport(script, prepared, generation, debugId)
        return
    end
    if not ScriptMappingPipeline:TryStartMapping(job) then return end

    while ScriptMappingPipeline.upload.bytes >= UploadClient.UploadQueueMaxBytes do
        if generation ~= ScriptMappingPipeline.generation then return end
        if not IsScriptMappingTransportReady(ScriptMappingPipeline.clientId) then
            DeferScriptMappingUntilTransport(script, prepared, generation, debugId)
            return
        end
        task.wait(0.05)
    end

    AttachScriptToMappingJob(job, script)
    local clientId = ScriptMappingPipeline.clientId
    if not prepared then
        local prepareError
        prepared, prepareError = PrepareScriptForMapping(
            script,
            true,
            generation,
            clientId,
            job.initialProviderId
        )
        if not prepared then
            RetryScriptMapping(script, nil, generation, prepareError, debugId)
            return
        end
    end
    job.prepared = prepared
    local source, errorMessage, scriptHash, usedPrepared = DecompileScriptSource(
        script,
        prepared,
        generation,
        clientId
    )
    job.prepared = usedPrepared
    if not job.initialProviderId and usedPrepared then
        job.initialProviderId = usedPrepared.initialProviderId
    end
    if not source then
        RetryScriptMapping(script, usedPrepared, generation, errorMessage, debugId)
        return
    end
    if generation ~= ScriptMappingPipeline.generation then return end
    if ScriptMappingPipeline.jobs[debugId] ~= job then return end
    if job.state == "mapped" or job.state == "failed" or job.state == "removed" then return end
    job.mappingAttempts = 0
    Concurrency:RecordSuccess()

    QueueMappedScriptSource(script, source, scriptHash, generation, debugId)
end

HandleMappingWorkerError = function(errorMessage, script, prepared, generation, debugId)
    if generation ~= ScriptMappingPipeline.generation or type(debugId) ~= "string" then return end
    RetryScriptMapping(script, prepared, generation, tostring(errorMessage), debugId)
end

ScriptMappingPipeline.workers = WorkerPool.new({
    MaxConcurrent = ScriptMappingWorkerCount,
    MainCallback = MapScriptSource,
    OnError = HandleMappingWorkerError,
})

local function GetScriptByDebugId(debugId)
    local CachedInstance = ScriptMappingPipeline.instances[debugId]
    if CachedInstance then
        return CachedInstance
    end

    for _, script in game:QueryDescendants("LuaSourceContainer") do
        if script.ClassName == "Script" and script.RunContext ~= Enum.RunContext.Client then continue end
        if script:GetDebugId() ~= debugId then continue end
        
        ScriptMappingPipeline.instances[debugId] = script
        return script
    end

    for _, script in getnilinstances() do
        if not script:IsA("LuaSourceContainer") then continue end

        if script.ClassName == "Script" and script.RunContext ~= Enum.RunContext.Client then continue end
        if script:GetDebugId() ~= debugId then continue end
        
        ScriptMappingPipeline.instances[debugId] = script
        return script
    end

    return nil
end

local function RetryFailedScripts()
    if not IsScriptMappingTransportReady(ScriptMappingPipeline.clientId) then return end

    FailedResync:ProcessDue(function(job)
        local script = GetScriptByDebugId(job.debugId)
        if not script then
            FailedResync:Defer(job)
            return
        end
        if not FailedResync:Claim(job) then return end

        AttachScriptToMappingJob(job, script)
        ScriptMappingPipeline.workers:QueueOperation(
            script,
            nil,
            job.generation,
            job.debugId
        )
    end, function(job, handleError)
            if job.state == "failed" then
                FailedResync:Defer(job)
            else
                JobStatus:MarkFailed(
                    job.debugId,
                    "Failed to run periodic resync: " .. tostring(handleError)
                )
            end
    end)
end

local function StartFailedScriptResync()
    FailedResync:Start(RetryFailedScripts)
end

local function IsCandidateScriptForMapping(script)
    local IsServerScript = (
        script.ClassName == "Script" and (
            script.RunContext == Enum.RunContext.Server or
            script.RunContext == Enum.RunContext.Legacy
        )
    )
    if IsServerScript then return false end

    local IsRobloxScript = (
        script.RobloxLocked or
        script:IsDescendantOf(CoreGui) or
        script:IsDescendantOf(CorePackages) or
        script:IsDescendantOf(ScriptContext)
    )
    if IsRobloxScript then return false end

    local debugId = script:GetDebugId()
    if ScriptMappingPipeline.jobs[debugId] then return false end

    return true
end

local function QueueScriptForMapping(script, prepared)
    local debugId = script:GetDebugId()
    if not TrackScriptForMapping(debugId) then return end
    AttachScriptToMappingJob(ScriptMappingPipeline.jobs[debugId], script)

    JobStatus:Publish()
    local generation = ScriptMappingPipeline.generation
    if IsScriptMappingTransportReady(ScriptMappingPipeline.clientId) then
        ScriptMappingPipeline.workers:QueueOperation(script, prepared, generation, debugId)
    else
        DeferScriptMappingUntilTransport(script, prepared, generation, debugId)
    end
end

local function ResumeDeferredScriptMappings()
    if not IsScriptMappingTransportReady(ScriptMappingPipeline.clientId) then return end

    for debugId, job in ScriptMappingPipeline.jobs do
        if job.generation == ScriptMappingPipeline.generation and job.state == "deferred" then
            ScriptMappingPipeline:SetJobState(job, "queued")
            ScriptMappingPipeline.workers:QueueOperation(job.script, job.prepared, job.generation, debugId)
        end
    end
end

local function StartScriptMapping(clientId)
    if not IsScriptMappingTransportReady(clientId) then return end

    ScriptMappingPipeline.clientId = clientId
    RefreshDecompilerPlan(true, ScriptMappingPipeline.generation, clientId)

    if not ScriptMappingPipeline.descendantConnection then
        ScriptMappingPipeline.descendantConnection = game.DescendantAdded:Connect(function(script)
            if not script:IsA("LuaSourceContainer") then
                return
            end

            if not IsCandidateScriptForMapping(script) then return end
            QueueScriptForMapping(script)
        end)
    end

    if ScriptMappingPipeline.initialScanRunning or ScriptMappingPipeline.initialScanFinished then return end
    ScriptMappingPipeline.initialScanRunning = true
    local generation = ScriptMappingPipeline.generation

    --// Map script sources \\--
    task.spawn(function()
        local ScriptsToQueue = {}
        local scanCompleted = false
        local success, scanError = pcall(function()
            local CategoriesToMap = {
                game:QueryDescendants("LuaSourceContainer"),
                getnilinstances()
            }
            local seenDebugIds = {}

            for _, category in CategoriesToMap do
                for _, script in category do
                    if generation ~= ScriptMappingPipeline.generation then return end
                    local candidateOk, debugId = pcall(function()
                        if not script:IsA("LuaSourceContainer") then return nil end
                        if not IsCandidateScriptForMapping(script) then return nil end
                        return script:GetDebugId()
                    end)
                    if not candidateOk then
                        continue
                    end
                    if not debugId then continue end
                    if seenDebugIds[debugId] then continue end
                    seenDebugIds[debugId] = true
                    if not TrackScriptForMapping(debugId) then continue end
                    AttachScriptToMappingJob(ScriptMappingPipeline.jobs[debugId], script)
                    table.insert(ScriptsToQueue, { script = script, debugId = debugId })
                end
            end

            JobStatus:Publish()

            local hashesToFetch = {}
            local scriptsToDispatch = {}
            local function flushPreparedScripts()
                FetchCachedScriptSources(clientId, hashesToFetch)
                for _, item in scriptsToDispatch do
                    if generation ~= ScriptMappingPipeline.generation then return end
                    if IsScriptMappingTransportReady(clientId) then
                        ScriptMappingPipeline.workers:QueueOperation(item.script, nil, generation, item.debugId)
                    else
                        DeferScriptMappingUntilTransport(item.script, nil, generation, item.debugId)
                    end
                end
                table.clear(hashesToFetch)
                table.clear(scriptsToDispatch)
            end

            for idx, item in ScriptsToQueue do
                if generation ~= ScriptMappingPipeline.generation then return end
                local scriptHash = GetScriptHashForInstance(item.script)
                if scriptHash then table.insert(hashesToFetch, scriptHash) end
                table.insert(scriptsToDispatch, item)

                if #scriptsToDispatch >= SourceCacheLookupBatchMax then
                    flushPreparedScripts()
                end
                if idx % 250 == 0 then task.wait() end
            end
            flushPreparedScripts()

            scanCompleted = true
        end)

        if generation ~= ScriptMappingPipeline.generation then return end
        ScriptMappingPipeline.initialScanRunning = false
        if success and scanCompleted then
            ScriptMappingPipeline.initialScanFinished = true
            ScriptMappingPipeline.stateVersion += 1
            PublishCurrentMappingStatus()
            return
        end

        for _, item in ScriptsToQueue do
            local job = ScriptMappingPipeline.jobs[item.debugId]
            if ScriptMappingPipeline:CanDeferScanJob(job, generation) then
                local deferredOk, deferredError = pcall(
                    DeferScriptMappingUntilTransport,
                    item.script,
                    job.prepared,
                    generation,
                    item.debugId
                )
                if not deferredOk then
                    local retryOk, retryError = pcall(
                        RetryScriptMapping,
                        item.script,
                        job.prepared,
                        generation,
                        tostring(deferredError),
                        item.debugId
                    )
                    if not retryOk then
                        JobStatus:MarkFailed(
                            item.debugId,
                            "Scan recovery failed: " .. tostring(retryError),
                            false
                        )
                    end
                end
            end
        end
        task.delay(1, function()
            ResumeDeferredScriptMappings()
            StartScriptMapping(clientId)
        end)
    end)
end

local function ResetScriptMappingState(clientId)
    local previousDescendantConnection = ScriptMappingPipeline.descendantConnection
    local nextGeneration = ScriptMappingPipeline.generation + 1
    local session = UploadSession.new(
        GenerateSessionGuid(),
        DateTime.now().UnixTimestampMillis,
        nextGeneration
    )
    ScriptMappingPipeline:Reset(clientId, session)
    ResetDecompilerClient()

    if previousDescendantConnection then
        previousDescendantConnection:Disconnect()
        ScriptMappingPipeline.descendantConnection = nil
    end

    if ScriptMappingPipeline.workers then
        ScriptMappingPipeline.workers:SetMaxConcurrent(ScriptMappingPipeline.currentWorkers)
        ScriptMappingPipeline.workers:Reset()
    end

    ResetScriptSourceUploadQueue()
end

return {
    DecompileScriptSource = DecompileScriptSource,
    GetScriptByDebugId = GetScriptByDebugId,
    QueueMappedScriptSource = QueueMappedScriptSource,
    ResetScriptMappingState = ResetScriptMappingState,
    ResumeDeferredScriptMappings = ResumeDeferredScriptMappings,
    StartFailedScriptResync = StartFailedScriptResync,
    StartScriptMapping = StartScriptMapping,
}
end

        end
        function __MCP_CONNECTOR_MODULES.m12()
            local v = __MCP_CONNECTOR_MODULES.cache.m12
            if not v then
                v = { c = __modImpl() }
                __MCP_CONNECTOR_MODULES.cache.m12 = v
            end
            return v.c
        end
    end
    -- module: connector-src/utils/auto-rejoin.luau
    do
        local function __modImpl()
local AutoRejoin = {}

local function DefaultGetGenv()
    if type(getgenv) == "function" then
        local ok, env = pcall(getgenv)
        if ok and type(env) == "table" then
            return env
        end
    end
    return nil
end

local function ResolveQueueOnTeleport()
    if type(queue_on_teleport) == "function" then
        return queue_on_teleport
    end
    if type(queueonteleport) == "function" then
        return queueonteleport
    end
    if type(syn) == "table" and type(syn.queue_on_teleport) == "function" then
        return syn.queue_on_teleport
    end
    return nil
end

local function NormalizeBridgeHost(bridgeUrl)
    local raw = tostring(bridgeUrl or "localhost:16384")
    raw = string.gsub(raw, "^https?://", "")
    raw = string.gsub(raw, "^wss?://", "")
    raw = string.gsub(raw, "/+$", "")
    return raw
end

local function NormalizeBridgeHttpUrl(bridgeUrl)
    local raw = tostring(bridgeUrl or "localhost:16384")
    if string.match(raw, "^wss://") then
        return "https://" .. (string.gsub(string.gsub(raw, "^wss://", ""), "/+$", ""))
    end
    if string.match(raw, "^ws://") then
        return "http://" .. (string.gsub(string.gsub(raw, "^ws://", ""), "/+$", ""))
    end
    if string.match(raw, "^https?://") then
        return (string.gsub(raw, "/+$", ""))
    end
    return "http://" .. (string.gsub(raw, "/+$", ""))
end

function AutoRejoin.BuildQueueScript(bridgeUrl)
    local rawHost = NormalizeBridgeHost(bridgeUrl)
    local scriptUrl = NormalizeBridgeHttpUrl(bridgeUrl) .. "/script.luau"
    return string.format(
        "if not game:IsLoaded() then game.Loaded:Wait() end; getgenv().BridgeURL = %q; getgenv().bridgeurl = %q; loadstring(game:HttpGet(%q))()",
        rawHost,
        rawHost,
        scriptUrl
    )
end

function AutoRejoin.new(options)
    options = options or {}

    local TeleportService = options.TeleportService
    local GuiService = options.GuiService
    local CoreGui = options.CoreGui
    local Players = options.Players
    local GameRef = options.Game or game
    local TaskLib = options.TaskLibrary or task
    local ClockFn = options.Clock or os.clock
    local GetEnv = options.GetGenv or DefaultGetGenv
    local QueueFn = options.QueueOnTeleport or ResolveQueueOnTeleport()
    local BridgeURL = options.BridgeURL or "localhost:16384"
    local MaxRetries = math.max(1, math.floor(tonumber(options.MaxRetries) or 3))
    local DefaultKickDelay = tonumber(options.DefaultKickDelay) or 1.5
    local InitFailWindow = tonumber(options.InitFailWindow) or 8

    local env = GetEnv()
    local enabled = true
    if env and env.MCP_AutoRejoin == false then
        enabled = false
    end

    local state = {
        rejoining = false,
        attempts = 0,
        lastReason = nil,
        lastError = nil,
        queuedTeleport = false,
    }

    local connections = {}
    local destroyed = false

    local function trackConn(conn)
        if conn then
            table.insert(connections, conn)
        end
        return conn
    end

    local controller = {}

    function controller.getAutoRejoin()
        local currentEnv = GetEnv()
        if currentEnv and currentEnv.MCP_AutoRejoin ~= nil then
            enabled = (currentEnv.MCP_AutoRejoin ~= false)
        end
        return enabled
    end

    function controller.setAutoRejoin(value)
        enabled = (value == true)
        local currentEnv = GetEnv()
        if currentEnv then
            currentEnv.MCP_AutoRejoin = enabled
        end
        return enabled
    end

    function controller.getStatus()
        return {
            autoRejoin = controller.getAutoRejoin(),
            rejoining = state.rejoining,
            attempts = state.attempts,
            lastReason = state.lastReason,
            lastError = state.lastError,
            queuedTeleport = state.queuedTeleport,
        }
    end

    local function queueConnectorReload()
        if type(QueueFn) ~= "function" then
            return false
        end
        local currentEnv = GetEnv()
        local activeBridge = (currentEnv and (currentEnv.BridgeURL or currentEnv.bridgeurl)) or BridgeURL
        local code = AutoRejoin.BuildQueueScript(activeBridge)
        local ok = pcall(QueueFn, code)
        state.queuedTeleport = ok
        return ok
    end

    local function attemptTeleport(sameServer)
        if not TeleportService or not Players then
            return false, "TeleportService or Players unavailable"
        end
        local localPlayer = Players.LocalPlayer
        if not localPlayer then
            return false, "LocalPlayer unavailable"
        end

        local placeId = GameRef and GameRef.PlaceId
        local jobId = GameRef and GameRef.JobId
        if not placeId then
            return false, "PlaceId unavailable"
        end
        if sameServer and type(jobId) == "string" and jobId ~= "" then
            return pcall(function()
                TeleportService:TeleportToPlaceInstance(placeId, jobId, localPlayer)
            end)
        end
        return pcall(function()
            TeleportService:Teleport(placeId, localPlayer)
        end)
    end

    function controller.triggerRejoin(triggerOptions)
        if destroyed then
            return false, "AutoRejoin destroyed"
        end
        if state.rejoining then
            return false, "Rejoin already in progress"
        end

        triggerOptions = triggerOptions or {}
        local reason = tostring(triggerOptions.reason or "Disconnect/Kick detected")
        local sameServer = triggerOptions.sameServer == true
        local delaySeconds = tonumber(triggerOptions.delaySeconds)
        if delaySeconds == nil then
            delaySeconds = DefaultKickDelay
        end
        delaySeconds = math.max(0, delaySeconds)

        state.rejoining = true
        state.attempts = 0
        state.lastReason = reason
        state.lastError = nil

        queueConnectorReload()

        TaskLib.spawn(function()
            if delaySeconds > 0 then
                TaskLib.wait(delaySeconds)
            end
            if destroyed then
                state.rejoining = false
                return
            end

            local retryPending = false
            local initFailedConn = nil
            local function disconnectInitFailed()
                if initFailedConn then
                    pcall(function() initFailedConn:Disconnect() end)
                    initFailedConn = nil
                end
            end

            if TeleportService and TeleportService.TeleportInitFailed then
                initFailedConn = TeleportService.TeleportInitFailed:Connect(function(_player, teleportResult, errorMessage)
                    state.lastError = tostring(teleportResult) .. ": " .. tostring(errorMessage or "")
                    if state.attempts < MaxRetries and not destroyed then
                        retryPending = true
                    else
                        disconnectInitFailed()
                        state.rejoining = false
                    end
                end)
            end

            while not destroyed and state.rejoining and state.attempts < MaxRetries do
                state.attempts += 1
                retryPending = false
                local ok, err = attemptTeleport(sameServer)
                if not ok then
                    state.lastError = tostring(err)
                    if state.attempts < MaxRetries then
                        TaskLib.wait(1.5 * state.attempts)
                    else
                        break
                    end
                else
                    local waitDeadline = ClockFn() + InitFailWindow
                    while not destroyed and not retryPending and ClockFn() < waitDeadline do
                        TaskLib.wait(0.2)
                    end
                    if retryPending and state.attempts < MaxRetries then
                        TaskLib.wait(1.5 * state.attempts)
                    else
                        break
                    end
                end
            end

            disconnectInitFailed()
            state.rejoining = false
        end)

        return true
    end

    local function checkErrorPrompt(prompt)
        if not prompt or prompt.Name ~= "ErrorPrompt" then
            return
        end
        local function onVisibleChanged()
            if prompt.Visible and controller.getAutoRejoin() then
                controller.triggerRejoin({ reason = "RobloxPromptGui.ErrorPrompt" })
            end
        end
        if prompt.GetPropertyChangedSignal then
            trackConn(prompt:GetPropertyChangedSignal("Visible"):Connect(onVisibleChanged))
        end
        onVisibleChanged()
    end

    local function watchPromptOverlay(overlay)
        if not overlay or overlay.Name ~= "promptOverlay" then
            return
        end
        local existing = overlay:FindFirstChild("ErrorPrompt")
        if existing then
            checkErrorPrompt(existing)
        end
        trackConn(overlay.ChildAdded:Connect(function(child)
            checkErrorPrompt(child)
        end))
    end

    local function watchPromptGui(promptGui)
        if not promptGui or promptGui.Name ~= "RobloxPromptGui" then
            return
        end
        local existing = promptGui:FindFirstChild("promptOverlay")
        if existing then
            watchPromptOverlay(existing)
        end
        trackConn(promptGui.ChildAdded:Connect(function(child)
            watchPromptOverlay(child)
        end))
    end

    if GuiService and GuiService.ErrorMessageChanged then
        trackConn(GuiService.ErrorMessageChanged:Connect(function(newMsg)
            local msg = newMsg
            if (msg == nil or msg == "") and GuiService.GetErrorMessage then
                local ok, current = pcall(function() return GuiService:GetErrorMessage() end)
                if ok then msg = current end
            end
            if type(msg) == "string" and msg ~= "" and controller.getAutoRejoin() then
                controller.triggerRejoin({ reason = "GuiService.ErrorMessageChanged: " .. msg })
            end
        end))
    end

    if CoreGui then
        local promptGui = CoreGui:FindFirstChild("RobloxPromptGui")
        if promptGui then
            watchPromptGui(promptGui)
        end
        trackConn(CoreGui.ChildAdded:Connect(function(child)
            watchPromptGui(child)
        end))
    end

    function controller.destroy()
        destroyed = true
        for _, conn in ipairs(connections) do
            pcall(function() conn:Disconnect() end)
        end
        table.clear(connections)
    end

    return controller
end

return AutoRejoin

        end
        function __MCP_CONNECTOR_MODULES.m13()
            local v = __MCP_CONNECTOR_MODULES.cache.m13
            if not v then
                v = { c = __modImpl() }
                __MCP_CONNECTOR_MODULES.cache.m13 = v
            end
            return v.c
        end
    end
    -- module: connector-src/bridge/handlers/core.luau
    do
        local function __modImpl()
return function(context, Bridge)
local LogService = context.LogService
local AutoRejoin = context.AutoRejoin

    Bridge:BindToType("execute", function(data)
        task.defer(function()
            setthreadidentity(8)
            loadstring(data.source)()
        end)
    end)

    Bridge:BindToTypeRaw("get-console-output", function(data)
        local limit = math.max(1, math.min(tonumber(data.limit) or 20, 200))
        local logsOrder = data.logsOrder or "NewestFirst"
        local filter = data.filter
        local hasFilter = typeof(filter) == "string" and filter ~= ""
        local summaryOnly = data.summaryOnly == true

        local logs = LogService:GetLogHistory()
        local results = {}
        local matchedCount = 0
        local countsByLevel = {}

        local function matchesFilter(logEntry)
            if not hasFilter then return true end
            return string.find(logEntry.message, filter, 1, true) ~= nil
        end

        local MAX_LOG_MESSAGE_CHARS = 500
        local function formatLogMessage(message)
            local output = tostring(message or "")
            if #output > MAX_LOG_MESSAGE_CHARS then
                output = string.sub(output, 1, MAX_LOG_MESSAGE_CHARS)
                    .. "…(+" .. (#output - MAX_LOG_MESSAGE_CHARS) .. " chars omitted)"
            end
            return output
        end

        if logsOrder == "NewestFirst" then
            for i = #logs, 1, -1 do
                local logEntry = logs[i]
                if not matchesFilter(logEntry) then continue end
                
                matchedCount += 1
                local levelName = logEntry.messageType and logEntry.messageType.Name or "Unknown"
                countsByLevel[levelName] = (countsByLevel[levelName] or 0) + 1
                if #results < limit then
                    table.insert(results, logEntry)
                end
            end
        else
            for _, logEntry in logs do
                if not matchesFilter(logEntry) then continue end
                
                matchedCount += 1
                local levelName = logEntry.messageType and logEntry.messageType.Name or "Unknown"
                countsByLevel[levelName] = (countsByLevel[levelName] or 0) + 1
                if #results < limit then
                    table.insert(results, logEntry)
                end
            end
        end

        local outputLines = {}
        if summaryOnly then
            table.insert(outputLines, string.format("Matched %d logs.", matchedCount))
            for levelName, count in countsByLevel do
                table.insert(outputLines, string.format("%s: %d", levelName, count))
            end
            return table.concat(outputLines, "\n")
        end

        table.insert(outputLines, string.format("Displaying %d/%d logs:", #results, matchedCount))

        for _, logEntry in results do
            table.insert(outputLines, string.format(
                "[%s t=%s] %s",
                logEntry.messageType.Name, tostring(logEntry.timestamp),
                formatLogMessage(logEntry.message)
            ))
        end

        return table.concat(outputLines, "\n")
    end)

    Bridge:BindToType("get-data-by-code", function(data)
        setthreadidentity(8)
        local dataOutput = table.pack(loadstring(data.source)())

        return dataOutput
    end)

    Bridge:BindToType("rejoin-game", function(data)
        assert(AutoRejoin ~= nil, "AutoRejoin module is not available.")
        local action = type(data) == "table" and data.action or "rejoin"
        if action == "status" then
            return AutoRejoin.getStatus()
        elseif action == "enable" then
            AutoRejoin.setAutoRejoin(true)
            return AutoRejoin.getStatus()
        elseif action == "disable" then
            AutoRejoin.setAutoRejoin(false)
            return AutoRejoin.getStatus()
        elseif action == "rejoin" then
            local sameServer = type(data) == "table" and data.sameServer == true
            local delaySeconds = type(data) == "table" and tonumber(data.delaySeconds) or nil
            local started, reason = AutoRejoin.triggerRejoin({
                reason = "Manual MCP rejoin-game",
                sameServer = sameServer,
                delaySeconds = delaySeconds or 0.5,
            })
            assert(started, reason or "Failed to start rejoin.")
            return {
                status = "rejoining",
                sameServer = sameServer,
                autoRejoin = AutoRejoin.getAutoRejoin(),
            }
        end
        error("Unknown rejoin-game action: " .. tostring(action))
    end)
end

        end
        function __MCP_CONNECTOR_MODULES.m14()
            local v = __MCP_CONNECTOR_MODULES.cache.m14
            if not v then
                v = { c = __modImpl() }
                __MCP_CONNECTOR_MODULES.cache.m14 = v
            end
            return v.c
        end
    end
    -- module: connector-src/bridge/handlers/scripts.luau
    do
        local function __modImpl()
return function(context, Bridge)
local ScriptMappingPipeline = context.ScriptMappingPipeline
local GetScriptByDebugId = context.GetScriptByDebugId
local DecompileScriptSource = context.DecompileScriptSource
local QueueMappedScriptSource = context.QueueMappedScriptSource

    Bridge:BindToTypeRaw("get-script-content", function(data)
        local source
        local scriptInstance

        --// Handle GC'd script proxies: debugId is passed directly, skip loadstring \\--
        if data.debugId then
            scriptInstance = GetScriptByDebugId(data.debugId)
            assert(scriptInstance, "No live script instance found for ScriptProxy with DebugId: " .. tostring(data.debugId))
        else
            setthreadidentity(8)
            scriptInstance = loadstring(data.source)()

            assert(typeof(scriptInstance) == "Instance", "Script instance is not an instance.")
            assert(scriptInstance:IsA("LuaSourceContainer"), "Script instance is not a LuaSourceContainer (Script, LocalScript, or ModuleScript).")
            assert(not (
                scriptInstance.ClassName == "Script" and
                scriptInstance.RunContext ~= Enum.RunContext.Client
            ), "Script instance is a server-only Script.")
        end

        local scriptHash
        source, _, scriptHash = DecompileScriptSource(
            scriptInstance,
            nil,
            ScriptMappingPipeline.generation,
            ScriptMappingPipeline.clientId
        )
        assert(source, "Failed to decompile script.")

        local debugId = scriptInstance:GetDebugId()
        local mappingJob = ScriptMappingPipeline.jobs[debugId]
        if ScriptMappingPipeline.clientId and (not mappingJob or mappingJob.state ~= "mapped") then
            QueueMappedScriptSource(
                scriptInstance,
                source,
                scriptHash,
                ScriptMappingPipeline.generation,
                debugId
            )
        end

        --// Line range support with bounded default preview \\--
        local lines = {}
        local pos = 1
        local len = #source
        while pos <= len do
            local newlinePos = source:find("\n", pos, true)
            if newlinePos then
                table.insert(lines, source:sub(pos, newlinePos - 1))
                pos = newlinePos + 1
            else
                table.insert(lines, source:sub(pos))
                break
            end
        end

        local totalLines = #lines
        local maxLines = math.max(1, math.min(tonumber(data.maxLines) or 200, 2000))
        local startLine = data.startLine and math.max(1, math.min(data.startLine, totalLines)) or 1
        local requestedEndLine = data.endLine and math.max(startLine, math.min(data.endLine, totalLines)) or totalLines
        local endLine = math.min(requestedEndLine, startLine + maxLines - 1)

        local sliced = {}
        for i = startLine, endLine do
            table.insert(sliced, lines[i])
        end

        local footer = ""
        if endLine < requestedEndLine then
            footer = "\n-- Output truncated to " .. maxLines .. " lines. Rerun with startLine=" .. (endLine + 1) .. " or a tighter range to continue."
        end

        return "-- Lines " .. startLine .. "-" .. endLine .. " of " .. totalLines .. "\n" .. table.concat(sliced, "\n") .. footer
    end)
end

        end
        function __MCP_CONNECTOR_MODULES.m15()
            local v = __MCP_CONNECTOR_MODULES.cache.m15
            if not v then
                v = { c = __modImpl() }
                __MCP_CONNECTOR_MODULES.cache.m15 = v
            end
            return v.c
        end
    end
    -- module: connector-src/bridge/handlers/instances.luau
    do
        local function __modImpl()
return function(context, Bridge)
local MarketplaceService = context.MarketplaceService
local RobloxReplicatedStorage = context.RobloxReplicatedStorage

    Bridge:BindToType("search-instances", function(data)
        local rootInstance = loadstring("return " .. data.root)()
        local instances = rootInstance:QueryDescendants(data.selector)
        
        local limit = math.max(1, math.min(tonumber(data.limit) or 20, 100))
        local results = {}
        
        for i, instance in instances do
            if i > limit then break end

            local fullName = instance.Name
            pcall(function() fullName = instance:GetFullName() end)

            table.insert(results, {
                Name = instance.Name,
                ClassName = instance.ClassName,
                Path = fullName,
                DebugId = instance:GetDebugId()
            })
        end
        
        return {
            count = #instances,
            limited = #instances > limit,
            results = results
        }
    end)

    Bridge:BindToType("get-game-info", function(data)
        local productInfo = MarketplaceService:GetProductInfo(game.PlaceId)

        local info = {
            PlaceId = game.PlaceId,
            GameId = game.GameId,
            PlaceVersion = game.PlaceVersion,
            PlaceName = productInfo.Name,
            Creator = productInfo.Creator.Name,
            CreatorType = tostring(productInfo.Creator.CreatorType),
            CreatorId = productInfo.Creator.CreatorTargetId,
            JobId = game.JobId,
            ServerType = RobloxReplicatedStorage.GetServerType:InvokeServer()
        }

        -- The marketplace description can be multi-kB of marketing text that is
        -- pure noise for debugging, so omit it unless explicitly requested.
        if data.includeDescription == true then
            info.PlaceDescription = productInfo.Description
        end

        return info
    end)

    Bridge:BindToType("get-descendants-tree", function(data)
        local rootInstance = loadstring("return " .. data.root)()
        assert(typeof(rootInstance) == "Instance", "Root path did not resolve to a valid Instance.")

        local maxDepth = math.max(0, math.min(tonumber(data.maxDepth) or 2, 5))
        local maxChildren = math.max(1, math.min(tonumber(data.maxChildren) or 20, 30))
        local classFilter = data.classFilter or ""
        local hasFilter = classFilter ~= ""
        local summaryOnly = data.summaryOnly == true
        local MAX_TREE_NODES = 300
        local nodeBudget = MAX_TREE_NODES
        local budgetHit = false

        if summaryOnly then
            local classCounts = {}
            local visited = 0
            local matched = 0

            local function walk(instance, depth)
                if depth > maxDepth then
                    return
                end

                for _, child in instance:GetChildren() do
                    visited += 1
                    if not hasFilter or child:IsA(classFilter) then
                        matched += 1
                        classCounts[child.ClassName] = (classCounts[child.ClassName] or 0) + 1
                    end
                    if depth < maxDepth then
                        walk(child, depth + 1)
                    end
                end
            end

            walk(rootInstance, 1)

            return {
                Root = {
                    Name = rootInstance.Name,
                    ClassName = rootInstance.ClassName,
                    ChildCount = #rootInstance:GetChildren(),
                },
                MaxDepth = maxDepth,
                ClassFilter = if hasFilter then classFilter else nil,
                VisitedDescendants = visited,
                MatchedDescendants = matched,
                ClassCounts = classCounts,
            }
        end

        local function buildTree(instance, depth)
            if depth > maxDepth then
                return nil
            end

            local children = instance:GetChildren()
            local childNodes = {}
            local shown = 0
            local total = #children

            for _, child in children do
                if shown >= maxChildren then break end
                if nodeBudget <= 0 then
                    budgetHit = true
                    break
                end

                if hasFilter and not child:IsA(classFilter) then
                    -- Even if this child doesn't match, check if any descendant might
                    -- Only skip if we're at max depth anyway
                    if depth < maxDepth then
                        local subtree = buildTree(child, depth + 1)
                        if subtree and subtree.Children and #subtree.Children > 0 then
                            table.insert(childNodes, subtree)
                            shown += 1
                        end
                    end
                    continue
                end

                nodeBudget -= 1

                local node = {
                    Name = child.Name,
                    ClassName = child.ClassName,
                    ChildCount = #child:GetChildren()
                }

                if depth < maxDepth and node.ChildCount > 0 then
                    local subtree = buildTree(child, depth + 1)
                    if subtree then
                        node.Children = subtree.Children
                    end
                end

                table.insert(childNodes, node)
                shown += 1
            end

            return {
                Name = instance.Name,
                ClassName = instance.ClassName,
                ChildCount = total,
                TruncatedAt = if shown < total then shown else nil,
                Children = childNodes
            }
        end

        local tree = buildTree(rootInstance, 0)
        if budgetHit and typeof(tree) == "table" then
            tree.Note = "Output capped at " .. MAX_TREE_NODES .. " nodes. Narrow with classFilter, lower maxDepth, or summaryOnly=true."
        end
        return tree
    end)
end

        end
        function __MCP_CONNECTOR_MODULES.m16()
            local v = __MCP_CONNECTOR_MODULES.cache.m16
            if not v then
                v = { c = __modImpl() }
                __MCP_CONNECTOR_MODULES.cache.m16 = v
            end
            return v.c
        end
    end
    -- module: connector-src/bridge/handlers/remote-spy/logs.luau
    do
        local function __modImpl()
return function(_context, Bridge)
    Bridge:BindToType("ensure-remote-spy", function(data)
        if getgenv().Cobalt then
            return {
                status = "already_loaded",
                message = "Cobalt remote spy is already running."
            }
        end

        -- Load Cobalt
        local success, err = pcall(function()
            loadstring(game:HttpGet("https://gitlab.com/upio/cobalt/-/releases/permalink/latest/downloads/Cobalt.luau"))()
        end)

        if not success then
            error("Failed to load Cobalt: " .. tostring(err))
        end

        -- Wait for Cobalt to initialize
        local waitStart = os.clock()
        while not getgenv().Cobalt and os.clock() - waitStart < 10 do
            task.wait(0.1)
        end

        assert(getgenv().Cobalt, "Cobalt loaded but failed to initialize within 10 seconds.")
        
        return {
            status = "loaded",
            message = "Cobalt remote spy loaded successfully."
        }
    end)

    Bridge:BindToType("get-remote-spy-logs", function(data)
        local Cobalt = getgenv().Cobalt
        assert(Cobalt and Cobalt.shared and Cobalt.shared.Logs, "Cobalt remote spy is not loaded. Call ensure-remote-spy first.")

        local direction = data.direction or "Both"
        local nameFilter = data.remoteNameFilter or ""
        local limit = math.max(1, math.min(tonumber(data.limit) or 10, 100))
        local maxCallsPerRemote = math.max(0, math.min(tonumber(data.maxCallsPerRemote) or 2, 20))
        local summaryOnly = data.summaryOnly == true
        local hasNameFilter = nameFilter ~= ""

        local function ProcessLogs(logTable, directionLabel)
            local results = {}

            for _, log in logTable do
                local instance = log.Instance
                if typeof(instance) ~= "Instance" then continue end
                if #results >= limit then break end

                local remoteName = ""
                local remoteClass = ""
                pcall(function()
                    remoteName = instance.Name
                    remoteClass = instance.ClassName
                end)

                -- Apply name filter
                if hasNameFilter and not string.find(string.lower(remoteName), string.lower(nameFilter), 1, true) then
                    continue
                end

                -- Get recent calls (raw — LuaEncode handles serialization)
                local recentCalls = {}
                local totalCalls = #log.Calls
                local startIdx = math.max(1, totalCalls - maxCallsPerRemote + 1)

                if not summaryOnly then
                    for i = startIdx, totalCalls do
                        local call = log.Calls[i]
                        if not call then continue end

                        table.insert(recentCalls, {
                            Index = i,
                            Arguments = call.Arguments,
                            Origin = call.Origin,
                            IsExecutor = call.IsExecutor or false,
                            IsActor = call.IsActor or false,
                            Line = call.Line,
                        })
                    end
                end

                table.insert(results, {
                    RemoteName = remoteName,
                    RemoteClass = remoteClass,
                    Direction = directionLabel,
                    Method = log.Method
                        or (((Cobalt.shared.FunctionForClasses or {})[directionLabel]) or {})[remoteClass],
                    TotalCalls = totalCalls,
                    Ignored = log.Ignored,
                    Blocked = log.Blocked,
                    RecentCalls = if summaryOnly then nil else recentCalls,
                })
            end

            return results
        end

        local allResults = {}

        if direction == "Outgoing" or direction == "Both" then
            local outgoing = ProcessLogs(Cobalt.shared.Logs.Outgoing, "Outgoing")
            for _, r in outgoing do
                table.insert(allResults, r)
            end
        end

        if direction == "Incoming" or direction == "Both" then
            local incoming = ProcessLogs(Cobalt.shared.Logs.Incoming, "Incoming")
            for _, r in incoming do
                table.insert(allResults, r)
            end
        end

        -- Sort by total calls descending (most active remotes first)
        table.sort(allResults, function(a, b)
            return a.TotalCalls > b.TotalCalls
        end)

        -- Trim to limit
        if #allResults > limit then
            local trimmed = {}
            for i = 1, limit do
                trimmed[i] = allResults[i]
            end
            allResults = trimmed
        end

        return {
            count = #allResults,
            results = allResults
        }
    end)
end

        end
        function __MCP_CONNECTOR_MODULES.m17()
            local v = __MCP_CONNECTOR_MODULES.cache.m17
            if not v then
                v = { c = __modImpl() }
                __MCP_CONNECTOR_MODULES.cache.m17 = v
            end
            return v.c
        end
    end
    -- module: connector-src/bridge/handlers/remote-spy/control.luau
    do
        local function __modImpl()
return function(_context, Bridge)
    Bridge:BindToType("clear-remote-spy-logs", function(data)
        local Cobalt = getgenv().Cobalt
        assert(Cobalt and Cobalt.shared and Cobalt.shared.ClearLogs, "Cobalt remote spy is not loaded. Call ensure-remote-spy first.")

        Cobalt.shared.ClearLogs()

        return {
            status = "cleared",
            message = "All remote spy logs have been cleared."
        }
    end)

    Bridge:BindToType("block-remote", function(data)
        local Cobalt = getgenv().Cobalt
        assert(Cobalt and Cobalt.shared and Cobalt.shared.Logs, "Cobalt remote spy is not loaded. Call ensure-remote-spy first.")

        local remoteName = data.remoteName
        local direction = data.direction
        local shouldBlock = data.shouldBlock

        local logTable = Cobalt.shared.Logs[direction]
        assert(logTable, "Invalid direction: " .. tostring(direction))

        for _, log in logTable do
            local instance = log.Instance
            if typeof(instance) ~= "Instance" then continue end

            local name = ""
            pcall(function() name = instance.Name end)

            if name == remoteName then
                if shouldBlock and not log.Blocked then
                    log:Block()
                elseif not shouldBlock and log.Blocked then
                    log:Block() -- toggles
                end

                return {
                    status = "success",
                    message = (shouldBlock and "Blocked" or "Unblocked") .. " remote: " .. remoteName,
                    blocked = log.Blocked
                }
            end
        end

        error("Remote not found: " .. remoteName .. " in " .. direction .. " logs. Make sure the remote has been logged at least once.")
    end)

    Bridge:BindToType("ignore-remote", function(data)
        local Cobalt = getgenv().Cobalt
        assert(Cobalt and Cobalt.shared and Cobalt.shared.Logs, "Cobalt remote spy is not loaded. Call ensure-remote-spy first.")

        local remoteName = data.remoteName
        local direction = data.direction
        local shouldIgnore = data.shouldIgnore

        local logTable = Cobalt.shared.Logs[direction]
        assert(logTable, "Invalid direction: " .. tostring(direction))

        for _, log in logTable do
            local instance = log.Instance
            if typeof(instance) ~= "Instance" then continue end

            local name = ""
            pcall(function() name = instance.Name end)

            if name == remoteName then
                if shouldIgnore and not log.Ignored then
                    log:Ignore()
                elseif not shouldIgnore and log.Ignored then
                    log:Ignore() -- toggles
                end

                return {
                    status = "success",
                    message = (shouldIgnore and "Ignoring" or "Unignored") .. " remote: " .. remoteName,
                    ignored = log.Ignored
                }
            end
        end

        error("Remote not found: " .. remoteName .. " in " .. direction .. " logs. Make sure the remote has been logged at least once.")
    end)

    -- Keep Cobalt's implementation details behind one public MCP operation.
    -- The legacy callbacks above remain internal so this dispatcher can reuse
    -- their validated filtering and state-change behavior.
    Bridge:BindToType("remote-spy", function(data)
        Bridge.Callbacks["ensure-remote-spy"]({})

        local operation = data.operation
        if operation == "status" then
            local Cobalt = getgenv().Cobalt
            local function CountLogs(logTable)
                local count = 0
                if typeof(logTable) ~= "table" then return count end
                for _ in logTable do
                    count += 1
                end
                return count
            end

            return {
                status = "loaded",
                outgoingRemotes = CountLogs(Cobalt.shared and Cobalt.shared.Logs and Cobalt.shared.Logs.Outgoing),
                incomingRemotes = CountLogs(Cobalt.shared and Cobalt.shared.Logs and Cobalt.shared.Logs.Incoming),
            }
        elseif operation == "list" then
            return Bridge.Callbacks["get-remote-spy-logs"]({
                direction = data.direction,
                remoteNameFilter = data.nameFilter,
                limit = data.limit,
                maxCallsPerRemote = data.maxCallsPerRemote,
                summaryOnly = data.summaryOnly,
            })
        elseif operation == "clear" then
            return Bridge.Callbacks["clear-remote-spy-logs"]({})
        elseif operation == "block" or operation == "unblock" then
            return Bridge.Callbacks["block-remote"]({
                remoteName = data.remoteName,
                direction = data.direction,
                shouldBlock = operation == "block",
            })
        elseif operation == "ignore" or operation == "unignore" then
            return Bridge.Callbacks["ignore-remote"]({
                remoteName = data.remoteName,
                direction = data.direction,
                shouldIgnore = operation == "ignore",
            })
        end

        error("Invalid remote-spy operation: " .. tostring(operation))
    end)
end

        end
        function __MCP_CONNECTOR_MODULES.m18()
            local v = __MCP_CONNECTOR_MODULES.cache.m18
            if not v then
                v = { c = __modImpl() }
                __MCP_CONNECTOR_MODULES.cache.m18 = v
            end
            return v.c
        end
    end
    -- module: connector-src/bridge/handlers/input.luau
    do
        local function __modImpl()
return function(context, Bridge)
local VirtualInputManager = context.VirtualInputManager

    Bridge:BindToType("type-text-box", function(data)
        local path = data.path
        local text = data.string or data.text
        local enter = data.enter
        local useKeyPress = data.useKeyPress

        local textBox
        if typeof(path) == "string" then
            textBox = loadstring("return " .. path)()
        else
            textBox = path
        end
        
        assert(typeof(textBox) == "Instance", "Path did not resolve to a valid Instance.")
        assert(textBox:IsA("TextBox"), "Resolved Instance is not a TextBox.")

        textBox:CaptureFocus()
        task.wait(0.05)
        
        if useKeyPress then
            local success = pcall(function()
                for i = 1, #text do
                    VirtualInputManager:SendTextInput(text:sub(i, i), nil, game)
                    task.wait(0.01)
                end
            end)
            
            if not success and type(keypress) == "function" then
                for i = 1, #text do
                    local char = text:sub(i, i):upper()
                    local byte = char:byte()
                    if byte then
                        keypress(byte)
                        task.wait(0.01)
                        if type(keyrelease) == "function" then
                            keyrelease(byte)
                        end
                    end
                end
            end
        else
            textBox.Text = text
        end

        if enter then
            if useKeyPress then
                if type(keypress) == "function" then
                    keypress(0x0D)
                    task.wait(0.01)
                    if type(keyrelease) == "function" then
                        keyrelease(0x0D)
                    end
                else
                    pcall(function()
                        VirtualInputManager:SendKeyEvent(true, Enum.KeyCode.Return, false, game)
                        task.wait(0.01)
                        VirtualInputManager:SendKeyEvent(false, Enum.KeyCode.Return, false, game)
                    end)
                end
            end
            textBox:ReleaseFocus(true)
        else
            textBox:ReleaseFocus(false)
        end

        return {
            status = "success",
            message = "Successfully typed into TextBox."
        }
    end)

    Bridge:BindToType("click-button", function(data)
        local path = data.path
        local action = data.Action or data.action

        local button
        if typeof(path) == "string" then
            button = loadstring("return " .. path)()
        else
            button = path
        end

        assert(typeof(button) == "Instance", "Path did not resolve to a valid Instance.")
        assert(button:IsA("GuiButton"), "Resolved Instance is not a GuiButton (e.g., TextButton or ImageButton).")
        assert(typeof(firesignal) == "function", "Your executor does not support 'firesignal', which is required for this command.")

        local Signals = {"Activated", "MouseButton1Down", "MouseButton2Down", "MouseButton1Click", "MouseButton2Click"}
        
        if action then
            assert(table.find(Signals, action), "Invalid action provided. Valid actions are: " .. table.concat(Signals, ", "))
            firesignal(button[action])
        else
            for _, signalName in pairs(Signals) do
                pcall(function() firesignal(button[signalName]) end)
            end
        end

        return {
            status = "success",
            message = "Successfully fired click signals on Button."
        }
    end)
end

        end
        function __MCP_CONNECTOR_MODULES.m19()
            local v = __MCP_CONNECTOR_MODULES.cache.m19
            if not v then
                v = { c = __modImpl() }
                __MCP_CONNECTOR_MODULES.cache.m19 = v
            end
            return v.c
        end
    end
    -- module: connector-src/bridge/runtime.luau
    do
        local function __modImpl()
return function(context)
local CreateBridge = context.CreateBridge
local WaitForBridgeClientId = context.WaitForBridgeClientId
local ScriptMappingPipeline = context.ScriptMappingPipeline
local StartUploadQueue = context.StartUploadQueue
local PublishScriptMappingStatus = context.PublishScriptMappingStatus
local ResetScriptMappingState = context.ResetScriptMappingState
local StartScriptMapping = context.StartScriptMapping
local StartFailedScriptResync = context.StartFailedScriptResync
local ResumeDeferredScriptMappings = context.ResumeDeferredScriptMappings
local RecordBridgeEnded = context.RecordBridgeEnded
local registrars = {
    __MCP_CONNECTOR_MODULES.m14(),
    __MCP_CONNECTOR_MODULES.m15(),
    __MCP_CONNECTOR_MODULES.m16(),
    __MCP_CONNECTOR_MODULES.m17(),
    __MCP_CONNECTOR_MODULES.m18(),
    __MCP_CONNECTOR_MODULES.m19(),
}
local reconnectDelay = 1

--// Main Loop \\--
while true do
    local success, Bridge = pcall(CreateBridge)

    if not success then
        task.wait(reconnectDelay)
        reconnectDelay = math.min(reconnectDelay * 2, 10)
        continue
    end
    reconnectDelay = 1

    for _, registerHandlers in registrars do
        registerHandlers(context, Bridge)
    end

    local clientId = WaitForBridgeClientId(Bridge)
    if clientId then
        ScriptMappingPipeline.bridge = Bridge
        StartUploadQueue()

        if ScriptMappingPipeline.clientId ~= clientId then
            ResetScriptMappingState(clientId)
        end

        if not getgenv().DisableInitialScriptDecompMapping then
            StartScriptMapping(clientId)
            StartFailedScriptResync()
            ResumeDeferredScriptMappings()
            PublishScriptMappingStatus()
        else
            ScriptMappingPipeline.clientId = clientId
            ScriptMappingPipeline.disabled = true
            ScriptMappingPipeline.stateVersion += 1
            PublishScriptMappingStatus()
        end
    end

    Bridge:WaitForDisconnect()
    RecordBridgeEnded(Bridge)

    if ScriptMappingPipeline.bridge == Bridge then
        ScriptMappingPipeline.bridge = nil
    end
    task.wait(1)
end
end

        end
        function __MCP_CONNECTOR_MODULES.m20()
            local v = __MCP_CONNECTOR_MODULES.cache.m20
            if not v then
                v = { c = __modImpl() }
                __MCP_CONNECTOR_MODULES.cache.m20 = v
            end
            return v.c
        end
    end
end

-- Source entrypoint for connector.luau. Build the standalone artifact with
-- `npm run build:connector`; edit connector-src modules, not the generated file.
--// Variables \\--
if getgenv().MCP_Loaded == true then
    return
end

getgenv().MCP_Loaded = true

local BridgeURL = getgenv().BridgeURL or getgenv().bridgeurl or ... or "localhost:16384"
getgenv().BridgeURL = BridgeURL
getgenv().bridgeurl = BridgeURL

--// Wait for game to load \\--
if not game:IsLoaded() then
    game.Loaded:Wait()
end

--// Services \\--
local cloneref = cloneref or function(x) return x end

local RobloxReplicatedStorage: RobloxReplicatedStorage = cloneref(game:GetService("RobloxReplicatedStorage"))
local VirtualInputManager: VirtualInputManager = cloneref(Instance.new("VirtualInputManager"))
local MarketplaceService: MarketplaceService = cloneref(game:GetService("MarketplaceService"))
local CoreGui: CoreGui = cloneref(game:GetService("CoreGui"))
local CorePackages: CorePackages = cloneref(game:GetService("CorePackages"))
local ScriptContext: ScriptContext = cloneref(game:GetService("ScriptContext"))
local HttpService: HttpService = cloneref(game:GetService("HttpService"))
local LogService: LogService = cloneref(game:GetService("LogService"))
local Players: Players = cloneref(game:GetService("Players"))
local TeleportService: TeleportService = cloneref(game:GetService("TeleportService"))
local GuiService: GuiService = cloneref(game:GetService("GuiService"))

--// Libraries \\--

local base64_encode
do
    -- Lua 5.1+ base64 v3.0 (c) 2009 by Alex Kloss <alexthkloss@web.de>
    -- licensed under the terms of the LGPL2
    
    -- character table string
    local b='ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
    
    -- encoding
    base64_encode = base64encode or function(data)
        return ((data:gsub('.', function(x) 
            local r,b='',x:byte()
            for i=8,1,-1 do r=r..(b%2^i-b%2^(i-1)>0 and '1' or '0') end
            return r;
        end)..'0000'):gsub('%d%d%d?%d?%d?%d?', function(x)
            if (#x < 6) then return '' end
            local c=0
            for i=1,6 do c=c+(x:sub(i,i)=='1' and 2^(6-i) or 0) end
            return b:sub(c+1,c+1)
        end)..({ '', '==', '=' })[#data%3+1])
    end
end

--// Functions \\--
local getscriptbytecode = getscriptbytecode or function(_) error("Unable to get script bytecode.") end
local GetScriptHash = type(getscripthash) == "function" and getscripthash or nil
local BuiltInDecompile = type(decompile) == "function" and decompile or nil

local LuaEncode = loadstring(game:HttpGet("https://raw.githubusercontent.com/chadhyatt/LuaEncode/refs/heads/master/src/LuaEncode.lua"))()

--// Bounded serialization: cap depth / entries / string length and render
--// Instances as their path so structured tool responses can't flood the
--// model context with raw dumps before the server-side char limit applies. \\--
local SANITIZE_MAX_DEPTH = 8
local SANITIZE_MAX_ENTRIES = 60
local SANITIZE_MAX_STRING = 500

local function SanitizeForOutput(value, depth, seen)
    depth = depth or 0
    local valueType = typeof(value)

    if valueType == "Instance" then
        local ok, full = pcall(function() return value:GetFullName() end)
        return ok and full or tostring(value)
    elseif valueType == "string" then
        if #value > SANITIZE_MAX_STRING then
            return string.sub(value, 1, SANITIZE_MAX_STRING)
                .. "…(+" .. (#value - SANITIZE_MAX_STRING) .. " chars omitted)"
        end
        return value
    elseif valueType == "number" or valueType == "boolean" or valueType == "nil" then
        return value
    elseif valueType ~= "table" then
        -- functions, userdata, threads, Vector3, CFrame, etc.
        return tostring(value)
    end

    if depth >= SANITIZE_MAX_DEPTH then
        return "<table: max depth reached>"
    end

    seen = seen or {}
    if seen[value] then
        return "<cyclic table>"
    end
    seen[value] = true

    local result = {}
    local count = 0
    local omitted = 0
    for k, v in pairs(value) do
        if count >= SANITIZE_MAX_ENTRIES then
            omitted += 1
            continue
        end
        count += 1
        local key = k
        if typeof(k) ~= "string" and typeof(k) ~= "number" then
            key = tostring(k)
        end
        result[key] = SanitizeForOutput(v, depth + 1, seen)
    end
    if omitted > 0 then
        result["__omitted"] = omitted .. " more entries omitted"
    end

    seen[value] = nil
    return result
end

--// Strip the decompiler banner line (e.g. "-- Decompiled with lua.expert")
--// so it doesn't repeat as noise across every script read/grep/search. \\--
local function StripDecompilerBanner(source)
    if typeof(source) ~= "string" then return source end
    return (string.gsub(source, "^%s*%-%-[^\n]*[Dd]ecompiled[^\n]*\n", "", 1))
end

local getnilinstances = getnilinstances or function() return {} end

--// Compatibility Check \\--
local WebSocketAvailable = (
    typeof(WebSocket) ~= "nil" and
    typeof(WebSocket.connect) == "function"
) and (getgenv().DisableWebSocket ~= true)

--// Registration Info \\--
local function GenerateSessionGuid()
    local success, guid = pcall(function()
        return HttpService:GenerateGUID(false)
    end)
    if success and type(guid) == "string" and guid ~= "" then
        return guid
    end
    return tostring(os.clock()) .. "-" .. tostring(math.random(1, 1000000000))
end

local function GetClientIdentityKey()
    local player = Players.LocalPlayer
    return table.concat({
        tostring(game.PlaceId or 0),
        tostring(game.JobId or ""),
        tostring(player and player.UserId or 0),
    }, ":")
end

local function GetStableClientSessionId()
    local identityKey = GetClientIdentityKey()
    if type(getgenv().MCP_ClientSessionId) ~= "string" or getgenv().MCP_ClientIdentityKey ~= identityKey then
        getgenv().MCP_ClientSessionId = GenerateSessionGuid()
        getgenv().MCP_ClientIdentityKey = identityKey
    end
    return getgenv().MCP_ClientSessionId
end

local function GetRegistrationInfo()
    local player = Players.LocalPlayer
    local placeName = "Unknown"
    pcall(function()
        local productInfo = MarketplaceService:GetProductInfo(game.PlaceId)
        placeName = productInfo.Name
    end)
    return {
        type = "register",
        username = player and player.Name or "Unknown",
        userId = player and player.UserId or 0,
        placeId = game.PlaceId,
        jobId = game.JobId,
        placeName = placeName,
        sessionId = GetStableClientSessionId(),
    }
end

--// Bridge client \\--
local BridgeClient = __MCP_CONNECTOR_MODULES.m1()({
    HttpService = HttpService,
    BridgeURL = BridgeURL,
    WebSocketAvailable = WebSocketAvailable,
    GetRegistrationInfo = GetRegistrationInfo,
    SanitizeForOutput = SanitizeForOutput,
    LuaEncode = LuaEncode,
})
local CreateBridge = BridgeClient.CreateBridge

--// Script source mapping modules \\--
local WorkerPool = __MCP_CONNECTOR_MODULES.m2()
local ScriptMappingState = __MCP_CONNECTOR_MODULES.m3()
local UploadSession = __MCP_CONNECTOR_MODULES.m4()
local DecompilerAttemptState = __MCP_CONNECTOR_MODULES.m5()
local PreparedScript = __MCP_CONNECTOR_MODULES.m6()
local ScriptMappingPipeline = ScriptMappingState.new()
local ScriptMappingWorkerCount = math.max(
    1,
    math.min(math.floor(tonumber(getgenv().MCP_ScriptMappingWorkers) or 24), 64)
)
local MappingConcurrency = __MCP_CONNECTOR_MODULES.m7().new(
    ScriptMappingPipeline,
    ScriptMappingWorkerCount
)
local FailedScriptResyncInterval = math.max(
    5,
    math.min(tonumber(getgenv().MCP_FailedScriptResyncInterval) or 30, 600)
)
local FailedScriptResync = __MCP_CONNECTOR_MODULES.m8().new(ScriptMappingPipeline, {
    IntervalSeconds = FailedScriptResyncInterval,
    MaxDelaySeconds = math.max(FailedScriptResyncInterval, 300),
    BatchSize = math.max(
        1,
        math.min(math.floor(tonumber(getgenv().MCP_FailedScriptResyncBatchSize) or 8), 32)
    ),
})
local MappingJobStatus = __MCP_CONNECTOR_MODULES.m9().new(
    ScriptMappingPipeline,
    FailedScriptResync
)
local UploadClient = __MCP_CONNECTOR_MODULES.m10()({
    ScriptMappingPipeline = ScriptMappingPipeline,
    HttpService = HttpService,
    BridgeURL = BridgeURL,
    JobStatus = MappingJobStatus,
})
local DecompilerClient = __MCP_CONNECTOR_MODULES.m11()({
    ScriptMappingPipeline = ScriptMappingPipeline,
    HttpService = HttpService,
    BridgeURL = BridgeURL,
    StripDecompilerBanner = StripDecompilerBanner,
    base64_encode = base64_encode,
    BuiltInDecompile = BuiltInDecompile,
    GetScriptHash = GetScriptHash,
    DecompilerAttemptState = DecompilerAttemptState,
    PreparedScript = PreparedScript,
    Concurrency = MappingConcurrency,
})
local MappingLifecycle = __MCP_CONNECTOR_MODULES.m12()({
    ScriptMappingPipeline = ScriptMappingPipeline,
    WorkerPool = WorkerPool,
    UploadSession = UploadSession,
    GenerateSessionGuid = GenerateSessionGuid,
    CoreGui = CoreGui,
    CorePackages = CorePackages,
    ScriptContext = ScriptContext,
    getnilinstances = getnilinstances,
    WorkerCount = ScriptMappingWorkerCount,
    Concurrency = MappingConcurrency,
    JobStatus = MappingJobStatus,
    FailedResync = FailedScriptResync,
    UploadClient = UploadClient,
    DecompilerClient = DecompilerClient,
})
local StartUploadQueue = UploadClient.StartUploadQueue
local function PublishScriptMappingStatus()
    MappingJobStatus:Publish()
end
local StartScriptMapping = MappingLifecycle.StartScriptMapping
local StartFailedScriptResync = MappingLifecycle.StartFailedScriptResync
local ResetScriptMappingState = MappingLifecycle.ResetScriptMappingState
local ResumeDeferredScriptMappings = MappingLifecycle.ResumeDeferredScriptMappings
local GetScriptByDebugId = MappingLifecycle.GetScriptByDebugId
local QueueMappedScriptSource = MappingLifecycle.QueueMappedScriptSource
local DecompileScriptSource = MappingLifecycle.DecompileScriptSource

local function WaitForBridgeClientId(Bridge)
    local deadline = os.clock() + 5
    repeat
        if Bridge.ClientId then
            return Bridge.ClientId
        end
        if not Bridge.Connected then
            return nil
        end
        task.wait(0.05)
    until os.clock() > deadline

    return nil
end

local AutoRejoin = __MCP_CONNECTOR_MODULES.m13().new({
    TeleportService = TeleportService,
    GuiService = GuiService,
    CoreGui = CoreGui,
    Players = Players,
    BridgeURL = BridgeURL,
    TaskLibrary = task,
})

__MCP_CONNECTOR_MODULES.m20()({
    CreateBridge = CreateBridge,
    RecordBridgeEnded = BridgeClient.RecordBridgeEnded,
    WaitForBridgeClientId = WaitForBridgeClientId,
    ScriptMappingPipeline = ScriptMappingPipeline,
    StartUploadQueue = StartUploadQueue,
    PublishScriptMappingStatus = PublishScriptMappingStatus,
    ResetScriptMappingState = ResetScriptMappingState,
    StartScriptMapping = StartScriptMapping,
    StartFailedScriptResync = StartFailedScriptResync,
    ResumeDeferredScriptMappings = ResumeDeferredScriptMappings,
    GetScriptByDebugId = GetScriptByDebugId,
    DecompileScriptSource = DecompileScriptSource,
    QueueMappedScriptSource = QueueMappedScriptSource,
    LogService = LogService,
    MarketplaceService = MarketplaceService,
    RobloxReplicatedStorage = RobloxReplicatedStorage,
    VirtualInputManager = VirtualInputManager,
    AutoRejoin = AutoRejoin,
    LuaEncode = LuaEncode,
})
