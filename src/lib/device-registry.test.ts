import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DeviceRegistry } from "./device-registry";

const SAMPLE = {
  devices: {
    H60A1: {
      name: "LED Bulb",
      type: "light",
      status: "seed",
      quirks: { colorTempRange: { min: 2200, max: 6500 } },
    },
    H6022: {
      name: "LED Bulb (RGBWW)",
      type: "light",
      status: "seed",
      quirks: { colorTempRange: { min: 2700, max: 6500 } },
    },
    H6141: {
      name: "LED Strip",
      type: "light",
      status: "seed",
      quirks: { brokenPlatformApi: true },
    },
    H61BE: {
      name: "Glide Wall Light Wide",
      type: "light",
      status: "verified",
      since: "1.0.0",
    },
    H5179: {
      name: "Wifi Thermometer",
      type: "thermometer",
      status: "verified",
      since: "2.0.0",
    },
    H7160: {
      name: "Smart Space Heater",
      type: "heater",
      status: "reported",
      quirks: { brokenPlatformApi: true },
    },
  },
} as const;

describe("DeviceRegistry", () => {
  describe("Loading", () => {
    it("loads inline data without filesystem access", () => {
      const reg = new DeviceRegistry({ data: SAMPLE });
      // Verify loading via the real lookup API (no production-internal
      // enumeration): a known entry resolves with its parsed fields, an
      // unknown one stays undefined.
      expect(reg.getEntry("H7160")).toMatchObject({ name: "Smart Space Heater", type: "heater", status: "reported" });
      expect(reg.getEntry("H61BE")).toMatchObject({ status: "verified" });
      expect(reg.getEntry("NOPE")).toBeUndefined();
    });

    it("loads from a JSON file on disk", () => {
      const tmp = path.join(os.tmpdir(), `dr-test-${Date.now()}.json`);
      fs.writeFileSync(tmp, JSON.stringify(SAMPLE));
      try {
        const reg = new DeviceRegistry({ filePath: tmp });
        expect(reg.getEntry("H7160")).toMatchObject({ name: "Smart Space Heater" });
        expect(reg.getEntry("H60A1")).toMatchObject({ status: "seed" });
      } finally {
        fs.unlinkSync(tmp);
      }
    });

    it("returns empty registry on missing file (no throw)", () => {
      const reg = new DeviceRegistry({
        filePath: "/nonexistent/path/devices.json",
      });
      expect(reg.getEntry("H7160")).toBeUndefined();
    });

    it("returns empty registry on invalid JSON (no throw)", () => {
      const tmp = path.join(os.tmpdir(), `dr-bad-${Date.now()}.json`);
      fs.writeFileSync(tmp, "{ not valid json");
      try {
        const reg = new DeviceRegistry({ filePath: tmp });
        expect(reg.getEntry("H7160")).toBeUndefined();
      } finally {
        fs.unlinkSync(tmp);
      }
    });

    it("ignores entries without a devices object", () => {
      const reg = new DeviceRegistry({ data: { devices: undefined } as never });
      expect(reg.getEntry("H7160")).toBeUndefined();
    });

    it("ignores non-object entries within the devices map", () => {
      const reg = new DeviceRegistry({
        data: {
          devices: {
            H1234: null as never,
            H5678: "broken" as never,
            H6022: { name: "x", type: "light", status: "seed" },
          },
        } as never,
      });
      // Only the well-formed entry loads; the null / string entries are dropped.
      expect(reg.getEntry("H6022")).toMatchObject({ name: "x", status: "seed" });
      expect(reg.getEntry("H1234")).toBeUndefined();
      expect(reg.getEntry("H5678")).toBeUndefined();
    });
  });

  describe("Quirks apply to their model, whatever the status (GV-25)", () => {
    it("activates verified entries (no quirks set)", () => {
      const reg = new DeviceRegistry({ data: SAMPLE });
      expect(reg.getEntry("H5179")?.status).toBe("verified");
      expect(reg.getQuirks("H5179")).toBeUndefined();
    });

    it("activates reported quirks", () => {
      const reg = new DeviceRegistry({ data: SAMPLE });
      expect(reg.getQuirks("H7160")).toEqual({
        brokenPlatformApi: true,
      });
    });

    it("activates seed quirks — a correction applies to exactly its model", () => {
      const reg = new DeviceRegistry({ data: SAMPLE });
      expect(reg.getQuirks("H60A1")).toEqual({
        colorTempRange: { min: 2200, max: 6500 },
      });
      expect(reg.getQuirks("H6141")).toEqual({
        brokenPlatformApi: true,
      });
      expect(reg.getQuirks("H6022")).toEqual({
        colorTempRange: { min: 2700, max: 6500 },
      });
      // an entry without quirks gets none
      expect(reg.getQuirks("H61BE")).toBeUndefined();
    });
  });

  describe("Lookup helpers", () => {
    const reg = new DeviceRegistry({ data: SAMPLE });

    it("getStatus returns the trust tier", () => {
      expect(reg.getStatus("H61BE")).toBe("verified");
      expect(reg.getStatus("H7160")).toBe("reported");
      expect(reg.getStatus("H6022")).toBe("seed");
    });

    it("getStatus returns undefined for unknown SKU", () => {
      expect(reg.getStatus("H9999")).toBeUndefined();
    });

    it("getEntry returns the full entry", () => {
      const e = reg.getEntry("H5179");
      expect(e).toBeDefined();
      expect(e!.name).toBe("Wifi Thermometer");
      expect(e!.type).toBe("thermometer");
      expect(e!.status).toBe("verified");
      expect(e!.since).toBe("2.0.0");
    });

    it("SKU lookup is case-insensitive", () => {
      expect(reg.getQuirks("h7160")).toEqual({ brokenPlatformApi: true });
      expect(reg.getStatus("h61be")).toBe("verified");
    });

    it("loads entries of every status (verified / reported / seed)", () => {
      expect(reg.getEntry("H61BE")?.status).toBe("verified");
      expect(reg.getEntry("H7160")?.status).toBe("reported");
      expect(reg.getEntry("H60A1")?.status).toBe("seed");
    });

    it("safe against non-string SKU input", () => {
      expect(reg.getQuirks(undefined as never)).toBeUndefined();
      expect(reg.getQuirks(null as never)).toBeUndefined();
      expect(reg.getQuirks(42 as never)).toBeUndefined();
      expect(reg.getStatus({} as never)).toBeUndefined();
    });
  });

  describe("instance helpers — one catalog per adapter instance", () => {
    // Deliberately NO module-level registry: in compact mode several instances
    // share one process, and nothing one instance holds may leak into another.
    it("applyColorTempQuirk falls through to the API range without a quirk", () => {
      const reg = new DeviceRegistry({ data: SAMPLE });
      expect(reg.applyColorTempQuirk("H61BE", 2000, 9000)).toEqual({ min: 2000, max: 9000 });
      expect(reg.applyColorTempQuirk("HZZZZ", 2000, 9000)).toEqual({ min: 2000, max: 9000 });
    });

    it("applyColorTempQuirk uses the catalog range of a seed entry", () => {
      const reg = new DeviceRegistry({ data: SAMPLE });
      expect(reg.applyColorTempQuirk("H60A1", 2000, 9000)).toEqual({ min: 2200, max: 6500 });
    });

    it("the option `experimental` of earlier versions changes nothing", () => {
      const reg = new DeviceRegistry({ data: SAMPLE, experimental: false } as never);
      expect(reg.getQuirks("H6141")).toEqual({ brokenPlatformApi: true });
    });

    it("two instances built from different catalogs keep their own quirks", () => {
      const plain = new DeviceRegistry({ data: { devices: {} } });
      const other = new DeviceRegistry({ data: SAMPLE });
      expect(plain.getQuirks("H6141")).toBeUndefined();
      expect(other.getQuirks("H6141")).toEqual({ brokenPlatformApi: true });
      expect(plain.getQuirks("H6141")).toBeUndefined(); // untouched by the other instance
    });

    it("getTier maps the catalog status to a tier label and collapses unknown SKUs to 'unknown'", () => {
      const reg = new DeviceRegistry({ data: SAMPLE });
      expect(reg.getTier("H60A1")).toBe("seed");
      expect(reg.getTier("H61BE")).toBe("verified");
      expect(reg.getTier("H7160")).toBe("reported");
      expect(reg.getTier("HZZZZ")).toBe("unknown");
    });

    it("getTier is case-insensitive on the SKU", () => {
      const reg = new DeviceRegistry({ data: SAMPLE });
      expect(reg.getTier("h60a1")).toBe("seed");
      expect(reg.getTier("H60A1")).toBe("seed");
    });
  });

  describe("devices.json — transportOverrides consistency (mini-validator)", () => {
    // Read the real devices.json and assert every transportOverrides key/value
    // is well-formed. Catches PR typos before runtime ever loads the file.
    // No AJV dependency — manual check is bordmittel and runs as a normal
    // unit test.
    it("all transportOverrides entries use known command names and valid targets", () => {
      const realDevices = JSON.parse(fs.readFileSync(path.resolve(__dirname, "..", "..", "devices.json"), "utf-8")) as {
        devices: Record<string, { quirks?: { transportOverrides?: Record<string, string> } }>;
      };
      const validCommands = [
        "power",
        "brightness",
        "colorRgb",
        "colorTemperature",
        "lightScene",
        "diyScene",
        "snapshot",
        "gradientToggle",
        "segmentBatch",
        "music",
      ];
      const validTargets = ["cloud", "lan"];
      let checked = 0;
      for (const entry of Object.values(realDevices.devices)) {
        const overrides = entry.quirks?.transportOverrides;
        if (!overrides) {
          continue;
        }
        for (const [cmd, target] of Object.entries(overrides)) {
          expect(validCommands).toContain(cmd);
          expect(validTargets).toContain(target);
          checked++;
        }
      }
      // Sanity: v2.10.0 ships with H70B3+H70C5 (2 keys each) + H61A8 (1 key) = 5 entries
      expect(checked).toBeGreaterThanOrEqual(5);
    });
  });

  describe("devices.json — statusCmdVersion (2.39.0)", () => {
    // homebridge-govee `lib/utils/device-capabilities.js`: every model answers
    // the status request with cmdVersion 2 except H6121, which needs 1.
    it("H6121 carries statusCmdVersion 1 — active although the model is seed, like every quirk", () => {
      const file = path.resolve(__dirname, "..", "..", "devices.json");
      const active = new DeviceRegistry({ filePath: file });
      expect(active.getEntry("H6121")?.status).toBe("seed");
      expect(active.getQuirks("H6121")?.statusCmdVersion).toBe(1);
      const realDevices = JSON.parse(fs.readFileSync(file, "utf-8")) as {
        devices: Record<string, { quirks?: { statusCmdVersion?: unknown } }>;
      };
      for (const entry of Object.values(realDevices.devices)) {
        const v = entry.quirks?.statusCmdVersion;
        if (v !== undefined) {
          expect([1, 2]).toContain(v);
        }
      }
    });
  });
});

describe("devices.json — units and push decoders", () => {
  it("every heater and every kettle of the catalogue with a known frame names its decoder (GV-11)", () => {
    const file = path.resolve(__dirname, "..", "..", "devices.json");
    const real = JSON.parse(fs.readFileSync(file, "utf-8")) as {
      devices: Record<string, { quirks?: { pushDecoder?: string } }>;
    };
    const models = (decoder: string): string[] =>
      Object.entries(real.devices)
        .filter(([, e]) => e.quirks?.pushDecoder === decoder)
        .map(([sku]) => sku)
        .sort();
    expect(models("h7130-heater")).toEqual(["H7130", "H713A"]);
    expect(models("h7131-heater")).toEqual([
      "H7131",
      "H7132",
      "H7135",
      "H7136",
      "H7137",
      "H7138",
      "H713B",
      "H713C",
      "H713D",
      "H713E",
    ]);
    expect(models("h7133-heater")).toEqual(["H7133", "H7134"]);
    expect(models("h7175-kettle")).toEqual(["H7170", "H7171", "H7173", "H7175", "H717A"]);
    expect(models("h5140-co2")).toEqual(["H5140"]);
    expect(models("h5106-air")).toEqual(["H5106"]);
  });

  it("exactly the H7131 takes its brightness as a percentage (accepted for that one datapoint, never by its range)", () => {
    const { devices } = JSON.parse(fs.readFileSync(path.resolve(__dirname, "..", "..", "devices.json"), "utf-8")) as {
      devices: Record<string, { quirks?: { brightnessUnit?: string } }>;
    };
    expect(Object.keys(devices).filter(sku => devices[sku].quirks?.brightnessUnit)).toEqual(["H7131"]);
    expect(devices.H7131.quirks?.brightnessUnit).toBe("%");
  });
});

describe("devices.json — ignoredCloudCapabilities and the Bluetooth-only removal (2.40.0, audit C-O3, C15)", () => {
  const file = path.resolve(__dirname, "..", "..", "devices.json");

  it("marks exactly the capabilities homebridge-govee documents as acknowledged but ignored", () => {
    const active = new DeviceRegistry({ filePath: file });
    expect(active.getQuirks("H1250")?.ignoredCloudCapabilities).toEqual(["mainLightToggle", "backgroundLightToggle"]);
    expect(active.getQuirks("H8120")?.ignoredCloudCapabilities).toEqual(["colorRgb"]);
  });

  it("names what homebridge-govee v11.43.6 and its recordings brought: own reports, lamp heads, warmest white", () => {
    const active = new DeviceRegistry({ filePath: file });
    const decoder = (sku: string): string | undefined => active.getQuirks(sku)?.pushDecoder;
    expect(["H7103", "H7105", "H7107"].map(decoder)).toEqual(Array(3).fill("h7107-fan"));
    expect(decoder("H7142")).toBe("h7142-humidifier");
    expect(decoder("H7143")).toBe("h7143-humidifier");
    expect(["H7140", "H7145", "H7146", "H7147", "H7148", "H7149", "H714E"].map(decoder)).toEqual(
      Array(7).fill("h7145-humidifier"),
    );
    expect(active.getQuirks("H60B2")).toMatchObject({
      partSwitches: ["light1Toggle", "light2Toggle", "light3Toggle"],
      partSwitchEncoding: "h60b2",
    });
    expect(active.getQuirks("H601C")?.colorTempRange).toEqual({ min: 2700, max: 9000 });
  });

  it("switches the gradient of the first RGBIC generation with its own frame (Govee app 7.7.10, color/Config: H6145 family, types 17 and 18)", () => {
    const active = new DeviceRegistry({ filePath: file });
    const old = ["H6102", "H6116", "H6125", "H6126", "H6127", "H6145", "H6146", "H6147", "H6161", "H6171"];
    expect(old.map(sku => active.getQuirks(sku)?.gradientEncoding)).toEqual(old.map(() => "h6127"));
    expect(["H612F", "H605C", "H6199", "H6117"].map(sku => active.getQuirks(sku)?.gradientEncoding)).toEqual(
      Array(4).fill(undefined),
    );
  });

  it("drops the zone switches of the R1250, the H1250 under another number (homebridge-govee #1431)", () => {
    const active = new DeviceRegistry({ filePath: file });
    expect(active.getQuirks("R1250")?.ignoredCloudCapabilities).toEqual(["mainLightToggle", "backgroundLightToggle"]);
  });

  it("drops the humidity of the H5310 — it hangs in the pool and always sends 100 % (homebridge-govee #1423)", () => {
    const active = new DeviceRegistry({ filePath: file });
    expect(active.getQuirks("H5310")?.ignoredCloudCapabilities).toEqual(["sensorHumidity"]);
  });

  it("drops the H1771's DreamView switch — Govee lists it and refuses every command on it (issue #49)", () => {
    // the user's report (3.1.1, 2026-10-04) lists `dreamViewToggle` among the lamp's 13 capabilities; switching it
    // logged "Cloud control rejected for H1771/…/dreamViewToggle: code=400 — The device does not has DreamView"
    const active = new DeviceRegistry({ filePath: file });
    expect(active.getQuirks("H1771")?.ignoredCloudCapabilities).toEqual(["dreamViewToggle"]);
  });

  it("lists no Bluetooth-only model that device-sources.json excludes — the catalog is for Wi-Fi products", () => {
    const real = JSON.parse(fs.readFileSync(file, "utf-8")) as { devices: Record<string, unknown> };
    const sources = path.join(path.dirname(file), "device-sources.json");
    const { excluded } = JSON.parse(fs.readFileSync(sources, "utf-8")) as { excluded: Record<string, string> };
    expect(Object.keys(excluded)).toContain("H1162");
    expect(Object.keys(excluded).filter(sku => sku in real.devices)).toEqual([]);
  });

  it("lists the solar lights together with their gateway, the H3000 (GV-00)", () => {
    const real = JSON.parse(fs.readFileSync(file, "utf-8")) as { devices: Record<string, { type: string }> };
    expect(real.devices.H3000?.type).toBe("gateway");
    expect(["H3001", "H3210", "H3520"].map(sku => real.devices[sku]?.type)).toEqual(Array(3).fill("light"));
  });
});
