import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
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
const portIndex = process.argv.indexOf("--port");
const port = portIndex < 0 ? 3000 : Number(process.argv[portIndex + 1]);
http.createServer((req, res) => {
  if (req.url === "/decompile") res.statusCode = 405;
  res.end(JSON.stringify({ version: ${JSON.stringify(version)}, pid: process.pid }));
}).listen(port, "127.0.0.1");
`;
}

test("local decompiler setup installs changed binaries and restarts only their managed servers", {
  skip: process.platform === "win32" || !["arm64", "x64"].includes(process.arch),
}, async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "mcp-decompiler-update-"));
  t.mock.method(os, "homedir", () => home);
  const { GET, POST, ensureLocalDecompilerProviderRunning } = await import("../dist/http/routes/api/decompiler-settings/setup.js");
  const { acquireProcessLease, stopManagedLocalProvider, LOCAL_PROCESS_LIFETIME_PATHS } = await import("../dist/decompiler/local-process-lifetime.js");
  const config = path.join(home, ".roblox-mcp");
  const manifest = path.join(config, "decompiler-installs.json");
  assert.equal(acquireProcessLease(process.pid, ""), true);
  t.after(() => fs.rm(home, { recursive: true, force: true }));

  let latestTovekTag = "v2.7";
  t.mock.method(https, "request", (_url, _options, callback) => {
    const req = new EventEmitter();
    req.setTimeout = () => req;
    req.end = () => queueMicrotask(() => callback({ resume() {}, headers: { location: `https://github.com/Kiet1308/Tovek/releases/tag/${latestTovekTag}` } }));
    return req;
  });

  async function archive(contents, url) {
    const name = new URL(url).pathname.split("/").at(-1).replace(/\.tar\.gz$/, "");
    const directory = await fs.mkdtemp(path.join(home, "archive-"));
    try {
      await fs.mkdir(path.join(directory, name));
      await fs.writeFile(path.join(directory, name, "web-server"), contents);
      await fs.writeFile(path.join(directory, name, "LICENSE.txt"), "MIT test license");
      const target = path.join(directory, "release.tar.gz");
      execFileSync("tar", ["-czf", target, "-C", directory, name]);
      return await fs.readFile(target);
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  }

  let release = binary("v1");
  let downloadError = null;
  let abortDownload = false;
  t.mock.method(https, "get", (url, callback) => {
    const req = new EventEmitter();
    req.setTimeout = () => req;
    queueMicrotask(() => {
      if (downloadError) return req.emit("error", downloadError);
      const response = Readable.from((async function* () {
        yield url.endsWith(".tar.gz") ? await archive(release, url) : Buffer.from(release);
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

  for (const provider of ["fission", "shiny", "tovek"]) {
    await t.test(provider, async (t) => {
      const port = provider === "tovek" ? 3000 : await availablePort();
      const stopPort = provider === "tovek" ? null : port;
      if (provider === "tovek") {
        const probe = net.createServer();
        const available = await new Promise((resolve) => {
          probe.once("error", () => resolve(false));
          probe.listen(3000, "127.0.0.1", () => probe.close(() => resolve(true)));
        });
        if (!available) return t.skip("Tovek's fixed port 3000 is already in use");
      }
      release = binary("v1");
      const [installed, concurrent] = provider === "tovek"
        ? await Promise.all([setup(provider, port), setup(provider, port)])
        : [await setup(provider, port), null];
      if (concurrent) {
        assert.equal(concurrent.ok, true, concurrent.error);
        assert.equal(concurrent.alreadyRunning, true);
        assert.equal(concurrent.started, false);
      }
      assert.equal(installed.ok, true, installed.error);
      assert.equal(installed.started, true);
      if (provider === "tovek") {
        assert.equal(installed.version, "v2.7");
        assert.equal(await fs.readFile(path.join(installed.repoPath, "LICENSE.txt"), "utf8"), "MIT test license");
        assert.equal(installed.runCommand.includes("--port"), false);
        let status;
        await GET({ socket: { remoteAddress: "127.0.0.1" } }, {
          writeHead() {}, end(value) { status = JSON.parse(value); },
        }, new URL("http://localhost/api/decompiler-settings/setup?provider=tovek"));
        assert.equal(status.serverRunning, true);
        assert.equal(status.version, "v2.7");
        assert.equal(status.latestVersion, "v2.7");
        assert.match(status.assetUrl, /Tovek-V2\.7-/);
        const invalidPort = await setup(provider, await availablePort());
        assert.equal(invalidPort.status, 500);
        assert.match(invalidPort.error, /listens on port 3000/);
      }
      const original = await runningServer(port);
      const originalFile = await fs.stat(installed.binaryPath);
      t.after(() => stopManagedLocalProvider(installed.binaryPath, stopPort));

      const unchanged = await setup(provider, port);
      assert.equal(unchanged.alreadyRunning, true);
      assert.equal(unchanged.started, false);
      assert.match(unchanged.output, /same SHA-256 hash/);
      assert.deepEqual(await runningServer(port), original);
      assert.equal((await fs.stat(installed.binaryPath)).ino, originalFile.ino);

      release = binary("v2");
      if (provider === "tovek") latestTovekTag = "v2.8";
      const updated = await setup(provider, port);
      assert.equal(updated.status, 200, updated.error);
      assert.equal(updated.started, true);
      if (provider === "tovek") assert.equal(updated.version, "v2.8");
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
      assert.equal(stopManagedLocalProvider(installed.binaryPath, stopPort), true);
      release = binary("v2");
      const restarted = provider === "tovek"
        ? await ensureLocalDecompilerProviderRunning(provider)
        : await setup(provider, port);
      assert.equal(restarted.started, true, restarted.error);
      if (provider !== "tovek") assert.match(restarted.output, /same SHA-256 hash/);
      assert.equal((await runningServer(port)).version, "v2");
      assert.equal(stopManagedLocalProvider(installed.binaryPath, stopPort), true);
      if (provider === "tovek") {
        const occupant = http.createServer((_req, res) => res.end("other server"));
        await new Promise((resolve) => occupant.listen(3000, "127.0.0.1", resolve));
        try {
          const conflict = await setup(provider, 3000);
          assert.equal(conflict.status, 500);
          assert.match(conflict.error, /port 3000.*already in use/);
          assert.equal(await fs.readFile(installed.binaryPath, "utf8"), binary("v2"));
        } finally {
          await new Promise((resolve) => occupant.close(resolve));
        }
      }
    });
  }
});
