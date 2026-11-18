import path from "node:path";

export const DEFAULT_MCP_SERVER_NAME = "roblox-mcp";

export function mcpServerEntry(serverRoot) {
  return path.join(serverRoot, "dist", process.platform === "win32" ? "roblox-mcp-adapter.exe" : "roblox-mcp-adapter");
}

export function mcpServerArgs(serverEntry, serverName = DEFAULT_MCP_SERVER_NAME) {
  return serverEntry.endsWith(".js")
    ? [serverEntry, "--server-name", serverName]
    : ["--server-name", serverName];
}

export function mcpServerConfig(serverEntry, serverName = DEFAULT_MCP_SERVER_NAME) {
  return {
    command: serverEntry.endsWith(".js") ? "node" : serverEntry,
    args: mcpServerArgs(serverEntry, serverName),
  };
}

export function mcpServersRecipe(serverEntry, serverName = DEFAULT_MCP_SERVER_NAME) {
  return {
    mcpServers: {
      [serverName]: mcpServerConfig(serverEntry, serverName),
    },
  };
}

export function mcpServersRecipeJson(serverEntry, serverName = DEFAULT_MCP_SERVER_NAME) {
  return JSON.stringify(mcpServersRecipe(serverEntry, serverName), null, 2);
}
