import type { IncomingMessage, ServerResponse } from "http";
import {
  loadDecompilerSettings,
  saveDecompilerSettings,
  toPublicDecompilerSettings,
  type DecompilerSettingsInput,
} from "../../../decompiler/settings.js";
import { getDecompilerHealthSnapshot } from "../../../decompiler/health.js";
import { readJsonBody } from "../../body.js";
import { getActiveClientId } from "../../../bridge/handlers/shared/registry.js";
import { logServerEvent } from "../../server-logs.js";
import type { DecompilerSettings } from "../../../decompiler/settings.js";

function formatSettingValue(value: unknown): string {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return text.length > 60 ? `${text.slice(0, 57)}...` : text;
}

function describeDecompilerSettingsChanges(before: DecompilerSettings, after: DecompilerSettings): string[] {
  const changes: string[] = [];
  if (before.providerOrder.join(",") !== after.providerOrder.join(",")) changes.push(`provider order: ${after.providerOrder.join(" > ")}`);
  for (const id of new Set([...Object.keys(before.providers), ...Object.keys(after.providers)])) {
    const prev = before.providers[id], next = after.providers[id];
    if (!prev && next) { changes.push(`${id}: added`); continue; }
    if (prev && !next) { changes.push(`${id}: removed`); continue; }
    if (!prev || !next) continue;
    if (prev.enabled !== next.enabled) changes.push(`${id}: ${next.enabled ? "enabled" : "disabled"}`);
    if (prev.endpoint !== next.endpoint) changes.push(`${id}.endpoint: ${formatSettingValue(next.endpoint)}`);
    if (prev.apiKey !== next.apiKey) changes.push(`${id}.apiKey: ${next.apiKey ? "updated" : "cleared"}`);
    if (prev.version !== next.version) changes.push(`${id}.version: ${formatSettingValue(next.version)}`);
    for (const key of new Set([...Object.keys(prev.options ?? {}), ...Object.keys(next.options ?? {})])) {
      if (JSON.stringify(prev.options?.[key]) !== JSON.stringify(next.options?.[key])) changes.push(`${id}.${key}: ${formatSettingValue(next.options?.[key] ?? "default")}`);
    }
  }
  for (const key of Object.keys(after.runtime) as (keyof DecompilerSettings["runtime"])[]) {
    if (JSON.stringify(before.runtime[key]) !== JSON.stringify(after.runtime[key])) changes.push(`runtime.${key}: ${formatSettingValue(after.runtime[key])}`);
  }
  return changes;
}

function selectedClientId(req: IncomingMessage): string | undefined {
  const url = new URL(req.url ?? "/api/decompiler-settings", "http://localhost");
  return url.searchParams.get("clientId")?.slice(0, 160) || getActiveClientId();
}

export async function GET(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const settings = await loadDecompilerSettings();
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(
    JSON.stringify(toPublicDecompilerSettings(settings, getDecompilerHealthSnapshot(selectedClientId(req))))
  );
}

export async function PUT(req: IncomingMessage, res: ServerResponse): Promise<void> {
  try {
    const body = await readJsonBody<DecompilerSettingsInput>(req);
    const before = await loadDecompilerSettings();
    const settings = await saveDecompilerSettings(body);
    const changes = describeDecompilerSettingsChanges(before, settings);
    if (changes.length) logServerEvent("info", `[Settings] Decompiler settings saved: ${changes.join(", ")}`);

    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify(toPublicDecompilerSettings(settings, getDecompilerHealthSnapshot(selectedClientId(req))))
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : "Invalid decompiler settings.";
    logServerEvent("warn", `[Settings] Decompiler settings save rejected: ${message}`);
    res.writeHead(400, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: message }));
  }
}
