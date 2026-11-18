# Claude Code (CLI) Setup

## 1. Add the MCP server

Run this command in your terminal:

```bash
claude mcp add roblox-executor-mcp -- /path/to/roblox-executor-mcp/dist/roblox-mcp-adapter
```

Replace `/path/to/roblox-executor-mcp` with the actual path where you cloned the repo.

This adds the server to your local project configuration. To make it available
to every project for the current user, use:

```bash
claude mcp add --scope user roblox-executor-mcp -- /path/to/roblox-executor-mcp/dist/roblox-mcp-adapter
```

## 2. Verify

Start Claude Code and run:

```
/mcp
```

You should see `roblox-executor-mcp` listed with a status of `connected`. If it shows `failed`:

- Make sure you ran `pnpm install && pnpm run build` first
- Check that the path to `dist/roblox-mcp-adapter` is correct
- Ensure Node.js ≥ 18 is installed

## Managing the server

```bash
# List configured MCP servers
claude mcp list

# Remove the server
claude mcp remove roblox-executor-mcp
```
