import assert from "node:assert/strict";
import fs from "node:fs/promises";
import test from "node:test";

const source = await fs.readFile(new URL("../src/http/assets/dashboard/system-settings.js", import.meta.url), "utf8");
const { createSystemSettings } = await import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`);

for (const [legacy, rustMissing] of [[false, false], [true, false], [true, true]]) {
  test(`dashboard ${rustMissing ? "offers Rust installation when Cargo is missing" : legacy ? "offers migration for Node configurations" : "hides migration when no Node configuration exists"}`, async (t) => {
    const originalWindow = globalThis.window;
    globalThis.window = { addEventListener() {} };
    t.after(() => { globalThis.window = originalWindow; });
    const elements = new Map();
    for (const id of ["settingsSystemStartup", "settingsSystemStartupStatus", "settingsInstallSkillBtn", "settingsInstallSkillStatus", "settingsNativeAdapterCard", "settingsNativeAdapterBtn", "settingsNativeAdapterStatus"]) {
      elements.set(id, { dataset: {}, hidden: false, addEventListener(event, callback) { this[event] = callback; } });
    }
    const calls = [];
    const settings = createSystemSettings({
      $: id => elements.get(id), showToast() {},
      dashboardApiFetch: async (_url, options) => {
        if (options.method === "POST") {
          calls.push(JSON.parse(options.body));
          assert.equal(elements.get("settingsNativeAdapterBtn").disabled, true);
          return { ok: true, json: async () => ({ migrated: [{ name: "Cursor" }], adapterMigration: { available: true, targets: [{ name: "Cursor" }], toolchain: { installed: true } } }) };
        }
        return { ok: true, json: async () => ({
          startup: { supported: false }, skill: { available: false },
          adapterMigration: { available: legacy, targets: legacy ? [{ name: "Cursor" }] : [], toolchain: { installed: !rustMissing } },
        }) };
      },
    });
    await settings.refresh();
    assert.equal(elements.get("settingsNativeAdapterCard").hidden, !legacy);
    if (legacy) {
      assert.match(elements.get("settingsNativeAdapterStatus").textContent, rustMissing ? /not installed/ : /Cursor/);
      await elements.get("settingsNativeAdapterBtn").click();
      if (rustMissing) {
        assert.deepEqual(calls, [{ action: "install-rust-toolchain" }]);
        assert.equal(elements.get("settingsNativeAdapterBtn").textContent, "Use Rust adapter");
        await elements.get("settingsNativeAdapterBtn").click();
      }
      assert.deepEqual(calls, [...(rustMissing ? [{ action: "install-rust-toolchain" }] : []), { action: "migrate-native-adapter" }]);
      assert.match(elements.get("settingsNativeAdapterStatus").textContent, /Restart/);
    }
  });
}
