// GV-27 — The segment wizard is a React component of its own (variant B), not built on dm-utils.
// krobi 2026-07-11 (note, no wording kept): "B (custom React, like public-holidays)"; approved 2026-10-08 09:39
/// <reference types="node" />
import * as fs from "node:fs";
import * as path from "node:path";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { I18n } from "@iobroker/gui-components";
import { beforeEach, describe, expect, it } from "vitest";

import enJson from "../i18n/en.json";
import { SegmentWizard } from "../SegmentWizard";

beforeEach(() => {
  I18n.extendTranslations(enJson, "en");
  I18n.setLanguage("en");
});

/** What the adapter answers to each action of the segment wizard, for a strip whose first segment is lit. */
const ANSWERS: Record<string, unknown> = {
  list: { devices: [{ value: "H6160:AABB", label: "Strip Living", model: "H6160", online: true, segments: 10 }] },
  start: { snapshot: { phase: "measuring", total: 55, currentIndex: 0, confirmed: [] }, active: true },
  yes: { snapshot: { phase: "measuring", total: 55, currentIndex: 1, confirmed: [0] } },
  apply: { applied: true, segmentCount: 1, list: "", hasGaps: false },
  done: { done: true, segmentCount: 1, list: "", hasGaps: false },
};

/** The buttons that take the segment wizard on; the first that can be pressed is pressed. Which it shows when is open. */
const ONWARD = ["wiz-apply", "wiz-finish", "wiz-lit", "wiz-start"];

/**
 * The segment wizard on its own, with nothing but the admin's connection, pressed on until it shows its success.
 *
 * @returns whether it came to its success, and the messages it sent to the adapter
 */
async function pressedThrough(): Promise<{ succeeded: boolean; messages: string[] }> {
  const messages: string[] = [];
  const socket = {
    sendTo: (_instance: string, message: string, data: { action?: string } | null) => {
      messages.push(message);
      return Promise.resolve(ANSWERS[data?.action ?? ""] ?? null);
    },
    getState: () => Promise.resolve(null),
    subscribeState: () => Promise.resolve(),
    unsubscribeState: () => {},
  };
  render(
    <SegmentWizard
      socket={socket}
      namespace="govee-smart.0"
    />,
  );
  let succeeded = false;
  let last: string | undefined;
  /**
   * Waits until the wizard shows its success, or a button that takes it on.
   *
   * @param passed the button that does not count
   * @param timeout how long, in ms
   * @returns the button, none with the success
   */
  const next = (passed?: string, timeout = 1000): Promise<string | undefined> =>
    waitFor(
      () => {
        succeeded = last !== undefined && screen.queryByTestId("wiz-success") !== null;
        const button = ONWARD.find(id => screen.queryAllByTestId(id).some(shown => !shown.hasAttribute("disabled")));
        need(succeeded || (button !== undefined && button !== passed), "the wizard goes on");
        return succeeded ? undefined : button;
      },
      { timeout },
    );
  for (let pressed = 0; pressed <= 12; pressed++) {
    // a moment may pass until it goes on; a button that stays is pressed again only when nothing new comes
    const button = await next(last, 300)
      .catch(() => next())
      .catch(() => undefined);
    if (!button) {
      break;
    }
    last = button;
    // the adapter's answer arrives, and the wizard shows what follows from it
    await act(async () => {
      fireEvent.click(screen.getByTestId(button));
      await new Promise(resolve => setTimeout(resolve, 0));
    });
  }
  cleanup();
  return { succeeded, messages };
}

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

/**
 * The methods and functions of the source files, by name, each with the text of its body.
 *
 * @param code the source texts without comments
 */
function methodsOf(code: string[]): Map<string, string> {
  const methods = new Map<string, string>();
  const add = (name: string, body: string): void => void methods.set(name, `${methods.get(name) ?? ""} ${body}`);
  for (const text of code) {
    for (const { 1: name, index, 0: head } of text.matchAll(/\b(\w+)\s*(?:<[^<>()]*>)?\s*\(/g)) {
      const at = startOfBody(text, endOfBlock(text, index + head.length - 1) + 1);
      if (at >= 0 && !/^(?:if|for|await|while|switch|catch|function)$/.test(name)) {
        add(name, text.slice(at, endOfBlock(text, at) + 1));
      }
    }
    for (const { 1: name, index, 0: head } of text.matchAll(
      /\b(\w+)\s*=\s*(?:async\s*)?(?=function\b|\w+\s*=>|\([^()]*\)\s*(?::[^=;]*)?=>)/g,
    )) {
      add(name, statementAt(text, index + head.length));
    }
  }
  return methods;
}

/**
 * Where the body of a method opens after its parameters, past the type it returns; -1 when none follows.
 *
 * @param code the source text
 * @param after the position behind the closing bracket of the parameters
 */
function startOfBody(code: string, after: number): number {
  let i = after;
  let inType = 0;
  let typed = false;
  for (; i < code.length; i++) {
    if (code[i] === "{") {
      if (inType === 0 && !/[:|&]\s*$/.test(code.slice(after, i))) {
        return i;
      }
      i = endOfBlock(code, i);
    } else if (code[i] === "<") {
      inType++;
    } else if (code[i] === ">") {
      inType--;
    } else if (code[i] === ":" && !typed) {
      typed = true;
    } else if (!(typed ? /[\w\s.|&"',[\]]/ : /\s/).test(code[i])) {
      return -1;
    }
  }
  return -1;
}

/**
 * The statement that begins at a position: a block, or the text up to its semicolon.
 *
 * @param code the source text
 * @param from the position
 */
function statementAt(code: string, from: number): string {
  const block = /^\s*\{/.exec(code.slice(from));
  if (block) {
    return code.slice(from, endOfBlock(code, from + block[0].length - 1) + 1);
  }
  let i = from;
  while (i < code.length && !/[;)\]}]/.test(code[i])) {
    if (/["'`]/.test(code[i])) {
      i = endOfString(code, i);
    } else if (/[([{]/.test(code[i])) {
      i = endOfBlock(code, i);
    }
    i++;
  }
  return code.slice(from, i);
}

/**
 * The parts of a source text that run more than once: the loops with their condition, and what is done for each entry.
 *
 * @param code the source text
 */
function loopsIn(code: string): string[] {
  const loops: string[] = [];
  for (const { index, 0: head } of code.matchAll(/\b(?:for\s*(?:await\s*)?|while\s*)\(/g)) {
    const end = endOfBlock(code, index + head.length - 1) + 1;
    loops.push(code.slice(index, end) + statementAt(code, end));
  }
  for (const { index, 0: head } of code.matchAll(/\bdo\s*\{|\.(?:forEach|map|reduce|some|every|flatMap)\s*\(/g)) {
    const end = endOfBlock(code, index + head.length - 1) + 1;
    // a "do" loop is not over with its block: its condition runs each time too
    const condition = /^\s*while\s*\(/.exec(code.slice(end));
    loops.push(code.slice(index, condition ? endOfBlock(code, end + condition[0].length - 1) + 1 : end));
  }
  return loops;
}

/** Elements of a form that only show something. */
const SHOWS_ONLY = /^:\s*["'](?:static\w*|header|divider|infoBox)["']/;

/** Something the device manager offers. */
interface Offer {
  /** What it says of itself. */
  text: string;
  /** What it runs, when it is an action. */
  handler: string;
}

/**
 * A source text in words: each key of a text with the text itself, each name taken apart, in small letters.
 *
 * @param code the source text
 * @param texts the English texts of the adapter
 */
const inWords = (code: string, texts: Record<string, string>): string =>
  code
    .replace(/["'](\w+)["']/g, (all, name: string) => `${all} ${texts[name] ?? ""}`)
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .toLowerCase();

/**
 * What a source file of the device manager offers to press or to fill in: an action (it has a handler) and an element
 * of a form with their name and label, and the title of a dialog. A text that is only shown is no offer.
 *
 * @param code the source text without comments
 * @param texts the English texts of the adapter
 */
function offers(code: string, texts: Record<string, string>): Offer[] {
  const found: Offer[] = [];
  for (let at = code.indexOf("{"); at >= 0; at = code.indexOf("{", at + 1)) {
    const own = propertiesOf(code, at);
    const element = own.get("type");
    const isElement = element !== undefined && /^:\s*["']/.test(element) && !SHOWS_ONLY.test(element);
    if (own.has("handler") || isElement || own.has("title")) {
      const key = /(\w+)["']?\s*:\s*$/.exec(code.slice(0, at))?.[1] ?? "";
      // What describes an action names it; what describes a field explains it.
      const naming = ["id", "label", "title", "inputBefore", ...(own.has("handler") ? ["description"] : [])];
      const said = naming.map(name => own.get(name) ?? "");
      const text = inWords(`${key} ${said.join(" ")}`, texts);
      found.push({ text, handler: own.get("handler") ?? "" });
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
/** A question to the user, as dm-utils asks it. */
const QUESTION = /\bshow(?:Form|Confirmation)\b/;
/** Code in words that lights something: it sends the device a command, or it speaks of lighting up or blinking. */
const LIGHTS =
  /\bsend (?:\w+ )*command\b|\bsend (?:segment|pt real|colou?r|power|brightness)|\bset (?:segment )?(?:colou?r|brightness|power)\b|\b(?:lit|flash\w*|blink\w*|glow\w*|illuminat\w*|shines?|shining|light(?:s|ing)? up)\b|\blight (?:the |each |every |one |this |that |next )*(?:segment|piece|section|part|zone)/;
/** Code that keeps what was found out, as the number or the list of the segments. */
const KEEPS =
  /\.\s*\w*segments?(?:count|length|list|indices|map)?\s*=(?!=)|\b(?:save|store|persist|apply|update|write|remember|setstate)\w*\([^;]*segment|\b(?:save|store|persist|apply|write|remember|update|set)\w*segment(?:s|count|length|list|indices|map)\w*\s*\(/i;

/**
 * The methods a source text names, once for each time it does.
 *
 * @param code the source text
 * @param methods the methods of the device manager
 */
const named = (code: string, methods: Map<string, string>): string[] =>
  [...code.matchAll(/(?:\bthis\s*\.\s*|(?<![\w.]))(\w+)\b/g)].map(m => m[1]).filter(name => methods.has(name));

/**
 * The methods a source text runs, over the methods it runs.
 *
 * @param code the source text
 * @param methods the methods of the device manager
 * @param seen the methods found already
 */
function runs(code: string, methods: Map<string, string>, seen = new Set<string>()): Set<string> {
  for (const name of named(code, methods)) {
    if (!seen.has(name)) {
      seen.add(name);
      runs(methods.get(name) ?? "", methods, seen);
    }
  }
  return seen;
}

/**
 * A source text together with the methods it runs.
 *
 * @param code the source text
 * @param methods the methods of the device manager
 */
const withMethods = (code: string, methods: Map<string, string>): string =>
  [code, ...[...runs(code, methods)].map(name => methods.get(name) ?? "")].join("\n");

/**
 * Whether an action leads the user along the strip: one and the same loop lights something and asks the user.
 *
 * @param handler what the action runs
 * @param methods the methods of the device manager
 * @param texts the English texts of the adapter
 */
function leadsAlong(handler: string, methods: Map<string, string>, texts: Record<string, string>): boolean {
  const called = [...runs(handler, methods)].map(name => ({ name, body: methods.get(name) ?? "" }));
  const loops = [
    ...[handler, ...called.map(({ body }) => body)].flatMap(loopsIn),
    // a method that runs itself again is a loop too
    ...called.filter(({ name, body }) => runs(body, methods).has(name)).map(({ body }) => body),
  ];
  return loops
    .map(loop => withMethods(loop, methods))
    .some(loop => QUESTION.test(loop) && LIGHTS.test(inWords(loop, texts)));
}

/**
 * Whether an offer of the device manager is the segment wizard: a wizard that is about segments, or whatever leads along
 * the strip and finds out its segments under another name. A wizard for something else is none, nor is an action that
 * only lights a segment, or one that only asks.
 *
 * @param offer the offer
 * @param methods the methods of the device manager
 * @param texts the English texts of the adapter
 */
function isSegmentWizard(offer: Offer, methods: Map<string, string>, texts: Record<string, string>): boolean {
  const said = offer.text.replace(POINTS_THERE, " ");
  const run = withMethods(offer.handler, methods);
  const aboutSegments = SEGMENTS.test(said) || /segment/i.test(run);
  const findsOut = MEASURES.test(said) || KEEPS.test(run);
  return aboutSegments && (ANY_WIZARD.test(said) || (findsOut && leadsAlong(offer.handler, methods, texts)));
}

/** A device manager made up to try the reading on: only its last two actions light each piece and ask for it. */
const MADE_UP = `class MadeUp {
  private actions(): unknown[] {
    return [
      { id: "once", handler: async (context: ActionContext) => this.ask(context) },
      { id: "asks", handler: async (context: ActionContext) => { while (await this.ask(context)) { this.load(); } } },
      { id: "each", handler: async (context: ActionContext) => this.each(context) },
      { id: "next", handler: async (context: ActionContext) => this.next(context) },
    ];
  }
  private async ask(context: ActionContext): Promise<boolean> {
    return (await context.showForm({ items: {} })) !== undefined;
  }
  private async each(context: ActionContext): Promise<void> {
    for (let piece = 0; piece < 3; piece++) {
      await this.blink(piece);
      await this.ask(context);
    }
  }
  private async next(context: ActionContext): Promise<void> {
    await this.host.sendCommand("power", true);
    if (await this.ask(context)) {
      await this.next(context);
    }
  }
}`;

const WIZARD = path.join(ADMIN, "SegmentWizard.tsx");

describe("GV-27 the segment wizard is the adapter's own React component", () => {
  it("a component of the adapter's own leads through the segment wizard alone, without the device manager", async () => {
    const { succeeded, messages } = await pressedThrough();
    expect(succeeded).toBe(true);
    need(messages.length > 0, "the wizard spoke to the adapter");
    // the admin speaks to a device manager with messages that begin so
    expect(messages.filter(message => message.startsWith("dm:"))).toEqual([]);
  });

  it("the segment wizard is not built on dm-utils", () => {
    const files = [...withImports(WIZARD)];
    need(files.flatMap(importsOf).includes("react"), "the wizard's imports were read");
    expect(files.filter(file => deviceManagerIn(file).length > 0)).toEqual([]);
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
    const madeUp = methodsOf([MADE_UP]);
    const read = offers(MADE_UP, {}).map(({ handler }) => leadsAlong(handler, madeUp, {}));
    need(
      read.join() === "false,false,true,true",
      "a loop is found that lights and asks, in the methods an action runs",
    );
    const methods = methodsOf(code);
    expect(offered.filter(offer => isSegmentWizard(offer, methods, texts)).map(({ text }) => text)).toEqual([]);
  });
});
