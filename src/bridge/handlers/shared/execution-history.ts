export type ExecutionOrigin = "mcp" | "relay" | "dashboard";
export type ExecutionStatus = "pending" | "ok" | "error" | "sent";

export interface ExecutionEntry {
  id: string;
  clientId: string;
  type: "execute" | "get-data-by-code";
  origin: ExecutionOrigin;
  label: string | null;
  threadContext: number | null;
  source: string;
  sourceTruncated: boolean;
  startedAt: string;
  finishedAt: string | null;
  status: ExecutionStatus;
  output: string | null;
  error: string | null;
}

const MAX_ENTRIES_PER_CLIENT = 200;
const MAX_SOURCE_CHARS = 64 * 1024;
const MAX_RESULT_CHARS = 16 * 1024;
const PENDING_TIMEOUT_MS = 130_000;
const THREAD_PREFIX = /^local __setidentity = setthreadidentity or setidentity\nif type\(__setidentity\) == "function" then __setidentity\((\d+)\) end\n/;

const historyByClient = new Map<string, ExecutionEntry[]>();
const entriesById = new Map<string, ExecutionEntry>();

function cap(value: string, limit: number): string {
  return value.length > limit ? `${value.slice(0, limit)}\n... truncated ${value.length - limit} chars` : value;
}

function resultText(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  return cap(typeof value === "string" ? value : JSON.stringify(value), MAX_RESULT_CHARS);
}

export function recordExecution(
  id: string,
  clientId: string,
  type: string,
  data: Record<string, unknown>,
  origin: ExecutionOrigin = "mcp"
): void {
  if (type !== "execute" && type !== "get-data-by-code") return;
  if (typeof data.source !== "string") return;
  const match = data.source.match(THREAD_PREFIX);
  const source = match ? data.source.slice(match[0].length) : data.source;
  const entry: ExecutionEntry = {
    id,
    clientId,
    type,
    origin,
    label: typeof data.label === "string" && data.label ? data.label : null,
    threadContext: match ? Number(match[1]) : null,
    source: source.slice(0, MAX_SOURCE_CHARS),
    sourceTruncated: source.length > MAX_SOURCE_CHARS,
    startedAt: new Date().toISOString(),
    finishedAt: type === "execute" ? new Date().toISOString() : null,
    status: type === "execute" ? "sent" : "pending",
    output: null,
    error: null,
  };

  let list = historyByClient.get(clientId);
  if (!list) {
    list = [];
    historyByClient.set(clientId, list);
  }
  list.unshift(entry);
  entriesById.set(id, entry);
  while (list.length > MAX_ENTRIES_PER_CLIENT) {
    const dropped = list.pop();
    if (dropped) entriesById.delete(dropped.id);
  }
}

export function completeExecution(response: { id?: string; output?: unknown; error?: unknown }): void {
  if (!response.id) return;
  const entry = entriesById.get(response.id);
  if (!entry) return;
  entriesById.delete(response.id);
  if (entry.type !== "get-data-by-code") {
    if (response.error !== undefined && response.error !== null) {
      entry.status = "error";
      entry.error = resultText(response.error);
    }
    return;
  }
  entry.finishedAt = new Date().toISOString();
  const error = resultText(response.error);
  entry.status = error ? "error" : "ok";
  entry.error = error;
  entry.output = resultText(response.output);
}

export function getExecutions(clientId: string, limit = MAX_ENTRIES_PER_CLIENT): ExecutionEntry[] {
  const now = Date.now();
  const list = historyByClient.get(clientId) ?? [];
  for (const entry of list) {
    if (entry.status !== "pending" || now - Date.parse(entry.startedAt) < PENDING_TIMEOUT_MS) continue;
    entriesById.delete(entry.id);
    entry.status = "error";
    entry.error = "No response from the client.";
    entry.finishedAt = new Date().toISOString();
  }
  return list.slice(0, Math.max(1, Math.min(limit, MAX_ENTRIES_PER_CLIENT)));
}

export function clearExecutions(clientId: string): void {
  for (const entry of historyByClient.get(clientId) ?? []) entriesById.delete(entry.id);
  historyByClient.delete(clientId);
}