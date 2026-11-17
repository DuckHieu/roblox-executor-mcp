import fs from "node:fs";
import path from "node:path";
import {
  DEFAULT_TERMINATION_POLICY,
  localProcessOperations,
  shutdownManagedProvidersIfNoLeases,
  terminateTrackedProcess,
  type TrackedProcess,
} from "./local-process-lifetime.js";
import { processSnapshotMatches, type ProcessOperations } from "./local-process-operations.js";
import { DECOMPILER_SETTINGS_PATH, normalizeLocalMaxMemoryMb } from "./settings.js";
import { appendExternalServerEvent } from "../http/server-logs.js";

function providerLabel(tracked: TrackedProcess): string {
  const name = path.basename(tracked.commandToken).toLowerCase();
  const provider = name.includes("fission") ? "Fission"
    : name.includes("medal") || name.includes("shiny") ? "Shiny"
    : name === "web-server" || name === "web-server.exe" ? "Tovek"
    : name;
  return `${provider} (pid ${tracked.pid})`;
}

const POLL_INTERVAL_MS = 2_000;
const DEFAULT_MAX_RESIDENT_MB = 4_096;

function argument(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

function settingsMaxResidentMb(settingsPath: string): number {
  try {
    const settings = JSON.parse(fs.readFileSync(settingsPath, "utf8")) as { runtime?: { localMaxMemoryMb?: unknown } };
    return normalizeLocalMaxMemoryMb(settings.runtime?.localMaxMemoryMb, DEFAULT_MAX_RESIDENT_MB);
  } catch {
    return DEFAULT_MAX_RESIDENT_MB;
  }
}

export function localDecompilerMaxResidentBytes(env: NodeJS.ProcessEnv = process.env, settingsPath: string = DECOMPILER_SETTINGS_PATH): number {
  const configured = Number(env.ROBLOX_MCP_DECOMPILER_MAX_RSS_MB?.trim() || NaN);
  const megabytes = Number.isFinite(configured) && configured >= 0 ? configured : settingsMaxResidentMb(settingsPath);
  return Math.floor(megabytes * 1024 * 1024);
}

export async function watchLocalDecompilerProcess(options: {
  tracked: TrackedProcess;
  recordPath: string;
  leaseDirectory: string;
  maxResidentBytes?: number;
  operations?: ProcessOperations;
  pollMs?: number;
  reportEvent?: (level: "info" | "warn" | "error", message: string) => void;
}): Promise<void> {
  const operations = options.operations ?? localProcessOperations;
  const report = options.reportEvent ?? ((level, message) => appendExternalServerEvent(level, message));
  while (true) {
    const maxResidentBytes = options.maxResidentBytes ?? localDecompilerMaxResidentBytes();
    try {
      const snapshot = operations.snapshot(options.tracked.pid);
      if (!processSnapshotMatches(options.tracked, snapshot)) {
        fs.rmSync(options.recordPath, { force: true });
        return;
      }

      const residentBytes = maxResidentBytes > 0 ? operations.residentBytes?.(options.tracked.pid) ?? null : null;
      if (residentBytes !== null && residentBytes > maxResidentBytes) {
        const message = `[Decompiler] Restarting local decompiler ${providerLabel(options.tracked)}: ${Math.round(residentBytes / 1048576)} MiB exceeds the ${Math.round(maxResidentBytes / 1048576)} MiB limit. It starts again on the next decompile.`;
        console.error(message);
        report("warn", message);
        if (terminateTrackedProcess(options.tracked, operations, DEFAULT_TERMINATION_POLICY)) {
          fs.rmSync(options.recordPath, { force: true });
          return;
        }
        report("error", `[Decompiler] Could not stop local decompiler ${providerLabel(options.tracked)} after it exceeded the memory limit.`);
      }

      const stopped = shutdownManagedProvidersIfNoLeases({
        leases: options.leaseDirectory,
        providers: path.dirname(options.recordPath),
      }, operations);
      if (!operations.snapshot(options.tracked.pid)) {
        if (stopped > 0) report("info", `[Decompiler] Stopped local decompiler ${providerLabel(options.tracked)} because no MCP process is using it anymore.`);
        fs.rmSync(options.recordPath, { force: true });
        return;
      }
    } catch (error) {
      console.error(`[Decompiler] Local-process watchdog retrying after error: ${String(error)}`);
      report("warn", `[Decompiler] Local-process watchdog retrying after error: ${String(error)}`);
    }

    await new Promise((resolve) => setTimeout(resolve, options.pollMs ?? POLL_INTERVAL_MS));
  }
}

const providerPid = Number(argument("--provider-pid"));
const commandToken = argument("--command-token");
const commandLine = argument("--command-line");
const startToken = argument("--start-token");
const recordPath = argument("--record");
const leaseDirectory = argument("--leases");
const readyPath = argument("--ready");
if (
  Number.isSafeInteger(providerPid) &&
  providerPid > 0 &&
  commandToken &&
  commandLine &&
  startToken &&
  recordPath &&
  leaseDirectory &&
  readyPath
) {
  fs.writeFileSync(readyPath, "ready", { encoding: "utf8", mode: 0o600 });
  void watchLocalDecompilerProcess({
    tracked: { pid: providerPid, commandToken, commandLine, startToken },
    recordPath,
    leaseDirectory,
  });
}