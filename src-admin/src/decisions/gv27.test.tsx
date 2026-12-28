// GV-27 — The segment wizard is a React component of its own (variant B), not built on dm-utils.
// krobi 2026-07-11 (note, no wording kept): "B (custom React, like public-holidays)"; approved 2026-10-08 09:39
/// <reference types="node" />
import type * as DeviceListModule from "../useDeviceList";
import * as fs from "node:fs";
import * as path from "node:path";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { I18n } from "@iobroker/gui-components";
import { beforeEach, describe, expect, it, vi } from "vitest";

import enJson from "../i18n/en.json";

vi.mock("../useDeviceList", async importOriginal => ({
  ...(await importOriginal<typeof DeviceListModule>()),
  makeDeviceListApi: () => ({
    listDevices: () =>
      Promise.resolve([{ value: "H6160:AABB", label: "Strip Living", model: "H6160", online: true, segments: 10 }]),
  }),
}));

import { SegmentWizard } from "../SegmentWizard";

beforeEach(() => {
  I18n.extendTranslations(enJson, "en");
  I18n.setLanguage("en");
});

/** A socket of the admin that answers nothing. */
const socket = {
  sendTo: () => Promise.resolve(null),
  getState: () => Promise.resolve(null),
  subscribeState: () => Promise.resolve(),
  unsubscribeState: () => {},
};

/** Where this admin's sources stand. */
const ADMIN = path.join(process.cwd(), "src");
/** Where the adapter's sources stand. */
const ADAPTER = path.join(process.cwd(), "..", "src");
/** The packages of the device manager: its back end and its components for the admin. */
const DEVICE_MANAGER = /dm-utils|dm-gui/;

/**
 * The source files below a folder, without the tests.
 *
 * @param dir the folder
 */
function sources(dir: string): string[] {
  return fs
    .readdirSync(dir, { recursive: true, encoding: "utf-8" })
    .filter(name => /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name))
    .map(name => path.join(dir, name));
}

/**
 * What a source file imports, as it names it.
 *
 * @param file the file
 */
function importsOf(file: string): string[] {
  const text = fs.readFileSync(file, "utf-8");
  return [...text.matchAll(/(?:from|import)\s*\(?\s*["']([^"']+)["']/g)].map(m => m[1]);
}

/**
 * A source file with everything it imports from the repository, over the files it imports.
 *
 * @param file the file
 * @param seen the files read already
 */
function withImports(file: string, seen = new Set<string>()): Set<string> {
  const full = [file, `${file}.ts`, `${file}.tsx`].find(f => /\.tsx?$/.test(f) && fs.existsSync(f));
  if (full && !seen.has(full)) {
    seen.add(full);
    importsOf(full)
      .filter(name => name.startsWith("."))
      .forEach(name => withImports(path.join(path.dirname(full), name), seen));
  }
  return seen;
}

/**
 * The packages of the device manager a source file takes something from.
 *
 * @param file the file
 */
const deviceManagerIn = (file: string): string[] => importsOf(file).filter(name => DEVICE_MANAGER.test(name));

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

/**
 * Where the string that opens at a position ends.
 *
 * @param code the source text
 * @param at the position of its opening quote
 */
function endOfString(code: string, at: number): number {
  let i = at + 1;
  while (i < code.length && code[i] !== code[at]) {
    if (code[i] === "\\") {
      i++;
    } else if (code[at] === "`" && code.startsWith("${", i)) {
      i = endOfBlock(code, i + 1);
    }
    i++;
  }
  return i;
}

/**
 * Where the bracket that opens at a position closes.
 *
 * @param code the source text
 * @param at the position of the opening bracket
 */
function endOfBlock(code: string, at: number): number {
  let i = at + 1;
  while (i < code.length && !/[)\]}]/.test(code[i])) {
    if (/["'`]/.test(code[i])) {
      i = endOfString(code, i);
    } else if (/[([{]/.test(code[i])) {
      i = endOfBlock(code, i);
    }
    i++;
  }
  return i;
}

/**
 * The properties an object literal carries itself, each with its source text.
 *
 * @param code the source text
 * @param at the position of its opening brace
 */
function propertiesOf(code: string, at: number): Map<string, string> {
  const properties = new Map<string, string>();
  const end = endOfBlock(code, at);
  let start = at + 1;
  for (let i = start; i <= end; i++) {
    if (i === end || code[i] === ",") {
      const [, name, value] = /^\s*(?:async\s+)?["']?(\w+)["']?\s*([\s\S]*)$/.exec(code.slice(start, i)) ?? [];
      if (name) {
        properties.set(name, value);
      }
      start = i + 1;
    } else if (/["'`]/.test(code[i])) {
      i = endOfString(code, i);
    } else if (/[([{]/.test(code[i])) {
      i = endOfBlock(code, i);
    }
  }
  return properties;
}

/** Elements of a form that only show something. */
const SHOWS_ONLY = /^:\s*["'](?:static\w*|header|divider|infoBox)["']/;

/**
 * What a source file of the device manager offers to press or to fill in, one text each: an action (it has a handler)
 * and an element of a form with their name and label, and the title of a dialog. A text that is only shown is no offer.
 *
 * @param code the source text without comments
 * @param texts the English texts of the adapter
 */
function offers(code: string, texts: Record<string, string>): string[] {
  const found: string[] = [];
  for (let at = code.indexOf("{"); at >= 0; at = code.indexOf("{", at + 1)) {
    const own = propertiesOf(code, at);
    const element = own.get("type");
    const isElement = element !== undefined && /^:\s*["']/.test(element) && !SHOWS_ONLY.test(element);
    if (own.has("handler") || isElement || own.has("title")) {
      const key = /(\w+)["']?\s*:\s*$/.exec(code.slice(0, at))?.[1] ?? "";
      // What describes an action names it; what describes a field explains it.
      const naming = ["id", "label", "title", "inputBefore", ...(own.has("handler") ? ["description"] : [])];
      const said = naming.map(name => own.get(name) ?? "");
      const read = said.join(" ").replace(/["'](\w+)["']/g, (all, name: string) => `${all} ${texts[name] ?? ""}`);
      found.push(`${key} ${read}`.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase());
    }
  }
  return found;
}

const ANY_WIZARD = /wizard|assist[ae]nt|\bguided\b/;
const SEGMENTS = /segment|\b(?:sections?|zones?|length)\b/;
/** The work of the segment wizard: to find out the segments. To enter their number or to show it is not its work. */
const MEASURES =
  /(?:measur|detect|determin|discover|recogni[sz])(?!ed)|\bfind\b|work out|identify|calibrat|\bscan\b|\bprobe\b|\bcount(?:ing)? (?:the|your|its|all)\b|\bone (?:by|after) (?:one|another|the other)\b/;
/** A text that only names the place where the segment wizard is: "the wizard of the settings page". */
const POINTS_THERE =
  /(?:segment )?(?:wizard|assistant) (?:is )?(?:of|in|on|under) (?:the )?(?:\w+ )?(?:settings|expert)\b[^,.;"'`]*/g;
/** Words that do not say what a wizard is for: "Start the wizard for this light". */
const SAYS_NOTHING =
  /\b(?:for|of|on|with) (?:this|the|your|an?|each|every) (?:device|light|lamp|strip)\b|\w*(?:wizard|assist[ae]nt)\w*|\b(?:start|open|run|launch|show|use|begin|continue|go|to|of|next|now|new|again|first|the|an?|this|your|my|me|help|guided?|step|please|click|here|govee|adapter|action|actions|items?|name|with|dm|en|label|text|translate)\b/g;

/**
 * Whether an offer of the device manager is the segment wizard: any wizard that speaks of segments, any that does not
 * say what it is for, and whatever finds out the segments under another name. A wizard for something else is none.
 *
 * @param offer the text of the offer
 */
function isSegmentWizard(offer: string): boolean {
  const said = offer.replace(POINTS_THERE, " ");
  if (SEGMENTS.test(said)) {
    return ANY_WIZARD.test(said) || MEASURES.test(said);
  }
  return ANY_WIZARD.test(said) && !/[a-z]{2,}/.test(said.replace(SAYS_NOTHING, " "));
}

const WIZARD = path.join(ADMIN, "SegmentWizard.tsx");

describe("GV-27 the segment wizard is the adapter's own React component", () => {
  it("a component of the adapter's own shows the segment wizard", async () => {
    render(
      <SegmentWizard
        socket={socket}
        namespace="govee-smart.0"
      />,
    );
    const shown = await waitFor(() => screen.getByTestId("wiz-start")).then(
      () => true,
      () => false,
    );
    cleanup();
    expect(shown).toBe(true);
  });

  it("the segment wizard is not built on dm-utils", () => {
    const files = [...withImports(WIZARD)];
    need(files.flatMap(importsOf).includes("react"), "the wizard's imports were read");
    expect(files.filter(file => deviceManagerIn(file).length > 0)).toEqual([]);
  });

  it("nor is a component that shows it", () => {
    const showing = sources(ADMIN).filter(file => file !== WIZARD && withImports(file).has(WIZARD));
    need(showing.length > 0, "a component shows the wizard");
    expect(showing.filter(file => deviceManagerIn(file).length > 0)).toEqual([]);
  });

  it("the adapter's device manager offers no segment wizard", () => {
    const managers = sources(ADAPTER).filter(file => importsOf(file).includes("@iobroker/dm-utils"));
    const code = managers.map(file => fs.readFileSync(file, "utf-8").replace(/\/\*[\s\S]*?\*\/|(?<!:)\/\/.*$/gm, ""));
    need(
      code.some(text => /extends\s+DeviceManagement\b/.test(text)),
      "the device manager was read",
    );
    const english = path.join(process.cwd(), "..", "admin", "i18n", "en.json");
    const texts = JSON.parse(fs.readFileSync(english, "utf-8")) as Record<string, string>;
    const offered = code.flatMap(text => offers(text, texts));
    need(offered.length > 0, "what the device manager offers was read");
    expect(offered.filter(isSegmentWizard)).toEqual([]);
  });
});
