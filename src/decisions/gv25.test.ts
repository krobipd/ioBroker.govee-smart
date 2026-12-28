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

/** The word a statement ends on: "it is fully functional". */
const STATE = "(?:working|running|supported|functional|operational|usable|compatible)";
/** A statement that something runs. */
const RUNS = [
  "\\b(?:works|worked|runs|operates)\\b",
  "\\bfunctions\\s+(?:normally|properly|correctly|fine|well|as|like)\\b",
  "\\b(?:should|will|would|does|can)\\s+(?:\\w+\\s+)?(?:work|run|function)\\b",
  // "should already be working", "is expected to be fully supported"
  `\\b(?:should|will|would|can|to)\\s+(?:\\w+\\s+)?be\\s+(?:\\w+\\s+)?${STATE}\\b`,
  "\\b(?:known|expected|seems?|appears?)\\s+to\\s+(?:\\w+\\s+)?(?:work|run|function)\\b",
  `\\b(?:is|are|already|fully)\\s+(?:\\w+\\s+)?${STATE}\\b(?!\\s+modes?\\b)`,
  `\\b(?:has|have)\\s+(?:\\w+\\s+)?been\\s+(?:\\w+\\s+)?${STATE}\\b`,
  "\\bready\\s+(?:to|for)\\s+use\\b",
  // "all its functions work"
  "\\b(?!(?:this|does)\\b)(?:they|all|both|\\w{3,}s)\\s+(?:(?:also|already|still|now|\\w+ly)\\s+)?(?:work|run)\\b",
  "\\badapter\\s+(?:\\w+\\s+)?supports\\s+(?:it|this|the)\\b",
  // "untested but working on this version"
  `^\\s*(?:(?:already|still|now|\\w+ly)\\s+)*${STATE}(?=\\s*$|\\s+(?:on|with|in|like|as|over|by|since|here|now|fine|well|\\w+ly)\\b)`,
].join("|");

/** What sounds like it but speaks of something else than the model: people who work on it, the adapter that is running. */
const OTHERS = new RegExp(
  [
    "\\b(?:we|I|you|krobi|some(?:one|body)|(?:the\\s+)?(?:developers?|author|maintainer|team))(?:'(?:re|m|ve))?\\s+(?:(?:are|am|is|have|has|been|will|be|still|already|currently|now|also|hard|\\w+ly)\\s+)*(?:works?|worked|working|runs?|running)\\b",
    "\\b(?:is|are)\\s+(?:\\w+\\s+)?being\\s+worked\\s+on\\b",
    "^\\s*(?:(?:already|still|currently|now)\\s+)*working\\s+on\\s+(?:it|support|adding|an?)\\b",
    "\\bin\\s+the\\s+works\\b",
    "\\b(?:adapter|instance|tests?|search|scan|diagnosis)\\s+(?:is|are|has\\s+been)\\s+(?:\\w+\\s+)?running\\b",
  ].join("|"),
  "gi",
);
/** A "no" or "not" that denies something else than the running: "not tested", "with no problems", "no doubt". */
const DENIES_ELSE = new RegExp(
  [
    "\\b(?:with|despite|needs?|requires?)\\s+no\\b",
    "\\bno\\s+(?:doubt|problems?|issues?|worries)\\b",
    "\\bnot\\s+(?:only|just)\\b",
    "\\b(?:not|never|nobody|no\\s+one)\\s+(?:(?:has|have|is|was|been|yet|ever|\\w+ly)\\s+)*(?:tested|confirmed|verified|checked|measured|proven|reported)\\b(?!\\s+(?:yet\\s+)?(?:that|to|whether|if|how|as|it|this|the|working|running|supported)\\b)",
  ].join("|"),
  "gi",
);
/** From here on a clause asks: "tell us whether it works", "which function works" claim nothing. */
const ASKED = new RegExp(
  [
    "\\b(?:whether|how|what)\\b",
    // "which function works" asks, "a model which works" claims
    "\\bwhich\\b(?!\\s+(?:(?:also|already|still|now|\\w+ly)\\s+)?(?:works?|worked|runs?|is|are|has|have|should|will|would|does|can|seems?|appears?)\\b)",
    "(?:^|\\b(?:please|to|you))\\s*(?:also\\s+|just\\s+)?(?:tell|let)\\s+us\\b",
    "\\b(?:say|see|knows?|find\\s+out|show|report|write)\\s+(?:\\w+\\s+)?(?:if|when|which)\\b",
    // the verb: "confirm that it works" asks, "the check shows it works" claims
    "(?<!\\b(?:an?|the|our|this|quick|last|first|every|each)\\s+)\\b(?:confirm|check|verify)\\b(?!\\s+(?:shows?|says?|proves?)\\b)",
  ].join("|"),
  "i",
);
/** A condition or an aim: "once it works", "until the model is supported", "so that it works". */
const CONDITION = new RegExp(
  `\\b(?:if|once|when|until|unless|as\\s+soon\\s+as|so\\s+that)\\s+(?:it|this|that|they|everything|something|all|\\w*\\d\\w*|(?:an?|the|your|its|this|that|these|each|every|all)(?:\\s+\\w+){1,3}?)\\s+(?:${RUNS})`,
  "gi",
);
/** What denies a statement or leaves it open, when it stands before its end: "no function is known to work". */
const DENIED =
  /\b(?:not|never|no|nobody|none|nothing|neither|nor|cannot|may|might|could|unknown|unclear|unsure|unlikely|doubt|hardly|barely)\b|n't\b/i;

/**
 * Whether a log line claims that the model runs — clause by clause; a question for it or a doubt is no claim.
 *
 * @param line the log line
 */
function claimsToRun(line: string): boolean {
  return line
    .replace(/\b(?:although|though)\s+(?:not|never)\s+(?:(?:yet|been|\w+ly)\s+)*\w+ed\b/gi, ",")
    .split(
      /[.,;:!?()–—]|\s-\s|\b(?:but|and|although|though|because|however)\b|(?<!\bnot\s)\byet\b(?=\s+(?:it|this|the|works|runs|should|is|fully)\b)/i,
    )
    .map(clause => clause.replace(OTHERS, " ").replace(DENIES_ELSE, " "))
    .map(clause => clause.slice(0, ASKED.exec(clause)?.index).replace(CONDITION, " "))
    .some(clause =>
      [...clause.matchAll(new RegExp(RUNS, "gi"))].some(
        claim => !DENIED.test(clause.slice(0, claim.index + claim[0].length)),
      ),
    );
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
