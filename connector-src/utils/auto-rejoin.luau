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
