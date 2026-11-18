import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import test from "node:test";
import { pathToFileURL } from "node:url";

const repoRoot = path.resolve(import.meta.dirname, "..");
const coreEntry = path.join(repoRoot, "dist", "core.js");
const adapterEntry = path.join(repoRoot, "dist", "index.js");

async function availablePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const { port } = address;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function waitForCore(url, predicate = () => true) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${url}/api/server-info`);
      if (response.ok) {
        const data = await response.json();
        if (data.architecture === "background-core" && predicate(data)) return data;
      }
    } catch {
      // The core is still starting.
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("Background core did not reach the expected state.");
}

function createMessageReader(stream) {
  const lines = readline.createInterface({ input: stream });
  const queue = [];
  const waiters = [];

  lines.on("line", (line) => {
    const message = JSON.parse(line);
    const waiter = waiters.shift();
    if (waiter) waiter.resolve(message);
    else queue.push(message);
  });
  lines.on("close", () => {
    for (const waiter of waiters.splice(0)) {
      waiter.reject(new Error("Adapter stdout closed."));
    }
  });

  return () => {
    const message = queue.shift();
    if (message) return Promise.resolve(message);
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        const index = waiters.findIndex((waiter) => waiter.resolve === complete);
        if (index >= 0) waiters.splice(index, 1);
        reject(new Error("Timed out waiting for an adapter response."));
      }, 10_000);
      const complete = (value) => {
        clearTimeout(timeout);
        resolve(value);
      };
      const fail = (error) => {
        clearTimeout(timeout);
        reject(error);
      };
      waiters.push({ resolve: complete, reject: fail });
    });
  };
}

function launchAdapter(environment, serverName, extraArgs = []) {
  const native = process.env.ROBLOX_MCP_TEST_NATIVE === "1";
  const adapter = spawn(
    native ? path.join(repoRoot, "dist", process.platform === "win32" ? "roblox-mcp-adapter.exe" : "roblox-mcp-adapter") : process.execPath,
    [...(native ? [] : [adapterEntry]), "--server-name", serverName, ...extraArgs],
    {
      cwd: repoRoot,
      env: environment,
      stdio: ["pipe", "pipe", "pipe"],
    }
  );
  adapter.stderr.on("data", (chunk) => {
    if (process.env.DEBUG_STDIO_ADAPTER_TEST) {
      process.stderr.write(chunk);
    }
  });
  return { adapter, nextMessage: createMessageReader(adapter.stdout) };
}

async function initializeAdapter(connection, id = 1) {
  connection.adapter.stdin.write(`${JSON.stringify({
    jsonrpc: "2.0",
    id,
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "adapter-test-client", version: "1.0.0" },
    },
  })}\n`);
  const initialization = await connection.nextMessage();
  connection.adapter.stdin.write(`${JSON.stringify({
    jsonrpc: "2.0",
    method: "notifications/initialized",
    params: {},
  })}\n`);
  return initialization;
}

async function nextResponseFor(connection, ids) {
  const expected = new Set(ids);
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const message = await connection.nextMessage();
    if (expected.has(message.id)) return message;
  }
  throw new Error(`Adapter did not return response ${ids.join(" or ")}.`);
}

function launchCore(environment) {
  const core = spawn(process.execPath, [coreEntry], {
    cwd: repoRoot,
    env: environment,
    stdio: ["ignore", "ignore", "pipe"],
  });
  core.stderr.on("data", (chunk) => {
    if (process.env.DEBUG_STDIO_ADAPTER_TEST) {
      process.stderr.write(chunk);
    }
  });
  return core;
}

async function launchCancellationProbeCore() {
  let slowStartedResolve;
  let cancellationResolve;
  const slowStarted = new Promise((resolve) => {
    slowStartedResolve = resolve;
  });
  const cancellationReceived = new Promise((resolve) => {
    cancellationResolve = resolve;
  });
  const server = http.createServer((request, response) => {
    if (request.url === "/api/server-info") {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ architecture: "background-core" }));
      return;
    }
    if (request.url !== "/mcp") {
      response.writeHead(404);
      response.end();
      return;
    }
    if (request.method === "GET") {
      response.writeHead(405);
      response.end();
      return;
    }
    if (request.method === "DELETE") {
      response.writeHead(200);
      response.end();
      return;
    }

    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => {
      body += chunk;
    });
    request.on("end", () => {
      const message = JSON.parse(body);
      const headers = {
        "Content-Type": "application/json",
        "Mcp-Session-Id": "cancellation-probe",
      };
      if (message.method === "initialize") {
        response.writeHead(200, headers);
        response.end(JSON.stringify({
          jsonrpc: "2.0",
          id: message.id,
          result: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            serverInfo: { name: "probe-core", version: "1.0.0" },
          },
        }));
        return;
      }
      if (message.method === "notifications/initialized") {
        response.writeHead(202, headers);
        response.end();
        return;
      }
      if (message.method === "probe/slow") {
        slowStartedResolve();
        setTimeout(() => {
          response.writeHead(200, headers);
          response.end(JSON.stringify({
            jsonrpc: "2.0",
            id: message.id,
            result: { completed: true },
          }));
        }, 800);
        return;
      }
      if (message.method === "notifications/cancelled") {
        cancellationResolve();
        response.writeHead(202, headers);
        response.end();
        return;
      }
      response.writeHead(400);
      response.end();
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return {
    server,
    url: `http://127.0.0.1:${address.port}`,
    slowStarted,
    cancellationReceived,
  };
}

async function launchUpdateLock(home) {
  const statusModule = pathToFileURL(
    path.join(repoRoot, "src", "shared", "update-status.mjs")
  ).href;
  const source = `
    const status = await import(${JSON.stringify(statusModule)});
    await status.acquireUpdateLock("adapter-cutover-test");
    console.log("locked");
    process.stdin.resume();
    process.stdin.once("end", async () => {
      await status.releaseUpdateLock("adapter-cutover-test");
      process.exit(0);
    });
  `;
  const holder = spawn(
    process.execPath,
    ["--input-type=module", "-e", source],
    {
      env: { ...process.env, HOME: home, USERPROFILE: home },
      stdio: ["pipe", "pipe", "pipe"],
    }
  );
  const output = readline.createInterface({ input: holder.stdout });
  await new Promise((resolve, reject) => {
    holder.once("error", reject);
    output.once("line", (line) => {
      if (line === "locked") resolve();
      else reject(new Error(`Unexpected lock-holder output: ${line}`));
    });
  });
  return holder;
}

test("concurrent stdio adapters start and share one background core", async (t) => {
  const port = await availablePort();
  const coreUrl = `http://127.0.0.1:${port}`;
  const environment = { ...process.env, ROBLOX_MCP_PORT: String(port) };
  const first = launchAdapter(environment, "first-adapter");
  const second = launchAdapter(environment, "second-adapter");
  let corePid;
  t.after(() => {
    first.adapter.kill("SIGTERM");
    second.adapter.kill("SIGTERM");
    if (corePid) {
      try { process.kill(corePid, "SIGTERM"); } catch {}
    }
  });

  const [firstInit, secondInit] = await Promise.all([
    initializeAdapter(first, 1),
    initializeAdapter(second, 2),
  ]);
  assert.equal(firstInit.result.serverInfo.name, "first-adapter");
  assert.equal(secondInit.result.serverInfo.name, "second-adapter");

  const info = await waitForCore(coreUrl, (data) => data.mcpSessionCount === 2);
  corePid = info.pid;
  assert.equal(info.mcpSessionCount, 2);

  const statusResponse = await fetch(`${coreUrl}/api/status`);
  assert.equal(statusResponse.status, 200);
  const status = await statusResponse.json();
  assert.equal(status.relayPeers, 2);
  assert.equal(status.relayClients, 2);
  assert.equal(status.mcpSessions, 2);
  assert.equal(status.legacyRelayClients, 0);
});

test("--baseurl connects the stdio adapter directly to a remote background core", async (t) => {
  const remotePort = await availablePort();
  const unusedLocalPort = await availablePort();
  const remoteUrl = `http://127.0.0.1:${remotePort}`;
  const core = launchCore({ ...process.env, ROBLOX_MCP_PORT: String(remotePort) });
  const adapterEnvironment = {
    ...process.env,
    ROBLOX_MCP_PORT: String(unusedLocalPort),
  };
  await waitForCore(remoteUrl);
  const connection = launchAdapter(
    adapterEnvironment,
    "remote-adapter",
    ["--baseurl", remoteUrl]
  );
  t.after(() => {
    connection.adapter.kill("SIGTERM");
    core.kill("SIGTERM");
  });

  const initialization = await initializeAdapter(connection);
  assert.equal(initialization.result.serverInfo.name, "remote-adapter");
  const remoteInfo = await waitForCore(
    remoteUrl,
    (data) => data.mcpSessionCount === 1
  );
  assert.equal(remoteInfo.mcpSessionCount, 1);
  await assert.rejects(
    fetch(`http://127.0.0.1:${unusedLocalPort}/api/server-info`, {
      signal: AbortSignal.timeout(500),
    })
  );
});

test("an established --baseurl adapter stays on the remote host through core replacement", async (t) => {
  const remotePort = await availablePort();
  const unusedLocalPort = await availablePort();
  const remoteUrl = `http://127.0.0.1:${remotePort}`;
  let core = launchCore({ ...process.env, ROBLOX_MCP_PORT: String(remotePort) });
  const adapterEnvironment = {
    ...process.env,
    ROBLOX_MCP_PORT: String(unusedLocalPort),
    ROBLOX_MCP_UPDATE_CUTOVER_TIMEOUT_MS: "3000",
  };
  await waitForCore(remoteUrl);
  const connection = launchAdapter(
    adapterEnvironment,
    "persistent-remote-adapter",
    ["--baseurl", remoteUrl]
  );
  t.after(() => {
    connection.adapter.kill("SIGTERM");
    core.kill("SIGTERM");
  });
  await initializeAdapter(connection);

  core.kill("SIGTERM");
  await new Promise((resolve) => core.once("close", resolve));
  core = launchCore({ ...process.env, ROBLOX_MCP_PORT: String(remotePort) });
  await waitForCore(remoteUrl);

  connection.adapter.stdin.write(`${JSON.stringify({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/list",
    params: {},
  })}\n`);
  let tools = await nextResponseFor(connection, [2]);
  if (tools.error) {
    assert.equal(tools.id, 2);
    assert.equal(tools.error.code, -32001);
    connection.adapter.stdin.write(`${JSON.stringify({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/list",
      params: {},
    })}\n`);
    tools = await nextResponseFor(connection, [3]);
  }
  assert.ok(tools.id === 2 || tools.id === 3);
  assert.ok(tools.result.tools.some((tool) => tool.name === "execute"));
  await assert.rejects(
    fetch(`http://127.0.0.1:${unusedLocalPort}/api/server-info`, {
      signal: AbortSignal.timeout(500),
    })
  );
});

test("an idle adapter proactively recreates its session after core replacement", async (t) => {
  const port = await availablePort();
  const coreUrl = `http://127.0.0.1:${port}`;
  const environment = {
    ...process.env,
    ROBLOX_MCP_PORT: String(port),
    ROBLOX_MCP_CORE_URL: coreUrl,
    ROBLOX_MCP_CORE_MONITOR_INTERVAL_MS: "100",
  };
  let core = launchCore(environment);
  await waitForCore(coreUrl);
  const connection = launchAdapter(environment, "idle-reconnect-adapter");
  t.after(() => {
    connection.adapter.kill("SIGTERM");
    core.kill("SIGTERM");
  });
  await initializeAdapter(connection);
  await waitForCore(coreUrl, (data) => data.mcpSessionCount === 1);

  core.kill("SIGTERM");
  await new Promise((resolve) => core.once("close", resolve));
  core = launchCore(environment);
  await waitForCore(coreUrl);

  const reconnected = await waitForCore(
    coreUrl,
    (data) => data.mcpSessionCount === 1
  );
  assert.equal(reconnected.mcpSessionCount, 1);
});

test("--baseurl falls back to one local background core when the remote is unavailable", async (t) => {
  const unavailableRemotePort = await availablePort();
  const localPort = await availablePort();
  const localUrl = `http://127.0.0.1:${localPort}`;
  const environment = { ...process.env, ROBLOX_MCP_PORT: String(localPort) };
  const connection = launchAdapter(
    environment,
    "fallback-adapter",
    ["--baseurl", `http://127.0.0.1:${unavailableRemotePort}`]
  );
  let corePid;
  t.after(() => {
    connection.adapter.kill("SIGTERM");
    if (corePid) {
      try { process.kill(corePid, "SIGTERM"); } catch {}
    }
  });

  const initialization = await initializeAdapter(connection);
  assert.equal(initialization.result.serverInfo.name, "fallback-adapter");
  const info = await waitForCore(localUrl);
  corePid = info.pid;
  assert.equal(info.architecture, "background-core");
});

test("adapter waits for an active update lock instead of racing to start the core", async (t) => {
  const port = await availablePort();
  const coreUrl = `http://127.0.0.1:${port}`;
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "roblox-mcp-cutover-"));
  const environment = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    ROBLOX_MCP_PORT: String(port),
    ROBLOX_MCP_UPDATE_CUTOVER_TIMEOUT_MS: "2000",
  };
  const lockHolder = await launchUpdateLock(home);
  const connection = launchAdapter(environment, "cutover-adapter");
  let core;
  t.after(async () => {
    const stopped = [connection.adapter, core].filter(Boolean).map((child) =>
      child.exitCode !== null || child.signalCode !== null
        ? Promise.resolve()
        : new Promise((resolve) => child.once("close", resolve))
    );
    connection.adapter.kill("SIGTERM");
    lockHolder.stdin.end();
    core?.kill("SIGTERM");
    await Promise.all(stopped);
    await fs.rm(home, { recursive: true, force: true });
  });

  const initializationPromise = initializeAdapter(connection);
  await new Promise((resolve) => setTimeout(resolve, 300));
  await assert.rejects(
    fetch(`${coreUrl}/api/server-info`, { signal: AbortSignal.timeout(300) })
  );

  core = launchCore(environment);
  await waitForCore(coreUrl);
  lockHolder.stdin.end();
  await new Promise((resolve) => lockHolder.once("close", resolve));

  const initialization = await initializationPromise;
  assert.equal(initialization.result.serverInfo.name, "cutover-adapter");
});

test("adapter reports an ambiguous interrupted request without replaying it", async (t) => {
  const port = await availablePort();
  const coreUrl = `http://127.0.0.1:${port}`;
  const environment = {
    ...process.env,
    ROBLOX_MCP_PORT: String(port),
    ROBLOX_MCP_CORE_URL: coreUrl,
  };
  let core = launchCore(environment);
  await waitForCore(coreUrl);
  const connection = launchAdapter(environment, "restart-adapter");
  t.after(() => {
    connection.adapter.kill("SIGTERM");
    core.kill("SIGTERM");
  });
  await initializeAdapter(connection);

  core.kill("SIGTERM");
  await new Promise((resolve) => core.once("close", resolve));
  core = launchCore(environment);
  await waitForCore(coreUrl);

  connection.adapter.stdin.write(`${JSON.stringify({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/list",
    params: {},
  })}\n`);
  const interrupted = await connection.nextMessage();
  assert.equal(interrupted.id, 2);
  assert.equal(interrupted.error.code, -32001);
  assert.match(interrupted.error.message, /did not retry it automatically/);

  connection.adapter.stdin.write(`${JSON.stringify({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/list",
    params: {},
  })}\n`);
  const tools = await connection.nextMessage();
  assert.equal(tools.id, 3);
  assert.ok(tools.result.tools.some((tool) => tool.name === "list-clients"));
  assert.ok(tools.result.tools.some((tool) => tool.name === "execute"));
});

test("a healthy adapter transparently replaces an expired idle session", async (t) => {
  const port = await availablePort();
  const coreUrl = `http://127.0.0.1:${port}`;
  const environment = {
    ...process.env,
    ROBLOX_MCP_PORT: String(port),
    ROBLOX_MCP_CORE_URL: coreUrl,
    ROBLOX_MCP_SESSION_TTL_MS: "150",
  };
  const core = launchCore(environment);
  await waitForCore(coreUrl);
  const connection = launchAdapter(environment, "idle-adapter");
  t.after(() => {
    connection.adapter.kill("SIGTERM");
    core.kill("SIGTERM");
  });
  await initializeAdapter(connection);
  await waitForCore(coreUrl, (data) => data.mcpSessionCount === 0);

  connection.adapter.stdin.write(`${JSON.stringify({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/list",
    params: {},
  })}\n`);
  const tools = await connection.nextMessage();
  assert.equal(tools.id, 2);
  assert.ok(tools.result.tools.some((tool) => tool.name === "execute"));
});

test("cancellation notifications are not queued behind long-running requests", async (t) => {
  const probe = await launchCancellationProbeCore();
  const environment = {
    ...process.env,
    ROBLOX_MCP_CORE_URL: probe.url,
  };
  const connection = launchAdapter(environment, "cancellation-adapter");
  t.after(() => {
    connection.adapter.kill("SIGTERM");
    probe.server.close();
  });
  await initializeAdapter(connection);

  connection.adapter.stdin.write(`${JSON.stringify({
    jsonrpc: "2.0",
    id: 2,
    method: "probe/slow",
    params: {},
  })}\n`);
  await probe.slowStarted;
  connection.adapter.stdin.write(`${JSON.stringify({
    jsonrpc: "2.0",
    method: "notifications/cancelled",
    params: { requestId: 2, reason: "test" },
  })}\n`);
  await Promise.race([
    probe.cancellationReceived,
    new Promise((_, reject) => {
      setTimeout(() => reject(new Error("Cancellation was blocked by the slow request.")), 250);
    }),
  ]);

  const slowResult = await connection.nextMessage();
  assert.equal(slowResult.id, 2);
  assert.equal(slowResult.result.completed, true);
});

test("core expires an MCP session after an adapter is killed abruptly", async (t) => {
  const port = await availablePort();
  const coreUrl = `http://127.0.0.1:${port}`;
  const environment = {
    ...process.env,
    ROBLOX_MCP_PORT: String(port),
    ROBLOX_MCP_CORE_URL: coreUrl,
    ROBLOX_MCP_SESSION_TTL_MS: "150",
  };
  const core = launchCore(environment);
  await waitForCore(coreUrl);
  const connection = launchAdapter(environment, "expiring-adapter");
  t.after(() => {
    connection.adapter.kill("SIGTERM");
    core.kill("SIGTERM");
  });
  await initializeAdapter(connection);
  await waitForCore(coreUrl, (data) => data.mcpSessionCount === 1);

  connection.adapter.kill("SIGKILL");
  const expired = await waitForCore(coreUrl, (data) => data.mcpSessionCount === 0);
  assert.equal(expired.mcpSessionCount, 0);
});

test("native adapter forwards SSE messages and exits on SIGTERM with stdin open", async (t) => {
  let sessionDeleted = false;
  const requests = [];
  const server = http.createServer((request, response) => {
    if (request.url === "/api/server-info") {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ architecture: "background-core", instanceId: "sse-probe" }));
      return;
    }
    if (request.method === "DELETE") {
      sessionDeleted = true;
      response.writeHead(200).end();
      return;
    }
    if (request.method === "GET") {
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.write(`event: message\r\ndata: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/message", params: { data: "prêt" } })}\r\n\r\n`);
      return;
    }
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", () => {
      const message = JSON.parse(body);
      requests.push({ message, headers: request.headers });
      if (message.method === "initialize") {
        response.writeHead(200, { "Content-Type": "application/json", "Mcp-Session-Id": "sse-session" });
        response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: {
          protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "sse-probe", version: "1" },
        } }));
      } else if (message.method === "probe/sse") {
        response.writeHead(200, { "Content-Type": "text/event-stream" });
        const event = Buffer.from(`: keepalive\r\nevent: message\r\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { text: "réponse" } })}\r\n\r\n`);
        const split = event.indexOf(Buffer.from("é")) + 1;
        response.write(event.subarray(0, split));
        setTimeout(() => response.end(event.subarray(split)), 10);
      } else {
        response.writeHead(202).end();
      }
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const connection = launchAdapter({ ...process.env, ROBLOX_MCP_CORE_URL: `http://127.0.0.1:${server.address().port}` }, "sse-adapter");
  t.after(() => {
    connection.adapter.kill("SIGKILL");
    server.closeAllConnections();
    server.close();
  });
  await initializeAdapter(connection);
  const notification = await connection.nextMessage();
  assert.equal(notification.params.data, "prêt");
  connection.adapter.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: "sse-id", method: "probe/sse" })}\n`);
  const reply = await nextResponseFor(connection, ["sse-id"]);
  assert.equal(reply.result.text, "réponse");
  const forwarded = requests.find(({ message }) => message.method === "probe/sse");
  assert.equal(forwarded.headers["mcp-session-id"], "sse-session");
  assert.equal(forwarded.headers["mcp-protocol-version"], "2025-06-18");
  assert.equal(forwarded.headers["x-roblox-mcp-server-name"], "sse-adapter");
  const closed = new Promise((resolve) => connection.adapter.once("close", resolve));
  connection.adapter.kill("SIGTERM");
  await Promise.race([
    closed,
    new Promise((_, reject) => {
      const timeout = setTimeout(() => reject(new Error("Native adapter did not exit with stdin open.")), 5000);
      timeout.unref();
    }),
  ]);
  assert.equal(sessionDeleted, true);
});

for (const shutdown of ["SIGTERM", "EOF"]) {
  test(`native adapter exits on ${shutdown} immediately after initialization`, { timeout: 5000 }, async (t) => {
    const probe = await launchCancellationProbeCore();
    const connection = launchAdapter({ ...process.env, ROBLOX_MCP_CORE_URL: probe.url }, "shutdown-adapter");
    t.after(() => {
      connection.adapter.kill("SIGKILL");
      probe.server.closeAllConnections();
      probe.server.close();
    });
    await initializeAdapter(connection);
    const closed = new Promise((resolve) => connection.adapter.once("close", resolve));
    if (shutdown === "EOF") connection.adapter.stdin.end();
    else connection.adapter.kill(shutdown);
    assert.equal(await closed, 0);
  });
}

test("direct native adapter follows the active release pointer", { timeout: 10000 }, async (t) => {
  const probe = await launchCancellationProbeCore();
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "mcp-native-release-")));
  const release = path.join(root, ".roblox-mcp-releases", "current");
  const binaryName = process.platform === "win32" ? "roblox-mcp-adapter.exe" : "roblox-mcp-adapter";
  await fs.mkdir(path.join(root, "dist"), { recursive: true });
  await fs.mkdir(path.join(release, "dist"), { recursive: true });
  await fs.mkdir(path.join(release, "node_modules"));
  for (const directory of [root, release]) {
    await fs.copyFile(path.join(repoRoot, "dist", binaryName), path.join(directory, "dist", binaryName));
    await fs.chmod(path.join(directory, "dist", binaryName), 0o755);
  }
  await fs.writeFile(path.join(root, "dist/adapter.js"), 'throw new Error("The checkout helper must not run");');
  await fs.writeFile(path.join(release, "dist/core.js"), "");
  await fs.writeFile(path.join(release, "dist/adapter.js"), `process.stdout.write(JSON.stringify({url:${JSON.stringify(probe.url)}}));`);
  const pointerRelease = process.platform === "win32" ? release : path.join(root, ".roblox-mcp-releases", "alias");
  if (pointerRelease !== release) await fs.symlink(release, pointerRelease, "dir");
  await fs.writeFile(path.join(root, ".roblox-mcp-current.json"), JSON.stringify({ releaseRoot: pointerRelease }));
  const adapter = spawn(path.join(root, "dist", binaryName), ["--server-name", "native-release"], {
    env: { ...process.env, ROBLOX_MCP_SERVER_ROOT: root }, stdio: ["pipe", "pipe", "pipe"],
  });
  const connection = { adapter, nextMessage: createMessageReader(adapter.stdout) };
  t.after(async () => {
    const stopped = adapter.exitCode !== null || adapter.signalCode !== null ? Promise.resolve() : new Promise(resolve => adapter.once("close", resolve));
    adapter.kill("SIGTERM");
    await stopped;
    probe.server.closeAllConnections();
    probe.server.close();
    await fs.rm(root, { recursive: true, force: true });
  });
  const initialization = await initializeAdapter(connection);
  assert.equal(initialization.result.serverInfo.name, "probe-core");
});
