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
