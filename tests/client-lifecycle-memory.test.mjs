import assert from "node:assert/strict";
import test from "node:test";
import v8 from "node:v8";
import vm from "node:vm";
import { registerClient, resetRegistry, unregisterClient } from "../dist/bridge/handlers/shared/registry.js";
import { getScriptSourceIndex, upsertScriptSources } from "../dist/bridge/handlers/shared/script-source-store.js";
import { getSemanticIndexStats } from "../dist/semantic/vector-index.js";
import { DEFAULT_SEMANTIC_SETTINGS } from "../dist/semantic/settings.js";

const settings = { ...DEFAULT_SEMANTIC_SETTINGS, enabled: true, provider: "ollama" };
v8.setFlagsFromString("--expose-gc");
const gc = vm.runInNewContext("gc");

function largeSource(seed) {
  const lines = [];
  for (let fn = 0; fn < 30; fn += 1) {
    lines.push(`local function handler_${seed}_${fn}(player, amount)`);
    for (let line = 0; line < 10; line += 1) lines.push(`  local value_${line} = player.Character:FindFirstChild("Part${line}") or amount * ${line}`);
    lines.push("end");
  }
  return lines.join("\n");
}

function heapUsed() {
  gc();
  return process.memoryUsage().heapUsed;
}

function joinIndexAndLeave(join) {
  const identity = { placeId: 1000 + join, jobId: `job-${join}` };
  const clientId = registerClient({ username: "u", userId: 1, placeName: "p", sessionId: `session-${join}`, transport: "http", ...identity });
  const scripts = Array.from({ length: 80 }, (_, index) => ({ debugId: `d${index}`, path: `game.Script${index}`, source: largeSource(`${join}_${index}`) }));
  upsertScriptSources({ clientId, ...identity }, { hasFinishedMapping: true, sourcesToMap: scripts.length, processedSources: scripts.length, scripts });
  getSemanticIndexStats(getScriptSourceIndex({ clientId, ...identity }), settings);
  unregisterClient(clientId);
}

test("repeated rejoins with indexed scripts do not retain memory", (t) => {
  t.after(resetRegistry);
  joinIndexAndLeave(0);
  const baseline = heapUsed();
  for (let join = 1; join <= 8; join += 1) joinIndexAndLeave(join);
  const growthMb = (heapUsed() - baseline) / 1048576;
  assert.ok(growthMb < 8, `heap grew ${growthMb.toFixed(1)}MB across 8 rejoins`);
});