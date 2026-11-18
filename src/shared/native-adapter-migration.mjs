import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { parse, modify, applyEdits } from "jsonc-parser";
import { withFileTransaction } from "./atomic-json.mjs";
import { mcpServerEntry } from "./mcp-recipe.mjs";

const execute = promisify(execFile);

function nativeEntry(entry, serverRoot) {
  const command = Array.isArray(entry.command) ? entry.command[0] : entry.command;
  const args = Array.isArray(entry.command) ? entry.command.slice(1) : entry.args;
  if (typeof command !== "string" || !/^(node|bun)(\.exe)?$/i.test(path.basename(command)) || !Array.isArray(args)) return false;
  const index = args.findIndex((arg) => typeof arg === "string" && ["index.js", "adapter.js"].some((name) => path.resolve(arg) === path.join(serverRoot, "dist", name)));
  if (index < 0) return false;
  const remaining = args.slice(index + 1);
  if (Array.isArray(entry.command)) entry.command = [mcpServerEntry(serverRoot), ...remaining];
  else { entry.command = mcpServerEntry(serverRoot); entry.args = remaining; }
  return true;
}

export function migrateAdapterConfig(source, kind, serverRoot) {
  serverRoot = path.resolve(serverRoot);
  let count = 0;
  if (!/Toml$|Yaml$/.test(kind)) {
    const errors = [];
    const document = parse(source, errors, { allowTrailingComma: true });
    if (errors.length) throw new Error("Invalid JSON configuration.");
    let text = source;
    function visit(value, location = []) {
      if (!value || typeof value !== "object") return;
      if (nativeEntry(value, serverRoot)) {
        count += 1;
        for (const key of Array.isArray(value.command) ? ["command"] : ["command", "args"]) {
          text = applyEdits(text, modify(text, [...location, key], value[key], {}));
        }
      }
      for (const [key, child] of Object.entries(value)) visit(child, [...location, Array.isArray(value) ? Number(key) : key]);
    }
    visit(document);
    return { count, text };
  }
  if (/Toml$/.test(kind)) {
    const text = source.replace(/(^\[mcp_servers\.[^\n]+\]|^\[\[mcp_servers\]\])[^]*?(?=^\[|$(?![^]))/gm, (block) => {
      const command = block.match(/^command\s*=\s*("(?:[^"\\]|\\.)*"|'[^']*')[ \t]*\r?$/m);
      const args = block.match(/^args\s*=\s*(\[[^]*?\])[ \t]*\r?$/m);
      if (!command || !args) return block;
      const entry = { command: command[1].startsWith("'") ? command[1].slice(1, -1) : JSON.parse(command[1]), args: JSON.parse(args[1]) };
      if (!nativeEntry(entry, serverRoot)) return block;
      count += 1;
      return block.replace(command[0], `command = ${JSON.stringify(entry.command)}`).replace(args[0], `args = ${JSON.stringify(entry.args)}`);
    });
    return { count, text };
  }
  const text = source.replace(/# ([^\n]+):start\r?\n[^]*?# \1:end/g, (block) => {
    const command = block.match(/^(\s*)command:\s*(node|bun|"(?:[^"\\]|\\.)*")[ \t]*\r?$/m);
    const args = block.match(/^(\s*)args:\s*\n((?:\s+- [^\n]*\n)+)/m);
    if (!command || !args) return block;
    const entry = {
      command: command[2].startsWith('"') ? JSON.parse(command[2]) : command[2],
      args: args[2].trim().split(/\n/).map((line) => JSON.parse(line.trim().slice(2))),
    };
    if (!nativeEntry(entry, serverRoot)) return block;
    count += 1;
    return block.replace(command[0], `${command[1]}command: ${JSON.stringify(entry.command)}`)
      .replace(args[0], `${args[1]}args:\n${entry.args.map((arg) => `${args[1]}  - ${JSON.stringify(arg)}\n`).join("")}`);
  });
  return { count, text };
}

async function configurations(serverRoot) {
  const { stdout } = await execute(process.execPath, [path.join(serverRoot, "scripts/install-harnesses.mjs"), "--adapter-configs-json", "--plain"], {
    cwd: serverRoot, timeout: 30_000, maxBuffer: 1024 * 1024,
  });
  return JSON.parse(stdout);
}

export async function getAdapterMigrationStatus({ serverRoot, configs } = {}) {
  const targets = [];
  const errors = [];
  const seen = new Set();
  for (const config of configs || await configurations(serverRoot)) {
    try {
      const filePath = await fs.realpath(config.path);
      if (seen.has(filePath)) continue;
      seen.add(filePath);
      const source = await fs.readFile(filePath, "utf8");
      const result = migrateAdapterConfig(source, config.kind, serverRoot);
      if (result.count) targets.push({ ...config, path: filePath, count: result.count });
    } catch (error) {
      if (error.code !== "ENOENT") errors.push({ name: config.name, error: error.message });
    }
  }
  return { available: targets.length > 0, targets, errors };
}

export async function migrateNativeAdapter({ serverRoot, configs, build } = {}) {
  const status = await getAdapterMigrationStatus({ serverRoot, configs });
  if (!status.available) return { migrated: [], errors: status.errors };
  if (build) await build();
  else await execute(process.execPath, [path.join(serverRoot, "scripts/build-server.mjs")], {
    cwd: serverRoot, timeout: 10 * 60_000, maxBuffer: 10 * 1024 * 1024,
    env: { ...process.env, ROBLOX_MCP_DIST_DIR: path.join(serverRoot, "dist") },
  });
  await fs.access(mcpServerEntry(serverRoot), process.platform === "win32" ? 0 : 1);
  const migrated = [];
  for (const target of status.targets) {
    await withFileTransaction(target.path, async () => {
      const source = await fs.readFile(target.path, "utf8");
      const result = migrateAdapterConfig(source, target.kind, serverRoot);
      if (!result.count) return;
      const backupPath = `${target.path}.node-adapter-${Date.now()}.bak`;
      await fs.writeFile(backupPath, source, { flag: "wx", mode: 0o600 });
      const temporary = `${target.path}.${process.pid}.native.tmp`;
      try {
        const stat = await fs.stat(target.path);
        await fs.writeFile(temporary, result.text, { flag: "wx", mode: stat.mode & 0o777 });
        if (await fs.readFile(target.path, "utf8") !== source) throw new Error(`Configuration changed during migration: ${target.path}`);
        await fs.rename(temporary, target.path);
      } finally {
        await fs.rm(temporary, { force: true });
      }
      migrated.push({ name: target.name, path: target.path, backupPath });
    });
  }
  return { migrated, errors: status.errors };
}

export async function installServerRustToolchain(serverRoot) {
  const { stdout } = await execute(process.execPath, [path.join(serverRoot, "scripts/rust-toolchain.mjs"), "--install"], {
    cwd: serverRoot, timeout: 31 * 60_000, maxBuffer: 10 * 1024 * 1024,
  });
  return JSON.parse(stdout);
}

export async function serverRustToolchainStatus(serverRoot) {
  const { stdout } = await execute(process.execPath, [path.join(serverRoot, "scripts/rust-toolchain.mjs")], { timeout: 30_000 });
  return JSON.parse(stdout);
}
