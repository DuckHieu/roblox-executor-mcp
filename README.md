<p align="center">
  <img src="docs/banner-new.svg" alt="Roblox Executor MCP" width="900"/>
</p>

# Roblox Executor MCP Server + LuaSkill

MCP Server cho phép AI Agent (Antigravity, Claude Code, Cursor, Codex CLI, Windsurf, ...) tương tác trực tiếp với Roblox client đang chạy: thực thi Luau, đọc & decompile script, tìm kiếm ngữ nghĩa, bắt Remote/Bindable, thao tác GUI, chụp màn hình cửa sổ Roblox và tự động rejoin khi bị kick/disconnect — **đóng gói kèm sẵn 2 AI Skills (`roblox-mcp` và `luaskill`)**.

> Repo gốc (upstream): `https://gitlab.com/upio/roblox-executor-mcp`

---

## Mục lục

- [Điểm nổi bật & bản nâng cấp trong repo này](#điểm-nổi-bật--bản-nâng-cấp-trong-repo-này)
- [Yêu cầu môi trường](#yêu-cầu-môi-trường)
- [Cài đặt nhanh từ A–Z](#cài-đặt-nhanh-từ-az)
  - [Bước 1: Clone repo](#bước-1-clone-repo)
  - [Bước 2: Build & cấu hình MCP cho AI Client](#bước-2-build--cấu-hình-mcp-cho-ai-client)
  - [Bước 3: Cài đặt 2 Skills (`roblox-mcp` + `luaskill`)](#bước-3-cài-đặt-2-skills-roblox-mcp--luaskill)
  - [Bước 4: Kết nối từ Roblox Executor](#bước-4-kết-nối-từ-roblox-executor)
  - [Bước 5: Mở Web Dashboard](#bước-5-mở-web-dashboard)
- [Danh sách đầy đủ 18 MCP Tools](#danh-sách-đầy-đủ-18-mcp-tools)
- [Cách dùng Multi-Client & `rejoin-game`](#cách-dùng-multi-client--rejoin-game)
- [Tổng quan bộ Skills đi kèm](#tổng-quan-bộ-skills-đi-kèm)
- [Các lệnh phát triển & kiểm thử](#các-lệnh-phát-triển--kiểm-thử)
- [Cấu trúc thư mục](#cấu-trúc-thư-mục)
- [Xử lý sự cố thường gặp](#xử-lý-sự-cố-thường-gặp)
- [Bảo mật & Giấy phép](#bảo-mật--giấy-phép)

---

## Điểm nổi bật & bản nâng cấp trong repo này

Ngoài toàn bộ tính năng chuẩn của Roblox Executor MCP Server, bản này tích hợp thêm:

1. **Tool `rejoin-game` & Auto-Rejoin tích hợp sẵn trong Connector** ([`src/tools/impl/clients/rejoin-game.ts`](src/tools/impl/clients/rejoin-game.ts), [`connector-src/utils/auto-rejoin.luau`](connector-src/utils/auto-rejoin.luau)):
   - Tự theo dõi `GuiService.ErrorMessageChanged` và `RobloxPromptGui.ErrorPrompt` để tự động rejoin khi bị kick hoặc mất kết nối (mặc định bật, tắt bằng `getgenv().MCP_AutoRejoin = false`).
   - Tự gọi `queue_on_teleport` để nạp lại connector MCP sau khi teleport xong.
   - Hỗ trợ gọi chủ động qua MCP tool `rejoin-game` với các chế độ `rejoin`, `enable`, `disable`, `status`, chọn server mới hoặc `sameServer`, và `delaySeconds`.
2. **Cải tiến Local Decompiler (Tovek / Fission)** ([`src/decompiler/run.ts`](src/decompiler/run.ts), [`src/decompiler/health.ts`](src/decompiler/health.ts), [`src/decompiler/settings.ts`](src/decompiler/settings.ts)):
   - Tovek dùng cổng mặc định `16385` (`http://localhost:16385/decompile`) và truyền `--port` linh hoạt, tránh xung đột cổng `3000` với Shiny.
   - Ưu tiên gửi binary trực tiếp qua `/decompile/raw` (`application/octet-stream`, tối đa 16 MiB, bỏ overhead base64) và tự fallback sang `/decompile` nếu gặp `404`.
   - Lỗi từ chối riêng lẻ theo từng script (`HTTP 400/422`, `unsupported bytecode`, `cmpproto`, `newclass`) chỉ fallback script đó sang provider kế tiếp, không làm cooldown toàn server Tovek/Fission trong 60 giây.
3. **Đóng gói sẵn trọn bộ 2 AI Skills trong [`skills/`](skills/)**:
   - [`skills/roblox-mcp/`](skills/roblox-mcp/SKILL.md): Quy chuẩn chọn tool MCP tối ưu, tránh quét thừa và tuân thủ runtime pattern.
   - [`skills/luaskill/`](skills/luaskill/SKILL.md): Bộ kiến thức kỹ thuật Lua / Luau / Roblox chuyên sâu (Module A–M, gồm Production Resilience Patterns và playbook xử lý `BAC / Error Code 267` có điều kiện tại [`skills/luaskill/README.md`](skills/luaskill/README.md)).

---

## Yêu cầu môi trường

- **Node.js**: `22.23.4+`, `24.22.1+`, hoặc `26.12.1+` (`.nvmrc` pin `24.22.1`).
- **Rust & Cargo**: Dùng để biên dịch native stdio adapter (`dist/roblox-mcp-adapter.exe` trên Windows hoặc `dist/roblox-mcp-adapter` trên macOS/Linux). Installer có tùy chọn tự cài Rust/Cargo nếu máy chưa có.
- **Bun** `≥ 1.3`: Dùng cho CLI installer (OpenTUI) và một số script tiện ích.
- **Roblox Executor**: Hỗ trợ `loadstring`, `request`, ưu tiên có `WebSocket`, và có `queue_on_teleport` nếu muốn dùng Auto-Rejoin nạp lại connector.

---

## Cài đặt nhanh từ A–Z

### Bước 1: Clone repo

```bash
git clone https://github.com/DuckHieu/roblox-executor-mcp.git
cd roblox-executor-mcp
npm install
```

### Bước 2: Build & cấu hình MCP cho AI Client

#### Cách A — Dùng trình cài đặt tự động (Khuyên dùng)

Mở giao diện cài đặt trên trình duyệt để tự build server, cấu hình AI Client, chép skill `roblox-mcp` và cài script vào thư mục `autoexec` của executor:

```bash
npm run install:harnesses
```

Hoặc dùng bản cài đặt trên terminal (CLI):

```bash
npm run install:harnesses:cli
```

Một số cờ hữu ích:
- Tự cài Rust/Cargo nếu thiếu: `npm run install:harnesses:cli -- --install-rust`
- Dùng chế độ text thuần (không TUI): `npm run install:harnesses:cli -- --plain`
- Hiện toàn bộ AI harness được hỗ trợ: `npm run install:harnesses:cli -- --show-all-harnesses`
- Xem trước giao diện web installer (không thay đổi file): `npm run install:harnesses:preview`
- Không tự mở trình duyệt / lắng nghe mạng LAN: `npm run install:harnesses -- --no-open --host 0.0.0.0`

#### Cách B — Build & cấu hình thủ công

1. Build MCP Server + Rust stdio adapter:
   ```bash
   npm run build
   ```
   *(Server build sử dụng sẵn `connector.luau` đã biên dịch nên không bắt buộc cài Darklua. Nếu sửa `connector-src/`, cài `rokit install` rồi chạy `npm run build:connector`.)*

2. Thêm cấu hình vào AI Client của bạn. Ví dụ cho **Antigravity trên Windows** tại `%USERPROFILE%\.gemini\config\mcp_config.json`:

   ```json
   {
     "mcpServers": {
       "roblox-mcp": {
         "command": "C:\\path\\to\\roblox-executor-mcp\\dist\\roblox-mcp-adapter.exe",
         "args": [
           "--server-name",
           "roblox-mcp"
         ]
       }
     }
   }
   ```

   Hướng dẫn chi tiết cho từng AI Client khác:

   | AI Client | Tài liệu cấu hình |
   | --- | --- |
   | Antigravity | [docs/setup-antigravity.md](docs/setup-antigravity.md) |
   | Cursor | [docs/setup-cursor.md](docs/setup-cursor.md) |
   | Claude Code | [docs/setup-claude-code.md](docs/setup-claude-code.md) |
   | Claude Desktop | [docs/setup-claude-desktop.md](docs/setup-claude-desktop.md) |
   | Codex CLI | [docs/setup-codex.md](docs/setup-codex.md) |
   | Windsurf | [docs/setup-windsurf.md](docs/setup-windsurf.md) |
   | BLACKBOX AI | [docs/setup-blackbox.md](docs/setup-blackbox.md) |
   | ZCode | [docs/setup-zcode.md](docs/setup-zcode.md) |

---

### Bước 3: Cài đặt 2 Skills (`roblox-mcp` + `luaskill`)

Installer mặc định chỉ cài `skills/roblox-mcp`. Để dùng đầy đủ **cả `roblox-mcp` lẫn `luaskill`**, copy cả hai thư mục trong `skills/` vào thư mục skills của AI Client bạn đang dùng:

#### Windows (Antigravity — PowerShell)

```powershell
$dst = "$env:USERPROFILE\.gemini\config\skills"
New-Item -ItemType Directory -Path $dst -Force | Out-Null
Copy-Item -Path ".\skills\roblox-mcp", ".\skills\luaskill" -Destination $dst -Recurse -Force
```

#### macOS / Linux (Antigravity — Bash)

```bash
mkdir -p ~/.gemini/antigravity/skills
cp -r ./skills/roblox-mcp ./skills/luaskill ~/.gemini/antigravity/skills/
```

#### Claude Code / Codex / Cursor

Copy `./skills/roblox-mcp` và `./skills/luaskill` vào thư mục skills tương ứng của client (ví dụ `~/.claude/skills/`, `~/.codex/skills/`, hoặc `.cursor/skills/` trong workspace) rồi reload lại client để nhận skill.

---

### Bước 4: Kết nối từ Roblox Executor

Chạy đoạn loader sau trong Executor hoặc đặt vào thư mục **Auto Execute** (có thể cài tự động bằng `npm run getscript -- --autoexec`):

```lua
while not getgenv().MCP_Loaded do
    local bridgeUrl = getgenv().BridgeURL or "localhost:16384"
    pcall(function()
        loadstring(game:HttpGet("http://" .. bridgeUrl .. "/script.luau"))()
    end)

    task.wait(0.15)
end
```

**Tùy chọn cấu hình** (khai báo *trước* đoạn `loadstring` ở trên):

```lua
getgenv().BridgeURL = "10.0.0.4:16384"                -- Mặc định: localhost:16384
getgenv().DisableWebSocket = true                      -- Bắt buộc dùng HTTP polling thay vì WebSocket
getgenv().DisableInitialScriptDecompMapping = true     -- Bỏ qua bước decompile hàng loạt lúc mới kết nối
getgenv().MCP_FailedScriptResyncInterval = 30          -- Chu kỳ (giây) thử sync lại các script lỗi
getgenv().MCP_FailedScriptResyncBatchSize = 8          -- Số script tối đa mỗi lượt retry
getgenv().MCP_AutoRejoin = false                       -- Tắt tự động rejoin khi bị kick/disconnect (mặc định: true)
```

---

### Bước 5: Mở Web Dashboard

Sau khi MCP server chạy và Roblox đã kết nối, mở trình duyệt tại:

```text
http://localhost:16384/
```

Dashboard cho phép:
- Xem danh sách Roblox client đang kết nối và kiểm tra trạng thái bridge.
- Duyệt & đọc script, chạy thử MCP tools trực tiếp và xem log server.
- Cấu hình Local/Hosted Decompiler (Tovek cổng `16385`, Fission cổng `8080`, Shiny cổng `3000`).
- Cấu hình Semantic Search (tích hợp Ollama `embeddinggemma`) để tìm script theo chức năng.

---

## Danh sách đầy đủ 18 MCP Tools

Toàn bộ tool được đăng ký tại [`src/tools/index.ts`](src/tools/index.ts):

### 1. Quản lý Client & Rejoin
| Tool | Chức năng |
| --- | --- |
| `list-clients` | Liệt kê tất cả Roblox client đang kết nối kèm `clientId`, game, player, trạng thái. |
| `set-active-client` | Chọn client mặc định cho phiên MCP hiện tại. |
| `rejoin-game` | Rejoin game thủ công (`action="rejoin"`) hoặc bật/tắt/kiểm tra Auto-Rejoin (`enable`, `disable`, `status`). |

### 2. Thực thi mã Luau
| Tool | Chức năng |
| --- | --- |
| `execute` | Chạy đoạn mã Luau trên client (dùng cho thao tác tạo hiệu ứng / thay đổi trạng thái). |
| `execute-file` | Chạy trực tiếp một file `.lua` / `.luau` từ ổ đĩa trên Roblox client. |

### 3. Đọc dữ liệu, Decompile & Tìm kiếm
| Tool | Chức năng |
| --- | --- |
| `get-game-info` | Lấy thông tin PlaceId, JobId, tên game, người chơi hiện tại. |
| `get-descendants-tree` | Xem cây phân cấp Instance (hỗ trợ `summaryOnly=true` để tiết kiệm token). |
| `search-instances` | Tìm Instance bằng selector kiểu CSS (`QueryDescendants`) nhanh và chính xác. |
| `get-script-content` | Đọc / decompile mã nguồn của `LocalScript` hoặc `ModuleScript` (hỗ trợ đọc theo khoảng dòng). |
| `script-grep` | Tìm chuỗi / regex trên toàn bộ mã nguồn script đã đồng bộ. |
| `semantic-search-scripts` | Tìm script theo ý nghĩa / hành vi bằng embedding index. |
| `get-data-by-code` | Chạy đoạn Luau nhỏ và **trả về dữ liệu thô** (table, string, number, boolean). |
| `get-console-output` | Đọc log `print` / `warn` / `error` mới nhất từ console Roblox. |

### 4. Remote Spy (Cobalt)
| Tool | Chức năng |
| --- | --- |
| `remote-spy` | Theo dõi, liệt kê, xem tham số, chặn (block) hoặc bỏ qua (ignore) các `RemoteEvent`, `RemoteFunction`, `BindableEvent`, `BindableFunction`. |

### 5. Tương tác GUI
| Tool | Chức năng |
| --- | --- |
| `click-button` | Nhấn vào `GuiButton` (`TextButton` / `ImageButton`) trong giao diện game. |
| `type-text-box` | Nhập văn bản vào `TextBox` trong giao diện game. |

### 6. Cửa sổ hệ điều hành (OS Windows)
| Tool | Chức năng |
| --- | --- |
| `list-roblox-windows` | Liệt kê các cửa sổ Roblox đang mở kèm `pid` và kích thước. |
| `screenshot-window` | Chụp ảnh màn hình cửa sổ Roblox theo `pid` (Windows; Linux qua X11/XWayland + `ffmpeg` hoặc KDE KWin + Spectacle). |

---

## Cách dùng Multi-Client & `rejoin-game`

### Chọn mục tiêu khi mở nhiều acc Roblox cùng lúc

1. Gọi `list-clients` để lấy danh sách `clientId`.
2. Gọi `set-active-client` để cố định client mặc định cho phiên hiện tại, **hoặc** truyền trực tiếp `clientId` vào từng lệnh:

```json
{
  "name": "get-game-info",
  "arguments": {
    "clientId": "<client ID>"
  }
}
```

- Các lệnh nhắm vào những `clientId` khác nhau chạy song song độc lập.
- Nếu `clientId` không tồn tại hoặc đã ngắt kết nối, server báo lỗi thay vì tự nhảy sang client khác.
- Các tool cửa sổ OS (`list-roblox-windows`, `screenshot-window`) nhận `pid` thay vì `clientId`.
- Giới hạn request MCP HTTP: tối đa `1 MiB` và `10,000` phần tử mảng/key object.

### Ví dụ gọi `rejoin-game`

Rejoin sang server mới sau `0.5` giây:

```json
{
  "name": "rejoin-game",
  "arguments": {
    "action": "rejoin",
    "sameServer": false,
    "delaySeconds": 0.5
  }
}
```

Kiểm tra hoặc tắt/bật Auto-Rejoin khi bị kick:

```json
{ "name": "rejoin-game", "arguments": { "action": "status" } }
{ "name": "rejoin-game", "arguments": { "action": "disable" } }
{ "name": "rejoin-game", "arguments": { "action": "enable" } }
```

---

## Tổng quan bộ Skills đi kèm

### 1. `skills/roblox-mcp`
Hướng dẫn AI sử dụng MCP tiết kiệm context và chính xác:
- Ưu tiên tool chuyên biệt (`search-instances`, `script-grep`, `get-script-content`) trước khi chạy Luau tùy ý.
- Dùng `QueryDescendants` và `filtergc` thay vì quét toàn bộ `GetDescendants()` / `getgc()`.
- Dùng `get-data-by-code` khi cần lấy giá trị; chỉ dùng `execute` / `execute-file` khi cần thực hiện hành động tạo tác dụng phụ.
- Tài liệu tham chiếu đi kèm:
  - [`skills/roblox-mcp/references/functions.md`](skills/roblox-mcp/references/functions.md)
  - [`skills/roblox-mcp/references/runtime-patterns.md`](skills/roblox-mcp/references/runtime-patterns.md)
  - [`skills/roblox-mcp/references/bad-practices.md`](skills/roblox-mcp/references/bad-practices.md)

### 2. `skills/luaskill`
Bộ kỹ năng kỹ thuật Lua / Luau / Roblox toàn diện ([`skills/luaskill/SKILL.md`](skills/luaskill/SKILL.md)), chia thành 13 module:
- **Module A–C**: Lua/Luau VM internals, Upvalues, Deep Metatable Engineering, Coroutine & Async patterns.
- **Module D–F**: Roblox Advanced Patterns (ECS, DataStore, Networking), Obfuscation & Deobfuscation, Executor Internals.
- **Module G–I**: Tham chiếu MCP Tools đầy đủ, Research Engine, Performance & Memory Profiling.
- **Module J–K**: Pipeline Reverse Engineering & Production Boilerplates.
- **Module L & [`skills/luaskill/README.md`](skills/luaskill/README.md)**: Playbook xử lý chống kick **BAC Anti-Cheat (`Error Code 267`)** — *chỉ kích hoạt có điều kiện khi game thực sự dùng BAC*.
- **Module M**: Production Architecture & Resilience Patterns (Thread Identity context manager, Deadline-bounded `InvokeServer` + chống double-spend, Frame-budgeted coroutine scheduler & conflict relinquishment, Sentinel upvalue route discovery, Metatable expiring latch, `runId`/`JobId` + Generation cancellation & supervisor, Neutral vs Hard backoff, 360° raycast sweep, multipart PNG webhook, log dedup, headless anti-tamper UI).

---

## Các lệnh phát triển & kiểm thử

| Lệnh | Mô tả |
| --- | --- |
| `npm run build` | Biên dịch TypeScript server và Rust stdio adapter vào `dist/`. |
| `npm run build:connector` | Đóng gói `connector-src/init.luau` thành `connector.luau` bằng Darklua. |
| `npm run build:all` | Chạy `build:connector` rồi `build`. |
| `npm test` | Build toàn bộ + chạy test Node (`tests/*.test.mjs`) và Luau (`tests/connector-modules.test.luau`). |
| `npm run dev` | Chạy server ở chế độ phát triển. |
| `npm run start` | Khởi chạy bản đã build tại `dist/index.js`. |
| `npm run getscript -- --autoexec` | In loader hoặc cài trực tiếp vào thư mục Auto Execute của executor. |
| `npm run install:harnesses` | Mở Web Installer để cấu hình AI Client. |
| `npm run install:harnesses:cli` | Mở CLI Installer (OpenTUI). |
| `npm run update` | Cập nhật server (cũng có nút **Update now** trong Dashboard → Settings). |

---

## Cấu trúc thư mục

```text
roblox-executor-mcp/
├── adapter/                 # Mã nguồn Rust cho native stdio adapter (roblox-mcp-adapter)
├── connector-src/           # Mã nguồn Luau của connector phía Roblox
│   ├── init.luau            # Entry point connector
│   ├── bridge/handlers/     # Xử lý các lệnh MCP phía client (bao gồm rejoin-game)
│   └── utils/auto-rejoin.luau # Module tự động rejoin + queue_on_teleport
├── connector.luau           # Bản connector đã bundle sẵn bằng Darklua
├── src/                     # Mã nguồn TypeScript MCP server, HTTP API, Dashboard & Decompiler
│   ├── decompiler/          # Tích hợp Tovek (16385), Fission (8080), Shiny (3000)
│   ├── http/                # Web Dashboard & Bridge HTTP/WebSocket (port 16384)
│   └── tools/impl/          # Toàn bộ 18 MCP tools
├── skills/
│   ├── roblox-mcp/          # Skill hướng dẫn dùng MCP tối ưu
│   └── luaskill/            # Skill Lua / Luau / Roblox nâng cao + BAC playbook
├── scripts/                 # Build scripts, Web/CLI Harness Installer, Updater
├── docs/                    # Hướng dẫn cấu hình từng AI Client & nâng cao (advanced.md)
└── tests/                   # Unit & regression tests (Node + Luau)
```

---

## Xử lý sự cố thường gặp

- **AI Client không thấy tool MCP**:
  - Đảm bảo đã chạy `npm install && npm run build` và file `dist/roblox-mcp-adapter.exe` (hoặc `dist/roblox-mcp-adapter`) đã tồn tại.
  - Kiểm tra lại đường dẫn tuyệt đối trong file cấu hình MCP của AI Client và bấm Reload/Refresh MCP Servers.
- **Lỗi build Rust adapter**:
  - Máy chưa có Rust/Cargo → chạy `npm run install:harnesses:cli -- --install-rust` hoặc cài tại https://rustup.rs/.
- **Executor không kết nối được WebSocket**:
  - Thêm `getgenv().DisableWebSocket = true` trước đoạn `loadstring` để chuyển sang HTTP polling ổn định.
- **Tovek local decompiler bị trùng cổng**:
  - Bản này đã chuyển mặc định Tovek sang cổng `16385` (`http://localhost:16385/decompile`) để không đụng Shiny (`3000`). Có thể chỉnh lại trong **Dashboard → Settings → Decompiler**.
- **Auto-rejoin teleport xong không tự nối lại MCP**:
  - Kiểm tra executor có hỗ trợ `queue_on_teleport` hay không, hoặc đặt loader cố định vào thư mục **Auto Execute** (`npm run getscript -- --autoexec`).

---

## Bảo mật & Giấy phép

> **Cảnh báo bảo mật:** Server này cho phép thực thi mã Luau tùy ý trên Roblox client đang kết nối. Cổng `16384` **không có xác thực** — **tuyệt đối không mở port này trực tiếp ra internet công cộng**. Chỉ chạy trên máy cục bộ, mạng LAN tin cậy, Tailscale/VPN hoặc SSH tunnel. Xem thêm tại [docs/advanced.md](docs/advanced.md).

- Giấy phép: [MIT](LICENSE)
