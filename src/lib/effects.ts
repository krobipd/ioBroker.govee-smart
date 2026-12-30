// Own effects in the user's colours — what Govee's app offers under "DIY". Which effects a model has stands in
// effects.json (the catalogue names the list, quirk `effects`); this module turns a wish into the bytes for the light.
//
// Three kinds of effects, by the command byte that carries them:
// - palette (04): `<family> <variant> <speed> <3n> <RGB…> 00`; up to four families can be mixed
// - painted (03): the colours lie on the light's LED groups (quirk `effectLeds`) and the whole picture moves
// - a form of the lamp's own (the list names the command): one byte template per effect
import effectsFile from "../../effects.json";
import { buildEffectPackets } from "./ble-frame";
import { hexToRgb } from "./color";
import type { DeviceQuirks } from "./device-catalog";
import { EFFECT_NAMES } from "./effect-names";
import { resolveLabel } from "./i18n";

/** The most colours an effect takes. */
export const EFFECT_COLORS_MAX = 8;

/** The most effects one mix holds. */
const MIX_MAX = 4;

/** The ids the effects are started with (`33 05 0a <id>`), each as tried on a light for its command. */
const PALETTE = { command: 0x04, start: 24 };
const PAINTED = { command: 0x03, start: 800 };
const OWN_START = 254;

/** Bytes, `S` speed, `<max-min/n>` speed as a time, colour lists (`C P Q A N K<d> G`), `B` background, `[ ]` `{ }` lengths. */
const TOKEN = /<\d+-\d+\/\d>|[0-9a-f]{2}|K\d|[SCPQANGB[\]{}]/g;

interface PaletteEntry {
  name: string;
  min?: number;
  max?: number;
  speed?: number;
}

interface EffectList {
  /** `<family>.<variant>`, or that with a name of its own on this list. */
  palette?: (string | string[])[];
  command?: number;
  /** Name, template, fewest and most colours. */
  effects?: (string | number)[][];
}

const LISTS = effectsFile.lists as Readonly<Record<string, EffectList>>;
const PALETTE_ENTRIES = effectsFile.palette as Readonly<Record<string, PaletteEntry>>;

/** One effect of a light. */
export interface Effect {
  /** Its name in the app, in English. */
  readonly name: string;
  /** Which of the light's effects of that name it is, from 1 — 0 when there is one only. */
  readonly number: number;
  /** The fewest colours it takes. */
  readonly min: number;
  /** The most colours it takes; 0 = its colours are fixed. */
  readonly max: number;
  /** The command byte of its frames. */
  readonly command: number;
  /** The id it is started with. */
  readonly start: number;
  /** Its bytes, see {@link TOKEN}. */
  readonly template: string;
  /** The LED groups a painted effect is laid on. */
  readonly leds: number;
  /** Family and variant where it can be mixed with others. */
  readonly mix?: readonly [number, number];
}

/** What the user wants an effect to look like. */
export interface EffectLook {
  /** `#rrggbb`, 1 to 8 of them. */
  readonly colors: readonly string[];
  /** `#rrggbb` behind the moving part. */
  readonly background: string;
  /** 1 slow to 100 fast. */
  readonly speed: number;
}

/** One effect command as it goes to the router: the frames, and in words what they show. */
export interface EffectOrder {
  /** `Twinkle 1+Jumping 2`. */
  readonly effect: string;
  /** Its colours, background and speed. */
  readonly look: EffectLook;
  /** The frames, base64. */
  readonly frames: string[];
}

/**
 * The effect behind a palette code.
 *
 * @param entry `<family>.<variant>`, or that with a name of its own
 */
function paletteEffect(entry: string | string[]): Omit<Effect, "number"> {
  const [code, ownName] = typeof entry === "string" ? [entry] : entry;
  const [family, variant] = code.split(".").map(Number);
  const { name, min = 1, max = EFFECT_COLORS_MAX, speed } = PALETTE_ENTRIES[code];
  const lead = Buffer.from([family, variant]).toString("hex");
  return {
    name: ownName ?? name,
    min,
    max,
    ...PALETTE,
    template: `${lead}${speed === undefined ? "S" : Buffer.from([speed]).toString("hex")}P00`,
    leds: 0,
    ...(speed === undefined && effectsFile.mixable.includes(family) ? { mix: [family, variant] as const } : {}),
  };
}

/** The ways an effect can go: its frames over the LAN, or over the Govee account. */
export interface EffectWays {
  /** Over the LAN. */
  lan: boolean;
  /** Over the Govee account. */
  account: boolean;
}

/**
 * The ways on which a model takes its effects at all; the catalogue knows which frames get lost. The object tree and the
 * command both ask here, so that a light has the datapoints exactly where a way can carry them.
 *
 * @param quirks The model's catalogue entry
 */
export function effectWays(
  quirks: Pick<DeviceQuirks, "brokenLanFrames" | "brokenBrokerCommands"> | undefined,
): EffectWays {
  return { lan: quirks?.brokenLanFrames !== true, account: quirks?.brokenBrokerCommands !== true };
}

/** The lists already put together, by list name and LED groups. */
const built = new Map<string, readonly Effect[]>();

/**
 * The effects of a model in the order of the dropdown; none where the catalogue names no list.
 *
 * @param quirks The model's catalogue entry
 */
export function effectsOf(quirks: Pick<DeviceQuirks, "effects" | "effectLeds"> | undefined): readonly Effect[] {
  const list = quirks?.effects === undefined ? undefined : LISTS[quirks.effects];
  if (!list) {
    return [];
  }
  const leds = quirks?.effectLeds ?? 0;
  const key = `${quirks?.effects}|${leds}`;
  const known = built.get(key);
  if (known) {
    return known;
  }
  const effects: Omit<Effect, "number">[] = [
    ...(list.palette ?? []).map(paletteEffect),
    ...(list.effects ?? []).map(([name, template, min, max]) => ({
      name: String(name),
      min: Number(min),
      max: Number(max),
      command: Number(list.command),
      start: OWN_START,
      template: String(template),
      leds: 0,
    })),
    ...(leds > 0 ? effectsFile.painted : []).map(([name, template]) => ({
      name,
      min: 1,
      max: EFFECT_COLORS_MAX,
      ...PAINTED,
      template,
      leds,
    })),
  ];
  const seen = new Map<string, number>();
  const result = effects.map(effect => {
    const number = (seen.get(effect.name) ?? 0) + 1;
    seen.set(effect.name, number);
    return { ...effect, number: effects.filter(e => e.name === effect.name).length > 1 ? number : 0 };
  });
  built.set(key, result);
  return result;
}

/**
 * The name of an effect, with its number where the light has several of that name.
 *
 * @param effect The effect
 * @param name Its name in one language
 */
const numbered = (effect: Effect, name: string): string => (effect.number > 0 ? `${name} ${effect.number}` : name);

/**
 * The name of an effect in the system language.
 *
 * @param effect The effect
 */
export function effectLabel(effect: Effect): string {
  const key = EFFECT_NAMES[effect.name];
  return numbered(effect, key ? resolveLabel(key) : effect.name);
}

/**
 * Whether an effect has a background colour.
 *
 * @param effect The effect
 */
export const hasBackground = (effect: Effect): boolean => effect.template.includes("B");

/**
 * A comma list of colours, or null when an entry is none.
 *
 * @param value The written value
 */
export function parseColors(value: unknown): string[] | null {
  const colors = typeof value === "string" ? value.split(",").map(color => color.trim()) : [];
  return colors.length > 0 && colors.every(color => /^#?[0-9a-f]{6}$/i.test(color))
    ? colors.map(color => `#${color.replace("#", "").toLowerCase()}`)
    : null;
}

/**
 * A speed from 1 to 100, or null when the value is none.
 *
 * @param value The written value
 */
export function parseSpeed(value: unknown): number | null {
  const speed = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
  return Number.isFinite(speed) && speed >= 1 && speed <= 100 ? Math.round(speed) : null;
}

/**
 * The effect a name stands for, in the system language or in English; a name several effects share means the first.
 *
 * @param effects The light's effects
 * @param text The written name
 */
function effectNamed(effects: readonly Effect[], text: string): Effect {
  const wanted = text.trim().toLowerCase();
  const named = (effect: Effect): boolean =>
    [effect.name, effectLabel({ ...effect, number: 0 })].some(
      name => numbered(effect, name).toLowerCase() === wanted || name.toLowerCase() === wanted,
    );
  const found = effects.find(named);
  if (!found) {
    throw new Error(`"${text.trim()}" is no effect of this light`);
  }
  return found;
}

/**
 * Read one line `<effect>[+<effect>…][:<colours>[:<speed>[:<background>]]]`, e.g. `Blink:#ff5000:80`. What the line
 * leaves out keeps its present value; a part that cannot be read refuses the whole line.
 *
 * @param effects The light's effects
 * @param line The written line
 * @param present The look as the datapoints show it
 */
export function parseEffectCommand(
  effects: readonly Effect[],
  line: string,
  present: EffectLook,
): { effects: Effect[]; look: EffectLook } {
  const [names, colorText = "", speedText = "", backgroundText = "", ...rest] = line.split(":").map(p => p.trim());
  if (rest.length > 0) {
    throw new Error(`"${line}" has more than four parts (effect:colours:speed:background)`);
  }
  const chosen = names.split("+").map(name => effectNamed(effects, name));
  if (chosen.length > MIX_MAX) {
    throw new Error(`a mix holds at most ${MIX_MAX} effects`);
  }
  const unmixable = chosen.length > 1 ? chosen.find(effect => !effect.mix) : undefined;
  if (unmixable) {
    throw new Error(`"${effectLabel(unmixable)}" cannot be mixed with other effects`);
  }
  const colors = colorText === "" ? present.colors : parseColors(colorText);
  if (!colors) {
    throw new Error(`"${colorText}" is no list of colours (#rrggbb,#rrggbb)`);
  }
  const speed = speedText === "" ? present.speed : parseSpeed(speedText);
  if (speed === null) {
    throw new Error(`"${speedText}" is no speed from 1 to 100`);
  }
  const background = backgroundText === "" ? [present.background] : parseColors(backgroundText);
  if (background?.length !== 1) {
    throw new Error(`"${backgroundText}" is no colour (#rrggbb)`);
  }
  return { effects: chosen, look: { colors, speed, background: background[0] } };
}

/**
 * The colours as many as an effect takes: too many are cut, too few are repeated.
 *
 * @param colors The wished colours
 * @param min The fewest the effect takes
 * @param max The most it takes
 */
function fitted(colors: readonly string[], min: number, max: number): number[][] {
  const count = Math.min(Math.max(colors.length, min), max);
  return Array.from({ length: count }, (_, i) => {
    const { r, g, b } = hexToRgb(colors[i % colors.length]);
    return [r, g, b];
  });
}

/**
 * The colours laid on the LED groups: as many contiguous blocks as there are colours.
 *
 * @param colors RGB of every colour
 * @param leds The light's LED groups
 */
function painted(colors: readonly number[][], leds: number): number[] {
  const groups = Math.min(colors.length, leds);
  const bytes = [groups];
  for (let g = 0; g < groups; g++) {
    const from = Math.floor((g * leds) / groups);
    const to = Math.floor(((g + 1) * leds) / groups);
    bytes.push(to - from, ...colors[g], ...Array.from({ length: to - from }, (_, i) => from + i));
  }
  return bytes;
}

/**
 * The bytes of one template token that stands for a colour list or the speed.
 *
 * @param token The token
 * @param colors RGB of every colour
 * @param look Speed and background
 * @param leds The light's LED groups
 */
function tokenBytes(token: string, colors: readonly number[][], look: EffectLook, leds: number): number[] {
  switch (token[0]) {
    case "S":
      return [look.speed];
    case "<": {
      const [slow, fast, width] = (token.match(/\d+/g) ?? []).map(Number);
      const time = Math.round(slow - ((slow - fast) * (look.speed - 1)) / 99);
      return Array.from({ length: width }, (_, i) => (time >> (8 * i)) & 0xff);
    }
    case "C":
      return [colors.length, ...colors.flat()];
    case "P":
      return [3 * colors.length, ...colors.flat()];
    case "Q":
      return [colors.length, ...colors.flatMap(color => [...color, 0xff])];
    case "A":
      return [colors.length, ...colors.flatMap(color => [...color, 0xe6])];
    case "N":
      return [colors.length];
    case "K":
      return colors.flatMap((_, i) => colors[(i + Number(token[1])) % colors.length]);
    case "G":
      return painted(colors, leds);
    case "B": {
      const { r, g, b } = hexToRgb(look.background);
      return [r, g, b];
    }
    default:
      return [parseInt(token, 16)];
  }
}

/**
 * Fill a template with a look.
 *
 * @param effect The effect
 * @param look Colours, background and speed
 */
export function effectBytes(effect: Pick<Effect, "template" | "min" | "max" | "leds">, look: EffectLook): number[] {
  const colors = effect.max > 0 ? fitted(look.colors, effect.min, effect.max) : [];
  const open: number[][] = [[]];
  for (const token of effect.template.match(TOKEN) ?? []) {
    if (token === "[" || token === "{") {
      open.push([]);
    } else if (token === "]" || token === "}") {
      const block = open.pop() ?? [];
      const length = token === "]" ? [block.length] : [block.length & 0xff, block.length >> 8];
      open[open.length - 1].push(...length, ...block);
    } else {
      open[open.length - 1].push(...tokenBytes(token, colors, look, effect.leds));
    }
  }
  return open[0];
}

/**
 * The frames that show one effect, or several mixed into one.
 *
 * @param effects The effect, or up to four that can be mixed
 * @param look Colours, background and speed
 */
export function effectFrames(effects: readonly Effect[], look: EffectLook): string[] {
  const [first] = effects;
  if (effects.length === 1) {
    return buildEffectPackets(first.command, effectBytes(first, look), first.start);
  }
  const parts = Buffer.from(effects.flatMap(effect => effect.mix ?? [])).toString("hex");
  const mixed = {
    template: `ff00SP[${parts}]`,
    min: Math.max(...effects.map(effect => effect.min)),
    max: Math.min(...effects.map(effect => effect.max)),
    leds: 0,
  };
  return buildEffectPackets(first.command, effectBytes(mixed, look), first.start);
}
