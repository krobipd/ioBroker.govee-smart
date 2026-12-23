import { decodeBleFrame } from "./ble-frame";
import type { PushDecoder } from "./device-catalog";
import { GOVEE_CAP_TYPE } from "./govee-constants";
import type { CapabilityOption, CloudStateCapability, GoveeDevice } from "./types";

/**
 * A 20-byte status frame from an appliance's own status push: `aa <fn> <sub>
 * <payload…> <xor>` — Govee's BLE notification format, relayed verbatim in
 * the account broker's `op.command`. The XOR over bytes 0–18 sits in byte 19;
 * measured on 794 of 794 `aa` frames of two H7127 exports (issue #47).
 */
interface Frame {
  fn: number;
  sub: number;
  bytes: Buffer;
}

function parseFrame(raw: unknown): Frame | null {
  const bytes = decodeBleFrame(raw);
  if (!bytes || bytes[0] !== 0xaa) {
    return null;
  }
  return { fn: bytes[1], sub: bytes[2], bytes };
}

type FrameDecoder = (frames: Frame[], device: GoveeDevice) => CloudStateCapability[];

/**
 * The `workMode` STRUCT capability the device declared, if any.
 *
 * @param device The device whose declared capabilities are searched
 */
function declaredWorkMode(device: GoveeDevice): { modes: CapabilityOption[]; levels: CapabilityOption[] } | null {
  const cap = device.capabilities.find(c => c.type === GOVEE_CAP_TYPE.WORK_MODE && c.instance === "workMode");
  const fields = cap?.parameters?.fields ?? [];
  const modes = fields.find(f => f && f.fieldName === "workMode")?.options;
  const levels = fields.find(f => f && f.fieldName === "modeValue")?.options;
  return Array.isArray(modes) && Array.isArray(levels) ? { modes, levels } : null;
}

/**
 * H7127 air purifier (issue #47; spec §11). Measured frames:
 *   aa 05 00 <mode>                 work mode (declared option value)
 *   aa 05 01 <level>                last manual level (declared gearMode option value)
 *   aa 19 00 ff ff <aq> 00 <filter> filter life in % (byte 7 — two values against
 *                                   two references); byte 5 is probably air quality
 *                                   but was measured once and never seen changing,
 *                                   so it is NOT decoded — the cloud seed carries it.
 * The level is reported only for a mode that declares levels — the same shape
 * the cloud state read returns (`{workMode: 2, modeValue: 0}` for Custom).
 *
 * @param frames The checksum-valid frames of one status packet
 * @param device The device the packet belongs to (declared capabilities)
 */
const purifierH7127: FrameDecoder = (frames, device) => {
  const out: CloudStateCapability[] = [];
  const declared = declaredWorkMode(device);
  const modeFrame = frames.find(f => f.fn === 0x05 && f.sub === 0x00);
  const levelFrame = frames.find(f => f.fn === 0x05 && f.sub === 0x01);
  if (declared && modeFrame) {
    const mode = modeFrame.bytes[3];
    const modeOpt = declared.modes.find(o => o && o.value === mode);
    if (modeOpt) {
      const group = declared.levels.find(o => o && o.name === modeOpt.name && Array.isArray(o.options));
      let modeValue = 0;
      if (group && levelFrame) {
        const level = levelFrame.bytes[3];
        if (group.options!.some(o => o && o.value === level)) {
          modeValue = level;
        }
      }
      out.push({
        type: GOVEE_CAP_TYPE.WORK_MODE,
        instance: "workMode",
        state: { value: { workMode: mode, modeValue } },
      });
    }
  }
  const sensors = frames.find(f => f.fn === 0x19 && f.sub === 0x00);
  if (sensors) {
    const filter = sensors.bytes[7];
    if (filter <= 100 && device.capabilities.some(c => c.instance === "filterLifeTime")) {
      out.push({ type: GOVEE_CAP_TYPE.PROPERTY, instance: "filterLifeTime", state: { value: filter } });
    }
  }
  return out;
};

/** The app's battery bars as percent — level 1 is the empty icon, 2…4 one to three bars, anything else four. */
const H1741_BATTERY_PERCENT: Readonly<Record<number, number>> = { 1: 0, 2: 25, 3: 50, 4: 75 };

/**
 * H1741 battery table lamp (issue #50). Frame `aa 42 <b> …`, `<b>` read as the app's own H1741 module reads it
 * (Govee Home 7.7.10, module `pact_h6079`: `h6020/adjust/bean/BatteryInfo` parses it, `UIUtil.getBatteryResH6020`
 * picks the icon):
 *   bits 4–6   level — 1 = the empty icon, 2, 3, 4 = one to three bars, any other value = four bars
 *   bit 7      charging (charging icon) · bit 3 full · bit 0 battery saver (saver icon) — not decoded here
 * The level becomes the app's bars in percent: 1 → 0, 2 → 25, 3 → 50, 4 → 75, otherwise 100.
 * Reports from #50 against the app's icon: 0x30 two bars (2026-09-23), 0x50 right after a full charge,
 * 0x20 one bar shortly before the battery saver (2026-09-25/26), 0xd4 while charging. Until 3.3.0 the byte
 * was read as a percentage (`b & 0x7f`) — 48, 80, 32 and 84 for the same reports.
 * `aa 42` exists on mains devices too (H1310 `aa4200`, H70B1 `aa4202`) — hence per SKU.
 *
 * @param frames The checksum-valid frames of one status packet
 * @returns the battery reading, or nothing
 */
const lampH1741: FrameDecoder = frames => {
  const frame = frames.find(f => f.fn === 0x42);
  if (!frame) {
    return [];
  }
  const level = (frame.sub >> 4) & 0x07;
  const percent = H1741_BATTERY_PERCENT[level] ?? 100;
  return [{ type: GOVEE_CAP_TYPE.PROPERTY, instance: "battery", state: { value: percent } }];
};

/** One decoder per measured device family; the catalogue's `pushDecoder` quirk names the one a model uses (GV-01). */
const DECODERS: Readonly<Record<PushDecoder, FrameDecoder>> = {
  "h7127-purifier": purifierH7127,
  "h1741-battery": lampH1741,
};

/**
 * The switched parts of a lamp from its own status push: `aa 30 <part 0> <part 1>`, 1 = lit (H1252 and H60A6,
 * lasswellt/govee-homeassistant #223). A lamp that is off reports its parts as off. Other models use `aa 30` for
 * something else, hence only with the quirk, and a byte other than 0 or 1 drops the frame.
 *
 * @param device    The device the packet belongs to
 * @param opCommand `op.command` of the status packet (base64 frames), unchecked
 * @param parts     The catalogue's `partSwitches` quirk — none: nothing is decoded
 */
export function decodePartSwitches(
  device: GoveeDevice,
  opCommand: unknown,
  parts: readonly string[] | undefined,
): CloudStateCapability[] {
  if (!parts || !Array.isArray(opCommand)) {
    return [];
  }
  const frame = opCommand.map(parseFrame).find(f => f?.fn === 0x30);
  const values = frame ? parts.map((_, part) => frame.bytes[2 + part]) : [];
  if (values.some(value => value > 1)) {
    return [];
  }
  return values
    .map((value, part) => ({ type: GOVEE_CAP_TYPE.TOGGLE, instance: parts[part], state: { value } }))
    .filter(({ instance }) => device.capabilities.some(c => c.instance === instance));
}

/**
 * Decode an appliance's own status push into the capability shape the cloud
 * pipeline already understands (`applyCloudCapabilities`). Local first: the
 * device says what it does; the cloud read is only the seed at start.
 *
 * @param device    The device the packet belongs to
 * @param opCommand `op.command` of the status packet (base64 frames), unchecked
 * @param decoder   The decoder the catalogue names for the model (`pushDecoder` quirk) — none: nothing is decoded
 */
export function decodeApplianceFrames(
  device: GoveeDevice,
  opCommand: unknown,
  decoder: PushDecoder | undefined,
): CloudStateCapability[] {
  const decode = decoder ? DECODERS[decoder] : undefined;
  if (!decode || !Array.isArray(opCommand)) {
    return [];
  }
  const frames = opCommand.map(parseFrame).filter((f): f is Frame => f !== null);
  return frames.length > 0 ? decode(frames, device) : [];
}
