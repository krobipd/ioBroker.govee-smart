import { describe, expect, it } from "vitest";
import {
  appTemperatureCalibration,
  appTemperatureUnit,
  carriesTemperature,
  convertTemperature,
  declaredTargetUnit,
  shownTemperature,
  shownTemperatureUnit,
  targetReadingsShown,
  targetUnitBesideValue,
  targetUnitOf,
  temperatureUnitOf,
  withoutMeasuredTemperature,
  withTargetUnit,
} from "./temperature";
import type { CloudCapability, CloudStateCapability } from "./types";

const MEASURED = { type: "devices.capabilities.property", instance: "sensorTemperature" };
const HUMIDITY = { type: "devices.capabilities.property", instance: "sensorHumidity" };
const target = (value: unknown): CloudStateCapability => ({
  type: "devices.capabilities.temperature_setting",
  instance: "targetTemperature",
  state: { value },
});
const declared = (parameters: unknown): CloudCapability =>
  ({ type: "devices.capabilities.temperature_setting", instance: "targetTemperature", parameters }) as CloudCapability;

describe("temperature units (GV-11)", () => {
  it("knows Govee's words for both units and nothing else", () => {
    expect(["Celsius", "unit.celsius", "°C"].map(temperatureUnitOf)).toEqual(["°C", "°C", "°C"]);
    expect(["Fahrenheit", "unit.fahrenheit", "°F"].map(temperatureUnitOf)).toEqual(["°F", "°F", "°F"]);
    expect(["K", "", "unit.kelvin", 1, null, undefined, {}].map(temperatureUnitOf)).toEqual(Array(7).fill(undefined));
  });

  it("the calibration comes from the account's settings in hundredths of °C", () => {
    expect([{ temCali: -150 }, { temCali: 0 }].map(appTemperatureCalibration)).toEqual([-1.5, 0]);
    expect([undefined, {}, { temCali: "50" }, { temCali: NaN }].map(appTemperatureCalibration)).toEqual(
      Array(4).fill(undefined),
    );
  });

  it("reads the app's setting: fahOpen, on the dehumidifiers thermometerUnit", () => {
    expect(appTemperatureUnit({ fahOpen: true })).toBe("°F");
    expect(appTemperatureUnit({ fahOpen: false })).toBe("°C");
    expect(appTemperatureUnit({ thermometerUnit: 1 })).toBe("°F");
    expect(appTemperatureUnit({ thermometerUnit: 0 })).toBe("°C");
    expect(appTemperatureUnit({ fahOpen: false, thermometerUnit: 1 }), "fahOpen first").toBe("°C");
    for (const settings of [undefined, {}, { fahOpen: "true" }, { fahOpen: 1 }, { thermometerUnit: 2 }]) {
      expect(appTemperatureUnit(settings)).toBeUndefined();
    }
  });

  it("shows °C while the setting is not known", () => {
    expect(shownTemperatureUnit({})).toBe("°C");
    expect(shownTemperatureUnit({ temperatureUnit: "°F" })).toBe("°F");
  });

  it("converts both ways, one decimal; a value in its own unit is not touched", () => {
    expect(convertTemperature(-40, "°C", "°F")).toBe(-40);
    expect(shownTemperature(22.2, "°C", "°F")).toBe(72);
    expect(shownTemperature(79, "°F", "°C")).toBe(26.1);
    expect(shownTemperature(23.43, "°C", "°C")).toBe(23.43);
  });

  it("a °F value that came through hundredths of °C is the same value again", () => {
    for (let tenths = 0; tenths <= 2300; tenths++) {
      const celsius = Math.round(convertTemperature(tenths / 10, "°F", "°C") * 100) / 100;
      expect(shownTemperature(celsius, "°C", "°F")).toBe(tenths / 10);
    }
  });
});

describe("the API's answers (GV-11)", () => {
  it("loses only the measured temperature", () => {
    const humidity = { ...HUMIDITY, state: { value: 40 } };
    expect(withoutMeasuredTemperature([{ ...MEASURED, state: { value: 73.76 } }, humidity, target(20)])).toEqual([
      humidity,
      target(20),
    ]);
    expect(withoutMeasuredTemperature([null, {}] as never)).toHaveLength(2);
  });

  it("a device has a temperature datapoint when it declares one or its account delivered one", () => {
    expect(carriesTemperature({ capabilities: [HUMIDITY] })).toBe(false);
    expect(carriesTemperature({ capabilities: [HUMIDITY, MEASURED] })).toBe(true);
    expect(carriesTemperature({ capabilities: [declared({})] })).toBe(true);
    expect(carriesTemperature({ capabilities: [], temperatureReported: true })).toBe(true);
  });

  it("finds the declared unit in the unit field, on the temperature field or on the capability", () => {
    const field = { fieldName: "unit", defaultValue: "Celsius" };
    const onTemperature = { fieldName: "temperature", unit: "unit.fahrenheit" };
    expect(declaredTargetUnit(declared({ fields: [onTemperature, field], unit: "unit.fahrenheit" }))).toBe("°C");
    expect(declaredTargetUnit(declared({ fields: [onTemperature], unit: "unit.celsius" }))).toBe("°F");
    expect(declaredTargetUnit(declared({ unit: "unit.celsius" }))).toBe("°C");
    for (const parameters of [undefined, {}, { fields: null }, { fields: [null, { fieldName: "unit" }] }]) {
      expect(declaredTargetUnit(declared(parameters))).toBeUndefined();
    }
    expect(declaredTargetUnit(undefined)).toBeUndefined();
  });

  it("reads a target temperature in the unit it names, else in the declared one", () => {
    const shown = (value: unknown, unit: "°C" | "°F" | undefined, as: "°C" | "°F"): unknown =>
      targetReadingsShown([target(value)], unit, as)[0]?.state?.value;
    expect(shown({ targetTemperature: 77, unit: "Fahrenheit" }, "°C", "°C")).toMatchObject({ targetTemperature: 25 });
    expect(shown({ temperature: "77", temperatureUnit: "Fahrenheit" }, undefined, "°C")).toMatchObject({
      temperature: 25,
    });
    expect(shown({ temperature: 77 }, "°F", "°C")).toMatchObject({ temperature: 25 });
    expect(shown({ temperature: 25, autoStop: 1 }, "°C", "°F")).toEqual({ temperature: 77, autoStop: 1 });
    expect(shown(25, "°C", "°F")).toBe(77);
  });

  it("finds the unit an answer names beside a target temperature, and only beside one", () => {
    const beside = (...values: unknown[]): unknown => targetUnitBesideValue(values.map(target));
    expect(beside({ targetTemperature: 77, unit: "Fahrenheit" })).toBe("°F");
    expect(beside({ temperature: "21", temperatureUnit: "Celsius" })).toBe("°C");
    expect(beside(77, null, { temp: 77 }, { temp: 77, unit: "°F" })).toBe("°F");
    for (const value of [
      77,
      { unit: "Celsius" },
      { temperature: "", unit: "Celsius" },
      { temperature: 7, unit: "K" },
    ]) {
      expect(beside(value)).toBeUndefined();
    }
    const other = { ...HUMIDITY, state: { value: { temperature: 21, unit: "Celsius" } } };
    expect(targetUnitBesideValue([null as never, other])).toBeUndefined();
  });

  it("a capability that names no unit takes the one an answer brought, one that names its own keeps it", () => {
    const silent = declared({ range: { min: 41, max: 95 } });
    const own = declared({ unit: "unit.celsius" });
    const learned = { targetTemperatureUnit: "°F" } as const;
    expect(declaredTargetUnit(withTargetUnit(silent, learned))).toBe("°F");
    expect(withTargetUnit(silent, learned).parameters).toMatchObject({ range: { min: 41, max: 95 } });
    expect(withTargetUnit(silent, {})).toBe(silent);
    expect(withTargetUnit(own, learned)).toBe(own);
    expect(withTargetUnit(HUMIDITY, learned)).toBe(HUMIDITY);
    expect(targetUnitOf({ capabilities: [HUMIDITY, silent], ...learned })).toBe("°F");
    expect(targetUnitOf({ capabilities: [own], ...learned })).toBe("°C");
    expect(targetUnitOf({ capabilities: [silent] })).toBeUndefined();
    expect(targetUnitOf({ capabilities: [HUMIDITY], ...learned })).toBeUndefined();
  });

  it("drops a target temperature nobody names a unit for, or one it does not know", () => {
    for (const value of [77, { temperature: 77 }, { temperature: 77, unit: "Kelvin" }, "", null]) {
      expect(targetReadingsShown([target(value)], undefined, "°C")).toEqual([]);
    }
    // an empty text is no reading, never 0 degrees
    expect(targetReadingsShown([target(" ")], "°C", "°C")).toEqual([]);
    expect(targetReadingsShown([target({ temperature: 77, unit: 7 })], "°C", "°C")).toEqual([]);
  });

  it("leaves every other capability alone", () => {
    const other = { type: "devices.capabilities.range", instance: "brightness", state: { value: 77 } };
    expect(targetReadingsShown([other], "°F", "°C")[0]).toBe(other);
  });
});
