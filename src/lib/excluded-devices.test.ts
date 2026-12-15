import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EXCLUDED_ASIDE_FILE, EXCLUDED_FILE, ExcludedDevices, type ExcludedDevice } from "./excluded-devices";
import { mapKey } from "./device-key";

const LAMP: ExcludedDevice = {
  sku: "H6008",
  deviceId: "AA:BB:CC:DD:EE:FF:12:34",
  tree: "devices.h6008-1234",
  name: "Desk",
};
const STRIP: ExcludedDevice = {
  sku: "H61BE",
  deviceId: "11:22:33:44:55:66:1D:6F",
  tree: "devices.h61be-1d6f",
  name: "TV",
};

describe("excluded-devices — the devices the user deleted on their card", () => {
  let dir: string;
  let warn: ReturnType<typeof vi.fn<(message: string) => void>>;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "govee-excluded-"));
    warn = vi.fn<(message: string) => void>();
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("no file is an empty list", () => {
    const store = new ExcludedDevices(dir, { warn });
    store.load();
    expect(store.list()).toEqual([]);
    expect(store.has(LAMP.sku, LAMP.deviceId)).toBe(false);
    expect(warn).not.toHaveBeenCalled();
  });

  it("a deleted device is written at once and found again by every spelling of its id after a restart", () => {
    const store = new ExcludedDevices(dir, { warn });
    store.load();
    store.add(LAMP);
    expect(JSON.parse(fs.readFileSync(path.join(dir, EXCLUDED_FILE), "utf8"))).toEqual([LAMP]);
    const next = new ExcludedDevices(dir, { warn });
    next.load();
    expect(next.has("H6008", "aabbccddeeff1234")).toBe(true);
    expect(next.has("H6008", "AA:BB:CC:DD:EE:FF:12:34")).toBe(true);
    expect(next.hasKey(mapKey("H6008", "aa:bb:cc:dd:ee:ff:12:34"))).toBe(true);
    expect(next.has("H6008", "aabbccddeeff9999")).toBe(false);
    expect(next.trees()).toEqual(new Set(["devices.h6008-1234"]));
  });

  it("deleting the same device twice keeps one entry, the newest", () => {
    const store = new ExcludedDevices(dir, { warn });
    store.load();
    store.add(LAMP);
    store.add({ ...LAMP, deviceId: "aabbccddeeff1234", name: "Desk 2" });
    expect(store.list()).toEqual([{ ...LAMP, deviceId: "aabbccddeeff1234", name: "Desk 2" }]);
  });

  it("lifting takes exactly the named devices off and writes the rest", () => {
    const store = new ExcludedDevices(dir, { warn });
    store.load();
    store.add(LAMP);
    store.add(STRIP);
    expect(store.lift(["aabbccddeeff1234"])).toEqual([LAMP]);
    expect(store.has(LAMP.sku, LAMP.deviceId)).toBe(false);
    expect(store.has(STRIP.sku, STRIP.deviceId)).toBe(true);
    expect(JSON.parse(fs.readFileSync(path.join(dir, EXCLUDED_FILE), "utf8"))).toEqual([STRIP]);
    expect(store.lift(["not-on-the-list"])).toEqual([]);
  });

  it("a write that fails throws and leaves the list in memory as it was — the delete must not go on", () => {
    const blocked = path.join(dir, "plain");
    fs.writeFileSync(blocked, "");
    const store = new ExcludedDevices(path.join(blocked, "data"), { warn });
    store.load();
    expect(() => store.add(LAMP)).toThrow();
    expect(store.has(LAMP.sku, LAMP.deviceId)).toBe(false);
  });

  it("an unreadable file is set aside, never overwritten, said once, and the start goes on with an empty list", () => {
    fs.writeFileSync(path.join(dir, EXCLUDED_FILE), "{broken");
    const store = new ExcludedDevices(dir, { warn });
    store.load();
    expect(store.list()).toEqual([]);
    expect(fs.readFileSync(path.join(dir, EXCLUDED_ASIDE_FILE), "utf8")).toBe("{broken");
    expect(fs.existsSync(path.join(dir, EXCLUDED_FILE))).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain(EXCLUDED_ASIDE_FILE);
  });

  describe("Drift", () => {
    it("a file that is no list is set aside like a broken one", () => {
      fs.writeFileSync(path.join(dir, EXCLUDED_FILE), JSON.stringify({ sku: "H6008" }));
      const store = new ExcludedDevices(dir, { warn });
      store.load();
      expect(store.list()).toEqual([]);
      expect(fs.existsSync(path.join(dir, EXCLUDED_ASIDE_FILE))).toBe(true);
    });

    it("entries without model, id, tree or name are skipped, the rest stays", () => {
      fs.writeFileSync(
        path.join(dir, EXCLUDED_FILE),
        JSON.stringify([LAMP, null, { sku: "H6008" }, { ...STRIP, deviceId: "::" }, { ...STRIP, name: 3 }]),
      );
      const store = new ExcludedDevices(dir, { warn });
      store.load();
      expect(store.list()).toEqual([LAMP]);
      expect(warn).not.toHaveBeenCalled();
    });
  });
});
