import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { parse } from "jsonc-parser";
import { migrateAdapterConfig, getAdapterMigrationStatus, migrateNativeAdapter } from "../src/shared/native-adapter-migration.mjs";
import { mcpServerEntry } from "../src/shared/mcp-recipe.mjs";

const root = path.resolve("/tmp/roblox-mcp");
const entry = path.join(root, "dist/index.js");
const legacy = { command: "node", args: [entry, "--server-name", "custom", "--baseurl", "https://remote.example"], env: { KEEP: "yes" }, disabled: true };

test("JSONC migration preserves comments, options and other installations", () => {
  const other = { command: "node", args: [path.join(root, "other/dist/index.js")] };
  const source = `// keep this comment\n${JSON.stringify({ mcpServers: { custom: legacy, other } }, null, 2)}`;
  const result = migrateAdapterConfig(source, "mcpServersJson", root);
  assert.equal(result.count, 1);
  assert.ok(result.text.startsWith("// keep this comment\n"));
  const migrated = parse(result.text);
  assert.deepEqual(migrated.mcpServers.custom, { ...legacy, command: mcpServerEntry(root), args: legacy.args.slice(1) });
  assert.deepEqual(migrated.mcpServers.other, other);
  assert.equal(migrateAdapterConfig(result.text, "mcpServersJson", root).count, 0);
});

test("OpenCode command arrays and Claude project configurations migrate", () => {
  const source = JSON.stringify({ mcp: { custom: { command: ["node", ...legacy.args], enabled: true } }, projects: { demo: { mcpServers: { custom: legacy } } } });
  const result = migrateAdapterConfig(source, "opencodeJson", root);
  assert.equal(result.count, 2);
  const migrated = JSON.parse(result.text);
  assert.deepEqual(migrated.mcp.custom.command, [mcpServerEntry(root), ...legacy.args.slice(1)]);
  assert.deepEqual(migrated.projects.demo.mcpServers.custom.env, legacy.env);
});

for (const kind of ["codexToml", "vibeToml"]) {
  test(`${kind} migration preserves other sections and environment settings`, () => {
    const header = kind === "codexToml" ? "[mcp_servers.custom]" : '[[mcp_servers]]\nname = "custom"';
    const source = `# keep\n${header}\ncommand = "node"\nargs = ${JSON.stringify(legacy.args)}\n\n[mcp_servers.custom.env]\nKEEP = "yes"\n\n[unrelated]\ncommand = "node"\n`;
    const result = migrateAdapterConfig(source, kind, root);
    assert.equal(result.count, 1);
    assert.ok(result.text.includes(`command = ${JSON.stringify(mcpServerEntry(root))}\n`));
    assert.ok(result.text.includes(`args = ${JSON.stringify(legacy.args.slice(1))}\n\n[mcp_servers.custom.env]`));
    assert.ok(result.text.endsWith('[unrelated]\ncommand = "node"\n'));
    assert.equal(migrateAdapterConfig(result.text, kind, root).count, 0);
  });
}

for (const kind of ["continueYaml", "gooseYaml"]) {
  test(`${kind} migrates installer-owned blocks`, () => {
    const source = `# custom:start\nmcpServers:\n  - name: custom\n    command: node\n    args:\n${legacy.args.map((arg) => `      - ${JSON.stringify(arg)}\n`).join("")}    enabled: true\n# custom:end\n# unrelated\n`;
    const result = migrateAdapterConfig(source, kind, root);
    assert.equal(result.count, 1);
    assert.ok(result.text.includes(`    command: ${JSON.stringify(mcpServerEntry(root))}\n`));
    assert.ok(!result.text.includes(JSON.stringify(entry)));
    assert.ok(result.text.includes('      - "--baseurl"\n'));
    assert.ok(result.text.endsWith('    enabled: true\n# custom:end\n# unrelated\n'));
  });
}

async function fixture(t) {
  const serverRoot = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "mcp-native-migration-")));
  t.after(() => fs.rm(serverRoot, { recursive: true, force: true }));
  const configPath = path.join(serverRoot, "config.json");
  const source = JSON.stringify({ mcpServers: { custom: { ...legacy, args: [path.join(serverRoot, "dist/index.js"), ...legacy.args.slice(1)] } } });
  await fs.writeFile(configPath, source);
  return { serverRoot, configPath, source, configs: [{ name: "Cursor", path: configPath, kind: "mcpServersJson" }] };
}

test("migration builds before editing, backs up originals and reports completion", async (t) => {
  const context = await fixture(t);
  assert.equal((await getAdapterMigrationStatus(context)).available, true);
  let built = false;
  const result = await migrateNativeAdapter({ ...context, build: async () => {
    assert.equal(await fs.readFile(context.configPath, "utf8"), context.source);
    await fs.mkdir(path.join(context.serverRoot, "dist"));
    await fs.writeFile(mcpServerEntry(context.serverRoot), "binary", { mode: 0o755 });
    built = true;
  } });
  assert.equal(built, true);
  assert.equal(result.migrated.length, 1);
  assert.equal(await fs.readFile(result.migrated[0].backupPath, "utf8"), context.source);
  assert.equal((await getAdapterMigrationStatus(context)).available, false);
});

test("failed native builds leave configurations untouched", async (t) => {
  const context = await fixture(t);
  await assert.rejects(migrateNativeAdapter({ ...context, build: async () => { throw new Error("cargo missing"); } }), /cargo missing/);
  assert.equal(await fs.readFile(context.configPath, "utf8"), context.source);
  assert.deepEqual(await fs.readdir(context.serverRoot), ["config.json"]);
});

test("installer writes direct native commands for JSON, TOML and YAML harnesses", async (t) => {
  const context = await fixture(t);
  await fs.mkdir(path.join(context.serverRoot, "dist"));
  await fs.writeFile(mcpServerEntry(context.serverRoot), "native", { mode: 0o755 });
  const { promisify } = await import("node:util");
  const { execFile } = await import("node:child_process");
  const execute = promisify(execFile);
  const installer = path.resolve(import.meta.dirname, "../scripts/install-harnesses.mjs");
  await execute(process.execPath, [installer, "--install-only", "--yes", "--plain", "--no-restart-harnesses", "--harnesses", "codex,cursor,opencode,continue,goose,mistral-vibe"], {
    cwd: context.serverRoot,
    env: { ...process.env, HOME: context.serverRoot, USERPROFILE: context.serverRoot, XDG_CONFIG_HOME: path.join(context.serverRoot, ".config") },
  });
  const binary = mcpServerEntry(context.serverRoot);
  const codex = await fs.readFile(path.join(context.serverRoot, ".codex/config.toml"), "utf8");
  assert.ok(codex.includes(`command = ${JSON.stringify(binary)}`));
  assert.ok(codex.includes('args = ["--server-name", "roblox-mcp"]'));
  const cursor = JSON.parse(await fs.readFile(path.join(context.serverRoot, ".cursor/mcp.json"), "utf8"));
  assert.equal(cursor.mcpServers["roblox-mcp"].command, binary);
  assert.deepEqual(cursor.mcpServers["roblox-mcp"].args, ["--server-name", "roblox-mcp"]);
  const opencode = JSON.parse(await fs.readFile(path.join(context.serverRoot, ".config/opencode/opencode.json"), "utf8"));
  assert.deepEqual(opencode.mcp["roblox-mcp"].command, [binary, "--server-name", "roblox-mcp"]);
  const yaml = await fs.readFile(path.join(context.serverRoot, ".continue/config.yaml"), "utf8");
  assert.ok(yaml.includes(`command: ${JSON.stringify(binary)}`));
  assert.ok(!yaml.includes("index.js"));
  const vibe = await fs.readFile(path.join(context.serverRoot, ".vibe/config.toml"), "utf8");
  assert.ok(vibe.includes(`command = ${JSON.stringify(binary)}`));
});
