import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import test from "node:test";

async function availablePort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function runningServer(port) {
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      return await new Promise((resolve, reject) => {
        http.get(`http://127.0.0.1:${port}/health`, (res) => {
          let body = "";
          res.on("data", (chunk) => { body += chunk; });
          res.on("end", () => resolve(JSON.parse(body)));
        }).on("error", reject);
      });
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  assert.fail(`Server did not start on port ${port}`);
}

function binary(version) {
  return `#!${process.execPath}
const http = require("node:http");
const port = Number(process.argv[process.argv.indexOf("--port") + 1]);
http.createServer((req, res) => res.end(JSON.stringify({ version: ${JSON.stringify(version)}, pid: process.pid }))).listen(port, "127.0.0.1");
`;
}

test("local decompiler setup installs changed binaries and restarts only their managed servers", {
  skip: process.platform === "win32" || !["arm64", "x64"].includes(process.arch),
}, async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "mcp-decompiler-update-"));
  t.mock.method(os, "homedir", () => home);
  const { POST } = await import("../dist/http/routes/api/decompiler-settings/setup.js");
  const { startManagedLocalProvider } = await import("../dist/decompiler/local-provider-process.js");
  const { acquireProcessLease, stopManagedLocalProvider, LOCAL_PROCESS_LIFETIME_PATHS } = await import("../dist/decompiler/local-process-lifetime.js");
  const config = path.join(home, ".roblox-mcp");
  const manifest = path.join(config, "decompiler-installs.json");
  assert.equal(acquireProcessLease(process.pid, ""), true);
  t.after(() => fs.rm(home, { recursive: true, force: true }));

  let release = binary("v1");
  let downloadError = null;
  let abortDownload = false;
  t.mock.method(https, "get", (_url, callback) => {
    const req = new EventEmitter();
    req.setTimeout = () => req;
    queueMicrotask(() => {
      if (downloadError) return req.emit("error", downloadError);
      const response = Readable.from((async function* () {
        yield Buffer.from(release);
        if (abortDownload) throw new Error("release download interrupted");
      })());
      response.statusCode = 200;
      response.headers = {};
      callback(response);
    });
    return req;
  });

  async function setup(provider, port) {
    const req = Readable.from([JSON.stringify({ provider, endpoint: `http://{{BridgeHost}}:${port}/decompile` })]);
    req.socket = { remoteAddress: "127.0.0.1" };
    let status;
    let body;
    await POST(req, { writeHead(code) { status = code; }, end(value) { body = JSON.parse(value); } });
    return { status, ...body };
  }

  for (const provider of ["fission", "shiny"]) {
    await t.test(provider, async () => {
      const port = await availablePort();
      release = binary("v1");
      const installed = await setup(provider, port);
      assert.equal(installed.ok, true, installed.error);
      assert.equal(installed.started, true);
      const original = await runningServer(port);
      const originalFile = await fs.stat(installed.binaryPath);
      t.after(() => stopManagedLocalProvider(installed.binaryPath, port));

      const unchanged = await setup(provider, port);
      assert.equal(unchanged.alreadyRunning, true);
      assert.equal(unchanged.started, false);
      assert.match(unchanged.output, /same SHA-256 hash/);
      assert.deepEqual(await runningServer(port), original);
      assert.equal((await fs.stat(installed.binaryPath)).ino, originalFile.ino);

      release = binary("v2");
      const updated = await setup(provider, port);
      assert.equal(updated.status, 200, updated.error);
      assert.equal(updated.started, true);
      assert.equal(updated.alreadyRunning, false);
      assert.match(updated.output, /hash changed; restarting/);
      const replacement = await runningServer(port);
      assert.equal(replacement.version, "v2");
      assert.notEqual(replacement.pid, original.pid);
      assert.equal(await fs.readFile(installed.binaryPath, "utf8"), release);
      assert.equal(JSON.parse(await fs.readFile(manifest, "utf8")).providers[provider].port, port);

      downloadError = new Error("download unavailable");
      const failedDownload = await setup(provider, port);
      downloadError = null;
      assert.equal(failedDownload.alreadyRunning, true);
      assert.match(failedDownload.output, /download unavailable/);
      assert.deepEqual(await runningServer(port), replacement);

      release = binary("v3");
      abortDownload = true;
      const interrupted = await setup(provider, port);
      abortDownload = false;
      assert.equal(interrupted.alreadyRunning, true);
      assert.match(interrupted.output, /release download interrupted/);
      assert.equal(await fs.readFile(installed.binaryPath, "utf8"), binary("v2"));
      assert.deepEqual(await runningServer(port), replacement);

      const trackedFile = path.join(LOCAL_PROCESS_LIFETIME_PATHS.providers, `${replacement.pid}.json`);
      const tracked = await fs.readFile(trackedFile);
      await fs.rm(trackedFile);
      try {
        const unowned = await setup(provider, port);
        assert.equal(unowned.status, 500);
        assert.match(unowned.error, /Could not stop the managed/);
        assert.deepEqual(await runningServer(port), replacement);
        assert.equal(await fs.readFile(installed.binaryPath, "utf8"), binary("v2"));
      } finally {
        await fs.writeFile(trackedFile, tracked);
      }
      assert.equal((await fs.readdir(installed.repoPath)).some((file) => file.endsWith(".download")), false);
      assert.equal(stopManagedLocalProvider(installed.binaryPath, port), true);
      release = binary("v2");
      const restarted = await setup(provider, port);
      assert.equal(restarted.started, true, restarted.error);
      assert.match(restarted.output, /same SHA-256 hash/);
      assert.equal((await runningServer(port)).version, "v2");
      assert.equal(stopManagedLocalProvider(installed.binaryPath, port), true);
    });
  }
});
