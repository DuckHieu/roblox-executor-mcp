#!/usr/bin/env node

import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BASE_URL, SERVER_NAME, SERVER_ROOT, WS_PORT } from "./config.js";
import { readUpdateLock, updateWorkerIsRunning } from "./shared/update-status.mjs";
import { resolveActiveReleaseRoot } from "./shared/release-pointer.mjs";

const LOCAL_CORE_BASE_URL = `http://127.0.0.1:${WS_PORT}`;
let activeCoreBaseUrl =
  process.env.ROBLOX_MCP_ADAPTER_ACTIVE_URL ||
  BASE_URL ||
  process.env.ROBLOX_MCP_CORE_URL ||
  LOCAL_CORE_BASE_URL;
const establishedRemoteCore = process.env.ROBLOX_MCP_ADAPTER_ESTABLISHED === "1";
const CORE_START_TIMEOUT_MS = 10_000;
const CORE_POLL_INTERVAL_MS = 100;
const CORE_HEALTH_TIMEOUT_MS = 2_000;
const UPDATE_CUTOVER_TIMEOUT_MS =
  Number.parseInt(process.env.ROBLOX_MCP_UPDATE_CUTOVER_TIMEOUT_MS || "", 10) ||
  90_000;

function log(message: string): void {
  process.stderr.write(`[Adapter] ${message}\n`);
}

interface CoreInfo {
  architecture?: unknown;
  instanceId?: unknown;
}

async function readCoreInfo(): Promise<CoreInfo | null> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), CORE_HEALTH_TIMEOUT_MS);
  try {
    const response = await fetch(new URL("/api/server-info", activeCoreBaseUrl), {
      cache: "no-store",
      signal: controller.signal,
    });
    if (!response.ok) return null;
    return (await response.json()) as CoreInfo;
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

async function coreIsReady(): Promise<boolean> {
  const info = await readCoreInfo();
  return info?.architecture === "background-core";
}

async function startCore(): Promise<void> {
  const releaseRoot = await resolveActiveReleaseRoot(SERVER_ROOT);
  const child = spawn(process.execPath, [path.join(releaseRoot, "dist", "core.js")], {
    cwd: releaseRoot,
    detached: true,
    env: { ...process.env, ROBLOX_MCP_SERVER_ROOT: SERVER_ROOT },
    stdio: "ignore",
    windowsHide: true,
  });
  child.unref();
}

async function waitForUpdateCutover(): Promise<void> {
  const deadline = Date.now() + UPDATE_CUTOVER_TIMEOUT_MS;
  let announced = false;
  while (Date.now() < deadline) {
    const lock = await readUpdateLock();
    if (!updateWorkerIsRunning(lock)) return;
    if (!announced) {
      log("Waiting for the dashboard update to finish switching cores.");
      announced = true;
    }
    await new Promise((resolve) => setTimeout(resolve, CORE_POLL_INTERVAL_MS));
  }
  throw new Error("Timed out waiting for the dashboard update cutover.");
}

async function ensureCore(): Promise<void> {
  if (await coreIsReady()) return;
  if (BASE_URL && establishedRemoteCore && activeCoreBaseUrl === BASE_URL) {
    log("Remote core is restarting; waiting for it instead of changing machines.");
    const deadline = Date.now() + UPDATE_CUTOVER_TIMEOUT_MS;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, CORE_POLL_INTERVAL_MS));
      if (await coreIsReady()) return;
    }
    throw new Error(
      `Remote background MCP core did not return at ${activeCoreBaseUrl}.`
    );
  }
  await waitForUpdateCutover();
  if (await coreIsReady()) return;
  if (BASE_URL) {
    log(`Remote core unavailable at ${activeCoreBaseUrl}; falling back to the local core.`);
    activeCoreBaseUrl = LOCAL_CORE_BASE_URL;
    if (await coreIsReady()) return;
  } else if (process.env.ROBLOX_MCP_CORE_URL) {
    throw new Error(
      `The configured background MCP core is unavailable at ${activeCoreBaseUrl}.`
    );
  }
  await startCore();

  const deadline = Date.now() + CORE_START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, CORE_POLL_INTERVAL_MS));
    if (await coreIsReady()) return;
  }
  throw new Error(
    `Background MCP core did not become ready at ${activeCoreBaseUrl}. ` +
      "Stop any older MCP server using the port, then try again."
  );
}

async function main(): Promise<void> {
  await ensureCore();
  if (process.env.ROBLOX_MCP_ADAPTER_ENSURE === "1") {
    process.stdout.write(JSON.stringify({ url: activeCoreBaseUrl, info: await readCoreInfo() }));
    return;
  }
  const binary = path.join(path.dirname(fileURLToPath(import.meta.url)),
    process.platform === "win32" ? "roblox-mcp-adapter.exe" : "roblox-mcp-adapter");
  const child = spawn(binary, [], {
    stdio: ["pipe", "inherit", "inherit"],
    windowsHide: true,
    env: {
      ...process.env,
      ROBLOX_MCP_ADAPTER_ACTIVE_URL: activeCoreBaseUrl,
      ROBLOX_MCP_ADAPTER_ESTABLISHED: BASE_URL === activeCoreBaseUrl ? "1" : "0",
      ROBLOX_MCP_ADAPTER_NODE: process.execPath,
      ROBLOX_MCP_ADAPTER_ENTRY: fileURLToPath(import.meta.url),
      ROBLOX_MCP_SERVER_NAME: SERVER_NAME,
      ROBLOX_MCP_ADAPTER_ARGS: JSON.stringify(process.argv.slice(2)),
    },
  });
  process.stdin.pipe(child.stdin);
  child.stdin.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code !== "EPIPE") log(error.message);
  });
  child.once("error", (error) => { log(error.message); process.exit(1); });
  child.once("exit", (code, signal) => {
    process.exit(code ?? (signal ? 1 : 0));
  });
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => child.kill(signal));
  }
}

main().catch((error) => {
  log(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
