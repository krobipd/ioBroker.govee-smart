// K18: which command goes over the account broker — LAN first, then the broker, then the Cloud (krobi 2026-10-08 10:02).
// One rule for the command router (where the command goes) and the confirmation (who acks it, GV-13).
import { buildColorModePacket } from "./ble-frame";
import { hexToRgb, rgbToHex } from "./color";
import { isColorPlaceholder, tableColorOf } from "./color-mode";
import type { DeviceQuirks } from "./device-catalog";
import { GOVEE_DEVICE_TYPE } from "./govee-constants";
import type { GoveeDevice } from "./types";

/** The light commands the account broker carries (govee2mqtt `src/service/iot.rs`). */
const BROKER_COMMANDS: ReadonlySet<string> = new Set(["power", "brightness", "colorRgb", "colorTemperature"]);

/** What decides the broker route besides the device itself, as it stands when the command goes out. */
export interface BrokerRoute {
  /** The device has a LAN path right now — LAN always goes first. */
  lanPath: boolean;
  /** The account broker is connected. */
  brokerConnected: boolean;
  /** The catalog's `brokenBrokerCommands` quirk excludes this model. */
  brokerExcluded: boolean;
}

/**
 * Whether a command goes over the account broker: one of the four light commands, for a light without a LAN path that
 * has its device topic, while the broker is connected and the catalog does not exclude the model.
 *
 * @param device Target device
 * @param command Command token (`power`, `brightness`, `colorRgb`, `colorTemperature`)
 * @param route LAN path, broker connection and catalog exclusion at send time
 */
export function brokerCarries(device: GoveeDevice, command: string, route: BrokerRoute): boolean {
  return (
    BROKER_COMMANDS.has(command) &&
    device.type === GOVEE_DEVICE_TYPE.LIGHT &&
    typeof device.iotTopic === "string" &&
    device.iotTopic !== "" &&
    !route.lanPath &&
    route.brokerConnected &&
    !route.brokerExcluded
  );
}

/**
 * Whether raw frames reach this light over the account broker: a light with its device topic, while the broker is
 * connected and the catalog does not exclude the model.
 *
 * @param device Target device
 * @param route Broker connection and catalog exclusion at send time
 */
export function brokerCarriesFrames(device: GoveeDevice, route: Omit<BrokerRoute, "lanPath">): boolean {
  return (
    device.type === GOVEE_DEVICE_TYPE.LIGHT &&
    Boolean(device.iotTopic) &&
    route.brokerConnected &&
    !route.brokerExcluded
  );
}

/** One broker command: Govee's command word, its data and the value that went out. */
export interface BrokerMessage {
  /** Govee's command word. */
  cmd: string;
  /** The command's data object. */
  data: Record<string, unknown>;
  /** The value that went out — the written one, clamped where the command carries less. */
  sent: unknown;
}

/** Where an older light differs from {@link brokerMessage}'s usual form. */
export interface BrokerForm {
  /** Lowest brightness of a light that counts to 254 — absent: percent. */
  brightnessMin?: number;
  /** The light takes `color` and `colorTem` instead of `colorwc`. */
  oldColor?: boolean;
  /** The light takes both as one colour frame in `bulb` instead of `colorwc`. */
  colorFrame?: boolean;
}

/** The top of the older lights' brightness scale. */
const OLD_BRIGHTNESS_MAX = 254;

/**
 * One percent step on the scale from `min` to 254, as the Govee app counts it (`NumberUtil.calculateProgress`).
 *
 * @param min Lowest brightness of the light
 */
const brightnessStep = (min: number): number => (OLD_BRIGHTNESS_MAX - min + 3) / 100;

/**
 * A colour with its channels under the short and the long names — which of them an old light reads differs by model.
 *
 * @param color The colour
 * @param color.r Red
 * @param color.g Green
 * @param color.b Blue
 */
const bothNames = ({ r, g, b }: { r: number; g: number; b: number }): Record<string, number> => ({
  r,
  g,
  b,
  red: r,
  green: g,
  blue: b,
});

/**
 * Whether the account list names this light's first hardware generation.
 *
 * @param device The light
 */
const isFirstGeneration = (device: GoveeDevice): boolean => device.accountHardware?.startsWith("1.") === true;

/**
 * How this light speaks over the account broker: the catalogue's quirks, for the first hardware generation only.
 * The generation comes with the topic from the same account list, so it is known whenever a command can go out.
 *
 * @param device The light
 * @param quirks Its catalogue quirks
 */
export function brokerForm(device: GoveeDevice, quirks: DeviceQuirks | null | undefined): BrokerForm {
  if (!isFirstGeneration(device)) {
    return {};
  }
  return {
    brightnessMin: quirks?.accountBrightnessMin,
    oldColor: quirks?.accountOldColor,
    colorFrame: quirks?.accountColorFrame,
  };
}

/**
 * The Kelvin of a colour report that names the colour mode (GV-32). A light that takes its colour as a frame
 * (`accountColorFrame`) keeps that frame's Kelvin field beside EVERY colour — 2000 beside a plain red — so there the
 * colour alone decides and its Kelvin counts as 0. Without an account the generation is unknown; then a real colour
 * tells it, because a later generation puts a Kelvin only beside white.
 *
 * @param device The light
 * @param quirks Its catalogue quirks
 * @param rgb The reported colour
 * @param rgb.r Red
 * @param rgb.g Green
 * @param rgb.b Blue
 * @param kelvin The reported Kelvin
 */
export function modeKelvin(
  device: GoveeDevice,
  quirks: DeviceQuirks | null | undefined,
  rgb: { r: number; g: number; b: number },
  kelvin: number,
): number {
  if (!quirks?.accountColorFrame) {
    return kelvin;
  }
  return isFirstGeneration(device) || !isColorPlaceholder(rgbToHex(rgb.r, rgb.g, rgb.b)) ? 0 : kelvin;
}

/**
 * The percent behind a brightness the light reported over the account broker.
 *
 * @param raw The reported value
 * @param form How this light speaks over the broker
 */
export function brokerBrightnessPercent(raw: number, form: BrokerForm): number {
  const min = form.brightnessMin;
  return min === undefined ? raw : Math.max(1, Math.min(100, Math.ceil((raw - min) / brightnessStep(min)) + 1));
}

/**
 * The broker message for a light command, in govee2mqtt's form: `turn` 1/0, `brightness` 0–100, `colorwc` with either
 * the colour (and 0 K) or the colour temperature (and black). An older light differs by its `form`: brightness up to
 * 254, `color` with the channels under both names the app and homebridge-govee use, `colorTem` with the table colour —
 * or both as one colour frame in `bulb`.
 *
 * @param command Command token
 * @param value Written value
 * @param form How this light speaks over the broker
 */
export function brokerMessage(command: string, value: unknown, form: BrokerForm = {}): BrokerMessage {
  switch (command) {
    case "power": {
      const on = value === true || value === 1 || value === "true";
      return { cmd: "turn", data: { val: on ? 1 : 0 }, sent: on };
    }
    case "brightness": {
      const pct = Math.max(0, Math.min(100, Math.round(Number(value))));
      if (!Number.isFinite(pct)) {
        throw new Error(`Brightness ${JSON.stringify(value)} is no number`);
      }
      const min = form.brightnessMin;
      if (min !== undefined) {
        const percent = Math.max(1, pct);
        return {
          cmd: "brightness",
          data: { val: Math.floor(min + (percent - 1) * brightnessStep(min)) },
          sent: percent,
        };
      }
      return { cmd: "brightness", data: { val: pct }, sent: pct };
    }
    case "colorRgb": {
      const color = hexToRgb(String(value));
      if (form.oldColor) {
        return { cmd: "color", data: bothNames(color), sent: value };
      }
      if (form.colorFrame) {
        return { cmd: "bulb", data: { value: [buildColorModePacket(color, 0)] }, sent: value };
      }
      return { cmd: "colorwc", data: { color, colorTemInKelvin: 0 }, sent: value };
    }
    case "colorTemperature": {
      const kelvin = Math.round(Number(value));
      if (!Number.isFinite(kelvin) || kelvin <= 0) {
        throw new Error(`Colour temperature ${JSON.stringify(value)} is no Kelvin value`);
      }
      if (form.oldColor) {
        const color = bothNames(hexToRgb(tableColorOf(kelvin)));
        return { cmd: "colorTem", data: { color, colorTemInKelvin: kelvin }, sent: kelvin };
      }
      if (form.colorFrame) {
        const frame = buildColorModePacket(hexToRgb(tableColorOf(kelvin)), kelvin);
        return { cmd: "bulb", data: { value: [frame] }, sent: kelvin };
      }
      return { cmd: "colorwc", data: { color: { r: 0, g: 0, b: 0 }, colorTemInKelvin: kelvin }, sent: kelvin };
    }
    default:
      throw new Error(`The account broker carries no ${command} command`);
  }
}
