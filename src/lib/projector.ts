// The laser and aurora projector (H7073): its whole picture is ONE block of bytes the device reports and takes back as
// a whole. One switch or slider is therefore the last reported block with one field changed, never a command of its own.
import { buildModePackets, decodeBleFrame } from "./ble-frame";
import { hexToRgb, rgbToHex } from "./color";

/** The operate mode's code in Govee's mode commands (`33 05 0c`). */
const OPERATE_MODE = 0x0c;

/** Bytes before the colour list; the last one is the number of colours. */
const HEAD_BYTES = 15;
const COLOR_COUNT_AT = HEAD_BYTES - 1;
const MAX_COLORS = 8;

/** The first frame of a multi-frame report carries 12 data bytes from byte 7 on, every further one 17 from byte 2 on. */
const FIRST_DATA = { from: 7, to: 19 };
const NEXT_DATA = { from: 2, to: 19 };

/** One setting of the block: a switch, a number in its range, or a choice whose datapoint carries the number as text. */
interface ProjectorField {
  at: number;
  kind: "switch" | "brightness" | "speed" | "choice";
  min: number;
  max: number;
}

const onOff = (at: number): ProjectorField => ({ at, kind: "switch", min: 0, max: 1 });
const brightness = (at: number): ProjectorField => ({ at, kind: "brightness", min: 1, max: 100 });
const speed = (at: number, min = 1): ProjectorField => ({ at, kind: "speed", min, max: 100 });
const choice = (at: number, min: number, max: number): ProjectorField => ({ at, kind: "choice", min, max });

/**
 * The block's bytes by datapoint, as Govee's app reads and writes them (Govee Home 7.7.10, module `pact_h6092`,
 * `OperateModeInfoH7070`); the reading is proven on the report of issue #91.
 */
export const PROJECTOR_FIELDS = {
  "laser.power": onOff(0),
  "laser.brightness": brightness(1),
  "laser.pattern_red": choice(2, 0, 16),
  "laser.pattern_green": choice(3, 0, 16),
  "laser.pattern_blue": choice(4, 0, 16),
  "laser.breathing": onOff(5),
  "laser.breathing_speed": speed(6),
  "laser.orbit": onOff(7),
  "laser.orbit_speed": speed(8),
  "aurora.power": onOff(9),
  "aurora.flow_speed": speed(10, 0),
  "aurora.brightness": brightness(11),
  "aurora.color_change": choice(12, 1, 4),
  "aurora.color_change_speed": speed(13),
} as const satisfies Readonly<Record<string, ProjectorField>>;

/** The datapoint of the colour list — the one setting whose length varies. */
export const PROJECTOR_COLORS = "aurora.colors";

/** A datapoint of the projector, below its device. */
export type ProjectorId = keyof typeof PROJECTOR_FIELDS | typeof PROJECTOR_COLORS;

/** Every datapoint of the projector, below its device — a status report carries all of them. */
export const PROJECTOR_IDS: readonly string[] = [...Object.keys(PROJECTOR_FIELDS), PROJECTOR_COLORS];

/** The channels of {@link PROJECTOR_IDS}. */
export const PROJECTOR_CHANNELS: readonly string[] = ["laser", "aurora"];

/** The start of the command token for one setting of the projector (`projector:laser.power`). */
export const PROJECTOR_COMMAND = "projector:";

/**
 * The block from the `ac` frames of a status push: `ac 00 <frames> 00 <bytes in the last frame> …`, then `ac <n> …`,
 * the last one `ac ff …`. A report with a missing frame, or whose length does not fit its own colour count, is no
 * block: a command built on it would write the gap back to the device.
 *
 * @param opCommand `op.command` of the status packet (base64 frames), unchecked
 */
export function projectorBlock(opCommand: unknown): number[] | null {
  if (!Array.isArray(opCommand)) {
    return null;
  }
  const frames = opCommand.map(decodeBleFrame).filter((frame): frame is Buffer => frame?.[0] === 0xac);
  const [first, ...rest] = frames;
  if (!first || first[1] !== 0x00 || first[2] !== frames.length || rest.length === 0) {
    return null;
  }
  const block = [...first.subarray(FIRST_DATA.from, FIRST_DATA.to)];
  for (const [index, frame] of rest.entries()) {
    const last = index === rest.length - 1;
    if (frame[1] !== (last ? 0xff : index + 1)) {
      return null;
    }
    block.push(...frame.subarray(NEXT_DATA.from, last ? NEXT_DATA.from + first[4] : NEXT_DATA.to));
  }
  const colors = block[COLOR_COUNT_AT];
  return colors <= MAX_COLORS && block.length === HEAD_BYTES + 3 * colors ? block : null;
}

/**
 * What the block says, by datapoint. Black is an empty place in the colour list, as in the app.
 *
 * @param block The block of {@link projectorBlock}
 */
export function projectorValues(block: readonly number[]): Record<string, boolean | number | string> {
  const values: Record<string, boolean | number | string> = {};
  for (const [id, { at, kind }] of Object.entries(PROJECTOR_FIELDS)) {
    const byte = block[at];
    values[id] = kind === "switch" ? byte > 0 : kind === "choice" ? String(byte) : byte;
  }
  const colors: string[] = [];
  for (let at = HEAD_BYTES; at < block.length; at += 3) {
    if (block[at] || block[at + 1] || block[at + 2]) {
      colors.push(rgbToHex(block[at], block[at + 1], block[at + 2]));
    }
  }
  values[PROJECTOR_COLORS] = colors.join(",");
  return values;
}

/**
 * One to eight colours as the block's tail: their number, then three bytes each.
 *
 * @param value `#rrggbb,#rrggbb,…`
 */
function colorBytes(value: unknown): number[] | null {
  const colors = typeof value === "string" ? value.split(",").map(color => color.trim()) : [];
  const valid = colors.every(color => /^#?[0-9a-f]{6}$/i.test(color) && !/^#?0{6}$/.test(color));
  if (colors.length < 1 || colors.length > MAX_COLORS || !valid) {
    return null;
  }
  return [colors.length, ...colors.map(hexToRgb).flatMap(({ r, g, b }) => [r, g, b])];
}

/**
 * The block with one setting changed, every other byte as the device reported it; null for a value the setting does
 * not take.
 *
 * @param block The last reported block
 * @param id    The datapoint, e.g. `laser.brightness`
 * @param value Its new value
 */
export function withProjectorValue(block: readonly number[], id: string, value: unknown): number[] | null {
  if (id === PROJECTOR_COLORS) {
    const tail = colorBytes(value);
    return tail && [...block.slice(0, COLOR_COUNT_AT), ...tail];
  }
  const field = (PROJECTOR_FIELDS as Readonly<Record<string, ProjectorField>>)[id];
  if (!field) {
    return null;
  }
  const byte = field.kind === "switch" ? (typeof value === "boolean" ? Number(value) : NaN) : toWholeNumber(value);
  if (!(byte >= field.min && byte <= field.max)) {
    return null;
  }
  const next = [...block];
  next[field.at] = byte;
  return next;
}

/**
 * A number, or a number written as text, rounded; anything else is NaN.
 *
 * @param value The value
 */
function toWholeNumber(value: unknown): number {
  const isText = typeof value === "string" && value.trim() !== "";
  return typeof value === "number" || isText ? Math.round(Number(value)) : NaN;
}

/**
 * The frames that make the projector show a block: the block in `a3` frames, then the switch to the operate mode.
 *
 * @param block The block to show
 */
export function projectorPackets(block: readonly number[]): string[] {
  return buildModePackets(OPERATE_MODE, [...block]);
}
