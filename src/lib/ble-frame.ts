// Govee's BLE frames as the LAN API relays them (ptReal): the encoders for scenes, DIY, music, gradient and
// segments, the scene-speed byte, and the one rule a received frame has to pass.
import { clampByte } from "./color";
import type { GradientEncoding, PartSwitchEncoding, SceneEncoding, SegmentEncoding } from "./device-catalog";
import type { MusicEffect } from "./music-codes";

/**
 * A percentage byte: 0–100, rounded; anything that is no finite number is 0.
 *
 * @param v The value
 */
export function clampByte0_100(v: number): number {
  if (typeof v !== "number" || !Number.isFinite(v)) {
    return 0;
  }
  return Math.max(0, Math.min(100, Math.round(v)));
}

/** ptReal color-segment bitmask size (Govee protocol-fixed): one bit per segment, 56 segments → 7 bytes. */
export const SEGMENT_COLOR_BITMASK_BYTES = 7;

/** ptReal brightness-segment bitmask size (Govee protocol-fixed): twice the color width → 14 bytes. */
export const SEGMENT_BRIGHTNESS_BITMASK_BYTES = 14;

/** A Govee BLE frame: 19 bytes, then the XOR of those 19 in byte 19. */
export const BLE_FRAME_BYTES = 20;

/**
 * XOR over the first `end` bytes — the checksum of a BLE frame.
 *
 * @param data Byte values
 * @param end How many leading bytes count (default: all)
 */
function xorChecksum(data: ArrayLike<number>, end = data.length): number {
  let checksum = 0;
  for (let i = 0; i < end; i++) {
    checksum ^= data[i];
  }
  return checksum;
}

/**
 * A received BLE frame, base64 as Govee relays it (`op.command`, snapshot packets): exactly
 * {@link BLE_FRAME_BYTES} bytes with a matching checksum, else null. The ONE rule for the status
 * push, the segment echo and the snapshot masks — until 3.1.0 three copies, one of them taking any
 * frame of 20 bytes OR MORE (audit DRY-8).
 *
 * @param raw The base64 text
 */
export function decodeBleFrame(raw: unknown): Buffer | null {
  if (typeof raw !== "string") {
    return null;
  }
  const bytes = Buffer.from(raw, "base64");
  if (bytes.length !== BLE_FRAME_BYTES || xorChecksum(bytes, BLE_FRAME_BYTES - 1) !== bytes[BLE_FRAME_BYTES - 1]) {
    return null;
  }
  return bytes;
}

/**
 * Pad data to 19 bytes + append XOR checksum = 20-byte BLE packet
 *
 * @param data Array of byte values to pad and checksum
 */
function finishPacket(data: number[]): number[] {
  while (data.length < 19) {
    data.push(0);
  }
  data.push(xorChecksum(data));
  return data;
}

/**
 * Frame arbitrary payload bytes into 19-byte BLE packets using Govee's
 * line-continuation protocol, then base64 each. Scenes (A3) and DIY (A1) differ
 * only in the header bytes, the per-line continuation prefix, and which header
 * index the 0xff line-marker defaults to when the payload fits a single line —
 * the `% 19` chunking, the `rawData[3] = numLines + 1` count, and the chunk →
 * checksum → base64 tail are identical. Byte-locked by the
 * "A-frame packet framing (byte-golden)" test.
 *
 * @param paramBytes Decoded payload bytes
 * @param header Leading frame bytes (the line count is written at index 3)
 * @param contPrefix Bytes that open each continuation line (before its number)
 * @param initMarker Header index the 0xff marker defaults to for a single line
 */
function buildAFramedPackets(
  paramBytes: number[],
  header: number[],
  contPrefix: number[],
  initMarker: number,
): string[] {
  const rawData: number[] = [...header];
  let numLines = 0;
  let lastLineMarker = initMarker;

  for (const b of paramBytes) {
    if (rawData.length % 19 === 0) {
      numLines++;
      rawData.push(...contPrefix);
      lastLineMarker = rawData.length;
      rawData.push(numLines);
    }
    rawData.push(b);
  }
  rawData[lastLineMarker] = 0xff;
  rawData[3] = numLines + 1;

  // Split into 19-byte chunks, pad + checksum each
  const packets: string[] = [];
  for (let i = 0; i < rawData.length; i += 19) {
    packets.push(Buffer.from(finishPacket(rawData.slice(i, i + 19))).toString("base64"));
  }
  return packets;
}

/**
 * The command byte of the first A3 frame for a library scene of Govee's
 * `sceneType`, as the app sets it (`ScenesOp.parseSceneV1`): type 1 sends
 * `01`, type 2 `02`. Type 1 measured on a H612F (2026-12-17: Halloween and
 * Sweet run with `01`, show the wrong animation with `02`). Every other type
 * keeps `02` until its form is measured on a device.
 *
 * @param sceneType Govee's `sceneType` of the library effect, if known
 */
export function sceneDataCommand(sceneType: number | null | undefined): number {
  return sceneType === 1 ? 0x01 : 0x02;
}

/**
 * Whether the catalogue's scene encoding of the model takes this scene: Govee's app switches on it for scenes of
 * `sceneType` 5 only (`ScenesOp.parseSceneV1`); every other type keeps {@link sceneDataCommand}.
 *
 * @param sceneType Govee's `sceneType` of the library effect, if known
 * @param encoding The model's `sceneEncoding` quirk, if any
 */
export function usesSceneEncoding(sceneType: number | null | undefined, encoding: SceneEncoding | undefined): boolean {
  return encoding !== undefined && sceneType === 5;
}

/**
 * The command byte of the first A3 frame and the data behind it for one library scene.
 *
 * - Generic: {@link sceneDataCommand} and the data whole.
 * - `h6022` (app scene switch 12; its `41` and `00` cases as in govee2mqtt PR #716, proven on a H6022 — #126) for
 *   `sceneType` 5: first data byte `41` or `40` → command `58`, data `5a` + the data from byte 1; any other →
 *   command `04`, data from byte 1.
 *
 * @param paramBytes The decoded `scenceParam`
 * @param sceneType Govee's `sceneType` of the library effect, if known
 * @param encoding The model's `sceneEncoding` quirk, if any
 */
export function sceneCommandAndData(
  paramBytes: number[],
  sceneType: number | null | undefined,
  encoding?: SceneEncoding,
): { command: number; data: number[] } {
  if (!usesSceneEncoding(sceneType, encoding) || paramBytes.length === 0) {
    return { command: sceneDataCommand(sceneType), data: paramBytes };
  }
  const rest = paramBytes.slice(1);
  if (paramBytes[0] === 0x41 || paramBytes[0] === 0x40) {
    return { command: 0x58, data: [0x5a, ...rest] };
  }
  return { command: 0x04, data: rest };
}

/**
 * Build Base64-encoded BLE packets for scene activation via ptReal.
 *
 * @param sceneCode Scene code from library (> 0)
 * @param scenceParam Base64-encoded scene parameter data (may be empty)
 * @param sceneType Govee's `sceneType` of the library effect — picks the command byte ({@link sceneCommandAndData})
 * @param encoding The model's `sceneEncoding` quirk, if any
 */
export function buildScenePackets(
  sceneCode: number,
  scenceParam: string,
  sceneType?: number | null,
  encoding?: SceneEncoding,
): string[] {
  const packets: string[] = [];

  // Multi-packet scene data (A3 framing: header A3 00 01 00 <command>, continuation A3)
  if (scenceParam) {
    const { command, data } = sceneCommandAndData(Array.from(Buffer.from(scenceParam, "base64")), sceneType, encoding);
    packets.push(...buildAFramedPackets(data, [0xa3, 0x00, 0x01, 0x00, command], [0xa3], 1));
  }

  // Final scene-code activation packet: 33 05 04 lo hi
  const lo = sceneCode & 0xff;
  const hi = (sceneCode >> 8) & 0xff;
  const activatePacket = finishPacket([0x33, 0x05, 0x04, lo, hi]);
  packets.push(Buffer.from(activatePacket).toString("base64"));

  return packets;
}

/**
 * Build Base64-encoded BLE packets that hand a mode its settings and switch to it via ptReal: the settings in A3
 * frames (`a3 00 01 <frames> <mode> …`), then `33 05 <mode>`.
 *
 * @param mode Govee's code of the mode
 * @param settings The mode's settings
 */
export function buildModePackets(mode: number, settings: number[]): string[] {
  return [
    ...buildAFramedPackets(settings, [0xa3, 0x00, 0x01, 0x00, mode], [0xa3], 1),
    Buffer.from(finishPacket([0x33, 0x05, mode])).toString("base64"),
  ];
}

/** The data bytes the first A3 frame holds; an effect needs a second frame, the light ignores a single one. */
const FIRST_FRAME_DATA_BYTES = 14;

/**
 * Build Base64-encoded BLE packets that hand over an own effect and start it via ptReal: its bytes in A3 frames
 * (`a3 00 01 <frames> <command> …`), then `33 05 0a <id>`.
 *
 * @param command The command byte of the effect's kind
 * @param data The effect's bytes
 * @param startId The id the effect is started with
 */
export function buildEffectPackets(command: number, data: readonly number[], startId: number): string[] {
  const missing = Math.max(0, FIRST_FRAME_DATA_BYTES + 1 - data.length);
  return [
    ...buildAFramedPackets(
      [...data, ...new Array<number>(missing).fill(0)],
      [0xa3, 0x00, 0x01, 0x00, command],
      [0xa3],
      1,
    ),
    Buffer.from(finishPacket([0x33, 0x05, 0x0a, startId & 0xff, (startId >> 8) & 0xff])).toString("base64"),
  ];
}

/** The segment mask of {@link buildColorModePacket}: the 15 segments of its lights, all of them. */
const ALL_15_SEGMENTS = [0xff, 0x7f] as const;

/**
 * Build a Base64-encoded BLE packet that sets one colour on every segment the way the first H6199 generation takes it:
 * `33 05 0b R G B <Kelvin, high byte first> <mask>` (the Govee app's `SubModeColor` of `pact_tvlightv2`, 6.7.12).
 *
 * @param color The colour
 * @param color.r Red 0-255
 * @param color.g Green 0-255
 * @param color.b Blue 0-255
 * @param kelvin The colour temperature the colour stands for, 0 for a plain colour
 */
export function buildColorModePacket(color: { r: number; g: number; b: number }, kelvin: number): string {
  const channels = [clampByte(color.r), clampByte(color.g), clampByte(color.b)];
  const frame = [0x33, 0x05, 0x0b, ...channels, (kelvin >> 8) & 0xff, kelvin & 0xff, ...ALL_15_SEGMENTS];
  return Buffer.from(finishPacket(frame)).toString("base64");
}

/**
 * Build a Base64-encoded BLE packet for gradient toggle via ptReal: `33 a3 <on>`. Govee's own server switches a H605C
 * with it (#56), and the lamps' snapshots carry it (#26, #44, #57, #120).
 *
 * @param on Gradient on/off
 * @param encoding The catalogue's `gradientEncoding` quirk, none for the usual frame
 */
export function buildGradientPacket(on: boolean, encoding?: GradientEncoding): string {
  const command = encoding === "h6127" ? 0x14 : 0xa3;
  return Buffer.from(finishPacket([0x33, command, on ? 0x01 : 0x00])).toString("base64");
}

/**
 * The frame that switches a part of a lamp and reports the parts: `30`, on the H60B2 `36`.
 *
 * @param encoding The catalogue's `partSwitchEncoding` quirk
 */
export const partSwitchFrame = (encoding: PartSwitchEncoding | undefined): number =>
  encoding === "h60b2" ? 0x36 : 0x30;

/**
 * Build a Base64-encoded BLE packet that switches one part of a lamp via ptReal: `33 30 <part> <on>`.
 *
 * @param part The device's part number (catalogue quirk `partSwitches`)
 * @param on Part on/off
 * @param encoding The catalogue's `partSwitchEncoding` quirk, none for the usual frame
 */
export function buildPartSwitchPacket(part: number, on: boolean, encoding?: PartSwitchEncoding): string {
  return Buffer.from(finishPacket([0x33, partSwitchFrame(encoding), part, on ? 0x01 : 0x00])).toString("base64");
}

/**
 * The sensitivity byte of the music frame: the app's range is 0–99, so 100 goes out as 99.
 *
 * @param sensitivity The value asked for
 */
export function musicSensitivityByte(sensitivity: number): number {
  return Math.min(99, clampByte0_100(sensitivity));
}

/**
 * Build a Base64-encoded BLE packet for music mode via ptReal
 * (`33 05 <sub-mode> <effect code> <sensitivity> [<lead> 01 R G B]`). Without a
 * colour the effect picks its own; the zeros of the padding say so.
 *
 * @param effect The effect as the device knows it (`localMusicEffect`)
 * @param sensitivity Sensitivity; the app's range is 0-99
 * @param color Fixed colour, used where the effect's frame has a field for it
 * @param color.r Red 0-255
 * @param color.g Green 0-255
 * @param color.b Blue 0-255
 */
export function buildMusicModePacket(
  effect: MusicEffect,
  sensitivity: number,
  color?: { r: number; g: number; b: number },
): string {
  const data = [0x33, 0x05, effect.subMode, effect.code, musicSensitivityByte(sensitivity)];
  if (color && effect.colorLead) {
    data.push(...effect.colorLead, 0x01, clampByte(color.r), clampByte(color.g), clampByte(color.b));
  }
  return Buffer.from(finishPacket(data)).toString("base64");
}

/**
 * Build a little-endian segment bitmask.
 * Segment 0 = byte[0] bit 0, Segment 8 = byte[1] bit 0, etc.
 *
 * @param segments Array of 0-based segment indices
 * @param byteCount Number of bitmask bytes (7 for color, 14 for brightness)
 */
export function buildSegmentBitmask(segments: number[], byteCount: number): number[] {
  const mask = new Array<number>(byteCount).fill(0);
  for (const seg of segments) {
    const byteIdx = Math.floor(seg / 8);
    const bitIdx = seg % 8;
    if (byteIdx < byteCount) {
      mask[byteIdx] |= 1 << bitIdx;
    }
  }
  return mask;
}

/** One way to address segments: the bytes behind `33 05`, the zeros in front of the colour's mask, the mask widths. */
interface SegmentForm {
  readonly color: readonly number[];
  readonly colorGap: number;
  readonly colorMaskBytes: number;
  readonly brightness: readonly number[];
  readonly brightnessMaskBytes: number;
  readonly brightnessMin: number;
}

/** The strip form, valid for every model without a `segmentEncoding` quirk. */
const STRIP_FORM: SegmentForm = {
  color: [0x15, 0x01],
  colorGap: 5,
  colorMaskBytes: SEGMENT_COLOR_BITMASK_BYTES,
  brightness: [0x15, 0x02],
  brightnessMaskBytes: SEGMENT_BRIGHTNESS_BITMASK_BYTES,
  brightnessMin: 0,
};

/** The other forms, by the quirk that names them. */
const SEGMENT_FORMS: Readonly<Record<SegmentEncoding, SegmentForm>> = {
  panel: { ...STRIP_FORM, colorGap: 2 },
  h60b0: {
    color: [0x2c, 0x02, 0x01],
    colorGap: 2,
    colorMaskBytes: 2,
    brightness: [0x2c, 0x02, 0x02],
    brightnessMaskBytes: 2,
    brightnessMin: 1,
  },
};

const segmentForm = (encoding: SegmentEncoding | undefined): SegmentForm =>
  encoding ? SEGMENT_FORMS[encoding] : STRIP_FORM;

/**
 * The segments a colour frame of a Govee app snapshot addresses, or null when the frame is no segment colour.
 *
 * @param frame The 20 bytes
 * @param encoding The model's `segmentEncoding` quirk, if any
 */
export function segmentsOfColorFrame(frame: Buffer, encoding: SegmentEncoding | undefined): number[] | null {
  const { color, colorGap, colorMaskBytes } = segmentForm(encoding);
  const head = [0x33, 0x05, ...color];
  if (frame.length !== BLE_FRAME_BYTES || head.some((byte, i) => frame[i] !== byte)) {
    return null;
  }
  const maskAt = head.length + 3 + colorGap;
  return Array.from({ length: colorMaskBytes * 8 }, (_, i) => i).filter(
    i => (frame[maskAt + Math.floor(i / 8)] >> (i % 8)) & 1,
  );
}

/**
 * Build a Base64-encoded BLE packet for segment color via ptReal. The strip's
 * command: 33 05 15 01 RR GG BB 00×5 bitmask×7
 *
 * @param r Red 0-255
 * @param g Green 0-255
 * @param b Blue 0-255
 * @param segments Array of 0-based segment indices
 * @param encoding The model's `segmentEncoding` quirk, if any
 */
export function buildSegmentColorPacket(
  r: number,
  g: number,
  b: number,
  segments: number[],
  encoding?: SegmentEncoding,
): string {
  const form = segmentForm(encoding);
  const data = [
    0x33,
    0x05,
    ...form.color,
    clampByte(r),
    clampByte(g),
    clampByte(b),
    ...new Array<number>(form.colorGap).fill(0),
    ...buildSegmentBitmask(segments, form.colorMaskBytes),
  ];
  return Buffer.from(finishPacket(data)).toString("base64");
}

/**
 * Build a Base64-encoded BLE packet for segment brightness via ptReal. The
 * strip's command: 33 05 15 02 BB bitmask×14
 *
 * @param brightness Brightness 0-100
 * @param segments Array of 0-based segment indices
 * @param encoding The model's `segmentEncoding` quirk, if any
 */
export function buildSegmentBrightnessPacket(
  brightness: number,
  segments: number[],
  encoding?: SegmentEncoding,
): string {
  const form = segmentForm(encoding);
  const data = [
    0x33,
    0x05,
    ...form.brightness,
    Math.max(form.brightnessMin, clampByte0_100(brightness)),
    ...buildSegmentBitmask(segments, form.brightnessMaskBytes),
  ];
  return Buffer.from(finishPacket(data)).toString("base64");
}

/**
 * Apply speed level to a scene's scenceParam by replacing speed bytes in each page.
 * scenceParam structure: byte[0] = page count, then per page: 1 byte length + N bytes data.
 * Speed byte position within each page: pageLength - 5.
 *
 * @param scenceParam Base64-encoded scene parameter data
 * @param speedLevel Speed level index (0-based)
 * @param speedConfig JSON config string from speedInfo.config
 * @returns Modified Base64-encoded scenceParam with speed bytes replaced
 */
export function applySceneSpeed(scenceParam: string, speedLevel: number, speedConfig: string): string {
  if (!scenceParam || !speedConfig) {
    return scenceParam;
  }

  let configEntries: Array<{ page?: unknown; moveIn?: unknown } | null>;
  try {
    configEntries = JSON.parse(speedConfig);
  } catch {
    // Govee's speedInfo.config schema can drift — this is a pure helper
    // without a logger, so a malformed config falls back silently: the
    // un-modified scenceParam keeps the activation working at default
    // speed instead of failing the whole scene command.
    return scenceParam;
  }

  if (!Array.isArray(configEntries) || configEntries.length === 0) {
    return scenceParam;
  }

  const bytes = Array.from(Buffer.from(scenceParam, "base64"));
  if (bytes.length === 0) {
    return scenceParam;
  }

  const pageCount = bytes[0];
  let offset = 1;

  for (let pageIdx = 0; pageIdx < pageCount && offset < bytes.length; pageIdx++) {
    const pageLen = bytes[offset];
    if (offset + 1 + pageLen > bytes.length) {
      break;
    }

    const moveIn = configEntries.find(c => c?.page === pageIdx)?.moveIn;
    const speed: unknown = Array.isArray(moveIn) ? moveIn[speedLevel] : undefined;
    if (typeof speed === "number") {
      const speedBytePos = offset + 1 + (pageLen - 5);
      if (speedBytePos > offset && speedBytePos < offset + 1 + pageLen) {
        bytes[speedBytePos] = speed;
      }
    }

    offset += 1 + pageLen;
  }

  return Buffer.from(bytes).toString("base64");
}
