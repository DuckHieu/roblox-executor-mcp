import assert from "node:assert/strict";
import fs from "node:fs/promises";
import test from "node:test";
import { installRustToolchain } from "../scripts/rust-toolchain.mjs";

test("Rust installation skips downloads when Cargo is already available", async () => {
  const result = await installRustToolchain({ status: () => ({ installed: true }), download: () => assert.fail("unexpected download") });
  assert.equal(result.alreadyInstalled, true);
});

for (const platform of ["darwin", "linux", "win32"]) {
  test(`Rust installation uses the official installer on ${platform} and cleans up`, async () => {
    let installed = false;
    let installer;
    let downloaded;
    const result = await installRustToolchain({
      platform, arch: "arm64", status: () => ({ installed }),
      download: async (url) => {
        downloaded = url;
        return { ok: true, arrayBuffer: async () => Buffer.from("installer fixture") };
      },
      run: async (command, args) => {
        installer = platform === "win32" ? command : args[0];
        assert.equal(await fs.readFile(installer, "utf8"), "installer fixture");
        assert.ok(args.includes("--no-modify-path"));
        assert.deepEqual(args.slice(-3), ["--profile", "minimal", "--no-modify-path"]);
        installed = true;
      },
    });
    assert.equal(result.installed, true);
    assert.equal(downloaded, platform === "win32" ? "https://static.rust-lang.org/rustup/dist/aarch64-pc-windows-msvc/rustup-init.exe" : "https://sh.rustup.rs");
    await assert.rejects(fs.access(installer), { code: "ENOENT" });
  });
}

test("download failures do not execute an installer", async () => {
  await assert.rejects(installRustToolchain({
    status: () => ({ installed: false }),
    download: async () => ({ ok: false, status: 503 }),
    run: () => assert.fail("unexpected execution"),
  }), /HTTP 503/);
});
