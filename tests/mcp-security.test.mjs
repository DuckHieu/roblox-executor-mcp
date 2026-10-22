import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { WebSocket, WebSocketServer } from "ws";
import { createMcpServer } from "../dist/mcp/server.js";
import { POST } from "../dist/http/routes/mcp.js";

test("MCP rejects excessive array elements and object keys before tool validation", async (t) => {
  const server = createMcpServer();
  const client = new Client({ name: "security-test", version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  t.after(async () => { await client.close(); await server.close(); });
  await server.connect(serverTransport);
  await client.connect(clientTransport);

  for (const extra of [Array(10_001).fill(0), Object.fromEntries(Array.from({ length: 10_001 }, (_, i) => [i, 0]))]) {
    const result = await client.callTool({ name: "list-clients", arguments: { extra } });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /maximum of 10000 elements/);
  }
  const result = await client.callTool({ name: "list-clients", arguments: {} });
  assert.ok(!result.isError);
});

test("MCP bounds request bytes for fixed-length and chunked requests", async (t) => {
  const server = http.createServer((req, res) => {
    POST(req, res).catch(() => { res.writeHead(500); res.end(); });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const port = server.address().port;

  async function request(chunks, headers = {}) {
    return new Promise((resolve, reject) => {
      const req = http.request({ hostname: "127.0.0.1", port, method: "POST", path: "/mcp", headers }, res => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", chunk => { body += chunk; });
        res.on("end", () => resolve({ status: res.statusCode, body }));
      });
      req.on("error", reject);
      for (const chunk of chunks) req.write(chunk);
      req.end();
    });
  }

  const limit = 1024 * 1024;
  const oversized = JSON.stringify({ value: "é".repeat(limit / 2) });
  for (const headers of [{ "Content-Length": Buffer.byteLength(oversized) }, { "Transfer-Encoding": "chunked" }]) {
    const response = await request([oversized.slice(0, 100), oversized.slice(100)], headers);
    assert.equal(response.status, 413);
    assert.match(response.body, /too large/i);
  }
  const exactLimit = JSON.stringify({ value: "x".repeat(limit - 12) });
  assert.equal(Buffer.byteLength(exactLimit), limit);
  assert.equal((await request([exactLimit])).status, 400);
  assert.equal((await request(['{"value":'])).status, 400);
  assert.equal((await request(['{}'])).status, 400);
});

test("MCP client does not forward headers or bodies across origins", async (t) => {
  let leakedRequests = 0;
  const target = http.createServer((req, res) => { leakedRequests++; req.resume(); res.writeHead(202); res.end(); });
  await new Promise(resolve => target.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => target.close(resolve)));
  const source = http.createServer((req, res) => {
    req.resume();
    res.writeHead(307, { Location: `http://127.0.0.1:${target.address().port}/mcp` });
    res.end();
  });
  await new Promise(resolve => source.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => source.close(resolve)));
  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${source.address().port}/mcp`), {
    requestInit: { headers: { "X-API-Key": "test-secret" } },
  });
  t.after(() => transport.close());
  await transport.start();
  await assert.rejects(transport.send({ jsonrpc: "2.0", method: "notifications/initialized" }));
  assert.equal(leakedRequests, 0);
});

test("WebSocket rejects excessive tiny fragments with default limits", { timeout: 5000 }, async (t) => {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  t.after(() => new Promise(resolve => { for (const socket of server.clients) socket.terminate(); server.close(resolve); }));
  await once(server, "listening");
  const rejected = once(server, "connection").then(([socket]) => once(socket, "error"));
  const client = new WebSocket(`ws://127.0.0.1:${server.address().port}`);
  t.after(() => client.terminate());
  await once(client, "open");
  for (let i = 0; i <= 16_384; i++) client.send(Buffer.from([0]), { fin: false });
  const [error] = await rejected;
  assert.equal(error.code, "WS_ERR_TOO_MANY_BUFFERED_PARTS");
});
