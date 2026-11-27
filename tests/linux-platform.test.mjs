import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { gvariantField, parseXauthority, resolveXDisplay } from "../dist/platform/linux-screenshot.js";

function xauthEntry(number, name, data) {
  const field = (buf) => {
    const len = Buffer.alloc(2);
    len.writeUInt16BE(buf.length);
    return Buffer.concat([len, buf]);
  };
  return Buffer.concat([
    Buffer.from([0x01, 0x00]),
    field(Buffer.from("host")),
    field(Buffer.from(number)),
    field(Buffer.from(name)),
    field(data),
  ]);
}

test("parseXauthority picks the MIT cookie for the requested display", () => {
  const cookie1 = Buffer.alloc(16, 1);
  const file = Buffer.concat([
    xauthEntry("0", "MIT-MAGIC-COOKIE-1", Buffer.alloc(16, 0)),
    xauthEntry("1", "XDM-AUTHORIZATION-1", Buffer.alloc(8, 9)),
    xauthEntry("1", "MIT-MAGIC-COOKIE-1", cookie1),
  ]);
  assert.deepEqual(parseXauthority(file, "1"), cookie1);
  assert.equal(parseXauthority(file, "7"), null);
  assert.equal(parseXauthority(file.subarray(0, 5), "1"), null);
});

test("resolveXDisplay normalizes local displays and rejects TCP ones", () => {
  assert.equal(resolveXDisplay({ DISPLAY: ":1.0", XAUTHORITY: "/x" }).socketPath, "/tmp/.X11-unix/X1");
  assert.equal(resolveXDisplay({ DISPLAY: "unix:3", XAUTHORITY: "/x" }).display, ":3");
  assert.equal(resolveXDisplay({ DISPLAY: "remote:0" }), null);
});

test("gvariantField reads KWin getWindowInfo strings and numbers", () => {
  const info = `({'caption': <"Bob's \\"game\\"">, 'desktopFile': <''>, 'pid': <30070>, 'resourceClass': <'org.vinegarhq.Sober'>, 'width': <1600.0>},)`;
  assert.equal(gvariantField(info, "caption"), `Bob's "game"`);
  assert.equal(gvariantField(info, "desktopFile"), "");
  assert.equal(gvariantField(info, "pid"), "30070");
  assert.equal(gvariantField(info, "resourceClass"), "org.vinegarhq.Sober");
  assert.equal(gvariantField(info, "missing"), undefined);
});

test("Linux autoexec targets map each Wine launcher to the executor it runs", { skip: process.platform !== "linux" }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wine-launchers-"));
  const local = (pfx) => path.join(pfx, "drive_c", "users", "steamuser", "AppData", "Local");
  const roaming = (pfx) => path.join(pfx, "drive_c", "users", "steamuser", "AppData", "Roaming");
  const continuum = path.join(root, "continuum", "pfx");
  const madlinux = path.join(root, "data", "madlinux", "compatdata", "pfx");
  const madwine = path.join(root, "games", "madwine-prefix", "pfx"); // outside the data folder, found via config.json
  fs.mkdirSync(path.join(root, "data", "madwine"), { recursive: true });
  fs.writeFileSync(path.join(root, "data", "madwine", "config.json"), JSON.stringify({ config: { prefix: path.dirname(madwine), reuse_steam: false } }));
  fs.mkdirSync(path.join(local(continuum), "Volt", "autoexec"), { recursive: true });
  fs.mkdirSync(path.join(roaming(continuum), "Madium", "AutoExecute"), { recursive: true }); // Continuum does not run Madium
  fs.mkdirSync(path.join(roaming(madlinux), "Madium", "AutoExecute"), { recursive: true });
  fs.mkdirSync(path.join(local(madlinux), "Volt", "autoexec"), { recursive: true }); // MadLinux does not run Volt
  fs.mkdirSync(path.join(local(madwine), "Madium", "AutoExecute"), { recursive: true });

  const saved = { CONTINUUM_ROOT: process.env.CONTINUUM_ROOT, XDG_DATA_HOME: process.env.XDG_DATA_HOME };
  process.env.CONTINUUM_ROOT = path.join(root, "continuum");
  process.env.XDG_DATA_HOME = path.join(root, "data");
  try {
    const { getDetectedAutoexecTargets } = await import("../src/shared/autoexec.mjs");
    const detected = getDetectedAutoexecTargets().map((t) => [t.id, t.name]).sort();
    assert.deepEqual(detected, [
      ["continuum-steamuser-volt-autoexec", "Volt (Continuum)"],
      ["madlinux-steamuser-madium-autoexecute", "Madium (MadLinux)"],
      ["madwine-steamuser-madium-local-autoexecute", "Madium (madwine)"],
    ]);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});
