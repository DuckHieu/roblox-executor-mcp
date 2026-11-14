/**
 * Server log buffer — intercepts console.error (stderr) and stores recent entries
 * for the dashboard to display.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface ServerLogEntry {
  timestamp: string;
  level: "error" | "warn" | "info";
  message: string;
}

const MAX_LOGS = 500;
const MAX_EVENT_FILE_BYTES = 512 * 1024;
const logBuffer: ServerLogEntry[] = [];
export const SERVER_EVENT_LOG_PATH = path.join(os.homedir(), ".roblox-mcp", "runtime", "server-events.jsonl");
let eventFileOffset = 0;
let origError: ((...args: unknown[]) => void) | null = null;

/** Get all buffered server logs (newest first). */
export function getServerLogs(limit = 100): ServerLogEntry[] {
  ingestExternalServerEvents();
  return logBuffer.slice(0, Math.min(limit, logBuffer.length));
}

/** Clear the server log buffer. */
export function clearServerLogs(): void {
  logBuffer.length = 0;
}

function classifyLevel(args: unknown[]): ServerLogEntry["level"] {
  const msg = args
    .map((a) => (typeof a === "string" ? a : ""))
    .join(" ")
    .toLowerCase();
  if (
    msg.includes("error") ||
    msg.includes("fatal") ||
    msg.includes("failed")
  )
    return "error";
  if (msg.includes("warn")) return "warn";
  return "info";
}

function pushEntry(entry: ServerLogEntry): void {
  logBuffer.unshift(entry);
  if (logBuffer.length > MAX_LOGS) logBuffer.length = MAX_LOGS;
}

function pushLog(level: ServerLogEntry["level"], args: unknown[]): void {
  const message = args
    .map((a) => (typeof a === "string" ? a : JSON.stringify(a)))
    .join(" ");
  pushEntry({ timestamp: new Date().toISOString(), level, message });
}

export function logServerEvent(level: ServerLogEntry["level"], message: string): void {
  (origError ?? console.error)(message);
  pushEntry({ timestamp: new Date().toISOString(), level, message });
}

export function appendExternalServerEvent(level: ServerLogEntry["level"], message: string, eventPath = SERVER_EVENT_LOG_PATH): void {
  try {
    fs.mkdirSync(path.dirname(eventPath), { recursive: true });
    if ((fs.statSync(eventPath, { throwIfNoEntry: false })?.size ?? 0) > MAX_EVENT_FILE_BYTES) fs.truncateSync(eventPath, 0);
    fs.appendFileSync(eventPath, `${JSON.stringify({ timestamp: new Date().toISOString(), level, message })}\n`, { encoding: "utf8", mode: 0o600 });
  } catch {}
}

function ingestExternalServerEvents(eventPath = SERVER_EVENT_LOG_PATH): void {
  try {
    const size = fs.statSync(eventPath, { throwIfNoEntry: false })?.size ?? 0;
    if (size < eventFileOffset) eventFileOffset = 0;
    if (size === eventFileOffset) return;
    const fd = fs.openSync(eventPath, "r");
    try {
      const buffer = Buffer.alloc(size - eventFileOffset);
      fs.readSync(fd, buffer, 0, buffer.length, eventFileOffset);
      const text = buffer.toString("utf8");
      const lastNewline = text.lastIndexOf("\n");
      if (lastNewline < 0) return;
      eventFileOffset += Buffer.byteLength(text.slice(0, lastNewline + 1));
      for (const line of text.slice(0, lastNewline).split("\n")) {
        try {
          const event = JSON.parse(line) as Partial<ServerLogEntry>;
          if (typeof event.message !== "string") continue;
          const level = event.level === "error" || event.level === "warn" ? event.level : "info";
          pushEntry({ timestamp: typeof event.timestamp === "string" ? event.timestamp : new Date().toISOString(), level, message: event.message });
        } catch {
          continue;
        }
      }
    } finally {
      fs.closeSync(fd);
    }
  } catch {}
}

/** Monkey-patch console.error/warn to also buffer logs. Call once at startup. */
export function installServerLogCapture(): void {
  origError = console.error.bind(console);
  const origWarn = console.warn.bind(console);
  eventFileOffset = fs.statSync(SERVER_EVENT_LOG_PATH, { throwIfNoEntry: false })?.size ?? 0;
  setInterval(() => ingestExternalServerEvents(), 2_000).unref();

  console.error = (...args: unknown[]) => {
    origError!(...args);
    pushLog(classifyLevel(args), args);
  };

  console.warn = (...args: unknown[]) => {
    origWarn(...args);
    pushLog("warn", args);
  };
}