# Codex Setup

## 1. Add the MCP server

Open Codex and go to **Settings** > **MCP**, then add a new server:

- **Name:** `roblox-executor-mcp`
- **Type:** `STDIO`
- **Command:** `/path/to/roblox-executor-mcp/dist/roblox-mcp-adapter`
- **Args:** `--server-name roblox-mcp`

Replace `/path/to/roblox-executor-mcp` with the actual path where you cloned the repo.

## 1. Open the config file

The Codex CLI config is located at `~/.codex/config.toml`. Open it in your editor.

## 2. Add the MCP server

Add the following to your `config.toml`:

```toml
[mcp_servers.roblox-executor-mcp]
command = "/path/to/roblox-executor-mcp/dist/roblox-mcp-adapter"
args = []
```

Replace `/path/to/roblox-executor-mcp` with the actual path where you cloned the repo.

## 3. Restart Codex

Restart your Codex session for the new server to connect.

## Verify

After setup, the MCP tools should appear in your Codex session. If they don't:

- Make sure you ran `pnpm install && pnpm run build` first
- Check that the path to `dist/roblox-mcp-adapter` is correct
- Ensure Node.js ≥ 18 is installed
