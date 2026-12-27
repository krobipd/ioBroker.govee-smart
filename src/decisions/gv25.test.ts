// GV-25 — An untested model says in the log that it is untested and asks for a diagnostics report. It never claims that
// it runs. There is no experimental switch. A catalog correction always applies to exactly the model it is written
// for, whatever the model's status.
// krobi 2026-11-03 (translated): 13:36 "the switch was meant to activate untested devices for testing, but it has
// nothing to do with the quirks — if there is a quirk for a device, it must always be active"; 13:38 "it has nothing,
// absolutely nothing to do with the quirks"; 13:40 "we remove this switch; if a device has the status untested, that
// is what the log shows (only for untested)"; 13:42 "they apply to exactly the model that has a correction"; the
// wording above confirmed 13:42 ("ja ist ok."). Replaces the version of 2026-10-08 that asked for the switch.
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it, vi } from "vitest";

// device-manager pulls i18n → @iobroker/adapter-core, whose import-time controller lookup exits outside a js-controller.
vi.mock("@iobroker/adapter-core", () => ({
  I18n: {
    getTranslatedObject: (key: string) => ({ en: key }),
    translate: (key: string) => key,
  },
}));

import { DeviceManager } from "../lib/device-manager";
import { DeviceIdRegistry } from "../lib/device-id";
import { DeviceRegistry } from "../lib/device-registry";

const timers = {
  setInterval: () => undefined,
  clearInterval: () => undefined,
  clearTimeout: () => undefined,
  setTimeout: () => undefined,
  delay: () => Promise.resolve(),
} as never;

const catalog = {
  devices: {
    H9S01: { name: "Bulb", type: "light", status: "seed" },
    H9S02: { name: "Strip", type: "light", status: "seed", quirks: { segmentCount: 10 } },
    H9R01: { name: "Lamp", type: "light", status: "reported", quirks: { segmentCount: 12 } },
    H9V01: { name: "Panel", type: "light", status: "verified", quirks: { segmentCount: 14 } },
  },
} as const;

function linesFor(sku: string): string[] {
  const lines: string[] = [];
  const record = (m: string): void => {
    lines.push(m);
  };
  const log: ioBroker.Logger = {
    info: record,
    warn: record,
    error: record,
    debug: () => {},
    silly: () => {},
    level: "info",
  };
  const dm = new DeviceManager(log, timers, new DeviceRegistry({ data: catalog }), new DeviceIdRegistry());
  dm.maybeNudgeSeedSku(sku, "My device");
  return lines;
}

/** A statement that something runs. */
const RUNS = new RegExp(
  `\\b(?:${[
    "works|runs",
    "(?:should|will|does)\\s+(?:\\w+\\s+)?(?:work|run)",
    // "should already be working", "will be fully supported"
    "(?:should|will|would)\\s+(?:\\w+\\s+)?be\\s+(?:\\w+\\s+)?(?:working|running|supported)",
    "(?:known|expected|seems?|appears?)\\s+to\\s+(?:work|run|be\\s+(?:\\w+\\s+)?(?:working|running|supported))",
    "(?:is|are|already|fully)\\s+(?:\\w+\\s+)?(?:working|running|supported)",
  ].join("|")})\\b(?!\\s+on\\s+(?:it|this|that|support)\\b)`,
  "i",
);
/** From here on a clause asks or sets a condition: "tell us whether it works" claims nothing. */
const ASKED = /\b(?:whether|if|how|what|which|until|once|confirm|check|verify)\b.*$/i;
/** A clause that denies it or leaves it open: "it may not work". */
const DENIED = /\b(?:not|never|no|cannot|may|might|could|unknown|unclear)\b|n't\b/i;

/**
 * Whether a log line claims that the model runs — clause by clause; a question for it or a doubt is no claim.
 *
 * @param line the log line
 */
function claimsToRun(line: string): boolean {
  return line
    .split(/[.,;:!?()–—]|\b(?:but|and)\b/i)
    .map(clause => clause.replace(ASKED, ""))
    .some(clause => RUNS.test(clause) && !DENIED.test(clause));
}

const ROOT = path.resolve(__dirname, "..", "..");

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

describe("GV-25 an untested model says so; there is no switch; a correction applies to its model", () => {
  for (const sku of ["H9S01", "H9S02"]) {
    it(`(a) the untested ${sku} says in the log that it is untested`, () => {
      expect(linesFor(sku).join("\n")).toMatch(/\buntested\b/i);
    });

    it(`(a) the untested ${sku} asks for a diagnostics report`, () => {
      expect(linesFor(sku).join("\n")).toMatch(/diagnostics report/i);
    });

    it(`(b) the untested ${sku} never claims that it runs`, () => {
      expect(linesFor(sku).filter(claimsToRun)).toEqual([]);
    });
  }

  it("(c) there is no experimental switch — neither on the settings page nor among the settings and objects of the instance", () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "io-package.json"), "utf-8")) as {
      native: Record<string, unknown>;
      instanceObjects: unknown[];
    };
    need(Object.keys(manifest.native).length > 0 && manifest.instanceObjects.length > 0, "the manifest was read");
    expect(fs.readFileSync(path.join(ROOT, "admin", "jsonConfig.json"), "utf-8")).not.toMatch(/experimental/i);
    expect(JSON.stringify([manifest.native, manifest.instanceObjects])).not.toMatch(/experimental/i);
  });

  for (const [sku, status, segmentCount] of [
    ["H9S02", "seed", 10],
    ["H9R01", "reported", 12],
    ["H9V01", "verified", 14],
  ] as const) {
    it(`(d) a correction applies to its model with the status ${status}`, () => {
      const registry = new DeviceRegistry({ data: catalog });
      need(registry.getStatus(sku) === status, `the model has the status ${status}`);
      expect(registry.getQuirks(sku)).toEqual({ segmentCount });
    });
  }

  it("(d) a model without a correction gets none", () => {
    expect(new DeviceRegistry({ data: catalog }).getQuirks("H9S01")).toBeUndefined();
  });
});
