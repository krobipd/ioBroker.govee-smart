import { BLE_FRAME_BYTES, decodeBleFrame } from "./ble-frame";
import type { PushDecoder } from "./device-catalog";
import { GOVEE_CAP_TYPE } from "./govee-constants";
import { convertTemperature, type TemperatureUnit } from "./temperature";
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

/** `packets`: every 20-byte packet as it came, also one that is no `aa` frame with a checksum. */
type FrameDecoder = (frames: Frame[], device: GoveeDevice, packets: Buffer[]) => CloudStateCapability[];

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

/**
 * A measured temperature as the readings pipe takes it — °C, hundredths. Outside −40…125 °C it is no reading.
 *
 * @param value The temperature, null for none
 * @param unit Its unit
 * @param calibration What the user added to this sensor in the Govee app, in °C — the frame carries the raw value
 */
function temperatureReading(value: number | null, unit: TemperatureUnit, calibration = 0): CloudStateCapability[] {
  if (value === null) {
    return [];
  }
  const celsius = Math.round((convertTemperature(value, unit, "°C") + calibration) * 100) / 100;
  return celsius < -40 || celsius > 125
    ? []
    : [{ type: GOVEE_CAP_TYPE.PROPERTY, instance: "sensorTemperature", state: { value: celsius } }];
}

/**
 * Govee's packed pair of temperature and humidity: bit 23 the sign, the rest temperature in tenths × 1000 plus the
 * humidity. `ffffff` is no reading.
 *
 * @param block The bytes
 * @param at Where the three bytes start
 */
function packedTemperature(block: Buffer, at: number): number | null {
  const raw = block.readUIntBE(at, 3);
  if (raw === 0xffffff) {
    return null;
  }
  const degrees = Math.floor((raw & 0x7fffff) / 1000) / 10;
  return raw & 0x800000 ? -degrees : degrees;
}

/**
 * The heaters report their sensor in frame `aa 1a …`, in a block of six bytes: byte 0 bit 7 = the heater's own sensor,
 * bit 0 = a paired thermometer is online. The paired thermometer's reading is packed and °C in every model; the own
 * sensor's form differs per family. Read from the Govee app (7.7.10, `ThermometerSensorInfo`, `base_h71xx`,
 * `ConstantTempInfoH7133`), recorded on a H7131, a H7130 and with a paired thermometer (homebridge-govee #335). The
 * calibration set in the app belongs to the own sensor; a paired thermometer has its own.
 *
 * @param at Where the block starts in the frame
 * @param own Reads the heater's own sensor, with its calibration in °C
 */
function heater(at: number, own: (block: Buffer, calibration?: number) => CloudStateCapability[]): FrameDecoder {
  return (frames, device) => {
    const frame = frames.find(f => f.fn === 0x1a);
    if (!frame) {
      return [];
    }
    const block = frame.bytes.subarray(at, at + 6);
    if (block[0] & 0x80) {
      return own(block, device.temperatureCalibration);
    }
    return block[0] & 0x01 ? temperatureReading(packedTemperature(block, 1), "°C") : [];
  };
}

/** H7130 and H713A: byte 1 names the unit the value is sent in, bytes 2–3 hundredths with the sign in bit 15. */
const heaterH7130 = heater(6, (block, calibration) => {
  const raw = block.readUInt16BE(2);
  const degrees = raw & 0x8000 ? -(raw & 0x7fff) / 100 : raw / 100;
  return temperatureReading(raw === 0xffff ? null : degrees, block[1] === 1 ? "°F" : "°C", calibration);
});

/**
 * The other heaters: the own sensor is packed too, and always °F.
 *
 * @param block The sensor block
 * @param calibration The own sensor's calibration in °C
 */
const packedFahrenheit = (block: Buffer, calibration?: number): CloudStateCapability[] =>
  temperatureReading(packedTemperature(block, 1), "°F", calibration);

/**
 * Kettles: `aa 10 01 <u16>` is the water in hundredths of °F, whatever the kettle shows (recorded on a H7171 and a
 * H7175, lasswellt/govee-homeassistant; 32–230 °F is water).
 *
 * @param frames The checksum-valid frames of one status packet
 */
const kettleH7175: FrameDecoder = frames => {
  const frame = frames.find(f => f.fn === 0x10 && f.sub === 0x01);
  const fahrenheit = frame ? frame.bytes.readUInt16BE(3) / 100 : 0;
  return fahrenheit >= 32 && fahrenheit <= 230 ? temperatureReading(fahrenheit, "°F") : [];
};

/**
 * H5140 CO₂ monitor: `aa 0a` (or `aa 01`) carries °C (signed), humidity and CO₂ as 16 bits little endian, the first two
 * in hundredths. What is no reading is the app's rule (7.7.11 `IotParse4H5140`, `ThConsV1.isValidThValue`): a humidity
 * of 0 or above 200 %, a temperature of −1 hundredth. Recorded on a unit (homebridge-govee #1281) — only the
 * temperature is taken, Govee's API delivers the other two.
 *
 * @param frames The checksum-valid frames of one status packet
 * @param device The device, for its calibration
 */
const monitorH5140: FrameDecoder = (frames, device) => {
  const frame = frames.find(f => f.fn === 0x0a) ?? frames.find(f => f.fn === 0x01);
  if (!frame) {
    return [];
  }
  const raw = frame.bytes.readInt16LE(2);
  const humidity = frame.bytes.readUInt16LE(4);
  return raw === -1 || humidity === 0 || humidity > 20000
    ? []
    : temperatureReading(raw / 100, "°C", device.temperatureCalibration);
};

/** Packets of the H5106 that carry something else (homebridge-govee `sensor-monitor.js`). */
const H5106_OTHER_PACKETS: ReadonlySet<string> = new Set([
  "0000",
  "0003",
  "0100",
  "0101",
  "0102",
  "0103",
  "331a",
  "3315",
  "aa0d",
  "aa0e",
]);

/**
 * H5106 air quality monitor: a packet without prefix and checksum — bytes 0–1 °C in hundredths (signed), bytes 9–10
 * humidity in hundredths. Recorded on two units against the app (lasswellt/govee-homeassistant #200).
 *
 * @param _frames Not used, the packet is no `aa` frame
 * @param device The device, for its calibration
 * @param packets The packets of one status packet
 */
const monitorH5106: FrameDecoder = (_frames, device, packets) => {
  for (const packet of packets) {
    const humidity = packet.readUInt16BE(9) / 100;
    if (H5106_OTHER_PACKETS.has(packet.toString("hex", 0, 2)) || humidity > 100) {
      continue;
    }
    const temperature = temperatureReading(packet.readInt16BE(0) / 100, "°C", device.temperatureCalibration);
    if (temperature.length > 0) {
      return [
        ...temperature,
        { type: GOVEE_CAP_TYPE.PROPERTY, instance: "sensorHumidity", state: { value: humidity } },
      ];
    }
  }
  return [];
};

/** One decoder per measured device family; the catalogue's `pushDecoder` quirk names the one a model uses (GV-01). */
const DECODERS: Readonly<Record<PushDecoder, FrameDecoder>> = {
  "h7127-purifier": purifierH7127,
  "h1741-battery": lampH1741,
  "h7130-heater": heaterH7130,
  "h7131-heater": heater(6, packedFahrenheit),
  "h7133-heater": heater(10, packedFahrenheit),
  "h7175-kettle": kettleH7175,
  "h5140-co2": monitorH5140,
  "h5106-air": monitorH5106,
};

/** The decoders whose device reports its temperature itself. */
const TEMPERATURE_DECODERS: ReadonlySet<PushDecoder | undefined> = new Set<PushDecoder>([
  "h7130-heater",
  "h7131-heater",
  "h7133-heater",
  "h7175-kettle",
  "h5140-co2",
  "h5106-air",
]);

/**
 * Whether a model reports its measured temperature in its own status push.
 *
 * @param decoder The decoder the catalogue names for the model
 */
export function pushesTemperature(decoder: PushDecoder | undefined): boolean {
  return TEMPERATURE_DECODERS.has(decoder);
}

/**
 * Whether a model reports the unit it is set to in its own status push — then its account settings say nothing.
 *
 * @param decoder The decoder the catalogue names for the model
 */
export function pushesTemperatureUnit(decoder: PushDecoder | undefined): boolean {
  return decoder === "h7175-kettle";
}

/**
 * The unit a kettle is set to, from its own status push: `aa 1f 08 <1 = °F, 0 = °C>` (both recorded).
 *
 * @param opCommand `op.command` of the status packet (base64 frames), unchecked
 * @param decoder   The decoder the catalogue names for the model
 */
export function decodeTemperatureUnit(
  opCommand: unknown,
  decoder: PushDecoder | undefined,
): TemperatureUnit | undefined {
  if (!pushesTemperatureUnit(decoder) || !Array.isArray(opCommand)) {
    return undefined;
  }
  const setting = opCommand.map(parseFrame).find(f => f?.fn === 0x1f && f.sub === 0x08)?.bytes[3];
  return setting === 1 ? "°F" : setting === 0 ? "°C" : undefined;
}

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
  const packets = opCommand
    .filter((raw): raw is string => typeof raw === "string")
    .map(raw => Buffer.from(raw, "base64"))
    .filter(packet => packet.length === BLE_FRAME_BYTES);
  return packets.length > 0 ? decode(frames, device, packets) : [];
}
