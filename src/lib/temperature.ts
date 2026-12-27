// Temperatures and their unit (GV-11). A temperature stands in the unit the device is set to in the Govee app, and the
// datapoint names it; a setting nobody reported is °C. The measured temperature comes only over the Govee account:
// the API's number names no unit (homebridge-govee #1269 — `tem: 3050` beside `86.9` at the same moment).
import { GOVEE_CAP_TYPE } from "./govee-constants";
import type { CloudCapability, CloudStateCapability, GoveeDevice } from "./types";

/** The two units a temperature datapoint can carry. */
export type TemperatureUnit = "°C" | "°F";

/** How Govee spells the two units, in lower case: STRUCT field (`Celsius`), field unit (`unit.celsius`). */
const UNIT_WORDS: Readonly<Record<string, TemperatureUnit>> = {
  celsius: "°C",
  "unit.celsius": "°C",
  "°c": "°C",
  fahrenheit: "°F",
  "unit.fahrenheit": "°F",
  "°f": "°F",
};

/**
 * The unit a text of Govee's names, or undefined for anything that names none.
 *
 * @param word Govee's text, unchecked
 */
export function temperatureUnitOf(word: unknown): TemperatureUnit | undefined {
  return typeof word === "string" ? UNIT_WORDS[word.toLowerCase()] : undefined;
}

/**
 * The unit the device is set to in the Govee app, from its settings in the account list: `fahOpen`, on the
 * dehumidifiers `thermometerUnit` (1 = °F, 0 = °C). Undefined when the entry names neither.
 *
 * @param settings The entry's parsed `deviceSettings`
 */
export function appTemperatureUnit(
  settings: Readonly<Record<string, unknown>> | undefined,
): TemperatureUnit | undefined {
  if (typeof settings?.fahOpen === "boolean") {
    return settings.fahOpen ? "°F" : "°C";
  }
  if (settings?.thermometerUnit === 1 || settings?.thermometerUnit === 0) {
    return settings.thermometerUnit === 1 ? "°F" : "°C";
  }
  return undefined;
}

/**
 * What the user added to a device's measured temperature in the Govee app, in °C, from its settings in the account list
 * (`temCali`, hundredths of °C whatever the app shows). The app adds it to every reading, which Govee delivers raw.
 *
 * @param settings The entry's parsed `deviceSettings`
 */
export function appTemperatureCalibration(settings: Readonly<Record<string, unknown>> | undefined): number | undefined {
  const hundredths = settings?.temCali;
  return typeof hundredths === "number" && Number.isFinite(hundredths) ? hundredths / 100 : undefined;
}

/**
 * The unit the device's temperature datapoints carry: its setting in the Govee app, °C while that is not known.
 *
 * @param device The device
 */
export function shownTemperatureUnit(device: Pick<GoveeDevice, "temperatureUnit">): TemperatureUnit {
  return device.temperatureUnit ?? "°C";
}

/**
 * A temperature in another unit, not rounded.
 *
 * @param value The temperature
 * @param from Its unit
 * @param to The unit wanted
 */
export function convertTemperature(value: number, from: TemperatureUnit, to: TemperatureUnit): number {
  if (from === to) {
    return value;
  }
  return to === "°F" ? (value * 9) / 5 + 32 : ((value - 32) * 5) / 9;
}

/**
 * A temperature as a datapoint shows it: unchanged in its own unit, one decimal after a conversion.
 *
 * @param value The temperature
 * @param from Its unit
 * @param to The datapoint's unit
 */
export function shownTemperature(value: number, from: TemperatureUnit, to: TemperatureUnit): number {
  // `+ 0`: a hair below zero rounds to −0
  return from === to ? value : Math.round(convertTemperature(value, from, to) * 10) / 10 + 0;
}

/**
 * Whether a capability is a measured temperature — a `property` whose name says so (`sensorTemperature`).
 *
 * @param cap A declared capability or one of a state answer
 */
export function isMeasuredTemperature(cap: Pick<CloudCapability, "type" | "instance"> | null | undefined): boolean {
  return (
    cap?.type === GOVEE_CAP_TYPE.PROPERTY &&
    typeof cap.instance === "string" &&
    cap.instance.toLowerCase().includes("temperature")
  );
}

/**
 * Whether a device has a temperature datapoint to keep in its unit: it declares one, or its account delivered one.
 *
 * @param device The device
 */
export function carriesTemperature(device: Pick<GoveeDevice, "capabilities" | "temperatureReported">): boolean {
  return (
    device.temperatureReported === true ||
    device.capabilities.some(cap => isMeasuredTemperature(cap) || cap?.type === GOVEE_CAP_TYPE.TEMPERATURE_SETTING)
  );
}

/**
 * An answer or event of the API without its measured temperature, whose unit it does not name.
 *
 * @param caps The capabilities Govee's API reported
 */
export function withoutMeasuredTemperature(caps: CloudStateCapability[]): CloudStateCapability[] {
  return caps.filter(cap => !isMeasuredTemperature(cap));
}

/**
 * The unit Govee names for a target temperature. Govee puts it in a STRUCT FIELD `unit` with a `defaultValue`
 * (H7131 capture, issue #47 sweep), some payloads on the `temperature` field itself, or on the capability.
 *
 * @param cap The device's temperature_setting capability
 */
export function declaredTargetUnit(cap: CloudCapability | undefined): TemperatureUnit | undefined {
  const fields = Array.isArray(cap?.parameters?.fields) ? cap.parameters.fields : [];
  return (
    temperatureUnitOf(fields.find(f => f?.fieldName === "unit")?.defaultValue) ??
    temperatureUnitOf(fields.find(f => f?.fieldName === "temperature")?.unit) ??
    temperatureUnitOf(cap?.parameters?.unit)
  );
}

/**
 * The device's target temperature capability with its unit. When Govee names the unit only beside the value, the
 * capability takes the one an answer brought ({@link targetUnitBesideValue}); one it declares itself stays.
 *
 * @param cap One of the device's capabilities
 * @param device The device
 */
export function withTargetUnit(
  cap: CloudCapability,
  device: Pick<GoveeDevice, "targetTemperatureUnit">,
): CloudCapability {
  const learned = device.targetTemperatureUnit;
  return learned && cap?.type === GOVEE_CAP_TYPE.TEMPERATURE_SETTING && cap.parameters && !declaredTargetUnit(cap)
    ? { ...cap, parameters: { ...cap.parameters, unit: learned } }
    : cap;
}

/**
 * The unit a device's target temperature is declared in, by its capability or by an answer ({@link withTargetUnit}).
 *
 * @param device The device
 */
export function targetUnitOf(
  device: Pick<GoveeDevice, "capabilities" | "targetTemperatureUnit">,
): TemperatureUnit | undefined {
  const cap = device.capabilities.find(c => c?.type === GOVEE_CAP_TYPE.TEMPERATURE_SETTING);
  return cap && declaredTargetUnit(withTargetUnit(cap, device));
}

/** The names Govee gives the number inside a target temperature STRUCT. */
const TARGET_KEYS = ["targetTemperature", "temperature", "temp"] as const;

/**
 * A finite number from a number or a numeric text.
 *
 * @param raw Govee's value
 */
function numberOf(raw: unknown): number | null {
  const n = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() !== "" ? Number(raw) : NaN;
  return Number.isFinite(n) ? n : null;
}

/**
 * The unit an answer names beside a target temperature.
 *
 * @param caps The capabilities Govee's API reported
 */
export function targetUnitBesideValue(caps: CloudStateCapability[]): TemperatureUnit | undefined {
  for (const cap of caps) {
    const raw = cap?.type === GOVEE_CAP_TYPE.TEMPERATURE_SETTING ? cap.state?.value : undefined;
    if (typeof raw === "object" && raw !== null) {
      const value = raw as Record<string, unknown>;
      const unit = temperatureUnitOf(value.unit ?? value.temperatureUnit);
      if (unit && TARGET_KEYS.some(key => numberOf(value[key]) !== null)) {
        return unit;
      }
    }
  }
  return undefined;
}

/**
 * `/device/state` target temperatures in the unit the datapoint carries. A value is read in the unit it names itself,
 * else in the one the capability declares; a value nobody names a unit for is dropped.
 *
 * @param caps One `/device/state` answer
 * @param declared The unit declared for the device ({@link targetUnitOf})
 * @param shown The datapoint's unit ({@link shownTemperatureUnit})
 */
export function targetReadingsShown(
  caps: CloudStateCapability[],
  declared: TemperatureUnit | undefined,
  shown: TemperatureUnit,
): CloudStateCapability[] {
  return caps.flatMap(cap => {
    if (cap?.type !== GOVEE_CAP_TYPE.TEMPERATURE_SETTING) {
      return [cap];
    }
    const raw = cap.state?.value;
    if (typeof raw !== "object" || raw === null) {
      const n = numberOf(raw);
      return declared && n !== null ? [{ ...cap, state: { value: shownTemperature(n, declared, shown) } }] : [];
    }
    const value: Record<string, unknown> = { ...raw };
    const named = value.unit ?? value.temperatureUnit;
    const unit = named === undefined || named === null ? declared : temperatureUnitOf(named);
    if (!unit) {
      return [];
    }
    for (const key of TARGET_KEYS) {
      const n = numberOf(value[key]);
      if (n !== null) {
        value[key] = shownTemperature(n, unit, shown);
      }
    }
    return [{ ...cap, state: { value } }];
  });
}
