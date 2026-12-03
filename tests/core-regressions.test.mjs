import assert from "node:assert/strict";
import fs from "node:fs/promises";
import test from "node:test";
import { WebSocketServer } from "ws";

import {
  clearScriptSourceIndex,
  getCachedScriptSourcesByScriptHash,
  getScriptSourceIndex,
  upsertScriptSources,
} from "../dist/bridge/handlers/shared/script-source-store.js";
import {
  clearDecompilerHealthForClient,
  getDecompilerHealthSnapshot,
  recordDecompilerProviderObservation,
  recordDecompilerProviderFailure,
  recordDecompilerProviderSuccess,
  shouldSkipDecompilerProvider,
} from "../dist/decompiler/health.js";
import { decompileBytecode, resolveDecompilerProviders } from "../dist/decompiler/run.js";
import { compileCustomDecompilerWorkflow } from "../dist/decompiler/custom-workflow.js";
import {
  cleanupInactiveHttpClients,
  getClientById,
  registerClient,
  resetRegistry,
} from "../dist/bridge/handlers/shared/registry.js";
import {
  DEFAULT_DECOMPILER_SETTINGS,
  DEFAULT_DECOMPILER_RUNTIME_SETTINGS,
  normalizeDecompilerSettingsInput,
} from "../dist/decompiler/settings.js";
import { sourceWithThreadContext, toolTextResponse } from "../dist/tools/factory.js";
import {
  semanticIndexReadyMessage,
  semanticPartialIndexWarning,
} from "../dist/semantic/index-status.js";

function identity(name) {
  return { clientId: name, placeId: 1, jobId: "job" };
}

test("thread-context source tolerates executors without identity helpers", () => {
  assert.equal(
    sourceWithThreadContext("return game.PlaceId", 8),
    'local __setidentity = setthreadidentity or setidentity\nif type(__setidentity) == "function" then __setidentity(8) end\nreturn game.PlaceId'
  );
});

test("oversized tool output is preserved in a private temporary artifact", async (t) => {
  const fullOutput = `${"probe-value,".repeat(200)}\nfinal-value`;
  const response = toolTextResponse(fullOutput, { maxOutputChars: 1000 });
  const rendered = response.content[0].text;
  const artifactPath = rendered.match(/Full output saved to: (.+)\n/)?.[1];

  assert.ok(artifactPath, rendered);
  t.after(() => fs.rm(artifactPath, { force: true }));
  assert.equal(await fs.readFile(artifactPath, "utf8"), fullOutput);
  assert.match(rendered, /Size: 2412 characters, 2 lines\. Expires in 1 hour\./);
  if (process.platform !== "win32") {
    assert.equal((await fs.stat(artifactPath)).mode & 0o077, 0);
  }
});

test("mapping revisions ignore stale progress without dropping source payloads", () => {
  const id = identity("revision-ordering");
  upsertScriptSources(id, {
    beginMappingSession: true,
    mappingSessionId: "session-a",
    mappingSessionStartedAt: 100,
    mappingRevision: 1,
    sourcesToMap: 2,
    processedSources: 0,
    hasFinishedMapping: false,
  });
  upsertScriptSources(id, {
    mappingSessionId: "session-a",
    mappingRevision: 3,
    sourcesToMap: 2,
    processedSources: 2,
    skippedSources: 1,
    hasFinishedMapping: true,
    scripts: [{ debugId: "one", path: "A", source: "return 1", scriptHash: "h1" }],
  });

  const stale = upsertScriptSources(id, {
    mappingSessionId: "session-a",
    mappingRevision: 2,
    sourcesToMap: 99,
    processedSources: 0,
    skippedSources: 0,
    hasFinishedMapping: false,
    scripts: [{ debugId: "two", path: "B", source: "return 2", scriptHash: "h2" }],
  });
  assert.equal(stale.acceptedMappingRevision, 3);

  const afterStale = getScriptSourceIndex(id);
  assert.equal(afterStale.scripts.length, 2, "stale metadata must not discard source data");
  assert.equal(afterStale.sourcesToMap, 2);
  assert.equal(afterStale.processedSources, 2);
  assert.equal(afterStale.skippedSources, 1);
  assert.equal(afterStale.hasFinishedMapping, true);

  const healed = upsertScriptSources(id, {
    mappingSessionId: "session-a",
    mappingRevision: 4,
    sourcesToMap: 2,
    processedSources: 2,
    skippedSources: 0,
    hasFinishedMapping: true,
  });
  assert.equal(healed.sourceGap, 0);
  assert.equal(healed.sourceIndexComplete, true);
  clearScriptSourceIndex(id.clientId);
});

test("a different mapping session cannot replace progress without an explicit begin", () => {
  const id = identity("session-handoff");
  upsertScriptSources(id, {
    beginMappingSession: true,
    mappingSessionId: "current",
    mappingSessionStartedAt: 200,
    mappingRevision: 1,
    sourcesToMap: 4,
    processedSources: 2,
  });

  const rejected = upsertScriptSources(id, {
    mappingSessionId: "other",
    mappingRevision: 10,
    sourcesToMap: 100,
    processedSources: 100,
    hasFinishedMapping: true,
  });
  assert.equal(rejected.acceptedMappingRevision, 1);
  assert.equal(getScriptSourceIndex(id).sourcesToMap, 4);

  const staleBegin = upsertScriptSources(id, {
    beginMappingSession: true,
    mappingSessionId: "older",
    mappingSessionStartedAt: 100,
    mappingRevision: 99,
    sourcesToMap: 999,
    processedSources: 999,
    hasFinishedMapping: true,
  });
  assert.equal(staleBegin.acceptedMappingRevision, 1);
  assert.equal(getScriptSourceIndex(id).sourcesToMap, 4);

  const equalTimestampBegin = upsertScriptSources(id, {
    beginMappingSession: true,
    mappingSessionId: "same-time-late",
    mappingSessionStartedAt: 200,
    mappingRevision: 100,
    sourcesToMap: 999,
    processedSources: 999,
    hasFinishedMapping: true,
  });
  assert.equal(equalTimestampBegin.acceptedMappingRevision, 1);
  assert.equal(getScriptSourceIndex(id).sourcesToMap, 4);

  const accepted = upsertScriptSources(id, {
    beginMappingSession: true,
    mappingSessionId: "other",
    mappingSessionStartedAt: 300,
    mappingRevision: 11,
    sourcesToMap: 0,
    processedSources: 0,
    hasFinishedMapping: true,
  });
  assert.equal(accepted.acceptedMappingRevision, 11);
  assert.equal(accepted.sourceIndexComplete, true, "a finished empty source set is complete");
  clearScriptSourceIndex(id.clientId);
});

test("script hash cache retains historical hashes and indexes replacements", () => {
  const id = identity("hash-index");
  upsertScriptSources(id, {
    scripts: [
      { debugId: "one", path: "A", source: "one", scriptHash: "shared" },
      { debugId: "two", path: "B", source: "two", scriptHash: "shared" },
    ],
  });
  assert.equal(getCachedScriptSourcesByScriptHash(id, ["shared"])[0]?.debugId, "two");

  upsertScriptSources(id, {
    scripts: [{ debugId: "two", path: "B", source: "changed", scriptHash: "other" }],
  });
  assert.equal(getCachedScriptSourcesByScriptHash(id, ["shared"])[0]?.debugId, "two");
  assert.equal(getCachedScriptSourcesByScriptHash(id, ["other"])[0]?.debugId, "two");
  clearScriptSourceIndex(id.clientId);
});

test("new mapping sessions retain hash cache entries without indexing stale scripts", () => {
  const id = identity("active-session-cache");
  upsertScriptSources(id, {
    beginMappingSession: true,
    mappingSessionId: "old",
    mappingSessionStartedAt: 100,
    mappingRevision: 1,
    sourcesToMap: 1,
    processedSources: 1,
    hasFinishedMapping: true,
    scripts: [{ debugId: "old-script", path: "Old", source: "old", scriptHash: "old-hash" }],
  });
  upsertScriptSources(id, {
    beginMappingSession: true,
    mappingSessionId: "new",
    mappingSessionStartedAt: 200,
    mappingRevision: 1,
    sourcesToMap: 1,
    processedSources: 1,
    hasFinishedMapping: true,
    scripts: [{ debugId: "new-script", path: "New", source: "new", scriptHash: "new-hash" }],
  });

  const current = getScriptSourceIndex(id);
  assert.deepEqual(current.scripts.map((script) => script.debugId), ["new-script"]);
  assert.equal(getCachedScriptSourcesByScriptHash(id, ["old-hash"])[0]?.debugId, "old-script");
  clearScriptSourceIndex(id.clientId);
});

test("revisioned tombstones remove active scripts and stale uploads cannot resurrect them", () => {
  const id = identity("script-removal-ordering");
  upsertScriptSources(id, {
    beginMappingSession: true,
    mappingSessionId: "session",
    mappingSessionStartedAt: 100,
    mappingRevision: 1,
    sourcesToMap: 1,
    processedSources: 1,
    scripts: [{ debugId: "gone", path: "Gone", source: "old", scriptHash: "gone-hash" }],
  });
  upsertScriptSources(id, {
    mappingSessionId: "session",
    mappingRevision: 3,
    sourcesToMap: 0,
    processedSources: 0,
    hasFinishedMapping: true,
    removedScriptIds: ["gone"],
  });
  upsertScriptSources(id, {
    mappingSessionId: "session",
    mappingRevision: 2,
    scripts: [{ debugId: "gone", path: "Gone", source: "late", scriptHash: "gone-hash" }],
  });

  const current = getScriptSourceIndex(id);
  assert.equal(current.scripts.length, 0);
  assert.equal(current.sourceIndexComplete, true);
  assert.equal(
    getCachedScriptSourcesByScriptHash(id, ["gone-hash"])[0]?.source,
    "late",
    "late payloads may refresh the reusable cache without rejoining the active index"
  );
  clearScriptSourceIndex(id.clientId);
});

test("stale source payloads can refresh cache without overwriting newer active source", () => {
  const id = identity("active-source-ordering");
  upsertScriptSources(id, {
    beginMappingSession: true,
    mappingSessionId: "session",
    mappingSessionStartedAt: 100,
    mappingRevision: 1,
    scripts: [{ debugId: "x", path: "X", source: "v1", scriptHash: "hash-v1" }],
  });
  upsertScriptSources(id, {
    mappingSessionId: "session",
    mappingRevision: 3,
    scripts: [{ debugId: "x", path: "X", source: "v3", scriptHash: "hash-v3" }],
  });
  upsertScriptSources(id, {
    mappingSessionId: "session",
    mappingRevision: 2,
    scripts: [{ debugId: "x", path: "X", source: "v2", scriptHash: "hash-v2" }],
  });

  assert.equal(getScriptSourceIndex(id).scripts[0]?.source, "v3");
  assert.equal(getCachedScriptSourcesByScriptHash(id, ["hash-v2"])[0]?.source, "v2");
  assert.equal(getCachedScriptSourcesByScriptHash(id, ["hash-v3"])[0]?.source, "v3");

  upsertScriptSources(id, {
    mappingSessionId: "session",
    scripts: [{ debugId: "x", path: "X", source: "invalid", scriptHash: "hash-invalid" }],
  });
  assert.equal(getScriptSourceIndex(id).scripts[0]?.source, "v3");
  assert.equal(
    getCachedScriptSourcesByScriptHash(id, ["hash-invalid"])[0]?.source,
    "invalid",
    "invalid revisions may populate reusable cache but cannot mutate active source"
  );
  clearScriptSourceIndex(id.clientId);
});

test("sustained fast successes remain healthy and cooldowns affect resolved plans", () => {
  for (let index = 0; index < 1000; index += 1) {
    recordDecompilerProviderSuccess(
      "konstant",
      108,
      DEFAULT_DECOMPILER_RUNTIME_SETTINGS,
      "health-test"
    );
  }
  assert.equal(getDecompilerHealthSnapshot().providers.konstant?.status, "healthy");

  recordDecompilerProviderFailure({
    id: "fission",
    errorMessage: "provider failed",
    runtime: DEFAULT_DECOMPILER_RUNTIME_SETTINGS,
    clientId: "health-test",
  });
  const settings = structuredClone(DEFAULT_DECOMPILER_SETTINGS);
  settings.providerOrder = ["fission", "builtin", "luaexpert", "shiny", "oracle", "konstant"];
  settings.providers.fission.enabled = true;
  assert.notEqual(
    resolveDecompilerProviders(settings, { clientId: "health-test" }).orderedProviders[0],
    "fission"
  );
});

test("an explicitly requested original provider stays first before ordered fallbacks", () => {
  const settings = structuredClone(DEFAULT_DECOMPILER_SETTINGS);
  settings.providerOrder = ["builtin", "luaexpert", "shiny", "oracle", "konstant", "fission"];
  for (const provider of Object.values(settings.providers)) provider.enabled = true;

  recordDecompilerProviderFailure({
    id: "oracle",
    errorMessage: "Timed out after 1s.",
    timedOut: true,
    runtime: settings.runtime,
    clientId: "provider-preference",
  });
  recordDecompilerProviderFailure({
    id: "oracle",
    errorMessage: "Timed out after 1s.",
    timedOut: true,
    runtime: settings.runtime,
    clientId: "provider-preference",
  });

  const ordinary = resolveDecompilerProviders(settings, {
    clientId: "provider-preference",
  });
  assert.equal(ordinary.orderedProviders.includes("oracle"), false, "oracle must actually be cooling down");

  const resolved = resolveDecompilerProviders(settings, {
    clientId: "provider-preference",
    requestedProvider: "oracle",
  });
  assert.deepEqual(resolved.orderedProviders, ["oracle", ...ordinary.orderedProviders]);
});

test("an unavailable built-in is not reported as an attempted retry provider", async () => {
  const settings = structuredClone(DEFAULT_DECOMPILER_SETTINGS);
  for (const [id, provider] of Object.entries(settings.providers)) {
    provider.enabled = id === "builtin";
  }
  const result = await decompileBytecode(settings, {
    bytecodeBase64: Buffer.from("bytecode").toString("base64"),
    builtinAvailable: false,
    requestedProvider: "builtin",
    clientId: "attempted-provider-contract",
  });
  assert.equal(result.ok, false);
  assert.deepEqual(result.attemptedProviders, []);
});

test("a built-in handshake is reported as an attempted provider", async () => {
  const settings = structuredClone(DEFAULT_DECOMPILER_SETTINGS);
  for (const [id, provider] of Object.entries(settings.providers)) {
    provider.enabled = id === "builtin";
  }
  const result = await decompileBytecode(settings, {
    bytecodeBase64: Buffer.from("bytecode").toString("base64"),
    builtinAvailable: true,
    requestedProvider: "builtin",
    clientId: "attempted-builtin-handshake",
  });
  assert.equal(result.needsBuiltin, true);
  assert.deepEqual(result.attemptedProviders, ["builtin"]);
});

test("existing decompiler settings gain an optional Tovek provider", () => {
  const settings = normalizeDecompilerSettingsInput({
    providerOrder: ["fission", "builtin"],
    providers: { fission: { enabled: true } },
  });
  assert.deepEqual(settings.providerOrder.slice(0, 2), ["fission", "builtin"]);
  assert.equal(settings.providerOrder.includes("tovek"), true);
  assert.equal(settings.providers.tovek.enabled, false);
  assert.equal(settings.providers.tovek.endpoint, "http://localhost:16385/decompile");
  assert.equal(settings.runtime.providerTimeoutsMs.tovek, 15000);
});

test("Tovek sends raw bytecode to /decompile/raw with flags and isolates per-script 400 fallback", async (t) => {
  const http = await import("node:http");
  const received = [];
  let rejectNextRaw = false;
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const buf = Buffer.concat(chunks);
    received.push({ path: req.url, headers: req.headers, body: buf });
    if (rejectNextRaw) {
      rejectNextRaw = false;
      res.writeHead(400, { "Content-Type": "text/plain" });
      res.end("bad request: CMPPROTO unsupported");
      return;
    }
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("return 42");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const settings = normalizeDecompilerSettingsInput({
    providerOrder: ["tovek", "builtin"],
    providers: {
      tovek: {
        enabled: true,
        endpoint: `http://127.0.0.1:${server.address().port}/decompile`,
        options: { dontReuseVar: true, compactStyle: true, assumeStandardLibraries: false, strictNoSyntheticControl: true },
      },
      builtin: { enabled: true },
    },
  });
  const rawBytes = Buffer.from([6, 0, 1, 203, 255]);
  const bytecodeBase64 = rawBytes.toString("base64");
  const result = await decompileBytecode(settings, { bytecodeBase64, requestedProvider: "tovek" });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.providerId, "tovek");
  assert.equal(result.source, "-- Decompiled with Tovek\nreturn 42");
  assert.equal(received[0].path, "/decompile/raw");
  assert.equal(received[0].headers["content-type"], "application/octet-stream");
  assert.deepEqual(received[0].body, rawBytes);
  assert.equal(received[0].headers["x-decompile-flags"], "DONT_REUSE_VAR,COMPACT_STYLE,STRICT_NO_SYNTHETIC_CONTROL");

  settings.providers.tovek.options = {};
  const defaults = await decompileBytecode(settings, { bytecodeBase64, requestedProvider: "tovek" });
  assert.equal(defaults.ok, true, defaults.error);
  assert.equal(received[1].headers["x-decompile-flags"], "");

  // Per-script HTTP 400 falls back to builtin without cooling down Tovek
  rejectNextRaw = true;
  const fallback = await decompileBytecode(settings, { bytecodeBase64, builtinAvailable: true });
  assert.equal(fallback.needsBuiltin, true);
  assert.deepEqual(fallback.attemptedProviders, ["tovek", "builtin"]);

  // Immediately next normal script still uses Tovek (no 60s cooldown)
  const nextOk = await decompileBytecode(settings, { bytecodeBase64 });
  assert.equal(nextOk.ok, true, nextOk.error);
  assert.equal(nextOk.providerId, "tovek");
});

test("a custom decompiler provider can send JSON and read a nested JSON response", async (t) => {
  let receivedBody = "";
  let receivedAuthorization = "";
  let receivedUrl = "";
  t.mock.method(globalThis, "fetch", async (url, init) => {
    receivedUrl = String(url);
    receivedBody = String(init?.body || "");
    receivedAuthorization = new Headers(init?.headers).get("Authorization") || "";
    return new Response(JSON.stringify({ data: { source: "return 42" } }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  });
  const settings = structuredClone(DEFAULT_DECOMPILER_SETTINGS);
  for (const provider of Object.values(settings.providers)) provider.enabled = false;
  settings.providers.custom = {
    enabled: true,
    endpoint: "https://legacy.example/decompile",
    apiKey: "secret",
    version: null,
    options: {
      name: "Local custom",
      requestFormat: "plain-bytecode",
      requestField: "ignored",
      responseFormat: "text",
      responseField: "ignored",
      apiKeyHeader: "Authorization",
      apiKeyPrefix: "Bearer",
      headers: { "X-Test": "custom" },
      workflow: {
        version: 1,
        nodes: [
          { id: "bytecode", type: "bytecode", config: {} },
          { id: "base64", type: "base64", config: {} },
          { id: "variable", type: "set-variable", config: { name: "bytecode" } },
          {
            id: "request",
            type: "request",
            config: {
              endpoint: "https://custom.example/decompile",
              headersTemplate: JSON.stringify({
                "X-Test": "custom",
                Authorization: "Bearer {{api_key}}",
              }),
              bodyTemplate: JSON.stringify({ bytecode: "{{bytecode}}" }),
            },
          },
          { id: "parse", type: "parse-json", config: { path: "data.source" } },
          { id: "source", type: "source", config: {} },
        ],
        edges: [
          { source: "bytecode", target: "base64" },
          { source: "base64", target: "variable" },
          { source: "variable", target: "request" },
          { source: "request", target: "parse" },
          { source: "parse", target: "source" },
        ],
      },
    },
  };
  settings.providerOrder = ["custom"];

  const bytecodeBase64 = Buffer.from("bytecode").toString("base64");
  const result = await decompileBytecode(settings, {
    bytecodeBase64,
    clientId: "custom-provider-test",
  });

  assert.equal(result.ok, true);
  assert.equal(result.providerId, "custom");
  assert.equal(result.source, "-- Decompiled with Local custom\nreturn 42");
  assert.equal(receivedUrl, "https://custom.example/decompile");
  assert.deepEqual(JSON.parse(receivedBody), { bytecode: bytecodeBase64 });
  assert.equal(receivedAuthorization, "Bearer secret");
});

test("custom request templates reject unknown variables", () => {
  assert.throws(
    () => compileCustomDecompilerWorkflow({
      nodes: [
        { id: "bytecode", type: "bytecode" },
        { id: "variable", type: "set-variable", config: { name: "input" } },
        {
          id: "request",
          type: "request",
          config: {
            endpoint: "https://example.com/decompile",
            headersTemplate: "{}",
            bodyTemplate: "{{missing}}",
          },
        },
        { id: "source", type: "source" },
      ],
      edges: [
        { source: "bytecode", target: "variable" },
        { source: "variable", target: "request" },
        { source: "request", target: "source" },
      ],
    }),
    /unknown variable "missing"/
  );
});

test("custom workflow endpoints add a protocol and preserve the BridgeHost token", () => {
  const compileEndpoint = endpoint => compileCustomDecompilerWorkflow({
    nodes: [
      { id: "bytecode", type: "bytecode" },
      { id: "request", type: "request", config: { endpoint } },
      { id: "source", type: "source" },
    ],
    edges: [
      { source: "bytecode", target: "request" },
      { source: "request", target: "source" },
    ],
  }).endpoint;

  assert.equal(compileEndpoint("example.com/decompile"), "http://example.com/decompile");
  assert.equal(
    compileEndpoint("http://{{BridgeHost}}:3001/decompile"),
    "http://{{BridgeHost}}:3001/decompile"
  );
});

test("custom decompiler workflows reject disconnected blocks", () => {
  assert.throws(
    () => compileCustomDecompilerWorkflow({
      nodes: [
        { id: "bytecode", type: "bytecode" },
        { id: "request", type: "request", config: { endpoint: "https://example.com" } },
        { id: "source", type: "source" },
        { id: "orphan", type: "base64" },
      ],
      edges: [
        { source: "bytecode", target: "request" },
        { source: "request", target: "source" },
      ],
    }),
    /Every block must be connected/
  );
});

test("multiple custom decompiler providers survive settings normalization independently", () => {
  const settings = normalizeDecompilerSettingsInput({
    providerOrder: ["builtin", "custom:first", "custom:second"],
    providers: {
      "custom:first": {
        enabled: true,
        endpoint: "https://first.example/decompile",
        options: { name: "First" },
      },
      "custom:second": {
        enabled: false,
        endpoint: "https://second.example/decompile",
        options: { name: "Second" },
      },
    },
  });

  assert.equal(settings.providers["custom:first"].endpoint, "https://first.example/decompile");
  assert.equal(settings.providers["custom:first"].options.name, "First");
  assert.equal(settings.providers["custom:second"].endpoint, "https://second.example/decompile");
  assert.equal(settings.providers["custom:second"].options.name, "Second");
  assert.deepEqual(
    settings.providerOrder.filter((id) => id.startsWith("custom:")),
    ["custom:first", "custom:second"]
  );
  assert.equal(settings.runtime.providerTimeoutsMs["custom:first"], 10000);
  assert.equal(settings.runtime.providerTimeoutsMs["custom:second"], 10000);
});

test("an explicit empty provider API key clears the stored fallback", () => {
  const fallback = structuredClone(DEFAULT_DECOMPILER_SETTINGS);
  fallback.providers.oracle.apiKey = "stored-secret";
  fallback.providers.oracle.enabled = false;

  const settings = normalizeDecompilerSettingsInput({
    providers: {
      oracle: { apiKey: "" },
    },
  }, fallback);

  assert.equal(settings.providers.oracle.apiKey, "");
});

test("Luacid HTTP sends raw bytecode, API options, and an optional bearer key", async (t) => {
  const bytecode = Buffer.from("luacid-bytecode");
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(String(url), "https://api.luacid.dev/decompile?indent=2&prefer_const=true");
    assert.equal(init.headers.Authorization, "Bearer paid-key");
    assert.equal(init.headers["Content-Type"], "application/octet-stream");
    assert.deepEqual(Buffer.from(init.body), bytecode);
    return new Response("return 'luacid-http'", { status: 200 });
  });
  const settings = normalizeDecompilerSettingsInput({
    providerOrder: ["luacid"],
    providers: {
      builtin: { enabled: false }, luaexpert: { enabled: false }, shiny: { enabled: false },
      luacid: {
        enabled: true,
        apiKey: "paid-key",
        options: { transport: "http", transportExplicit: true, indent: 2, prefer_const: true },
      },
      oracle: { enabled: false }, konstant: { enabled: false }, fission: { enabled: false }, custom: { enabled: false },
    },
  });

  const result = await decompileBytecode(settings, { bytecodeBase64: bytecode.toString("base64") });
  assert.equal(result.ok, true);
  assert.equal(result.providerId, "luacid");
  assert.equal(result.source, "-- Decompiled with Luacid\nreturn 'luacid-http'");
});

test("Luacid automatically uses WebSocket when an API key is configured", async (t) => {
  const server = new WebSocketServer({ port: 0 });
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => server.close());
  const port = server.address().port;
  server.once("connection", (socket, request) => {
    assert.equal(request.headers.authorization, "Bearer websocket-key");
    socket.once("message", (raw) => {
      const requestBody = JSON.parse(raw.toString());
      assert.equal(requestBody.id, "decompile");
      assert.equal(requestBody.encoded_bytecode, Buffer.from("ws-bytecode").toString("base64"));
      assert.equal(requestBody.indent, "tab");
      socket.send(JSON.stringify({ id: requestBody.id, decompilation: "return 'luacid-ws'" }));
    });
  });
  const settings = normalizeDecompilerSettingsInput({
    providerOrder: ["luacid"],
    providers: {
      builtin: { enabled: false }, luaexpert: { enabled: false }, shiny: { enabled: false },
      luacid: {
        enabled: true,
        endpoint: `http://127.0.0.1:${port}/decompile`,
        apiKey: "websocket-key",
        options: { transport: "auto", indent: "tab" },
      },
      oracle: { enabled: false }, konstant: { enabled: false }, fission: { enabled: false }, custom: { enabled: false },
    },
  });

  const result = await decompileBytecode(settings, {
    bytecodeBase64: Buffer.from("ws-bytecode").toString("base64"),
  });
  assert.equal(result.ok, true);
  assert.equal(result.providerId, "luacid");
  assert.equal(result.source, "-- Decompiled with Luacid\nreturn 'luacid-ws'");
});

test("multiple custom decompiler providers fall through in their configured order", async (t) => {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    calls.push(String(url));
    if (calls.length === 1) return new Response("first failed", { status: 500 });
    return new Response("return 'second'", { status: 200 });
  });
  const settings = normalizeDecompilerSettingsInput({
    providerOrder: ["custom:fallback-first", "custom:fallback-second"],
    providers: {
      builtin: { enabled: false },
      luaexpert: { enabled: false },
      shiny: { enabled: false },
      oracle: { enabled: false },
      konstant: { enabled: false },
      fission: { enabled: false },
      custom: { enabled: false },
      "custom:fallback-first": {
        enabled: true,
        endpoint: "https://first.example/decompile",
        options: { name: "First", requestFormat: "plain-base64", responseFormat: "text" },
      },
      "custom:fallback-second": {
        enabled: true,
        endpoint: "https://second.example/decompile",
        options: { name: "Second", requestFormat: "plain-base64", responseFormat: "text" },
      },
    },
  });

  const result = await decompileBytecode(settings, {
    bytecodeBase64: Buffer.from("bytecode").toString("base64"),
    clientId: "multiple-custom-fallbacks",
  });

  assert.equal(result.ok, true);
  assert.equal(result.providerId, "custom:fallback-second");
  assert.deepEqual(calls, [
    "https://first.example/decompile",
    "https://second.example/decompile",
  ]);
});

test("built-in health is client scoped and stale observations are rejected", () => {
  const runtime = DEFAULT_DECOMPILER_RUNTIME_SETTINGS;
  const failureAccepted = recordDecompilerProviderObservation({
    id: "builtin",
    clientId: "client-a",
    runtime,
    observationSessionId: "session-a",
    observationSessionStartedAt: 200,
    observationRevision: 2,
    beginObservationSession: true,
    latencyMs: 8000,
    errorMessage: "timed out",
    timedOut: true,
  });
  const staleSuccessAccepted = recordDecompilerProviderObservation({
    id: "builtin",
    clientId: "client-a",
    runtime,
    observationSessionId: "session-a",
    observationSessionStartedAt: 200,
    observationRevision: 1,
    beginObservationSession: true,
    latencyMs: 20,
    successCount: 1,
  });
  const revisionSeedAccepted = recordDecompilerProviderObservation({
    id: "builtin",
    clientId: "client-ordering",
    runtime,
    observationSessionId: "session-ordering",
    observationSessionStartedAt: 300,
    observationRevision: 1,
    beginObservationSession: true,
    latencyMs: 20,
    successCount: 1,
  });
  const invalidHighRevisionAccepted = recordDecompilerProviderObservation({
    id: "builtin",
    clientId: "client-ordering",
    runtime,
    observationSessionId: "session-ordering",
    observationSessionStartedAt: 300,
    observationRevision: 4,
    beginObservationSession: true,
    successCount: 0,
  });
  const validOlderRevisionAccepted = recordDecompilerProviderObservation({
    id: "builtin",
    clientId: "client-ordering",
    runtime,
    observationSessionId: "session-ordering",
    observationSessionStartedAt: 300,
    observationRevision: 3,
    beginObservationSession: true,
    latencyMs: 20,
    successCount: 1,
  });
  const otherClientAccepted = recordDecompilerProviderObservation({
    id: "builtin",
    clientId: "client-b",
    runtime,
    observationSessionId: "session-b",
    observationSessionStartedAt: 200,
    observationRevision: 1,
    beginObservationSession: true,
    latencyMs: 20,
    successCount: 1,
  });
  const equalTimestampSessionAccepted = recordDecompilerProviderObservation({
    id: "builtin",
    clientId: "client-a",
    runtime,
    observationSessionId: "session-equal-late",
    observationSessionStartedAt: 200,
    observationRevision: 99,
    beginObservationSession: true,
    latencyMs: 20,
    successCount: 1,
  });

  assert.equal(failureAccepted, true);
  assert.equal(staleSuccessAccepted, false);
  assert.equal(revisionSeedAccepted, true);
  assert.equal(invalidHighRevisionAccepted, false);
  assert.equal(validOlderRevisionAccepted, true, "rejected payloads must not consume revisions");
  assert.equal(otherClientAccepted, true);
  assert.equal(equalTimestampSessionAccepted, false);
  assert.equal(shouldSkipDecompilerProvider("builtin", runtime, "client-a").skip, false);
  assert.equal(shouldSkipDecompilerProvider("builtin", runtime, "client-b").skip, false);
  assert.equal(getDecompilerHealthSnapshot("client-a").providers.builtin?.status, "timing_out");
  assert.equal(getDecompilerHealthSnapshot("client-b").providers.builtin?.status, "healthy");

  recordDecompilerProviderFailure({
    id: "builtin",
    clientId: "client-a-cooldown",
    runtime,
    errorMessage: "failed",
  });
  assert.equal(shouldSkipDecompilerProvider("builtin", runtime, "client-a-cooldown").skip, true);
  assert.equal(shouldSkipDecompilerProvider("builtin", runtime, "client-b").skip, false);
  clearDecompilerHealthForClient("client-a");
  assert.equal(getDecompilerHealthSnapshot("client-a").providers.builtin, undefined);
});

test("decompiler health badges recover once cooldowns and rate limits expire", async () => {
  const runtime = { adaptiveFallback: true, cooldownMs: 20, slowAfterMs: 6000, slowSuccessLimit: 3, timeoutLimit: 1 };
  const status = (clientId) => getDecompilerHealthSnapshot(clientId).providers.builtin?.status;
  recordDecompilerProviderFailure({ id: "builtin", clientId: "badge-cooldown", runtime, errorMessage: "failed" });
  recordDecompilerProviderFailure({ id: "builtin", clientId: "badge-rate", runtime, errorMessage: "HTTP 429" });
  recordDecompilerProviderFailure({ id: "builtin", clientId: "badge-timeout", runtime, errorMessage: "slow", timedOut: true });
  assert.equal(status("badge-cooldown"), "cooling_down");
  assert.equal(status("badge-rate"), "rate_limited");
  assert.equal(status("badge-timeout"), "timing_out");
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(status("badge-cooldown"), "healthy");
  assert.equal(status("badge-rate"), "healthy");
  assert.equal(status("badge-timeout"), "healthy");
  assert.equal(shouldSkipDecompilerProvider("builtin", runtime, "badge-timeout").skip, false);
  recordDecompilerProviderFailure({ id: "builtin", clientId: "badge-timeout", runtime, errorMessage: "slow", timedOut: true });
  assert.equal(shouldSkipDecompilerProvider("builtin", runtime, "badge-timeout").skip, true);
  recordDecompilerProviderFailure({ id: "builtin", clientId: "badge-off", runtime: { ...runtime, adaptiveFallback: false }, errorMessage: "failed" });
  assert.equal(status("badge-off"), "unknown");
  for (const clientId of ["badge-cooldown", "badge-rate", "badge-timeout", "badge-off"]) clearDecompilerHealthForClient(clientId);
});

test("expired HTTP clients release registry, source-index, and built-in health state", () => {
  resetRegistry();
  const clientId = registerClient({
    username: "test",
    userId: 1,
    placeId: 1,
    jobId: "job",
    placeName: "place",
    sessionId: "expired-session",
    transport: "http",
  });
  const client = getClientById(clientId);
  assert.ok(client);
  upsertScriptSources({ clientId, placeId: 1, jobId: "job" }, {
    scripts: [{ debugId: "x", path: "X", source: "return 1", scriptHash: "expired-hash" }],
  });
  recordDecompilerProviderSuccess("builtin", 10, DEFAULT_DECOMPILER_RUNTIME_SETTINGS, clientId);
  assert.ok(getDecompilerHealthSnapshot(clientId).providers.builtin);

  client.lastHttpPoll = 0;
  assert.equal(cleanupInactiveHttpClients(Date.now()), 1);
  assert.equal(getClientById(clientId), undefined);
  assert.equal(getDecompilerHealthSnapshot(clientId).providers.builtin, undefined);
  assert.equal(getScriptSourceIndex({ clientId, placeId: 1, jobId: "job" }).mappedSources, 0);
  resetRegistry();
});

test("semantic index status formatting uses the canonical completeness value", () => {
  const warning = semanticPartialIndexWarning({
    chunkCount: 10,
    embeddedChunks: 10,
    sourceIndexComplete: false,
  });
  assert.match(warning ?? "", /source sync is incomplete/i);

  assert.equal(
    semanticIndexReadyMessage(
      { chunkCount: 0, embeddedChunks: 0, sourceIndexComplete: true },
      { mappedSources: 0, sourcesToMap: 0, skippedSources: 0 }
    ),
    "Semantic index ready: 0/0 chunks embedded."
  );
});

test("legacy Fission endpoints migrate onto the current /decompile contract", () => {
  const settings = normalizeDecompilerSettingsInput({
    providers: {
      fission: {
        enabled: true,
        endpoint: "http://localhost:3001/luau/decompile",
        options: {},
      },
    },
    runtime: {
      providerTimeoutsMs: { fission: 6000 },
    },
  });

  assert.equal(settings.providers.fission.endpoint, "http://localhost:8080/decompile");
  assert.equal(settings.providers.fission.options.mode, "roblox");
  assert.equal(settings.providers.fission.options.inferRobloxTypes, true);
  assert.equal(settings.runtime.providerTimeoutsMs.fission, 35000);
  assert.equal(settings.runtime.overallTimeoutMs, 40000);

  const customPort = normalizeDecompilerSettingsInput({
    providers: {
      fission: { endpoint: "http://localhost:3004/luau/decompile" },
    },
  });
  assert.equal(customPort.providers.fission.endpoint, "http://localhost:3004/decompile");
});

test("Fission posts JSON bytecode and reads decompilationOutput", async (t) => {
  const bytecode = Buffer.from("fission-bytecode");
  let receivedUrl = "";
  let receivedBody = "";
  t.mock.method(globalThis, "fetch", async (url, init) => {
    receivedUrl = String(url);
    receivedBody = String(init?.body || "");
    assert.equal(new Headers(init?.headers).get("Content-Type"), "application/json");
    return new Response(
      JSON.stringify({
        ok: true,
        extra: "ignored",
        result: {
          decompilationOutput: "return 1\n",
          irOutput: "",
          timingStatistics: "",
          resultCode: "Success",
        },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  });

  const settings = normalizeDecompilerSettingsInput({
    providerOrder: ["fission"],
    providers: {
      builtin: { enabled: false },
      luaexpert: { enabled: false },
      shiny: { enabled: false },
      luacid: { enabled: false },
      oracle: { enabled: false },
      konstant: { enabled: false },
      fission: {
        enabled: true,
        endpoint: "http://127.0.0.1:3004/decompile",
        options: {
          mode: "roblox",
          inferTypes: true,
          optimizeIR: false,
          inferRobloxTypes: true,
          autoNameVariables: true,
          omitFissionComments: false,
        },
      },
      custom: { enabled: false },
    },
    runtime: {
      overallTimeoutMs: 35000,
      adaptiveFallback: false,
      providerTimeoutsMs: { fission: 20000 },
    },
  });

  const result = await decompileBytecode(settings, {
    bytecodeBase64: bytecode.toString("base64"),
  });
  assert.equal(result.ok, true);
  assert.equal(result.providerId, "fission");
  assert.equal(result.source, "-- Decompiled with Fission\nreturn 1\n");
  assert.equal(receivedUrl, "http://127.0.0.1:3004/decompile");
  assert.deepEqual(JSON.parse(receivedBody), {
    mode: "roblox",
    bytecode: bytecode.toString("base64"),
    flags: {
      inferTypes: true,
      inferRobloxTypes: true,
      autoNameVariables: true,
    },
    timeout: 20,
  });
});

test("Fission sends fissionDebugNotes and appends returned notes as a comment", async (t) => {
  let receivedBody = "";
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    receivedBody = String(init?.body || "");
    return new Response(
      JSON.stringify({ ok: true, result: { decompilationOutput: "return 1\n", resultCode: "Success", debugNotes: "[CFA]\n- ]] tricky" } }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  });
  const settings = normalizeDecompilerSettingsInput({
    providerOrder: ["fission"],
    providers: {
      builtin: { enabled: false },
      luaexpert: { enabled: false },
      shiny: { enabled: false },
      luacid: { enabled: false },
      oracle: { enabled: false },
      konstant: { enabled: false },
      fission: { enabled: true, endpoint: "http://127.0.0.1:3004/decompile", options: { fissionDebugNotes: true } },
      custom: { enabled: false },
    },
    runtime: { adaptiveFallback: false },
  });
  assert.equal(settings.providers.fission.options.fissionDebugNotes, true);

  const result = await decompileBytecode(settings, { bytecodeBase64: Buffer.from("x").toString("base64") });
  assert.equal(result.ok, true);
  assert.equal(JSON.parse(receivedBody).flags.fissionDebugNotes, true);
  assert.equal(result.source, "-- Decompiled with Fission\nreturn 1\n\n--[=[ Fission debug notes\n[CFA]\n- ]] tricky\n]=]\n");
});

test("Composite posts base64 bytecode with options as query parameters and reads source", async (t) => {
  let receivedUrl = "";
  let receivedInit = null;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    receivedUrl = String(url);
    receivedInit = init;
    return new Response(JSON.stringify({ ok: true, source: "return 1\n" }), { status: 200, headers: { "Content-Type": "application/json" } });
  });
  const settings = normalizeDecompilerSettingsInput({
    providerOrder: ["composite"],
    providers: {
      builtin: { enabled: false },
      luaexpert: { enabled: false },
      shiny: { enabled: false },
      luacid: { enabled: false },
      oracle: { enabled: false },
      konstant: { enabled: false },
      fission: { enabled: false },
      composite: { enabled: true, apiKey: "secret", options: { infer: "full", functionComments: true, telemetry: false } },
      custom: { enabled: false },
    },
    runtime: { adaptiveFallback: false },
  });
  const bytecodeBase64 = Buffer.from("x").toString("base64");
  const result = await decompileBytecode(settings, { bytecodeBase64 });
  assert.equal(result.ok, true);
  assert.equal(result.source, "-- Decompiled with Composite\nreturn 1\n");
  const url = new URL(receivedUrl);
  assert.equal(url.origin + url.pathname, "https://composite.mspaint.cc/decompile");
  assert.equal(url.searchParams.get("encoding"), "base64");
  assert.equal(url.searchParams.get("infer"), "full");
  assert.equal(url.searchParams.get("functionComments"), "true");
  assert.equal(url.searchParams.get("telemetry"), "false");
  assert.equal(receivedInit.body, bytecodeBase64);
  assert.equal(receivedInit.headers.Authorization, "Bearer secret");

  t.mock.method(globalThis, "fetch", async () => new Response(JSON.stringify({ ok: false, error: "body is not valid base64" }), { status: 400 }));
  const failed = await decompileBytecode(settings, { bytecodeBase64 });
  assert.equal(failed.ok, false);
  assert.match(failed.attempts.join("\n"), /body is not valid base64/);
});

test("Fission maps documented HTTP errors without treating missing source as success", async (t) => {
  t.mock.method(globalThis, "fetch", async () => {
    return new Response(JSON.stringify({ ok: false, error: "Invalid base64 encoding" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  });
  const settings = normalizeDecompilerSettingsInput({
    providerOrder: ["fission"],
    providers: {
      builtin: { enabled: false },
      luaexpert: { enabled: false },
      shiny: { enabled: false },
      luacid: { enabled: false },
      oracle: { enabled: false },
      konstant: { enabled: false },
      fission: { enabled: true, endpoint: "http://127.0.0.1:3004/decompile" },
      custom: { enabled: false },
    },
    runtime: { adaptiveFallback: false },
  });
  const failed = await decompileBytecode(settings, {
    bytecodeBase64: Buffer.from("bad").toString("base64"),
  });
  assert.equal(failed.ok, false);
  assert.match(failed.error ?? "", /HTTP 400: Invalid base64 encoding/);

  t.mock.method(globalThis, "fetch", async () => {
    return new Response(JSON.stringify({ ok: true, unexpected: true }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  });
  const protocol = await decompileBytecode(settings, {
    bytecodeBase64: Buffer.from("bad").toString("base64"),
  });
  assert.equal(protocol.ok, false);
  assert.match(protocol.error ?? "", /missing result/);
});

test("Fission transport failures do not put the provider in cooldown", () => {
  recordDecompilerProviderFailure({
    id: "fission",
    errorMessage: "fetch failed",
    runtime: DEFAULT_DECOMPILER_RUNTIME_SETTINGS,
    clientId: "fission-transport",
  });
  const settings = structuredClone(DEFAULT_DECOMPILER_SETTINGS);
  settings.providers.fission.enabled = true;
  settings.providerOrder = ["fission"];
  assert.deepEqual(
    resolveDecompilerProviders(settings, { clientId: "fission-transport" }).orderedProviders,
    ["fission"]
  );
});

test("placeholder decompiler output is not stored in the script source cache", () => {
  const id = identity("placeholder-cache");
  upsertScriptSources(id, {
    scripts: [
      {
        debugId: "bad",
        path: "ArchivesClock",
        source: "-- failed to decompile script or decompiler server not active",
        scriptHash: "poison",
      },
      { debugId: "good", path: "Ok", source: "return 1", scriptHash: "ok" },
    ],
  });
  assert.equal(getCachedScriptSourcesByScriptHash(id, ["poison"]).length, 0);
  assert.equal(getCachedScriptSourcesByScriptHash(id, ["ok"])[0]?.source, "return 1");
  assert.equal(getScriptSourceIndex(id).scripts.length, 1);
  clearScriptSourceIndex(id.clientId);
});

test("placeholder decompiler output is not stored as source", async (t) => {
  t.mock.method(globalThis, "fetch", async () => {
    return new Response(
      JSON.stringify({
        ok: true,
        result: {
          decompilationOutput: "-- failed to decompile script or decompiler server not active",
          resultCode: "Success",
        },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  });
  const settings = normalizeDecompilerSettingsInput({
    providerOrder: ["fission"],
    providers: {
      builtin: { enabled: false },
      luaexpert: { enabled: false },
      shiny: { enabled: false },
      luacid: { enabled: false },
      oracle: { enabled: false },
      konstant: { enabled: false },
      fission: { enabled: true, endpoint: "http://127.0.0.1:3004/decompile" },
      custom: { enabled: false },
    },
    runtime: { adaptiveFallback: false },
  });
  const result = await decompileBytecode(settings, {
    bytecodeBase64: Buffer.from("script").toString("base64"),
  });
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /failed to decompile script or decompiler server not active/);
});
