import { execFile, spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { resolveCargoCommand } from "./package-command.mjs";

const execute = promisify(execFile);

export function rustToolchainStatus() {
  try {
    const cargo = resolveCargoCommand();
    const result = spawnSync(cargo.command, ["--version"], { env: cargo.env, encoding: "utf8", timeout: 15_000, windowsHide: true });
    return result.status === 0 ? { installed: true, command: cargo.command } : { installed: false };
  } catch {
    return { installed: false };
  }
}

export async function installRustToolchain({ platform = process.platform, arch = process.arch, status = rustToolchainStatus, download = fetch, run = execute } = {}) {
  if (status().installed) return { installed: true, alreadyInstalled: true };
  const windows = platform === "win32";
  const targets = { x64: "x86_64", arm64: "aarch64", ia32: "i686" };
  if (windows && !targets[arch]) throw new Error(`Rust installation is not supported for Windows ${arch}.`);
  const url = windows
    ? `https://static.rust-lang.org/rustup/dist/${targets[arch]}-pc-windows-msvc/rustup-init.exe`
    : "https://sh.rustup.rs";
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "roblox-mcp-rustup-"));
  try {
    const response = await download(url, { signal: AbortSignal.timeout(120_000) });
    if (!response.ok) throw new Error(`Rust installer download failed: HTTP ${response.status}.`);
    const installer = path.join(directory, windows ? "rustup-init.exe" : "rustup-init.sh");
    await fs.writeFile(installer, Buffer.from(await response.arrayBuffer()), { mode: 0o700 });
    const args = ["-y", "--profile", "minimal", "--no-modify-path"];
    await run(windows ? installer : "/bin/sh", windows ? args : [installer, ...args], {
      timeout: 30 * 60_000, maxBuffer: 10 * 1024 * 1024, windowsHide: true,
    });
    if (!status().installed) throw new Error("Rust installation finished, but Cargo could not be found.");
    return { installed: true, alreadyInstalled: false };
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const result = process.argv.includes("--install") ? await installRustToolchain() : rustToolchainStatus();
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
