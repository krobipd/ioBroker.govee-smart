// GV-01 — A new device goes into the catalog and is adapted through the quirk system. No device is written into the code.
// krobi 2026-09-10 21:06: "… whether one hardcodes it — which is not the point of the adapter — or uses the quirk system"
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it, vi } from "vitest";

// capability-mapper pulls i18n → @iobroker/adapter-core, whose import-time controller lookup exits outside a js-controller.
vi.mock("@iobroker/adapter-core", () => ({
  I18n: {
    getTranslatedObject: (key: string) => ({ en: key }),
    translate: (key: string) => key,
  },
}));

import { buildLanStateDefs } from "../lib/capability-mapper";
import { DeviceManager } from "../lib/device-manager";
import { DeviceIdRegistry } from "../lib/device-id";
import { DeviceRegistry } from "../lib/device-registry";
import type { GoveeDevice } from "../lib/types";

const log: ioBroker.Logger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
  silly: () => {},
  level: "info",
};

/** A model no line of the adapter knows — only the catalog entry below can change how it behaves. */
const UNKNOWN_SKU = "H9Q01";

function light(): GoveeDevice {
  return {
    sku: UNKNOWN_SKU,
    deviceId: "AA:BB:CC:DD:EE:FF:00:01",
    name: "New lamp",
    type: "devices.types.light",
    lanIp: "192.168.1.30",
    capabilities: [],
    scenes: [],
    diyScenes: [],
    snapshots: [],
    sceneLibrary: [],
    musicLibrary: [],
    diyLibrary: [],
    skuFeatures: null,
    state: { online: true },
    channels: { lan: true, mqtt: false, cloud: false },
  };
}

function colourTemperatureRange(registry: DeviceRegistry): { min?: number; max?: number } {
  const ct = buildLanStateDefs(light(), log, registry).find(d => d.id === "color_temperature");
  return { min: ct?.min, max: ct?.max };
}

/**
 * A precondition of the test, no statement of the rule: it ends the test with a plain error.
 *
 * @param ok whether it holds
 * @param what what was expected
 */
function need(ok: boolean, what: string): void {
  if (!ok) {
    throw new Error(`precondition: ${what}`);
  }
}

describe("GV-01 a catalog quirk adapts a model without code for it", () => {
  it("a colorTempRange entry for an unknown model sets its colour-temperature range", () => {
    const registry = new DeviceRegistry({
      data: {
        devices: {
          [UNKNOWN_SKU]: {
            name: "New lamp",
            type: "light",
            status: "reported",
            quirks: { colorTempRange: { min: 2700, max: 6500 } },
          },
        },
      },
    });
    const generic = colourTemperatureRange(new DeviceRegistry({ data: { devices: {} } }));
    need(generic.min !== 2700 && generic.max !== 6500, "without the entry the model has another range");
    expect(colourTemperatureRange(registry)).toEqual({ min: 2700, max: 6500 });
  });

  it("a model the code does not know gets its status-push decoder from the catalog entry alone", () => {
    const timers = {
      setInterval: () => undefined,
      clearInterval: () => undefined,
      clearTimeout: () => undefined,
      setTimeout: () => undefined,
      delay: () => Promise.resolve(),
    } as never;
    // the battery lamp's own status push, two of four bars = battery 50 % (`aa 42 30`)
    const push = {
      sku: UNKNOWN_SKU,
      device: light().deviceId,
      cmd: "status",
      op: { command: ["qkIwAAAAAAAAAAAAAAAAAAAAANg="] },
    };
    const decoded = (registry: DeviceRegistry): unknown[] => {
      const dm = new DeviceManager(log, timers, registry, new DeviceIdRegistry());
      (dm as unknown as { devices: Map<string, GoveeDevice> }).devices.set("k", light());
      dm.releaseHeldPushes();
      const seen: unknown[] = [];
      dm.setOnCloudCapabilities((_device, caps) => seen.push(...caps));
      dm.handleMqttStatus(push);
      return seen;
    };
    const catalog = new DeviceRegistry({
      data: {
        devices: {
          [UNKNOWN_SKU]: {
            name: "New lamp",
            type: "light",
            status: "reported",
            quirks: { pushDecoder: "h1741-battery" },
          },
        },
      },
    });
    need(decoded(new DeviceRegistry({ data: { devices: {} } })).length === 0, "without the entry nothing is decoded");
    expect(decoded(catalog)).toEqual([
      { type: "devices.capabilities.property", instance: "battery", state: { value: 50 } },
    ]);
  });

  it("no model id is written into the product code — not as a text, not as a key", () => {
    const found: string[] = [];
    let read = 0;
    const walk = (dir: string): void => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name !== "decisions") {
            walk(full);
          }
        } else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) {
          read++;
          fs.readFileSync(full, "utf-8")
            .split("\n")
            .forEach((line, i) => {
              const code = line.replace(/\/\/.*$/, "");
              if (/^\s*(\*|\/\*)/.test(code)) {
                return;
              }
              if (/["'`][HR][0-9][0-9A-Z]{3}["'`]|^\s*[HR][0-9][0-9A-Z]{3}\s*:/.test(code)) {
                found.push(`${path.relative(process.cwd(), full)}:${i + 1}: ${line.trim()}`);
              }
            });
        }
      }
    };
    for (const src of ["src", "src-admin/src"]) {
      const before = read;
      walk(path.join(process.cwd(), src));
      need(read > before, `code was read below ${src}`);
    }
    expect(found).toEqual([]);
  });
});
