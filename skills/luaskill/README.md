# BAC Anti-Cheat (Error Code 267) — General Playbook Né Kick (Mọi Game Roblox)

> **ĐIỀU KIỆN SỬ DỤNG (BẮT BUỘC):** **CHỈ áp dụng tài liệu này khi gặp hệ thống BAC** (bị kick `CODE BAC-XXXX | Error Code: 267`, hoặc đã xác nhận game dùng network wrapper bọc Luraph/trap remote hay hidden client integrity script quét `FindService` / metatable).
> **Còn lại (game không có BAC): KHÔNG áp dụng.** Cứ dùng workflow bình thường (`Packages.Net`, `remote-spy`/Cobalt, `VirtualUser`, hook chuẩn) trong các Module A–K để tránh tự trói tay và mất thời gian không cần thiết.

---

## 1. Triệu chứng & nguyên tắc chung của BAC

Khi vi phạm một rule của BAC, server thường kick với thông báo dạng:

```text
You have been kicked by this experience or its moderators. Moderation message:
You have been removed for cheating, please remove any cheats to play | CODE BAC-XXXX
(Error Code: 267)
```

**2 đặc tính cốt lõi cần nắm trước khi debug:**
1. **Kick có độ trễ (delayed kick):** Server không kick ngay tại dòng lệnh vi phạm. Trap gọi network wrapper thường kick sau **~10–20 giây**; các vòng quét integrity phía client (service scan, metatable/env check) thường kick sau **~45–60 giây**.
2. **Test ngắn dễ gây false-pass:** Chạy thử 15–30 giây chưa bị kick không có nghĩa là đã sạch. Mọi bản sửa cho game có BAC bắt buộc phải **soak-test liên tục ít nhất 65–90 giây** trên cùng `clientId` + `jobId`.

---

## 2. Bản đồ các vector kích hoạt `BAC-*` phổ biến

| # | Vector kích hoạt | Cơ chế phát hiện phía BAC | Độ trễ kick | Cách né chuẩn |
|---|---|---|---|---|
| 1 | Gọi trực tiếp wrapper mạng bị bọc bẫy (`Net:RemoteEvent(...)`, `Net:RemoteFunction(...)`, `sleitnick_net` bọc Luraph hoặc loader remote tương tự) | Wrapper kiểm tra ngữ cảnh/callstack thread gọi tới: vẫn trả về `RemoteEvent`/`RemoteFunction` thật nhưng âm thầm bắn trap remote theo phiên (vd `RE/<hash>`, payload cờ `"F-*"`) về server. | ~10–20s | **Không gọi wrapper mạng của game.** Lấy trực tiếp instance `RemoteEvent`/`RemoteFunction` từ upvalue của các controller/module đang chạy (`debug.getupvalue` / `debug.getupvalues`) hoặc quét read-only `getgc(false)`. |
| 2 | Khởi tạo service nhạy cảm bằng `game:GetService("VirtualUser")` hoặc `game:GetService("VirtualInputManager")` | Script AC ẩn (thường nguồn `=ReplicatedFirst.LocalScript`, gửi qua `RemoteEvent` tên số ngẫu nhiên ẩn dưới service khác như `BadgeService.<rand>`, `AnimationFromVideoCreatorService...`) gọi định kỳ `game:FindService("VirtualUser")` / `game:FindService("VirtualInputManager")`. Client sạch luôn trả `"nil"`; chỉ cần gọi `GetService(...)` 1 lần là singleton xuất hiện và kích cờ báo về server (`F-<timestamp>`). | ~45–60s | **Cấm tuyệt đối** gọi `GetService("VirtualUser")` và `GetService("VirtualInputManager")` (kể cả trong code probe hoặc code chống AFK chưa bấm gì). Khi kiểm tra chỉ dùng `FindService`; chống AFK bằng tạm `Disable()` các connection đang bật trên `LocalPlayer.Idled` và `Enable()` lại khi cleanup. |
| 3 | Hook metatable / bật `remote-spy` (Cobalt) trên client live (`hookmetamethod`, `getrawmetatable`, `__namecall`, `__index`, `hookfunction`) | Client AC kiểm tra tính toàn vẹn metatable, `getrenv`, `traceback`, `iscclosure`/`islclosure` (`The metatable is locked`, `PluginManager`, asset URI check...) và bắn cờ vi phạm về server. | ~10–30s | **Không bật `remote-spy` (Cobalt) khi chạy/test live chống kick.** Dùng read-only `get-script-content`, đọc upvalue/constant read-only và trace bằng `writefile`/`appendfile` không hook metatable. |
| 4 | Mở khóa & ghi đè module/bảng readonly của game (`setreadonly(mod, false)` để sửa hằng số, cooldown, công thức tính toán) | Thay đổi thuộc tính readonly của module gốc hoặc gửi dữ liệu timing/giá trị lệch so với công thức kiểm chứng phía server. | Ngay / trong chu kỳ | Giữ nguyên module game ở trạng thái read-only. Đọc state nội bộ ở chế độ read-only (`debug.getupvalue`) và đồng bộ hành động theo `RunService.Heartbeat` / `workspace:GetServerTimeNow()`. |
| 5 | Dấu vết client dễ bị quét (`ScreenGui` trong `PlayerGui`, part hỗ trợ `CanQuery=false`, ghi biến vào `_G.*`, teleport/nhấc Y lặp vô hạn) | LocalScript identity 2 đọc được `PlayerGui`, `_G`, raycast mặt đất và kiểm tra bất thường vị trí/vận tốc nhân vật. | Tùy game | Gắn UI vào `gethui()` (fallback `CoreGui`); part tạm (nếu cần) đặt tên trung tính `"Part"`, `CanQuery = true`, tự dọn khi không dùng; chặn biên độ di chuyển/recovery; không ghi `_G.*`. |

---

## 3. Probe nhận diện nhanh BAC ở game mới (Read-Only, an toàn)

> **Quy tắc vàng:** Trong mọi đoạn probe kiểm tra service, **CHỈ dùng `game:FindService(...)`**, tuyệt đối **KHÔNG gọi `game:GetService("VirtualUser")` hay `game:GetService("VirtualInputManager")`**, vì chính lệnh probe sẽ tạo singleton và tự làm kick.

### 3.1 Quét remote ẩn ngoài `ReplicatedStorage` & trạng thái service nhạy cảm

```lua
-- Chạy qua get-data-by-code (read-only, không hook)
local RS = game:GetService("ReplicatedStorage")

local svcState = {
    VirtualUser = tostring(game:FindService("VirtualUser")),
    VirtualInputManager = tostring(game:FindService("VirtualInputManager")),
}

local hiddenRemotes = {}
for _, svc in ipairs(game:GetChildren()) do
    pcall(function()
        for _, d in ipairs(svc:GetDescendants()) do
            if d:IsA("RemoteEvent") and not d:IsDescendantOf(RS) then
                table.insert(hiddenRemotes, d:GetFullName())
            end
        end
    end)
end

return { svcState = svcState, hiddenRemotes = hiddenRemotes }
```

### 3.2 Trích chuỗi nhận diện từ closure AC ẩn (`getgc(false)` read-only)

```lua
-- Tìm các closure nắm giữ hidden remote hoặc chạy từ script ẩn trong ReplicatedFirst
local targetRemote = nil -- gán instance remote ẩn nếu tìm thấy ở bước 3.1
local seen, findings = {}, {}

for _, obj in ipairs(getgc(false)) do
    if type(obj) == "function" and islclosure(obj) then
        local okI, info = pcall(debug.getinfo, obj)
        local src = okI and info and info.source or ""
        local matchSource = (src == "=ReplicatedFirst.LocalScript")
            or string.find(src, "sleitnick_net", 1, true) ~= nil

        local okU, uvs = pcall(debug.getupvalues, obj)
        if okU and type(uvs) == "table" then
            local holdsTarget = false
            if targetRemote then
                for _, uv in pairs(uvs) do
                    if uv == targetRemote then holdsTarget = true; break end
                end
            end

            if matchSource or holdsTarget then
                for _, uv in pairs(uvs) do
                    if type(uv) == "table" then
                        pcall(function()
                            local n = 0
                            for _, tv in pairs(uv) do
                                n += 1
                                if n > 500 then break end
                                if type(tv) == "string" and #tv >= 3 and #tv <= 120 and tv:match("^[%g%s]+$") then
                                    local key = src .. "::" .. tv
                                    if not seen[key] then
                                        seen[key] = true
                                        table.insert(findings, key)
                                    end
                                end
                            end
                        end)
                    end
                end
            end
        end
    end
end

return findings
```

Các chuỗi dấu hiệu đặc trưng cho thấy game đang chạy BAC:
- `FindService`, `VirtualUser`, `VirtualInputManager`
- `F-<unix_timestamp>`, `F-4`, `F-6`, `F-9`, `BackupSender`
- `The metatable is locked`, `getrenv`, `PluginManager`, `DisableClientAnticheatStudio`
- Các URI dò executor (`rbxasset://velocity_assets`, `rbxasset://SELIWARE`, `rbxasset://custom`, `rbxasset://gca`, ...)

---

## 4. Pattern chuẩn an toàn (Copy-Paste Ready cho mọi game có BAC)

### 4.1 Lấy Remote qua Upvalue & `getgc(false)` (Không gọi network wrapper của game)

```lua
local _getupvalue  = debug and debug.getupvalue or getupvalue
local _getupvalues = debug and debug.getupvalues or getupvalues
local _getinfo     = debug and debug.getinfo or getinfo
local _getgc       = getgc
local _islclosure  = islclosure

local function IsRemoteInstance(obj, expectedClass)
    if typeof(obj) ~= "Instance" then return false end
    if expectedClass then return obj:IsA(expectedClass) end
    return obj:IsA("RemoteEvent") or obj:IsA("RemoteFunction")
end

local function GetUpvalueAt(fn, idx, expectedClass)
    if type(fn) ~= "function" or not _getupvalue then return nil end
    local ok, val = pcall(_getupvalue, fn, idx)
    if ok and IsRemoteInstance(val, expectedClass) then return val end
    return nil
end

local function FindSingleRemoteUpvalue(fn, expectedClass)
    if type(fn) ~= "function" or not _getupvalues then return nil end
    local ok, uvs = pcall(_getupvalues, fn)
    if not ok or type(uvs) ~= "table" then return nil end
    local found = nil
    for _, v in pairs(uvs) do
        if IsRemoteInstance(v, expectedClass) then
            if found and found ~= v then return nil end -- nhiều hơn 1 remote -> tránh lấy nhầm
            found = v
        end
    end
    return found
end
```

### 4.2 Anti-AFK an toàn (Không chạm `VirtualUser` / `VirtualInputManager`)

```lua
local RuntimeState = {
    DisabledIdledConns = {},
}

if type(getconnections) == "function" then
    local okConns, conns = pcall(getconnections, LocalPlayer.Idled)
    if okConns and type(conns) == "table" then
        for _, conn in ipairs(conns) do
            if conn and type(conn.Disable) == "function" then
                local isEnabled = (conn.Enabled == true) or (conn.Enabled == nil and not conn.Disabled)
                if isEnabled and pcall(function() conn:Disable() end) then
                    table.insert(RuntimeState.DisabledIdledConns, conn)
                end
            end
        end
    end
end

local function RestoreIdledConnections()
    for _, conn in ipairs(RuntimeState.DisabledIdledConns) do
        pcall(function()
            if conn and type(conn.Enable) == "function" then
                conn:Enable()
            end
        end)
    end
    table.clear(RuntimeState.DisabledIdledConns)
end
```

### 4.3 Live Tracing cô lập nguyên nhân kick KHÔNG cần Cobalt (giữ log xuyên rejoin)

Khi game kick kèm auto-rejoin, log console Roblox bị xóa trắng. Ghi timeline xuống file bằng `writefile`/`appendfile` + watcher theo dõi `CoreGui.RobloxPromptGui.promptOverlay.ErrorPrompt` để bắt chính xác mốc thời gian và hành động ngay trước khi hiện mã `BAC-XXXX`:

```lua
local _t0 = os.clock()
if type(writefile) == "function" then
    pcall(writefile, "bac_trace.log", "=== TRACE START ===\n")
end

local function _T(msg)
    local line = string.format("[TRACE +%.2fs] %s", os.clock() - _t0, tostring(msg))
    if type(appendfile) == "function" then
        pcall(appendfile, "bac_trace.log", line .. "\n")
    end
end

task.spawn(function()
    local cg = game:GetService("CoreGui")
    while task.wait(0.25) do
        local ok, prompt = pcall(function()
            local rp = cg:FindFirstChild("RobloxPromptGui")
            local po = rp and rp:FindFirstChild("promptOverlay")
            local ep = po and po:FindFirstChild("ErrorPrompt")
            if ep and ep.Visible then
                local title = ep:FindFirstChild("ErrorTitle", true)
                local msg = ep:FindFirstChild("ErrorMessage", true)
                return tostring(title and title.Text) .. " | " .. tostring(msg and msg.Text)
            end
        end)
        if ok and prompt then
            _T("ERROR_PROMPT_VISIBLE: " .. prompt)
            break
        end
    end
end)
```

Sau khi rejoin, chạy `readfile("bac_trace.log")` ở phiên mới và đối chiếu mốc thời gian kick (lùi lại 15–60s) rồi cô lập từng khối lệnh (bisection) để tìm đúng nguyên nhân.

### 4.4 Đọc state nội bộ của module game ở chế độ Read-Only (Không hook, không `setreadonly`)

```lua
-- Thay vì hook hàm game hoặc sửa bảng readonly, chỉ đọc state nội bộ qua upvalue
local function ReadModuleUpvalue(fn, upvalueIndex, validator)
    if type(fn) ~= "function" or not _getupvalue then return nil end
    local ok, val = pcall(_getupvalue, fn, upvalueIndex)
    if not ok then return nil end
    if validator and not validator(val) then return nil end
    return val
end
```

---

## 5. Gotcha kỹ thuật khi test qua `roblox-mcp` trên Windows

- **UTF-8 BOM (`EF BB BF`) làm gãy `execute-file`:** PowerShell 5.1 `Set-Content -Encoding UTF8` tự thêm BOM ở đầu file. `loadstring` trên client gặp BOM sẽ lỗi biên dịch và trả `nil`, gây lỗi runtime khó đoán dạng `attempt to call a nil value`. Luôn ghi script `.lua` bằng UTF-8 **không BOM**:
  ```powershell
  $utf8NoBom = New-Object System.Text.UTF8Encoding $false
  [System.IO.File]::WriteAllText($path, $text, $utf8NoBom)
  ```

---

## 6. Checklist nghiệm thu chống BAC trước khi kết luận DONE

- [ ] Quét tĩnh toàn script: `0` match cho network wrapper bị bọc trap (`Packages.Net` hoặc tương đương), `VirtualUser`, `VirtualInputManager`, `setreadonly`, `hookmetamethod`.
- [ ] File `.lua` không chứa UTF-8 BOM (`EF BB BF`).
- [ ] Trên client live sạch (không bật `remote-spy` / Cobalt): `game:FindService("VirtualUser") == nil` và `game:FindService("VirtualInputManager") == nil`.
- [ ] Chạy script hoàn chỉnh qua `execute-file` tối thiểu **65–90 giây** liên tục.
- [ ] `list-clients` giữ nguyên đúng `clientId` + `jobId`, `ErrorPrompt` không hiện, console `0` lỗi script và `0` log `BAC`.
- [ ] Xác nhận luồng chức năng chính của script thực sự hoạt động đúng trên client live.
