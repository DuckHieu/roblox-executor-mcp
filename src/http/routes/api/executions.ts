import type { IncomingMessage, ServerResponse } from "http";
import { clearExecutions, getExecutions } from "../../../bridge/handlers/shared/execution-history.js";
import { getActiveClientId, resolveTargetClient } from "../../../bridge/handlers/shared/registry.js";

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
}

function targetClientId(url: URL): string | null {
  const requested = url.searchParams.get("clientId")?.trim() || getActiveClientId();
  return resolveTargetClient(requested)?.clientId ?? null;
}

export function GET(_req: IncomingMessage, res: ServerResponse, url: URL): void {
  const clientId = targetClientId(url);
  if (!clientId) return json(res, 404, { error: "Client not found.", executions: [] });
  const limit = parseInt(url.searchParams.get("limit") || "200", 10);
  json(res, 200, { clientId, executions: getExecutions(clientId, Number.isFinite(limit) ? limit : 200) });
}

export function DELETE(_req: IncomingMessage, res: ServerResponse, url: URL): void {
  const clientId = targetClientId(url);
  if (!clientId) return json(res, 404, { error: "Client not found." });
  clearExecutions(clientId);
  json(res, 200, { ok: true });
}