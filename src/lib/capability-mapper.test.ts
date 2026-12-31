import * as path from "node:path";
import { vi } from "vitest";

vi.mock("@iobroker/adapter-core", () => ({
  I18n: {
    getTranslatedObject: vi.fn((key: string) => ({ en: key, de: `${key}_de` })),
    translate: vi.fn((key: string) => key),
  },
}));

import {
  applyQuirksToStates as applyQuirksToStatesRaw,
  canonicalSyntheticId,
  classifyModeLevels,
  colorTableRange,
  mapCloudStateValues,
  resolveWorkModeStruct,
  buildCloudStateDefs as buildCloudStateDefsRaw,
  buildLanStateDefs as buildLanStateDefsRaw,
  getDefaultLanStates,
  LAN_STATE_IDS,
  SYNTHETIC_STATE_META,
  libraryDecidesPending,
  mapCapabilities as mapCapabilitiesRaw,
  mapCloudStateValue,
  planCloudCapabilityWrites,
  withCloudColorMode,
  type StateDefinition,
} from "./capability-mapper";
import { DeviceRegistry } from "./device-registry";
import { tDesc, tName } from "./i18n";
import { createTestDevice, mockLog } from "../../test/test-helpers";
import type { CapabilityOption, CloudCapability, CloudStateCapability, GoveeDevice } from "./types";

/** A catalog with no entries — tests that don't care about quirks. */
const emptyRegistry = (): DeviceRegistry => new DeviceRegistry({ data: { devices: {} } });
/** The catalog the constructed modules read — reassigned per suite where quirks matter. */
let registry: DeviceRegistry = emptyRegistry();

// Test-side wrappers that auto-inject `mockLog` so the existing 60+ tests
// don't each have to thread the logger through. The production callers
// pass their real adapter logger — v2.8.3 required logger DI for the
// capability-mapper functions so per-cap skip-decisions land in the
// debug log.
const mapCapabilities = (caps: CloudCapability[]): StateDefinition[] => mapCapabilitiesRaw(caps, mockLog);

/**
 * A work_mode capability with the given mode list and modeValue option list.
 *
 * @param modes  workMode field options
 * @param levels modeValue field options
 */
function workModeCapFixture(modes: CapabilityOption[], levels: CapabilityOption[]): CloudCapability {
  return {
    type: "devices.capabilities.work_mode",
    instance: "workMode",
    parameters: {
      dataType: "STRUCT",
      fields: [
        { fieldName: "workMode", dataType: "ENUM", options: modes, required: true },
        { fieldName: "modeValue", dataType: "ENUM", options: levels, required: true },
      ],
    },
  };
}

// H7127, issue #47 — one named group plus two defaultValue-only modes.
const h7127Cap = workModeCapFixture(
  [
    { name: "gearMode", value: 1 },
    { name: "Custom", value: 2 },
    { name: "Auto", value: 3 },
  ],
  [
    {
      name: "gearMode",
      options: [
        { name: "Sleep", value: 1 },
        { name: "Low", value: 2 },
        { name: "High", value: 3 },
      ],
    },
    { name: "Custom", defaultValue: 0 },
    { name: "Auto", defaultValue: 0 },
  ],
);
// Kettle, issue47-fixtures/work-mode-issue-100.json — three groups, same keys.
const kettleLevels = [1, 2, 3, 4].map(v => ({ value: v }));
const kettleCap = workModeCapFixture(
  [
    { name: "DIY", value: 1 },
    { name: "Boiling", value: 2 },
    { name: "Tea", value: 3 },
    { name: "Coffee", value: 4 },
  ],
  [
    { name: "Boiling", value: null, defaultValue: 0 },
    { name: "Tea", value: null, options: kettleLevels },
    { name: "Coffee", value: null, options: kettleLevels },
    { name: "DIY", value: null, options: kettleLevels },
  ],
);
// H7143, issue47-fixtures/work-mode-issue-81.json — Auto is a 40..80 target.
const humidifierCap = workModeCapFixture(
  [
    { name: "Manual", value: 1 },
    { name: "Custom", value: 2 },
    { name: "Auto", value: 3 },
  ],
  [
    { name: "Manual", value: null, options: [1, 2, 3, 4, 5, 6, 7, 8, 9].map(v => ({ value: v })) },
    { name: "Custom", value: null, defaultValue: 0 },
    { name: "Auto", range: { min: 40, max: 80 } },
  ],
);
// H7121 — no mode has levels.
const h7121Cap = workModeCapFixture(
  [
    { name: "High", value: 3 },
    { name: "Sleep", value: 16 },
  ],
  [
    { name: "High", defaultValue: 0 },
    { name: "Sleep", defaultValue: 0 },
  ],
);

describe("classifyModeLevels + mapWorkMode against the real option shapes", () => {
  it("H7127 (issue #47): one named group becomes a real dropdown, labelled in the system language", () => {
    const modeValue = mapCapabilities([h7127Cap]).find(s => s.id === "mode_value");
    // The I18n stub hands back the key — a translated label, not Govee's wording.
    expect(modeValue!.states).toEqual({ 1: "optSleep", 2: "optLow", 3: "optHigh" });
    expect(modeValue!.def).toBe("1");
    expect(modeValue!.type).toBe("string");
  });

  it("H7121 purifier: every mode carries only a defaultValue — no level datapoint at all", () => {
    expect(mapCapabilities([h7121Cap]).find(s => s.id === "mode_value")).toBeUndefined();
  });

  it("H7143 humidifier: unnamed levels plus a per-mode range become one number spanning both", () => {
    const modeValue = mapCapabilities([humidifierCap]).find(s => s.id === "mode_value");
    expect(modeValue!.type).toBe("number");
    expect(modeValue!.states).toBeUndefined();
    expect(modeValue!.min).toBe(1);
    expect(modeValue!.max).toBe(80);
  });

  it("kettle: three groups claiming the same keys must not collapse into one mode's list", () => {
    const modeValue = mapCapabilities([kettleCap]).find(s => s.id === "mode_value");
    expect(modeValue!.type).toBe("number");
    expect(modeValue!.min).toBe(1);
    expect(modeValue!.max).toBe(4);
  });

  it("an empty option list produces no datapoint", () => {
    expect(classifyModeLevels([]).kind).toBe("none");
  });
});

describe("resolveWorkModeStruct", () => {
  it("dropdown case: a level write picks the mode that owns the level", () => {
    expect(resolveWorkModeStruct(h7127Cap, "3", "2", "modeValue")).toEqual({ workMode: 1, modeValue: 2 });
  });

  it("dropdown case: a mode without levels sends its defaultValue", () => {
    expect(resolveWorkModeStruct(h7127Cap, "3", "2", "workMode")).toEqual({ workMode: 3, modeValue: 0 });
  });

  it("dropdown case: a mode WITH levels keeps the current level when it belongs to that mode", () => {
    expect(resolveWorkModeStruct(h7127Cap, "1", "3", "workMode")).toEqual({ workMode: 1, modeValue: 3 });
  });

  it("a WRITTEN level the mode does not have is refused, not swapped for its first one", () => {
    expect(resolveWorkModeStruct(h7127Cap, "1", "99", "modeValue")).toBeNull();
  });

  it("a WRITTEN level that is no number is refused where the mode takes a range", () => {
    expect(resolveWorkModeStruct(humidifierCap, "3", "wet", "modeValue")).toBeNull();
  });

  it("dropdown case: an alien level falls back to that mode's first one", () => {
    expect(resolveWorkModeStruct(h7127Cap, "1", "99", "workMode")).toEqual({ workMode: 1, modeValue: 1 });
  });

  it("dropdown case: accepts the label instead of the key (Pattern 45 dual input)", () => {
    expect(resolveWorkModeStruct(h7127Cap, "gearMode", "High", "modeValue")).toEqual({ workMode: 1, modeValue: 3 });
  });

  it("collision case: the mode comes from work_mode, never from the level", () => {
    expect(resolveWorkModeStruct(kettleCap, "4", "3", "modeValue")).toEqual({ workMode: 4, modeValue: 3 });
    expect(resolveWorkModeStruct(kettleCap, "3", "3", "modeValue")).toEqual({ workMode: 3, modeValue: 3 });
  });

  it("collision case: a mode without levels still sends its defaultValue", () => {
    expect(resolveWorkModeStruct(kettleCap, "2", "3", "workMode")).toEqual({ workMode: 2, modeValue: 0 });
  });

  it("range case: the level is clamped into the selected mode's own range", () => {
    expect(resolveWorkModeStruct(humidifierCap, "3", 55, "modeValue")).toEqual({ workMode: 3, modeValue: 55 });
    expect(resolveWorkModeStruct(humidifierCap, "3", 100, "modeValue")).toEqual({ workMode: 3, modeValue: 80 });
    expect(resolveWorkModeStruct(humidifierCap, "3", 5, "modeValue")).toEqual({ workMode: 3, modeValue: 40 });
  });

  it("range case: the same value in the unnamed-list mode uses that list instead", () => {
    expect(resolveWorkModeStruct(humidifierCap, "1", 5, "modeValue")).toEqual({ workMode: 1, modeValue: 5 });
  });

  it("no-levels device: every mode sends 0", () => {
    expect(resolveWorkModeStruct(h7121Cap, "16", null, "workMode")).toEqual({ workMode: 16, modeValue: 0 });
  });

  it("the range of the level field itself counts where the modes name none (H7102, H7130)", () => {
    // test/fixtures/inventory/govee-cloud.json: INTEGER with a range, no option list. The level never went out.
    const fan = workModeCapFixture(
      [
        { name: "Normal", value: 1 },
        { name: "Sleep", value: 5 },
      ],
      [],
    );
    fan.parameters!.fields = fan.parameters!.fields!.map(f =>
      f.fieldName === "modeValue"
        ? { fieldName: "modeValue", dataType: "INTEGER", range: { min: 1, max: 8, precision: 1 } }
        : f,
    );
    expect(resolveWorkModeStruct(fan, "1", 2, "modeValue")).toEqual({ workMode: 1, modeValue: 2 });
    expect(resolveWorkModeStruct(fan, "1", 20, "modeValue")).toEqual({ workMode: 1, modeValue: 8 });
    expect(resolveWorkModeStruct(fan, "1", "fast", "modeValue")).toBeNull();
    // Another mode keeps the level, and one never read starts at the lowest — 0 lies outside.
    expect(resolveWorkModeStruct(fan, "5", 3, "workMode")).toEqual({ workMode: 5, modeValue: 3 });
    expect(resolveWorkModeStruct(fan, "5", null, "workMode")).toEqual({ workMode: 5, modeValue: 1 });
  });

  it("returns null when the mode cannot be resolved", () => {
    expect(resolveWorkModeStruct(h7127Cap, "nonsense", "", "workMode")).toBeNull();
  });

  it("handles a flat modeValue list (heater/humidifier shape) without a group", () => {
    const flat = workModeCapFixture(
      [{ name: "Heat", value: 1 }],
      [
        { name: "Low", value: 1 },
        { name: "High", value: 2 },
      ],
    );
    expect(resolveWorkModeStruct(flat, "1", "2", "modeValue")).toEqual({ workMode: 1, modeValue: 2 });
  });
});

describe("mapCloudStateValues", () => {
  const fanSpeedMode: CloudCapability = {
    type: "devices.capabilities.mode",
    instance: "fanSpeedMode",
    parameters: {
      dataType: "ENUM",
      options: [
        { name: "Speed 1", value: 1 },
        { name: "Speed 2", value: 2 },
      ],
    },
  };
  const answer = (value: unknown): CloudStateCapability => ({
    type: "devices.capabilities.mode",
    instance: "fanSpeedMode",
    state: { value },
  });

  it("writes a value the device did not declare into no dropdown — no label explains it", () => {
    expect(mapCloudStateValues(answer(50), [fanSpeedMode])).toEqual([]);
  });

  it("writes a declared value and the --- entry of the dropdown", () => {
    expect(mapCloudStateValues(answer(2), [fanSpeedMode])).toEqual([{ stateId: "fan_speed_mode", value: "2" }]);
    expect(mapCloudStateValues(answer(0), [fanSpeedMode])).toEqual([{ stateId: "fan_speed_mode", value: "0" }]);
  });

  it("a level of 0 in a mode without levels leaves the level dropdown alone (H7127 in Auto)", () => {
    expect(
      mapCloudStateValues(
        {
          type: "devices.capabilities.work_mode",
          instance: "workMode",
          state: { value: { workMode: 3, modeValue: 0 } },
        },
        [h7127Cap],
      ),
    ).toEqual([{ stateId: "work_mode", value: "3" }]);
  });

  it("keeps the level Govee sent alongside the mode (issue47-fixtures/get_device_state.json)", () => {
    expect(
      mapCloudStateValues(
        {
          type: "devices.capabilities.work_mode",
          instance: "workMode",
          state: { value: { workMode: 3, modeValue: 9 } },
        },
        [humidifierCap],
      ),
    ).toEqual([
      { stateId: "work_mode", value: "3" },
      { stateId: "mode_value", value: 9 },
    ]);
  });

  it("returns the mode alone when Govee sends no level", () => {
    expect(
      mapCloudStateValues(
        { type: "devices.capabilities.work_mode", instance: "workMode", state: { value: { workMode: 2 } } },
        [h7127Cap],
      ),
    ).toEqual([{ stateId: "work_mode", value: "2" }]);
  });

  it("emits the level as a dropdown key when no declared capability is available", () => {
    expect(
      mapCloudStateValues({
        type: "devices.capabilities.work_mode",
        instance: "workMode",
        state: { value: { workMode: 1, modeValue: 2 } },
      }),
    ).toEqual([
      { stateId: "work_mode", value: "1" },
      { stateId: "mode_value", value: "2" },
    ]);
  });

  it("writes the level as a number where the device declares a bare range (H7130, H7102 — built as a number)", () => {
    const rangeCap: CloudCapability = {
      type: "devices.capabilities.work_mode",
      instance: "workMode",
      parameters: {
        dataType: "STRUCT",
        fields: [
          { fieldName: "workMode", dataType: "ENUM", options: [{ name: "gearMode", value: 1 }] },
          { fieldName: "modeValue", dataType: "INTEGER", range: { min: 0, max: 3, precision: 1 } },
        ],
      },
    };
    expect(mapCapabilities([rangeCap]).find(d => d.id === "mode_value")?.type).toBe("number");
    expect(
      mapCloudStateValues(
        {
          type: "devices.capabilities.work_mode",
          instance: "workMode",
          state: { value: { workMode: 1, modeValue: 2 } },
        },
        [rangeCap],
      ),
    ).toEqual([
      { stateId: "work_mode", value: "1" },
      { stateId: "mode_value", value: 2 },
    ]);
  });

  it("writes no level where the builder created none (H7121: every mode carries only a default)", () => {
    const h7121Cap: CloudCapability = {
      type: "devices.capabilities.work_mode",
      instance: "workMode",
      parameters: {
        dataType: "STRUCT",
        fields: [
          {
            fieldName: "workMode",
            dataType: "ENUM",
            options: [
              { name: "High", value: 3 },
              { name: "Low", value: 1 },
            ],
          },
          {
            fieldName: "modeValue",
            dataType: "ENUM",
            options: [
              { defaultValue: 0, name: "High" },
              { defaultValue: 0, name: "Low" },
            ],
          },
        ],
      },
    };
    expect(mapCapabilities([h7121Cap]).map(d => d.id)).not.toContain("mode_value");
    const answer: CloudStateCapability = {
      type: "devices.capabilities.work_mode",
      instance: "workMode",
      state: { value: { workMode: 3, modeValue: 0 } },
    };
    expect(mapCloudStateValues(answer, [h7121Cap])).toEqual([{ stateId: "work_mode", value: "3" }]);
    // A device list without the work-mode capability built no level either.
    expect(mapCloudStateValues(answer, [])).toEqual([{ stateId: "work_mode", value: "3" }]);
  });

  it("passes a non-work_mode capability straight through as one result", () => {
    expect(
      mapCloudStateValues({
        type: "devices.capabilities.on_off",
        instance: "powerSwitch",
        state: { value: 1 },
      }),
    ).toEqual([{ stateId: "power", value: true }]);
  });
});

describe("temperature_setting unit", () => {
  it("labels the datapoint with the unit the device declares in its struct (H7131)", () => {
    const caps: CloudCapability[] = [
      {
        type: "devices.capabilities.temperature_setting",
        instance: "targetTemperature",
        parameters: {
          dataType: "STRUCT",
          fields: [
            { fieldName: "autoStop", defaultValue: 0, dataType: "ENUM", options: [{ name: "Maintain", value: 0 }] },
            {
              fieldName: "temperature",
              dataType: "INTEGER",
              range: { min: 5, max: 30, precision: 1 },
              required: true,
            },
            {
              fieldName: "unit",
              defaultValue: "Celsius",
              dataType: "ENUM",
              options: [
                { name: "Celsius", value: "Celsius" },
                { name: "Fahrenheit", value: "Fahrenheit" },
              ],
              required: true,
            },
          ],
        },
      },
    ];
    const target = mapCapabilities(caps).find(s => s.id === "target_temperature");
    expect(target!.unit).toBe("°C");
    expect(target!.min).toBe(5);
    expect(target!.max).toBe(30);
  });

  // Audit 2026-09-12 (T1): moving `parameters.unit` in front of the declared
  // struct field survived the whole suite, although that order IS the #47
  // defect — the wrong source labelled a 5–30 °C heater as °F. No capture
  // carries a contradicting `parameters.unit`, so this test builds the
  // contradiction the field order exists for.
  it("prefers the struct's own unit field over a contradicting parameters.unit (#47)", () => {
    const caps: CloudCapability[] = [
      {
        type: "devices.capabilities.temperature_setting",
        instance: "targetTemperature",
        parameters: {
          dataType: "STRUCT",
          // Govee would not normally send both; when it does, the field the
          // command is built from decides — the command carries `unit`.
          unit: "unit.fahrenheit",
          fields: [
            {
              fieldName: "temperature",
              dataType: "INTEGER",
              range: { min: 5, max: 30, precision: 1 },
              required: true,
            },
            {
              fieldName: "unit",
              defaultValue: "Celsius",
              dataType: "ENUM",
              options: [
                { name: "Celsius", value: "Celsius" },
                { name: "Fahrenheit", value: "Fahrenheit" },
              ],
              required: true,
            },
          ],
        },
      },
    ];
    expect(mapCapabilities(caps).find(s => s.id === "target_temperature")!.unit).toBe("°C");
  });

  it("takes the unit from the temperature field when no unit field is declared", () => {
    const caps: CloudCapability[] = [
      {
        type: "devices.capabilities.temperature_setting",
        instance: "targetTemperature",
        parameters: {
          dataType: "STRUCT",
          unit: "unit.fahrenheit",
          fields: [
            {
              fieldName: "temperature",
              dataType: "INTEGER",
              unit: "unit.celsius",
              range: { min: 5, max: 30, precision: 1 },
              required: true,
            },
          ],
        },
      },
    ];
    expect(mapCapabilities(caps).find(s => s.id === "target_temperature")!.unit).toBe("°C");
  });

  it("converts the limits a device declares in °F into the unit the datapoint shows (GV-11)", () => {
    const caps: CloudCapability[] = [
      {
        type: "devices.capabilities.temperature_setting",
        instance: "targetTemperature",
        parameters: {
          dataType: "STRUCT",
          fields: [
            {
              fieldName: "temperature",
              dataType: "INTEGER",
              range: { min: 41, max: 95, precision: 1 },
              required: true,
            },
            {
              fieldName: "unit",
              defaultValue: "Fahrenheit",
              dataType: "ENUM",
              options: [
                { name: "Celsius", value: "Celsius" },
                { name: "Fahrenheit", value: "Fahrenheit" },
              ],
              required: true,
            },
          ],
        },
      },
    ];
    const shown = (temperatureUnit: "°C" | "°F"): unknown =>
      buildCloudStateDefsRaw(createTestDevice({ capabilities: caps, temperatureUnit }), mockLog, registry).find(
        s => s.id === "target_temperature",
      );
    expect(shown("°C")).toMatchObject({ unit: "°C", min: 5, max: 35 });
    expect(shown("°F")).toMatchObject({ unit: "°F", min: 41, max: 95 });
  });

  it("gives no target temperature when the device declares no unit — none is invented (GV-11, C11)", () => {
    const caps: CloudCapability[] = [
      {
        type: "devices.capabilities.temperature_setting",
        instance: "targetTemperature",
        parameters: {
          dataType: "STRUCT",
          fields: [{ fieldName: "temperature", dataType: "INTEGER", range: { min: 5, max: 30, precision: 1 } }],
        },
      },
    ];
    expect(mapCapabilities(caps)).toEqual([]);
  });
});
const applyQuirksToStates = (sku: string, states: StateDefinition[]): StateDefinition[] =>
  applyQuirksToStatesRaw(sku, states, mockLog, registry);
const buildLanStateDefs = (device: GoveeDevice): StateDefinition[] => buildLanStateDefsRaw(device, mockLog, registry);
const buildCloudStateDefs = (
  device: GoveeDevice,
  localSnapshots?: { name: string }[],
  memberDevices?: GoveeDevice[],
): StateDefinition[] => buildCloudStateDefsRaw(device, mockLog, registry, localSnapshots, memberDevices);

/**
 * Concat helper for tests that need the full state-def set (LAN + Cloud).
 * Mirrors what the old buildDeviceStateDefs used to do — kept inline in
 * tests so we don't reintroduce a wrapper in the production module.
 *
 * @param device Device whose capabilities drive the state definitions
 * @param localSnapshots Locally saved snapshots that feed the snapshot dropdown
 * @param memberDevices Group members whose capability intersection applies
 */
function buildAllStateDefsForTest(
  device: GoveeDevice,
  localSnapshots?: { name: string }[],
  memberDevices?: GoveeDevice[],
): StateDefinition[] {
  return [...buildLanStateDefs(device), ...buildCloudStateDefs(device, localSnapshots, memberDevices)];
}

/**
 * Quirk-dependent tests use a catalog of seed-status entries (H60A1, H6141, …);
 * their corrections apply like every quirk (GV-25).
 * Inserted via beforeEach so subsequent test files cannot leak a reset.
 */
const TEST_REGISTRY = {
  devices: {
    H60A1: { name: "LED Bulb", type: "light", status: "seed", quirks: { colorTempRange: { min: 2200, max: 6500 } } },
    H6022: {
      name: "LED Bulb (RGBWW)",
      type: "light",
      status: "seed",
      quirks: { colorTempRange: { min: 2700, max: 6500 } },
    },
    H6141: { name: "LED Strip", type: "light", status: "seed", quirks: { brokenPlatformApi: true } },
  },
};

describe("CapabilityMapper", () => {
  beforeEach(() => {
    registry = new DeviceRegistry({ data: TEST_REGISTRY as never });
  });
  afterEach(() => {
    registry = emptyRegistry();
  });

  describe("mapCapabilities", () => {
    it("should map on_off to boolean power state", () => {
      const caps: CloudCapability[] = [
        {
          type: "devices.capabilities.on_off",
          instance: "powerSwitch",
          parameters: {
            dataType: "ENUM",
            options: [
              { name: "off", value: 0 },
              { name: "on", value: 1 },
            ],
          },
        },
      ];

      const result = mapCapabilities(caps);
      expect(result).toHaveLength(1);
      expect(result[0].id).toBe("power");
      expect(result[0].type).toBe("boolean");
      expect(result[0].role).toBe("switch");
      expect(result[0].write).toBe(true);
    });

    it("should map range brightness with min/max", () => {
      const caps: CloudCapability[] = [
        {
          type: "devices.capabilities.range",
          instance: "brightness",
          parameters: { dataType: "INTEGER", range: { min: 0, max: 100, precision: 1 }, unit: "%" },
        },
      ];

      const result = mapCapabilities(caps);
      expect(result).toHaveLength(1);
      expect(result[0].id).toBe("brightness");
      expect(result[0].type).toBe("number");
      expect(result[0].role).toBe("level.dimmer");
      expect(result[0].min).toBe(0);
      expect(result[0].max).toBe(100);
    });

    it("should map colorRgb to string state", () => {
      const caps: CloudCapability[] = [
        {
          type: "devices.capabilities.color_setting",
          instance: "colorRgb",
          parameters: { dataType: "INTEGER", range: { min: 0, max: 16777215, precision: 1 } },
        },
      ];

      const result = mapCapabilities(caps);
      expect(result).toHaveLength(1);
      expect(result[0].id).toBe("color_rgb");
      expect(result[0].type).toBe("string");
      expect(result[0].role).toBe("level.color.rgb");
    });

    it("should map colorTemperatureK to number state", () => {
      const caps: CloudCapability[] = [
        {
          type: "devices.capabilities.color_setting",
          instance: "colorTemperatureK",
          parameters: { dataType: "INTEGER", range: { min: 2000, max: 9000, precision: 1 } },
        },
      ];

      const result = mapCapabilities(caps);
      expect(result).toHaveLength(1);
      expect(result[0].id).toBe("color_temperature");
      expect(result[0].min).toBe(2000);
      expect(result[0].max).toBe(9000);
      expect(result[0].unit).toBe("K");
    });

    it("should map presetScene with dropdown states", () => {
      const caps: CloudCapability[] = [
        {
          type: "devices.capabilities.mode",
          instance: "presetScene",
          parameters: {
            dataType: "ENUM",
            options: [
              { name: "Sunset", value: 1 },
              { name: "Rainbow", value: 2 },
              { name: "Movie", value: 3 },
            ],
          },
        },
      ];

      const result = mapCapabilities(caps);
      expect(result).toHaveLength(1);
      expect(result[0].id).toBe("scene");
      // "0" sentinel — the key resetModeDropdowns writes, and a `def` the
      // the text list keeps (its def is one of its keys).
      expect(result[0].states).toEqual({ 0: "---", 1: "Sunset", 2: "Rainbow", 3: "Movie" });
      expect(result[0].def).toBe("0");
      expect(result[0].write).toBe(true);
    });

    it("should map property as read-only", () => {
      const caps: CloudCapability[] = [
        {
          type: "devices.capabilities.property",
          instance: "sensorHumidity",
          parameters: { dataType: "INTEGER", range: { min: 0, max: 100, precision: 1 }, unit: "unit.percent" },
        },
      ];

      const result = mapCapabilities(caps);
      expect(result).toHaveLength(1);
      expect(result[0].write).toBe(false);
      expect(result[0].role).toBe("value.humidity");
    });

    it("should map toggle to boolean switch", () => {
      const caps: CloudCapability[] = [
        {
          type: "devices.capabilities.toggle",
          instance: "oscillationToggle",
          parameters: {
            dataType: "ENUM",
            options: [
              { name: "off", value: 0 },
              { name: "on", value: 1 },
            ],
          },
        },
      ];

      const result = mapCapabilities(caps);
      expect(result).toHaveLength(1);
      expect(result[0].type).toBe("boolean");
      expect(result[0].role).toBe("switch");
    });

    it("should skip online capability", () => {
      const caps: CloudCapability[] = [
        {
          type: "devices.capabilities.online",
          instance: "online",
          parameters: { dataType: "ENUM" },
        },
      ];

      const result = mapCapabilities(caps);
      expect(result).toHaveLength(0);
    });

    it("should handle multiple capabilities for a typical light", () => {
      const caps: CloudCapability[] = [
        { type: "devices.capabilities.on_off", instance: "powerSwitch", parameters: { dataType: "ENUM" } },
        {
          type: "devices.capabilities.range",
          instance: "brightness",
          parameters: { dataType: "INTEGER", range: { min: 0, max: 100, precision: 1 } },
        },
        { type: "devices.capabilities.color_setting", instance: "colorRgb", parameters: { dataType: "INTEGER" } },
        {
          type: "devices.capabilities.color_setting",
          instance: "colorTemperatureK",
          parameters: { dataType: "INTEGER", range: { min: 2000, max: 9000, precision: 1 } },
        },
        { type: "devices.capabilities.online", instance: "online", parameters: { dataType: "ENUM" } },
      ];

      const result = mapCapabilities(caps);
      expect(result).toHaveLength(4);
      expect(result.map(r => r.id)).toEqual(["power", "brightness", "color_rgb", "color_temperature"]);
    });
  });

  describe("getDefaultLanStates", () => {
    it("should return power, brightness, color_rgb, color_temperature", () => {
      const defs = getDefaultLanStates();
      expect(defs).toHaveLength(4);
      expect(defs.map(d => d.id)).toEqual(["power", "brightness", "color_rgb", "color_temperature"]);
    });

    it("should have correct types and roles", () => {
      const defs = getDefaultLanStates();
      const power = defs.find(d => d.id === "power")!;
      expect(power.type).toBe("boolean");
      expect(power.role).toBe("switch");
      expect(power.write).toBe(true);

      const brightness = defs.find(d => d.id === "brightness")!;
      expect(brightness.type).toBe("number");
      expect(brightness.role).toBe("level.dimmer");
      expect(brightness.min).toBe(0);
      expect(brightness.max).toBe(100);

      const color = defs.find(d => d.id === "color_rgb")!;
      expect(color.type).toBe("string");
      expect(color.role).toBe("level.color.rgb");

      const temp = defs.find(d => d.id === "color_temperature")!;
      expect(temp.type).toBe("number");
      expect(temp.min).toBe(2000);
      expect(temp.max).toBe(9000);
      expect(temp.unit).toBe("K");
    });
  });

  describe("mapCapabilities — additional branches", () => {
    it("should map segment_color_setting to JSON state", () => {
      const caps: CloudCapability[] = [
        {
          type: "devices.capabilities.segment_color_setting",
          instance: "segmentedColorRgb",
          parameters: { dataType: "STRUCT" },
        },
      ];
      const result = mapCapabilities(caps);
      expect(result).toHaveLength(1);
      expect(result[0].id).toBe("_segment_segmented_color_rgb");
      expect(result[0].type).toBe("string");
      expect(result[0].role).toBe("json");
    });

    it("should skip dynamic_scene for lightScene/diyScene/snapshot (handled by buildCloudStateDefs SCENE_DROPDOWN_RULES)", () => {
      const caps: CloudCapability[] = [
        {
          type: "devices.capabilities.dynamic_scene",
          instance: "lightScene",
          parameters: { dataType: "STRUCT" },
        },
        {
          type: "devices.capabilities.dynamic_scene",
          instance: "diyScene",
          parameters: { dataType: "STRUCT" },
        },
        {
          type: "devices.capabilities.dynamic_scene",
          instance: "snapshot",
          parameters: { dataType: "STRUCT" },
        },
      ];
      // These three instances become real dropdowns in buildCloudStateDefs (SCENE_DROPDOWN_RULES)
      // fed from device.scenes / diyScenes / snapshots — mapCapabilities
      // returns nothing so no generic stub has to be filtered out later.
      expect(mapCapabilities(caps)).toHaveLength(0);
    });

    it("should skip music_setting without fields", () => {
      const caps: CloudCapability[] = [
        {
          type: "devices.capabilities.music_setting",
          instance: "musicMode",
          parameters: { dataType: "STRUCT" },
        },
      ];
      const result = mapCapabilities(caps);
      expect(result).toHaveLength(0);
    });

    it("should map music_setting with fields to dropdown + slider + toggle", () => {
      const caps: CloudCapability[] = [
        {
          type: "devices.capabilities.music_setting",
          instance: "musicMode",
          parameters: {
            dataType: "STRUCT",
            fields: [
              {
                fieldName: "musicMode",
                dataType: "ENUM",
                options: [
                  { name: "Energic", value: 5 },
                  { name: "Rhythm", value: 3 },
                  { name: "Spectrum", value: 6 },
                ],
              },
              {
                fieldName: "sensitivity",
                dataType: "INTEGER",
                range: { min: 0, max: 100, precision: 1 },
              },
              {
                fieldName: "autoColor",
                dataType: "ENUM",
                options: [
                  { name: "on", value: 1 },
                  { name: "off", value: 0 },
                ],
              },
            ],
          },
        },
      ];
      const result = mapCapabilities(caps);
      expect(result).toHaveLength(3);

      // Mode dropdown
      expect(result[0].id).toBe("music_mode");
      expect(result[0].role).toBe("text");
      // a text list lets users write the index ("1") or the label ("Energic")
      expect(result[0].type).toBe("string");
      // Index-based (0 = "---" sentinel), decoupled from the device value:
      // 1→Energic(value 5), 2→Rhythm(value 3), 3→Spectrum(value 6). The send
      // path resolves the index back through getMusicModeOptions, so even these
      // non-contiguous values map correctly (A1).
      expect(result[0].states).toMatchObject({ 0: "---", 1: "Energic", 2: "Rhythm", 3: "Spectrum" });

      // Sensitivity slider
      expect(result[1].id).toBe("music_sensitivity");
      expect(result[1].type).toBe("number");
      expect(result[1].min).toBe(0);
      expect(result[1].max).toBe(100);

      // Auto color toggle
      expect(result[2].id).toBe("music_auto_color");
      expect(result[2].type).toBe("boolean");
    });

    it("music_setting: the state answer's mode VALUE reaches the dropdown as its POSITION (audit DRY-7)", () => {
      // 0-based list: Govee's 1 is Sprouting — the second entry, key "2". Until 3.1.0 the
      // value itself was written and the dropdown showed Rhythm.
      const declared: CloudCapability[] = [
        {
          type: "devices.capabilities.music_setting",
          instance: "musicMode",
          parameters: {
            dataType: "STRUCT",
            fields: [
              {
                fieldName: "musicMode",
                dataType: "ENUM",
                options: [
                  { name: "Rhythm", value: 0 },
                  { name: "Sprouting", value: 1 },
                  { name: "Shiny", value: 2 },
                ],
              },
            ],
          },
        },
      ];
      const answer = (musicMode: unknown): CloudStateCapability => ({
        type: "devices.capabilities.music_setting",
        instance: "musicMode",
        state: { value: { musicMode } },
      });
      expect(mapCloudStateValues(answer(1), declared)).toEqual([{ stateId: "music_mode", value: "2" }]);
      expect(mapCloudStateValues(answer(0), declared)).toEqual([{ stateId: "music_mode", value: "1" }]);
      expect(mapCloudStateValues(answer(9), declared), "a mode the device never declared").toEqual([]);
      expect(mapCloudStateValues(answer(1)), "without the declared list there is no position").toEqual([]);
    });

    it("music_setting: 0-based option values keep the '---' sentinel (A1)", () => {
      // h612f-class SKU: options start at value 0. The old value-keyed scheme
      // let the value-0 option overwrite modeStates["0"] = "---", so the sentinel
      // vanished and the first mode was unreachable. Index-based keeps 0 = "---"
      // and exposes every mode at 1..N.
      const caps: CloudCapability[] = [
        {
          type: "devices.capabilities.music_setting",
          instance: "musicMode",
          parameters: {
            dataType: "STRUCT",
            fields: [
              {
                fieldName: "musicMode",
                dataType: "ENUM",
                options: [
                  { name: "Rhythm", value: 0 },
                  { name: "Sprouting", value: 1 },
                  { name: "Shiny", value: 2 },
                ],
              },
            ],
          },
        },
      ];
      const mode = mapCapabilities(caps).find(r => r.id === "music_mode");
      expect(mode?.states).toEqual({ 0: "---", 1: "Rhythm", 2: "Sprouting", 3: "Shiny" });
      expect(mode?.def).toBe("0");
    });

    it("should fall back to a text work_mode state when STRUCT has no fields", () => {
      const caps: CloudCapability[] = [
        {
          type: "devices.capabilities.work_mode",
          instance: "workMode",
          parameters: { dataType: "STRUCT" },
        },
      ];
      const result = mapCapabilities(caps);
      expect(result).toHaveLength(1);
      expect(result[0].id).toBe("work_mode");
      // fleet datapoint form: no `mixed`, no role `state` — a text with its typed collective role
      expect(result[0].type).toBe("string");
      expect(result[0].role).toBe("text");
    });

    it("should map work_mode STRUCT with workMode field options to dropdown", () => {
      const caps: CloudCapability[] = [
        {
          type: "devices.capabilities.work_mode",
          instance: "workMode",
          parameters: {
            dataType: "STRUCT",
            fields: [
              {
                fieldName: "workMode",
                dataType: "ENUM",
                options: [
                  { name: "Manual", value: 1 },
                  { name: "Auto", value: 2 },
                  { name: "Sleep", value: 3 },
                ],
              },
            ],
          },
        },
      ];
      const result = mapCapabilities(caps);
      expect(result).toHaveLength(1);
      expect(result[0].id).toBe("work_mode");
      expect(result[0].type).toBe("string");
      expect(result[0].states).toEqual({ 1: "optManual", 2: "optAuto", 3: "optSleep" });
      expect(result[0].def).toBe("1");
    });

    it("should map work_mode STRUCT with modeValue options as dropdown", () => {
      const caps: CloudCapability[] = [
        {
          type: "devices.capabilities.work_mode",
          instance: "workMode",
          parameters: {
            dataType: "STRUCT",
            fields: [
              {
                fieldName: "workMode",
                dataType: "ENUM",
                options: [{ name: "Heat", value: 1 }],
              },
              {
                fieldName: "modeValue",
                dataType: "ENUM",
                options: [
                  { name: "Low", value: 1 },
                  { name: "High", value: 2 },
                ],
              },
            ],
          },
        },
      ];
      const result = mapCapabilities(caps);
      expect(result).toHaveLength(2);
      const modeValue = result.find(s => s.id === "mode_value");
      expect(modeValue).toBeDefined();
      expect(modeValue!.states).toEqual({ 1: "optLow", 2: "optHigh" });
      expect(modeValue!.type).toBe("string");
    });

    it("should map work_mode STRUCT with modeValue range as slider", () => {
      const caps: CloudCapability[] = [
        {
          type: "devices.capabilities.work_mode",
          instance: "workMode",
          parameters: {
            dataType: "STRUCT",
            fields: [
              {
                fieldName: "workMode",
                dataType: "ENUM",
                options: [{ name: "Auto", value: 1 }],
              },
              {
                fieldName: "modeValue",
                dataType: "INTEGER",
                range: { min: 0, max: 100, precision: 1 },
              },
            ],
          },
        },
      ];
      const result = mapCapabilities(caps);
      const modeValue = result.find(s => s.id === "mode_value");
      expect(modeValue).toBeDefined();
      expect(modeValue!.type).toBe("number");
      expect(modeValue!.min).toBe(0);
      expect(modeValue!.max).toBe(100);
    });

    it("should map temperature_setting STRUCT with targetTemperature field", () => {
      const caps: CloudCapability[] = [
        {
          type: "devices.capabilities.temperature_setting",
          instance: "targetTemperature",
          parameters: {
            dataType: "STRUCT",
            unit: "unit.celsius",
            fields: [
              {
                fieldName: "targetTemperature",
                dataType: "INTEGER",
                range: { min: 16, max: 32, precision: 1 },
              },
            ],
          },
        },
      ];
      const result = mapCapabilities(caps);
      expect(result).toHaveLength(1);
      expect(result[0].id).toBe("target_temperature");
      expect(result[0].type).toBe("number");
      expect(result[0].role).toBe("level.temperature");
      expect(result[0].min).toBe(16);
      expect(result[0].max).toBe(32);
      expect(result[0].unit).toBe("°C");
      // Not self-explaining: the °C rule (GV-11) and the whole-°F send are what the name does not say.
      expect(result[0].desc).toEqual(tDesc("descTargetTemperature"));
    });

    it("should map temperature_setting with simple range to slider", () => {
      const caps: CloudCapability[] = [
        {
          type: "devices.capabilities.temperature_setting",
          instance: "targetTemperature",
          parameters: {
            dataType: "INTEGER",
            range: { min: 60, max: 90, precision: 1 },
            unit: "unit.fahrenheit",
          },
        },
      ];
      const result = mapCapabilities(caps);
      expect(result).toHaveLength(1);
      expect(result[0].id).toBe("target_temperature");
      expect(result[0].type).toBe("number");
      expect(result[0].min).toBe(60);
      expect(result[0].max).toBe(90);
      expect(result[0].desc).toEqual(tDesc("descTargetTemperature"));
    });

    it("the temperature reading has its explanation (GV-11)", () => {
      expect(SYNTHETIC_STATE_META.temperature.descKey).toBe("descSensorTemperature");
    });

    it("should fall back to JSON state when temperature_setting has a unit but no range", () => {
      const caps: CloudCapability[] = [
        {
          type: "devices.capabilities.temperature_setting",
          instance: "targetTemperature",
          parameters: { dataType: "STRUCT", unit: "unit.celsius" },
        },
      ];
      const result = mapCapabilities(caps);
      expect(result).toHaveLength(1);
      expect(result[0].id).toBe("target_temperature");
      expect(result[0].type).toBe("string");
      expect(result[0].role).toBe("json");
    });

    it("should map event capability to boolean indicator in events channel", () => {
      const caps: CloudCapability[] = [
        {
          type: "devices.capabilities.event",
          instance: "lackWater",
          parameters: { dataType: "ENUM" },
        },
      ];
      const result = mapCapabilities(caps);
      expect(result).toHaveLength(1);
      expect(result[0].id).toBe("lack_water");
      expect(result[0].type).toBe("boolean");
      // M5 — same role as the synthetic (App-API/MQTT) write path via the
      // shared EVENT_STATE_ROLES table; two paths writing the same object
      // with different role literals made the persisted role flap.
      expect(result[0].role).toBe("indicator.maintenance");
      expect(result[0].write).toBe(false);
      expect(result[0].channel).toBe("events");
    });

    it("maps an UNKNOWN event instance to indicator.alarm (fallback, M5)", () => {
      const caps: CloudCapability[] = [
        {
          type: "devices.capabilities.event",
          instance: "somethingNovel",
          parameters: { dataType: "ENUM" },
        },
      ];
      const result = mapCapabilities(caps);
      expect(result).toHaveLength(1);
      expect(result[0].id).toBe("something_novel");
      expect(result[0].role).toBe("indicator.alarm");
    });

    it("should make no datapoint of the API's measured temperature, whose unit it does not name (GV-11)", () => {
      const caps: CloudCapability[] = [
        {
          type: "devices.capabilities.property",
          instance: "sensorTemperature",
          parameters: { dataType: "INTEGER", unit: "unit.celsius" },
        },
      ];
      expect(mapCapabilities(caps)).toEqual([]);
    });

    it("should route property/battery into sensor channel with %", () => {
      const caps: CloudCapability[] = [
        {
          type: "devices.capabilities.property",
          instance: "battery",
          parameters: { dataType: "INTEGER" },
        },
      ];
      const result = mapCapabilities(caps);
      expect(result[0].role).toBe("value.battery");
      expect(result[0].unit).toBe("%");
      expect(result[0].channel).toBe("sensor");
    });

    it("should route property/humidity into sensor channel with %", () => {
      const caps: CloudCapability[] = [
        {
          type: "devices.capabilities.property",
          instance: "sensorHumidity",
          parameters: { dataType: "INTEGER" },
        },
      ];
      const result = mapCapabilities(caps);
      expect(result[0].role).toBe("value.humidity");
      expect(result[0].unit).toBe("%");
      expect(result[0].channel).toBe("sensor");
    });

    it("a humidity the adapter knows no name for still gets the role and unit of a humidity", () => {
      const [outdoor] = mapCapabilities([{ type: "devices.capabilities.property", instance: "outdoorHumidity" }]);
      expect(outdoor).toMatchObject({ role: "value.humidity", unit: "%", channel: "sensor" });
    });

    it("gives filterLifeTime its unit (%) although Govee declares none — the value is a percentage", () => {
      // Govee's device list declares the purifier's property capabilities
      // without parameters (issue #47 export, H7127 — `{"type": "devices.
      // capabilities.property", "instance": "filterLifeTime"}`), so nothing
      // reaches normalizeUnit. The reading IS a percentage: the same export's
      // state read says 72 where the app showed 72 %.
      const caps: CloudCapability[] = [{ type: "devices.capabilities.property", instance: "filterLifeTime" }];
      const result = mapCapabilities(caps);
      expect(result).toHaveLength(1);
      expect(result[0].id).toBe("filter_life_time");
      expect(result[0].role).toBe("value");
      expect(result[0].unit).toBe("%");
      expect(result[0].channel).toBe("sensor");
    });

    it("gives every mode instance its own datapoint, not only presetScene", () => {
      // `api-referenz.md:135-136` documents presetScene AND nightlightScene.
      // The captures carry nightlightScene twice — declared with its option
      // list on the H7131 heater (list-devices-issue4-H7131-H7121.json) and
      // answered with a value by /device/state. The old instance check dropped
      // it silently: no datapoint, no value, no warning.
      const caps: CloudCapability[] = [
        {
          type: "devices.capabilities.mode",
          instance: "nightlightScene",
          parameters: {
            dataType: "ENUM",
            options: [
              { name: "Flame", value: 1 },
              { name: "Rainbow", value: 2 },
            ],
          },
        },
      ];
      const result = mapCapabilities(caps);
      expect(result).toHaveLength(1);
      expect(result[0].id).toBe("nightlight_scene");
      expect(result[0].states).toEqual({ 0: "---", 1: "Flame", 2: "Rainbow" });
    });

    it("keeps presetScene on the id it has always had — a rename orphans it", () => {
      const caps: CloudCapability[] = [
        {
          type: "devices.capabilities.mode",
          instance: "presetScene",
          parameters: { dataType: "ENUM", options: [{ name: "A", value: 1 }] },
        },
      ];
      expect(mapCapabilities(caps)[0].id).toBe("scene");
    });

    it("carries the explanation the table has for a mode — presetScene's reached no datapoint until 3.3.0", () => {
      const mode = (instance: string): CloudCapability => ({
        type: "devices.capabilities.mode",
        instance,
        parameters: { dataType: "ENUM", options: [{ name: "A", value: 1 }] },
      });
      const [scene, nightlight, other] = mapCapabilities([
        mode("presetScene"),
        mode("nightlightScene"),
        mode("someOtherMode"),
      ]);
      expect(scene.desc).toEqual(tDesc("descPresetScene"));
      expect(nightlight.desc).toEqual(tDesc("descNightlightScene"));
      expect(other.desc, "nothing invented for a mode the adapter does not know").toBeUndefined();
    });

    it("still skips a mode capability that declares no options", () => {
      const caps: CloudCapability[] = [
        { type: "devices.capabilities.mode", instance: "someOtherMode", parameters: { dataType: "ENUM" } },
      ];
      expect(mapCapabilities(caps)).toHaveLength(0);
    });

    it("should return empty for unknown color_setting instance", () => {
      const caps: CloudCapability[] = [
        {
          type: "devices.capabilities.color_setting",
          instance: "unknownColorMode",
          parameters: { dataType: "INTEGER" },
        },
      ];
      const result = mapCapabilities(caps);
      expect(result).toHaveLength(0);
    });

    it("should skip unknown capability types", () => {
      const caps: CloudCapability[] = [
        {
          type: "devices.capabilities.completely_unknown",
          instance: "foo",
          parameters: { dataType: "ENUM" },
        },
      ];
      const result = mapCapabilities(caps);
      expect(result).toHaveLength(0);
    });

    it("should normalize unit.percent to %", () => {
      const caps: CloudCapability[] = [
        {
          type: "devices.capabilities.range",
          instance: "brightness",
          parameters: { dataType: "INTEGER", range: { min: 0, max: 100, precision: 1 }, unit: "unit.percent" },
        },
      ];
      const result = mapCapabilities(caps);
      expect(result[0].unit).toBe("%");
    });

    it("should map property humidity with correct role", () => {
      const caps: CloudCapability[] = [
        {
          type: "devices.capabilities.property",
          instance: "sensorHumidity",
          parameters: { dataType: "INTEGER", range: { min: 0, max: 100, precision: 1 } },
        },
      ];
      const result = mapCapabilities(caps);
      expect(result[0].role).toBe("value.humidity");
      expect(result[0].unit).toBe("%");
    });

    it("should handle empty capabilities array", () => {
      const result = mapCapabilities([]);
      expect(result).toHaveLength(0);
    });
  });

  describe("mapCloudStateValue", () => {
    it("should map on_off to power boolean", () => {
      const cap: CloudStateCapability = {
        type: "devices.capabilities.on_off",
        instance: "powerSwitch",
        state: { value: 1 },
      };
      const result = mapCloudStateValue(cap);
      expect(result).not.toBeNull();
      expect(result!.stateId).toBe("power");
      expect(result!.value).toBe(true);
    });

    it("should map on_off 0 to false", () => {
      const cap: CloudStateCapability = {
        type: "devices.capabilities.on_off",
        instance: "powerSwitch",
        state: { value: 0 },
      };
      const result = mapCloudStateValue(cap);
      expect(result!.value).toBe(false);
    });

    it("skips the action-only snapshot dynamic_scene state (no phantom write) — B12", () => {
      // snapshot has no persistent "current snapshot" status and its real state
      // id is snapshot_cloud (not "snapshot"), so writing here only produced a
      // "has no existing object" warning. It must decode to null.
      const cap: CloudStateCapability = {
        type: "devices.capabilities.dynamic_scene",
        instance: "snapshot",
        state: { value: 5 },
      };
      expect(mapCloudStateValue(cap)).toBeNull();
    });

    it('treats Govee\'s "" as "no statement" for every type — H61A8 and #18 captures', () => {
      // tukey42's H61A8 answers gradientToggle:"", lightScene:"", diyScene:"";
      // the #18 H5074 answers sensorTemperature:"". coerceNum already dropped
      // the numeric ones; the boolean and string branches wrote `false` / "".
      const empty = (type: string, instance: string): CloudStateCapability => ({
        type: `devices.capabilities.${type}`,
        instance,
        state: { value: "" },
      });
      expect(mapCloudStateValue(empty("toggle", "gradientToggle"))).toBeNull();
      expect(mapCloudStateValue(empty("on_off", "powerSwitch"))).toBeNull();
      expect(mapCloudStateValue(empty("mode", "nightlightScene"))).toBeNull();
      expect(mapCloudStateValue(empty("property", "sensorTemperature"))).toBeNull();
      expect(mapCloudStateValue(empty("range", "brightness"))).toBeNull();
      expect(mapCloudStateValue(empty("work_mode", "workMode"))).toBeNull();
    });

    it("drops colorTemperatureK 0 — the light is not in white mode (same rule as the MQTT status path)", () => {
      expect(
        mapCloudStateValue({
          type: "devices.capabilities.color_setting",
          instance: "colorTemperatureK",
          state: { value: 0 },
        }),
      ).toBeNull();
    });

    it("writes no scene value from the state read — the scene dropdowns are keyed by index", () => {
      // light_scene / diy_scene use "0" = --- and "1".."n" (buildUniqueLabelMap),
      // so a raw Govee value can never be one of their keys — and every capture
      // of this endpoint carries "" here (H61A8, H7143). Until a capture shows
      // the shape of an active scene, the honest write is none.
      expect(
        mapCloudStateValue({ type: "devices.capabilities.dynamic_scene", instance: "lightScene", state: { value: 3 } }),
      ).toBeNull();
      expect(
        mapCloudStateValue({ type: "devices.capabilities.dynamic_scene", instance: "diyScene", state: { value: 2 } }),
      ).toBeNull();
    });

    it("decodes a work_mode cloud state as the datapoint's own key type (L28)", () => {
      // A dropdown's keys are strings; a numeric 3 does not resolve against
      // common.states in Admin.
      expect(
        mapCloudStateValue({
          type: "devices.capabilities.work_mode",
          instance: "workMode",
          state: { value: { workMode: 3 } },
        }),
      ).toEqual({ stateId: "work_mode", value: "3" });
      expect(
        mapCloudStateValue({
          type: "devices.capabilities.work_mode",
          instance: "workMode",
          state: { value: 2 },
        }),
      ).toEqual({ stateId: "work_mode", value: "2" });
    });

    it("decodes a temperature_setting cloud state — STRUCT and direct number (L28)", () => {
      expect(
        mapCloudStateValue({
          type: "devices.capabilities.temperature_setting",
          instance: "targetTemperature",
          state: { value: { targetTemperature: 22 } },
        }),
      ).toEqual({ stateId: "target_temperature", value: 22 });
      expect(
        mapCloudStateValue({
          type: "devices.capabilities.temperature_setting",
          instance: "targetTemperature",
          state: { value: 18 },
        }),
      ).toEqual({ stateId: "target_temperature", value: 18 });
    });

    it("should map colorRgb integer to hex string", () => {
      const cap: CloudStateCapability = {
        type: "devices.capabilities.color_setting",
        instance: "colorRgb",
        state: { value: 0xff8000 }, // orange
      };
      const result = mapCloudStateValue(cap);
      expect(result!.stateId).toBe("color_rgb");
      expect(result!.value).toBe("#ff8000");
    });

    it("should map colorRgb 0 to black", () => {
      const cap: CloudStateCapability = {
        type: "devices.capabilities.color_setting",
        instance: "colorRgb",
        state: { value: 0 },
      };
      const result = mapCloudStateValue(cap);
      expect(result!.value).toBe("#000000");
    });

    it.each([
      ["color_setting", "colorRgb", { r: 1 }],
      ["on_off", "powerSwitch", { on: 1 }],
      ["toggle", "nightlightToggle", "unknown"],
    ])("a value of %s/%s nobody can read is no value — never black, never off", (kind, instance, value) => {
      expect(mapCloudStateValue({ type: `devices.capabilities.${kind}`, instance, state: { value } })).toBeNull();
    });

    it("should map colorRgb white (16777215)", () => {
      const cap: CloudStateCapability = {
        type: "devices.capabilities.color_setting",
        instance: "colorRgb",
        state: { value: 16777215 },
      };
      const result = mapCloudStateValue(cap);
      expect(result!.value).toBe("#ffffff");
    });

    it("should map colorTemperatureK to number", () => {
      const cap: CloudStateCapability = {
        type: "devices.capabilities.color_setting",
        instance: "colorTemperatureK",
        state: { value: 4000 },
      };
      const result = mapCloudStateValue(cap);
      expect(result!.stateId).toBe("color_temperature");
      expect(result!.value).toBe(4000);
    });

    it("should map range brightness to number", () => {
      const cap: CloudStateCapability = {
        type: "devices.capabilities.range",
        instance: "brightness",
        state: { value: 75 },
      };
      const result = mapCloudStateValue(cap);
      expect(result!.stateId).toBe("brightness");
      expect(result!.value).toBe(75);
    });

    it("should map toggle to boolean", () => {
      const cap: CloudStateCapability = {
        type: "devices.capabilities.toggle",
        instance: "gradientToggle",
        state: { value: 1 },
      };
      const result = mapCloudStateValue(cap);
      expect(result!.stateId).toBe("gradient_toggle");
      expect(result!.value).toBe(true);
    });

    it("should map toggle 0 to false", () => {
      const cap: CloudStateCapability = {
        type: "devices.capabilities.toggle",
        instance: "gradientToggle",
        state: { value: 0 },
      };
      const result = mapCloudStateValue(cap);
      expect(result!.value).toBe(false);
    });

    it("does not turn a dynamic_scene object into a JSON string on the dropdown", () => {
      // This used to document writing '{"id":123,"paramId":"abc"}' into an
      // index-keyed dropdown — junk by design, never observable while the
      // state read returned nothing.
      const cap: CloudStateCapability = {
        type: "devices.capabilities.dynamic_scene",
        instance: "lightScene",
        state: { value: { id: 123, paramId: "abc" } },
      };
      expect(mapCloudStateValue(cap)).toBeNull();
    });

    it("should map property to number", () => {
      const cap: CloudStateCapability = {
        type: "devices.capabilities.property",
        instance: "sensorTemperature",
        state: { value: 22.5 },
      };
      const result = mapCloudStateValue(cap);
      expect(result!.stateId).toBe("temperature");
      expect(result!.value).toBe(22.5);
    });

    it("should map presetScene to string", () => {
      const cap: CloudStateCapability = {
        type: "devices.capabilities.mode",
        instance: "presetScene",
        state: { value: 42 },
      };
      const result = mapCloudStateValue(cap);
      expect(result!.stateId).toBe("scene");
      expect(result!.value).toBe("42");
    });

    it("should return null for null state value", () => {
      const cap: CloudStateCapability = {
        type: "devices.capabilities.on_off",
        instance: "powerSwitch",
        state: { value: null },
      };
      const result = mapCloudStateValue(cap);
      expect(result).toBeNull();
    });

    it("should return null for undefined state value", () => {
      const cap: CloudStateCapability = {
        type: "devices.capabilities.on_off",
        instance: "powerSwitch",
        state: { value: undefined },
      };
      const result = mapCloudStateValue(cap);
      expect(result).toBeNull();
    });

    it("should return null for unknown capability type", () => {
      const cap: CloudStateCapability = {
        type: "devices.capabilities.completely_unknown",
        instance: "foo",
        state: { value: 1 },
      };
      const result = mapCloudStateValue(cap);
      expect(result).toBeNull();
    });

    it("decodes every mode instance, not only presetScene", () => {
      // get_device_state.json carries `nightlightScene` with value 5. Returning
      // null here threw that away even once the datapoint existed.
      expect(
        mapCloudStateValue({
          type: "devices.capabilities.mode",
          instance: "nightlightScene",
          state: { value: 5 },
        }),
      ).toEqual({ stateId: "nightlight_scene", value: "5" });
      expect(
        mapCloudStateValue({
          type: "devices.capabilities.mode",
          instance: "presetScene",
          state: { value: 1 },
        }),
      ).toEqual({ stateId: "scene", value: "1" });
    });

    it("should return null for unknown color_setting instance", () => {
      const cap: CloudStateCapability = {
        type: "devices.capabilities.color_setting",
        instance: "unknownColor",
        state: { value: 100 },
      };
      const result = mapCloudStateValue(cap);
      expect(result).toBeNull();
    });
  });

  describe("applyQuirksToStates", () => {
    it("should correct colorTemperature range for known SKU", () => {
      const states = getDefaultLanStates();
      applyQuirksToStates("H60A1", states);
      const ct = states.find(s => s.id === "color_temperature");
      expect(ct).toBeDefined();
      expect(ct!.min).toBe(2200);
      expect(ct!.max).toBe(6500);
      expect(ct!.def).toBe(2200);
    });

    it("should not change colorTemperature range for unknown SKU", () => {
      const states = getDefaultLanStates();
      applyQuirksToStates("H9999", states);
      const ct = states.find(s => s.id === "color_temperature");
      expect(ct!.min).toBe(2000);
      expect(ct!.max).toBe(9000);
    });

    it("should not affect non-colorTemperature states", () => {
      const states = getDefaultLanStates();
      applyQuirksToStates("H60A1", states);
      const brightness = states.find(s => s.id === "brightness");
      expect(brightness!.min).toBe(0);
      expect(brightness!.max).toBe(100);
    });
  });

  describe("brightnessUnit quirk", () => {
    // The H7131 night light: Govee declares range 1 to 100 and no unit
    const withUnit = new DeviceRegistry({
      data: {
        devices: { H7131: { name: "Heater", type: "heater", status: "seed", quirks: { brightnessUnit: "%" } } },
      },
    });
    const units = (sku: string, instance: string, unit?: string): (string | undefined)[] =>
      applyQuirksToStatesRaw(
        sku,
        mapCapabilities([
          {
            type: "devices.capabilities.range",
            instance,
            parameters: { dataType: "INTEGER", unit, range: { min: 1, max: 100, precision: 1 } },
          },
        ]),
        mockLog,
        withUnit,
      ).map(d => d.unit);

    it("gives the unit to the brightness of the model that carries it, and to nothing else", () => {
      expect(units("H7131", "brightness")).toEqual(["%"]);
      expect(units("H7131", "volume")).toEqual([undefined]);
    });

    it("a range of 1 to 100 alone is no percentage: another model keeps its brightness without a unit", () => {
      expect(units("H7124", "brightness")).toEqual([undefined]);
    });

    it("a unit Govee declares stays", () => {
      expect(units("H7131", "brightness", "unit.kelvin")).toEqual(["K"]);
    });
  });

  describe("brokenPlatformApi quirk (v2.10.0 — Boolean-Flag pattern wired live)", () => {
    // The catalog above marks H6141 as brokenPlatformApi:true with status:seed;
    // the quirk applies like every quirk (GV-25). Verify buildCloudStateDefs returns an empty/minimal list for that
    // SKU even when the device claims a full capability tree.
    it("returns empty cloud-cap states when brokenPlatformApi is active", () => {
      registry = new DeviceRegistry({ data: TEST_REGISTRY as never });
      const device: GoveeDevice = {
        sku: "H6141",
        deviceId: "AA:BB:CC:DD:EE:FF",
        name: "Broken Strip",
        type: "devices.types.light",
        // Claims a full capability set — but the quirk says don't trust it
        capabilities: [
          { type: "devices.capabilities.on_off", instance: "powerSwitch" },
          { type: "devices.capabilities.range", instance: "brightness" },
          { type: "devices.capabilities.color_setting", instance: "colorRgb" },
          { type: "devices.capabilities.dynamic_scene", instance: "lightScene" },
        ],
        scenes: [],
        diyScenes: [],
        snapshots: [],
        sceneLibrary: [],
        musicLibrary: [],
        diyLibrary: [],
        skuFeatures: null,
        state: { online: true },
        channels: { lan: false, mqtt: false, cloud: true },
        segmentCount: 0,
      };
      const defs = buildCloudStateDefs(device);
      // brokenPlatformApi gate also short-circuits SCENE_DROPDOWN_RULES
      // because hasDynamicSceneCapability falls back on the platform-cap
      // tree which the quirk says we shouldn't trust. State id is
      // `light_scene` (snake_case) — the dropdown synthesizer's contract.
      const lightSceneDropdown = defs.find(d => d.id === "light_scene");
      expect(
        lightSceneDropdown,
        "light_scene dropdown should not appear when brokenPlatformApi is set",
      ).toBeUndefined();
      const brightness = defs.find(d => d.id === "brightness");
      expect(brightness, "capability-derived brightness should not come through buildCloudStateDefs").toBeUndefined();
    });

    it("normal SKU without brokenPlatformApi: scene dropdown appears as expected", () => {
      registry = new DeviceRegistry({ data: TEST_REGISTRY as never });
      const device: GoveeDevice = {
        sku: "H61BE", // verified, no quirks
        deviceId: "AA:BB:CC:DD:EE:FF",
        name: "Normal Strip",
        type: "devices.types.light",
        capabilities: [{ type: "devices.capabilities.dynamic_scene", instance: "lightScene" }],
        scenes: [{ name: "Aurora", value: { paramId: 1 } }],
        diyScenes: [],
        snapshots: [],
        sceneLibrary: [],
        musicLibrary: [],
        diyLibrary: [],
        skuFeatures: null,
        state: { online: true },
        channels: { lan: false, mqtt: false, cloud: true },
        segmentCount: 10,
      };
      const defs = buildCloudStateDefs(device);
      const lightSceneDropdown = defs.find(d => d.id === "light_scene");
      expect(lightSceneDropdown, "light_scene dropdown should appear for normal SKU").toBeDefined();
    });
  });

  describe("segments from the catalog (quirk segmentCount, H60A6, issue #120)", () => {
    const markers = (
      type: string,
      quirks: Record<string, unknown>,
      capabilities: GoveeDevice["capabilities"],
    ): string[] => {
      registry = new DeviceRegistry({
        data: { devices: { H60A6: { name: "Ceiling Light Pro", type: "light", status: "seed", quirks } } } as never,
      });
      const device: GoveeDevice = {
        sku: "H60A6",
        deviceId: "AA:BB:CC:DD:EE:FF",
        name: "Ceiling",
        type,
        capabilities,
        scenes: [],
        diyScenes: [],
        snapshots: [],
        sceneLibrary: [],
        musicLibrary: [],
        diyLibrary: [],
        skuFeatures: null,
        state: { online: true },
        channels: { lan: false, mqtt: false, cloud: true },
      };
      return buildCloudStateDefs(device)
        .map(d => d.id)
        .filter(id => id.startsWith("_segment_"));
    };
    const LIGHT = "devices.types.light";

    it("a light whose API names no segments has them once the catalog counts them", () => {
      expect(markers(LIGHT, { segmentCount: 13 }, [])).toEqual(["_segment_segmented_color_rgb"]);
    });

    it("without a count, for another device type and beside declared segments the catalog adds nothing", () => {
      const declared = [{ type: "devices.capabilities.segment_color_setting", instance: "segmentedBrightness" }];
      expect(markers(LIGHT, { brokenLanFrames: true }, [])).toEqual([]);
      expect(markers("devices.types.heater", { segmentCount: 13 }, [])).toEqual([]);
      expect(markers(LIGHT, { segmentCount: 13 }, declared)).toEqual(["_segment_segmented_brightness"]);
    });
  });

  describe("the laser and aurora projector (quirk projector, H7073, issue #91)", () => {
    const channels = (type: string, quirks: Record<string, unknown>): string[] => {
      registry = new DeviceRegistry({
        data: { devices: { H7073: { name: "Projector", type: "light", status: "seed", quirks } } } as never,
      });
      const device = {
        sku: "H7073",
        deviceId: "AA:BB:CC:DD:EE:FF",
        name: "Projector",
        type,
        capabilities: [],
        scenes: [],
        diyScenes: [],
        snapshots: [],
        sceneLibrary: [],
        musicLibrary: [],
        diyLibrary: [],
        skuFeatures: null,
        state: { online: true },
        channels: { lan: false, mqtt: false, cloud: true },
      } as GoveeDevice;
      return buildCloudStateDefs(device).map(d => d.channel ?? "control");
    };

    it("a light with the quirk gets the 9 laser and 6 aurora datapoints, nothing else does", () => {
      const built = channels("devices.types.light", { projector: true });
      expect(built.filter(c => c === "laser")).toHaveLength(9);
      expect(built.filter(c => c === "aurora")).toHaveLength(6);
      expect(channels("devices.types.light", {}).filter(c => c === "laser" || c === "aurora")).toEqual([]);
      expect(channels("devices.types.heater", { projector: true }).filter(c => c === "laser")).toEqual([]);
    });
  });

  describe("cloud-only light control states (local-first, no longer local-only)", () => {
    // A light whose owner has not enabled the local API (lanIp === null) must
    // still get control.power/brightness/colorRgb/colorTemperature — built from
    // its real cloud capabilities and cloud-routed. LAN-capable lights keep
    // letting the LAN phase own those ids; sensors/appliances are unaffected.
    function lightCaps(): CloudCapability[] {
      return [
        { type: "devices.capabilities.on_off", instance: "powerSwitch" },
        { type: "devices.capabilities.range", instance: "brightness", parameters: { range: { min: 1, max: 100 } } },
        { type: "devices.capabilities.color_setting", instance: "colorRgb" },
        {
          type: "devices.capabilities.color_setting",
          instance: "colorTemperatureK",
          parameters: { range: { min: 2000, max: 9000 } },
        },
      ] as CloudCapability[];
    }
    function baseLight(overrides: Partial<GoveeDevice> = {}): GoveeDevice {
      return {
        sku: "H6058",
        deviceId: "AA:BB:CC:DD:EE:FF:28:31",
        name: "Dream2",
        type: "devices.types.light",
        capabilities: lightCaps(),
        scenes: [],
        diyScenes: [],
        snapshots: [],
        sceneLibrary: [],
        musicLibrary: [],
        diyLibrary: [],
        skuFeatures: null,
        state: { online: false },
        channels: { lan: false, mqtt: false, cloud: true },
        segmentCount: 15,
        ...overrides,
      };
    }

    it("cloud-only light (no lanIp): control states come through buildCloudStateDefs", () => {
      const defs = buildCloudStateDefs(baseLight());
      for (const id of ["power", "brightness", "color_rgb", "color_temperature"]) {
        const def = defs.find(d => d.id === id);
        expect(def, `cloud-only light must expose control.${id}`).toBeDefined();
        expect(def?.write, `control.${id} must be writable`).toBe(true);
        expect(def?.channel ?? "control", `control.${id} lives in the control channel`).toBe("control");
      }
      // Cloud-routed: carries the real cloud capability, not the "lan" marker.
      expect(defs.find(d => d.id === "power")?.capabilityType).toBe("devices.capabilities.on_off");
      // Range comes from the device's actual capability, not the LAN default.
      expect(defs.find(d => d.id === "brightness")?.min).toBe(1);
    });

    it("LAN-capable light (has lanIp): LAN phase owns control, cloud excludes them", () => {
      const defs = buildCloudStateDefs(baseLight({ lanIp: "192.168.1.50" }));
      for (const id of ["power", "brightness", "color_rgb", "color_temperature"]) {
        expect(
          defs.find(d => d.id === id),
          `LAN light: cloud must not duplicate control.${id}`,
        ).toBeUndefined();
      }
    });

    it("cloud appliance (on_off, no lanIp): control.power comes through too", () => {
      // Appliances never have a LAN phase, so the same LAN_STATE_IDS filter was
      // silently swallowing their on/off. With no lanIp there is nothing to
      // double-create — keep it so the heater/humidifier can be switched.
      const heater = baseLight({
        type: "devices.types.heater",
        capabilities: [{ type: "devices.capabilities.on_off", instance: "powerSwitch" }] as CloudCapability[],
      });
      const defs = buildCloudStateDefs(heater);
      const power = defs.find(d => d.id === "power");
      expect(power, "appliance on/off must be controllable").toBeDefined();
      expect(power?.write).toBe(true);
    });

    it("sensor without an on_off cap: still no control.power (nothing to map, not a filter side-effect)", () => {
      const sensor = baseLight({
        type: "devices.types.thermometer",
        capabilities: [
          { type: "devices.capabilities.property", instance: "sensorTemperature" },
          { type: "devices.capabilities.property", instance: "sensorHumidity" },
        ] as CloudCapability[],
      });
      const defs = buildCloudStateDefs(sensor);
      expect(
        defs.find(d => d.id === "power"),
        "sensor has no on_off → no power state",
      ).toBeUndefined();
    });
  });

  describe("buildLanStateDefs + buildCloudStateDefs dropdown contract (Blockly dual-write)", () => {
    function makeDevice(overrides: Partial<GoveeDevice> = {}): GoveeDevice {
      return {
        sku: "H61BE",
        deviceId: "AABBCCDDEEFF0011",
        name: "Test Light",
        type: "devices.types.light",
        lanIp: "192.168.1.100",
        // Caps include the three dynamic_scene instances so the dropdown
        // gating (capability-driven since v2.1.0) creates the states even
        // when the scenes/snapshots arrays start empty.
        capabilities: [
          { type: "devices.capabilities.on_off", instance: "powerSwitch", parameters: { dataType: "ENUM" } },
          { type: "devices.capabilities.dynamic_scene", instance: "lightScene", parameters: { dataType: "ENUM" } },
          { type: "devices.capabilities.dynamic_scene", instance: "diyScene", parameters: { dataType: "ENUM" } },
          { type: "devices.capabilities.dynamic_scene", instance: "snapshot", parameters: { dataType: "ENUM" } },
        ],
        scenes: [],
        diyScenes: [],
        snapshots: [],
        sceneLibrary: [],
        musicLibrary: [],
        diyLibrary: [],
        skuFeatures: null,
        state: { online: true },
        channels: { lan: true, mqtt: false, cloud: true },
        ...overrides,
      };
    }

    it("light_scene must be a text list with disambiguated labels", () => {
      const device = makeDevice({
        scenes: [
          { name: "Aurora", value: { id: 1 } },
          { name: "Movie", value: { id: 2 } },
          { name: "Movie", value: { id: 3 } }, // duplicate
        ],
      });
      const defs = buildAllStateDefsForTest(device);
      const sceneDef = defs.find(d => d.id === "light_scene");
      expect(sceneDef).toBeDefined();
      expect(sceneDef!.type).toBe("string");
      expect(sceneDef!.role).toBe("text");
      expect(sceneDef!.states).toEqual({
        0: "---",
        1: "Aurora",
        2: "Movie",
        3: "Movie (2)",
      });
    });

    it("diy_scene must be a text list", () => {
      const device = makeDevice({
        diyScenes: [{ name: "MyDIY", value: { id: 99 } }],
      });
      const defs = buildAllStateDefsForTest(device);
      const diyDef = defs.find(d => d.id === "diy_scene");
      expect(diyDef).toBeDefined();
      expect(diyDef!.type).toBe("string");
      expect(diyDef!.role).toBe("text");
      expect(diyDef!.states).toEqual({ 0: "---", 1: "MyDIY" });
    });

    it("snapshot_cloud must be a text list", () => {
      const device = makeDevice({
        snapshots: [{ name: "My Snap", value: { id: 7 } }],
      });
      const defs = buildAllStateDefsForTest(device);
      const snapDef = defs.find(d => d.id === "snapshot_cloud");
      expect(snapDef).toBeDefined();
      expect(snapDef!.type).toBe("string");
      expect(snapDef!.role).toBe("text");
    });

    it("snapshot_local must be a text list even with empty list", () => {
      const device = makeDevice();
      const defs = buildAllStateDefsForTest(device, undefined);
      const localDef = defs.find(d => d.id === "snapshot_local");
      expect(localDef).toBeDefined();
      expect(localDef!.type).toBe("string");
      expect(localDef!.role).toBe("text");
      expect(localDef!.states).toEqual({ 0: "---" });
    });

    it("light_scene/diy_scene/snapshot_cloud created from capability even with empty arrays", () => {
      // First-run case: device exposes the dynamic_scene capability but
      // /device/scenes hasn't been queried yet, so scenes/diyScenes/snapshots
      // are still empty. Pre-v2.1.0 the dropdowns weren't created and the
      // datapoints were missing for the user. Capability-driven gating
      // creates the states with just `0: "---"`, ready to be filled later.
      const device = makeDevice({
        scenes: [],
        diyScenes: [],
        snapshots: [],
      });
      const defs = buildAllStateDefsForTest(device);
      const sceneDef = defs.find(d => d.id === "light_scene");
      const diyDef = defs.find(d => d.id === "diy_scene");
      const snapDef = defs.find(d => d.id === "snapshot_cloud");
      expect(sceneDef, "light_scene must exist").toBeDefined();
      expect(diyDef, "diy_scene must exist").toBeDefined();
      expect(snapDef, "snapshot_cloud must exist").toBeDefined();
      expect(sceneDef!.states).toEqual({ 0: "---" });
      expect(diyDef!.states).toEqual({ 0: "---" });
      expect(snapDef!.states).toEqual({ 0: "---" });
    });

    it("dropdown states NOT created when device lacks dynamic_scene capability", () => {
      // Sensor / appliance with no dynamic_scene capability — must NOT get
      // a phantom scene dropdown.
      const device = makeDevice({
        capabilities: [
          { type: "devices.capabilities.on_off", instance: "powerSwitch", parameters: { dataType: "ENUM" } },
        ],
      });
      const defs = buildAllStateDefsForTest(device);
      expect(
        defs.find(d => d.id === "light_scene"),
        "light_scene must NOT exist",
      ).toBeUndefined();
      expect(
        defs.find(d => d.id === "diy_scene"),
        "diy_scene must NOT exist",
      ).toBeUndefined();
      expect(
        defs.find(d => d.id === "snapshot_cloud"),
        "snapshot_cloud must NOT exist",
      ).toBeUndefined();
    });

    it("refresh_cloud button is created for lights with any dynamic_scene capability", () => {
      const device = makeDevice();
      const defs = buildAllStateDefsForTest(device);
      const refreshDef = defs.find(d => d.id === "refresh_cloud");
      expect(refreshDef, "refresh_cloud must exist on a light with dynamic_scene caps").toBeDefined();
      expect(refreshDef!.type).toBe("boolean");
      expect(refreshDef!.role).toBe("button");
      expect(refreshDef!.channel).toBe("snapshots");
      expect(refreshDef!.write).toBe(true);
      expect(refreshDef!.def).toBe(false);
    });

    it("refresh_cloud is created when only lightScene cap is present (no snapshot/diy)", () => {
      const device = makeDevice({
        capabilities: [
          { type: "devices.capabilities.on_off", instance: "powerSwitch", parameters: { dataType: "ENUM" } },
          { type: "devices.capabilities.dynamic_scene", instance: "lightScene", parameters: { dataType: "ENUM" } },
        ],
      });
      const defs = buildAllStateDefsForTest(device);
      expect(
        defs.find(d => d.id === "refresh_cloud"),
        "refresh_cloud must exist for lightScene-only",
      ).toBeDefined();
    });

    it("refresh_cloud is NOT created when device has no dynamic_scene capability", () => {
      // Thermometer / heater / sensor — refresh button would be inert noise.
      const device = makeDevice({
        capabilities: [
          { type: "devices.capabilities.on_off", instance: "powerSwitch", parameters: { dataType: "ENUM" } },
        ],
      });
      const defs = buildAllStateDefsForTest(device);
      expect(defs.find(d => d.id === "refresh_cloud")).toBeUndefined();
    });
  });

  describe("buildCloudStateDefs for groups", () => {
    function createMember(overrides: Partial<GoveeDevice> = {}): GoveeDevice {
      return {
        sku: "H61BE",
        deviceId: "AABBCCDDEEFF0011",
        name: "Test Light",
        type: "devices.types.light",
        lanIp: "192.168.1.100",
        capabilities: [],
        scenes: [
          { name: "Sunset", value: { id: 1 } },
          { name: "Rainbow", value: { id: 2 } },
        ],
        diyScenes: [],
        snapshots: [],
        sceneLibrary: [],
        musicLibrary: [
          { name: "Energic", musicCode: 1 },
          { name: "Rhythm", musicCode: 2 },
        ],
        diyLibrary: [],
        skuFeatures: null,
        state: { online: true },
        channels: { lan: true, mqtt: false, cloud: false },
        ...overrides,
      };
    }

    function createGroup(overrides: Partial<GoveeDevice> = {}): GoveeDevice {
      return {
        sku: "BaseGroup",
        deviceId: "6781311",
        name: "living",
        type: "unknown",
        capabilities: [
          { type: "devices.capabilities.on_off", instance: "powerSwitch", parameters: { dataType: "ENUM" } },
        ],
        scenes: [],
        diyScenes: [],
        snapshots: [],
        sceneLibrary: [],
        musicLibrary: [],
        diyLibrary: [],
        skuFeatures: null,
        state: { online: true },
        channels: { lan: false, mqtt: false, cloud: true },
        ...overrides,
      };
    }

    it("explains what confirms a group command — every member, not a device report (GV-13, 3.3.0)", () => {
      const group = createGroup();
      const m1 = createMember({ sku: "H6172", lanIp: "192.168.1.1" });
      const m2 = createMember({ sku: "H61BC", lanIp: "192.168.1.2" });
      const defs = buildAllStateDefsForTest(group, undefined, [m1, m2]);
      const desc = (id: string): StateDefinition["desc"] => defs.find(d => d.id === id)?.desc;
      expect(desc("power")).toEqual(tDesc("descGroupPower"));
      expect(desc("brightness")).toEqual(tDesc("descGroupBrightness"));
      expect(desc("color_rgb"), "a colour says nothing about the confirmation").toEqual(tDesc("descColorRgb"));
      expect(desc("light_scene")).toEqual(tDesc("descGroupLightScene"));
      const device = getDefaultLanStates();
      expect(device.find(d => d.id === "power")?.desc, "the device keeps its own sentence").toEqual(tDesc("descPower"));
    });

    it("should return empty for group with no members", () => {
      const group = createGroup();
      const result = buildAllStateDefsForTest(group, undefined, []);
      expect(result).toHaveLength(0);
    });

    it("offers only the colour temperatures every member takes — the intersection of their own ranges (M5, 3.1.0)", () => {
      const ctCap = (min: number, max: number): GoveeDevice["capabilities"][number] =>
        ({
          type: "devices.capabilities.color_setting",
          instance: "colorTemperatureK",
          parameters: { dataType: "INTEGER", range: { min, max, precision: 1 } },
        }) as never;
      const group = createGroup();
      // H6076 declares 2200–6500 (issue #44); the second light has no declared range (LAN default 2000–9000).
      const m1 = createMember({ sku: "H6076", lanIp: "192.168.1.1", capabilities: [ctCap(2200, 6500)] });
      const m2 = createMember({ sku: "H61BC", lanIp: "192.168.1.2" });
      const ct = buildAllStateDefsForTest(group, undefined, [m1, m2]).find(d => d.id === "color_temperature");
      expect(ct).toMatchObject({ min: 2200, max: 6500, def: 2200 });
    });

    it("offers the brightness range every member takes — a member's declared 1–100 narrows the LAN 0–100 (D16)", () => {
      const brightnessCap = {
        type: "devices.capabilities.range",
        instance: "brightness",
        parameters: { dataType: "INTEGER", range: { min: 1, max: 100, precision: 1 } },
      } as never;
      const group = createGroup();
      const m1 = createMember({ sku: "H6172", lanIp: "192.168.1.1", capabilities: [brightnessCap] });
      const m2 = createMember({ sku: "H61BC", lanIp: "192.168.1.2" });
      const b = buildAllStateDefsForTest(group, undefined, [m1, m2]).find(d => d.id === "brightness");
      expect(b).toMatchObject({ min: 1, max: 100, def: 1 });
    });

    it("offers no colour temperature when the members' ranges do not overlap", () => {
      const ctCap = (min: number, max: number): GoveeDevice["capabilities"][number] =>
        ({
          type: "devices.capabilities.color_setting",
          instance: "colorTemperatureK",
          parameters: { dataType: "INTEGER", range: { min, max, precision: 1 } },
        }) as never;
      const group = createGroup();
      const m1 = createMember({ sku: "H6076", lanIp: "192.168.1.1", capabilities: [ctCap(2200, 3000)] });
      const m2 = createMember({ sku: "H61BC", lanIp: "192.168.1.2", capabilities: [ctCap(4000, 6500)] });
      const ids = buildAllStateDefsForTest(group, undefined, [m1, m2]).map(d => d.id);
      expect(ids).toContain("power");
      expect(ids).not.toContain("color_temperature");
    });

    it("should return control states from LAN member intersection", () => {
      const group = createGroup();
      const m1 = createMember({ sku: "H61BE", lanIp: "192.168.1.1" });
      const m2 = createMember({ sku: "H61BC", lanIp: "192.168.1.2" });
      const result = buildAllStateDefsForTest(group, undefined, [m1, m2]);
      const ids = result.map(d => d.id);
      expect(ids).toContain("power");
      expect(ids).toContain("brightness");
      expect(ids).toContain("color_rgb");
      expect(ids).toContain("color_temperature");
    });

    it("control states are the INTERSECTION of members, not the union", () => {
      const group = createGroup();
      const full = createMember({ sku: "H61BE", lanIp: "192.168.1.1" });
      // A cloud-only member that can only be switched: the group must not
      // offer brightness/colour — writing them would silently do nothing on
      // this member while the state shows a value.
      const powerOnly = createMember({
        sku: "H5100",
        deviceId: "CLOUDONLY01",
        lanIp: undefined,
        channels: { lan: false, mqtt: false, cloud: true },
        capabilities: [
          { type: "devices.capabilities.on_off", instance: "powerSwitch", parameters: { dataType: "ENUM" } },
        ],
      });
      const ids = buildAllStateDefsForTest(group, undefined, [full, powerOnly]).map(d => d.id);
      expect(ids).toContain("power");
      expect(ids).not.toContain("brightness");
      expect(ids).not.toContain("color_rgb");
      expect(ids).not.toContain("color_temperature");
    });

    it("should not include local snapshots or diag states for groups", () => {
      const group = createGroup();
      const m1 = createMember();
      const result = buildAllStateDefsForTest(group, undefined, [m1]);
      const ids = result.map(d => d.id);
      // No snapshots for groups — group-fan-out for snapshots wasn't built.
      expect(ids).not.toContain("snapshot_local");
      expect(ids).not.toContain("snapshot_save");
      expect(ids).not.toContain("snapshot_delete");
      expect(ids).not.toContain("snapshot");
      // No diag states for groups: the export button never had a group
      // handler (BaseGroup writes route into the fan-out, which drops it
      // silently) and createInfoStates deletes a leftover diag channel on
      // every refresh — a dead button in a create/delete loop (Pattern 33).
      expect(ids).not.toContain("export");
      expect(ids).not.toContain("result");
      expect(ids).not.toContain("tier");
    });

    it("should compute scene intersection across members", () => {
      const m1 = createMember({
        scenes: [
          { name: "Sunset", value: { id: 1 } },
          { name: "Rainbow", value: { id: 2 } },
          { name: "Ocean", value: { id: 3 } },
        ],
      });
      const m2 = createMember({
        scenes: [
          { name: "Rainbow", value: { id: 5 } },
          { name: "Ocean", value: { id: 6 } },
        ],
      });
      const group = createGroup();
      const result = buildAllStateDefsForTest(group, undefined, [m1, m2]);
      const sceneDef = result.find(d => d.id === "light_scene");
      expect(sceneDef).toBeDefined();
      // "---" + 2 common scenes (Rainbow, Ocean)
      expect(Object.keys(sceneDef!.states!)).toHaveLength(3);
      expect(Object.values(sceneDef!.states!)).toContain("Rainbow");
      expect(Object.values(sceneDef!.states!)).toContain("Ocean");
      expect(Object.values(sceneDef!.states!)).not.toContain("Sunset");
      // Dropdown writability: a text list so users can write
      // either the index ("1"/1) or the scene name from Blockly.
      expect(sceneDef!.type).toBe("string");
      expect(sceneDef!.role).toBe("text");
    });

    it("should compute the music intersection of the modes the members DECLARE (M5)", () => {
      // #41 (H61E5) and #25 (H66A1): the same modes, written differently and numbered differently.
      const music = (options: Array<{ name: string; value: number }>): GoveeDevice["capabilities"][number] => ({
        type: "devices.capabilities.music_setting",
        instance: "musicMode",
        parameters: { dataType: "STRUCT", fields: [{ fieldName: "musicMode", dataType: "ENUM", options }] },
      });
      const m1 = createMember({
        capabilities: [
          music([
            { name: "Energic", value: 1 },
            { name: "PianoKeys", value: 7 },
            { name: "DayAndNight", value: 9 },
          ]),
        ],
        // The app library must not decide any more.
        musicLibrary: [{ name: "Spectrum", musicCode: 4 }],
      });
      const m2 = createMember({
        capabilities: [
          music([
            { name: "Piano Keys", value: 6 },
            { name: "Day and Night", value: 8 },
            { name: "Spectrum", value: 2 },
          ]),
        ],
      });
      const group = createGroup();
      const result = buildAllStateDefsForTest(group, undefined, [m1, m2]);
      const musicDef = result.find(d => d.id === "music_mode");
      expect(Object.values(musicDef!.states!)).toEqual(["---", "PianoKeys", "DayAndNight"]);
    });

    it("should skip scenes when a member has no scenes", () => {
      const m1 = createMember({ scenes: [{ name: "Sunset", value: { id: 1 } }] });
      const m2 = createMember({ scenes: [] });
      const group = createGroup();
      const result = buildAllStateDefsForTest(group, undefined, [m1, m2]);
      expect(result.find(d => d.id === "light_scene")).toBeUndefined();
    });

    it("should filter control states by Cloud caps when no LAN", () => {
      const m1 = createMember({
        lanIp: undefined,
        capabilities: [
          { type: "devices.capabilities.on_off", instance: "powerSwitch", parameters: { dataType: "ENUM" } },
          { type: "devices.capabilities.range", instance: "brightness", parameters: { dataType: "INTEGER" } },
        ],
        channels: { lan: false, mqtt: false, cloud: true },
      });
      const group = createGroup();
      const result = buildAllStateDefsForTest(group, undefined, [m1]);
      const ids = result.map(d => d.id);
      expect(ids).toContain("power");
      expect(ids).toContain("brightness");
      expect(ids).not.toContain("color_rgb");
      expect(ids).not.toContain("color_temperature");
    });

    it("should keep color_rgb/color_temperature in the group intersection for a cloud-only member WITH a colour cap (B2 snake_case regression)", () => {
      // C.1: memberHasControlState is keyed on the snake_case state-id (ld.id),
      // not the camelCase cloud instance. A cloud-only member that legitimately
      // exposes colorRgb/colorTemperatureK caps must keep control.color_rgb /
      // control.color_temperature in the fan-out intersection.
      const m1 = createMember({
        lanIp: undefined,
        capabilities: [
          { type: "devices.capabilities.on_off", instance: "powerSwitch", parameters: { dataType: "ENUM" } },
          { type: "devices.capabilities.range", instance: "brightness", parameters: { dataType: "INTEGER" } },
          { type: "devices.capabilities.color_setting", instance: "colorRgb", parameters: { dataType: "INTEGER" } },
          {
            type: "devices.capabilities.color_setting",
            instance: "colorTemperatureK",
            parameters: { dataType: "INTEGER" },
          },
        ],
        channels: { lan: false, mqtt: false, cloud: true },
      });
      const group = createGroup();
      const result = buildAllStateDefsForTest(group, undefined, [m1]);
      const ids = result.map(d => d.id);
      expect(ids).toContain("power");
      expect(ids).toContain("brightness");
      expect(ids).toContain("color_rgb");
      expect(ids).toContain("color_temperature");
    });

    it("should skip unreachable members (no LAN, no Cloud)", () => {
      const m1 = createMember({ lanIp: undefined, channels: { lan: false, mqtt: false, cloud: false } });
      const group = createGroup();
      const result = buildAllStateDefsForTest(group, undefined, [m1]);
      expect(result).toHaveLength(0);
    });
  });

  describe("Drift: API schema violations", () => {
    describe("mapCapabilities non-array / malformed input", () => {
      it("should return empty for non-array input", () => {
        const result = mapCapabilities(undefined as unknown as CloudCapability[]);
        expect(result).toEqual([]);
      });

      it("should return empty for null input", () => {
        const result = mapCapabilities(null as unknown as CloudCapability[]);
        expect(result).toEqual([]);
      });

      it("should return empty for object-instead-of-array", () => {
        const result = mapCapabilities({} as unknown as CloudCapability[]);
        expect(result).toEqual([]);
      });

      it("should skip capability with non-string type", () => {
        const caps = [{ type: null, instance: "foo", parameters: {} }] as unknown as CloudCapability[];
        expect(() => mapCapabilities(caps)).not.toThrow();
        expect(mapCapabilities(caps)).toEqual([]);
      });

      it("should skip capability with non-string instance", () => {
        const caps = [
          { type: "devices.capabilities.on_off", instance: 42, parameters: {} },
        ] as unknown as CloudCapability[];
        expect(() => mapCapabilities(caps)).not.toThrow();
        expect(mapCapabilities(caps)).toEqual([]);
      });

      it("should skip null/undefined capability entries", () => {
        const caps = [null, undefined] as unknown as CloudCapability[];
        expect(() => mapCapabilities(caps)).not.toThrow();
        expect(mapCapabilities(caps)).toEqual([]);
      });
    });

    describe("missing parameters field (Cloud API drift)", () => {
      it("mapRange should not throw when parameters is missing", () => {
        const caps = [{ type: "devices.capabilities.range", instance: "brightness" }] as unknown as CloudCapability[];
        expect(() => mapCapabilities(caps)).not.toThrow();
        const result = mapCapabilities(caps);
        expect(result).toHaveLength(1);
        // No reported range, no invented one (audit C-O1).
        expect(result[0].min).toBeUndefined();
        expect(result[0].max).toBeUndefined();
      });

      it("mapColorSetting colorTem should not throw when parameters is missing", () => {
        const caps = [
          { type: "devices.capabilities.color_setting", instance: "colorTemperatureK" },
        ] as unknown as CloudCapability[];
        expect(() => mapCapabilities(caps)).not.toThrow();
        const result = mapCapabilities(caps);
        expect(result).toHaveLength(1);
        // No reported range, no invented one (audit C-O1).
        expect(result[0].min).toBeUndefined();
        expect(result[0].max).toBeUndefined();
      });

      it("mapMode should return empty when parameters is missing", () => {
        const caps = [{ type: "devices.capabilities.mode", instance: "presetScene" }] as unknown as CloudCapability[];
        expect(() => mapCapabilities(caps)).not.toThrow();
        expect(mapCapabilities(caps)).toEqual([]);
      });

      it("mapMode should return empty when options is not an array", () => {
        const caps = [
          {
            type: "devices.capabilities.mode",
            instance: "presetScene",
            parameters: { dataType: "ENUM", options: "not-an-array" },
          },
        ] as unknown as CloudCapability[];
        expect(() => mapCapabilities(caps)).not.toThrow();
        expect(mapCapabilities(caps)).toEqual([]);
      });

      it("mapProperty should not throw when parameters is missing", () => {
        const caps = [
          { type: "devices.capabilities.property", instance: "sensorHumidity" },
        ] as unknown as CloudCapability[];
        expect(() => mapCapabilities(caps)).not.toThrow();
        const result = mapCapabilities(caps);
        expect(result).toHaveLength(1);
        expect(result[0].unit).toBe("%");
      });

      it("mapMusicSetting should return empty when parameters is missing", () => {
        const caps = [
          { type: "devices.capabilities.music_setting", instance: "musicMode" },
        ] as unknown as CloudCapability[];
        expect(() => mapCapabilities(caps)).not.toThrow();
        expect(mapCapabilities(caps)).toEqual([]);
      });

      it("mapMusicSetting should return empty when fields is non-array", () => {
        const caps = [
          {
            type: "devices.capabilities.music_setting",
            instance: "musicMode",
            parameters: { dataType: "STRUCT", fields: "oops" },
          },
        ] as unknown as CloudCapability[];
        expect(() => mapCapabilities(caps)).not.toThrow();
        expect(mapCapabilities(caps)).toEqual([]);
      });

      it("mapMusicSetting should skip fields with non-string fieldName", () => {
        const caps = [
          {
            type: "devices.capabilities.music_setting",
            instance: "musicMode",
            parameters: {
              dataType: "STRUCT",
              fields: [
                { fieldName: null, options: [{ name: "x", value: 1 }] },
                { fieldName: 123, range: { min: 0, max: 100, precision: 1 } },
              ],
            },
          },
        ] as unknown as CloudCapability[];
        expect(() => mapCapabilities(caps)).not.toThrow();
        expect(mapCapabilities(caps)).toEqual([]);
      });

      it("mapMode should skip options with non-string name", () => {
        const caps = [
          {
            type: "devices.capabilities.mode",
            instance: "presetScene",
            parameters: {
              dataType: "ENUM",
              options: [
                { name: "Valid", value: 1 },
                { name: 999, value: 2 },
                { name: null, value: 3 },
              ],
            },
          },
        ] as unknown as CloudCapability[];
        expect(() => mapCapabilities(caps)).not.toThrow();
        const result = mapCapabilities(caps);
        expect(result).toHaveLength(1);
        expect(Object.values(result[0].states!)).toContain("Valid");
        expect(Object.values(result[0].states!)).not.toContain("999");
      });
    });

    describe("mapCloudStateValue coercion and drift", () => {
      it("should coerce on_off raw='1' (string) to true", () => {
        const cap: CloudStateCapability = {
          type: "devices.capabilities.on_off",
          instance: "powerSwitch",
          state: { value: "1" },
        };
        const result = mapCloudStateValue(cap);
        expect(result!.value).toBe(true);
      });

      it("should coerce on_off raw='true' to true", () => {
        const cap: CloudStateCapability = {
          type: "devices.capabilities.on_off",
          instance: "powerSwitch",
          state: { value: "true" },
        };
        const result = mapCloudStateValue(cap);
        expect(result!.value).toBe(true);
      });

      it("should coerce on_off raw='0' to false", () => {
        const cap: CloudStateCapability = {
          type: "devices.capabilities.on_off",
          instance: "powerSwitch",
          state: { value: "0" },
        };
        const result = mapCloudStateValue(cap);
        expect(result!.value).toBe(false);
      });

      it("should coerce toggle raw='1' to true", () => {
        const cap: CloudStateCapability = {
          type: "devices.capabilities.toggle",
          instance: "gradientToggle",
          state: { value: "1" },
        };
        const result = mapCloudStateValue(cap);
        expect(result!.value).toBe(true);
      });

      it("should coerce range numeric-string to number", () => {
        const cap: CloudStateCapability = {
          type: "devices.capabilities.range",
          instance: "brightness",
          state: { value: "75" },
        };
        const result = mapCloudStateValue(cap);
        expect(result!.value).toBe(75);
      });

      it("should return null for range non-numeric string", () => {
        const cap: CloudStateCapability = {
          type: "devices.capabilities.range",
          instance: "brightness",
          state: { value: "abc" },
        };
        const result = mapCloudStateValue(cap);
        expect(result).toBeNull();
      });

      it("should coerce colorTemperature numeric-string to number", () => {
        const cap: CloudStateCapability = {
          type: "devices.capabilities.color_setting",
          instance: "colorTemperatureK",
          state: { value: "5000" },
        };
        const result = mapCloudStateValue(cap);
        expect(result!.value).toBe(5000);
      });

      it("should coerce property numeric-string to number", () => {
        const cap: CloudStateCapability = {
          type: "devices.capabilities.property",
          instance: "sensorTemperature",
          state: { value: "22.5" },
        };
        const result = mapCloudStateValue(cap);
        expect(result!.value).toBe(22.5);
      });

      it("should return null for property garbage string", () => {
        const cap: CloudStateCapability = {
          type: "devices.capabilities.property",
          instance: "sensorTemperature",
          state: { value: "garbage" },
        };
        const result = mapCloudStateValue(cap);
        expect(result).toBeNull();
      });

      it("should return null when cap.type is non-string", () => {
        const cap = {
          type: null,
          instance: "powerSwitch",
          state: { value: 1 },
        } as unknown as CloudStateCapability;
        expect(() => mapCloudStateValue(cap)).not.toThrow();
        expect(mapCloudStateValue(cap)).toBeNull();
      });

      it("should return null when cap.instance is non-string", () => {
        const cap = {
          type: "devices.capabilities.on_off",
          instance: 42,
          state: { value: 1 },
        } as unknown as CloudStateCapability;
        expect(() => mapCloudStateValue(cap)).not.toThrow();
        expect(mapCloudStateValue(cap)).toBeNull();
      });

      it("should not throw on undefined cap", () => {
        expect(() => mapCloudStateValue(undefined as unknown as CloudStateCapability)).not.toThrow();
        expect(mapCloudStateValue(undefined as unknown as CloudStateCapability)).toBeNull();
      });

      it("should coerce music_setting mode when musicMode is string", () => {
        const cap: CloudStateCapability = {
          type: "devices.capabilities.music_setting",
          instance: "musicMode",
          state: { value: { musicMode: "7" } },
        };
        const result = mapCloudStateValue(cap);
        expect(result!.stateId).toBe("music_mode");
        expect(result!.value).toBe(7);
      });

      it("a garbage or empty musicMode is no statement — nothing is written", () => {
        for (const musicMode of ["abc", ""]) {
          const cap: CloudStateCapability = {
            type: "devices.capabilities.music_setting",
            instance: "musicMode",
            state: { value: { musicMode } },
          };
          expect(mapCloudStateValue(cap), JSON.stringify(musicMode)).toBeNull();
        }
      });

      it("should coerce colorRgb numeric-string to hex", () => {
        const cap: CloudStateCapability = {
          type: "devices.capabilities.color_setting",
          instance: "colorRgb",
          state: { value: String(0xff8000) },
        };
        const result = mapCloudStateValue(cap);
        expect(result!.value).toBe("#ff8000");
      });
    });
  });

  describe("planCloudCapabilityWrites", () => {
    const lanStateIds = new Set(["power", "brightness", "color_rgb", "color_temperature"]);

    it("returns the resolved (stateId, value) pairs for every decoded capability", () => {
      const caps: CloudStateCapability[] = [
        { type: "devices.capabilities.on_off", instance: "powerSwitch", state: { value: 1 } },
        { type: "devices.capabilities.range", instance: "brightness", state: { value: 50 } },
      ];
      const result = planCloudCapabilityWrites(caps, false, lanStateIds);
      expect(result).toHaveLength(2);
      expect(result[0]).toEqual({ stateId: "power", value: true });
      expect(result[1]).toEqual({ stateId: "brightness", value: 50, channel: "control" });
    });

    it("skips LAN-shadowed states when the device has a LAN IP", () => {
      const caps: CloudStateCapability[] = [
        { type: "devices.capabilities.on_off", instance: "powerSwitch", state: { value: 1 } },
        { type: "devices.capabilities.property", instance: "battery", state: { value: 75 } },
      ];
      const result = planCloudCapabilityWrites(caps, true, lanStateIds);
      expect(result).toHaveLength(1);
      expect(result[0]).toEqual({ stateId: "battery", value: 75, channel: "sensor" });
    });

    it("includes every state when the device has no LAN IP (sensors / appliances)", () => {
      const caps: CloudStateCapability[] = [
        { type: "devices.capabilities.on_off", instance: "powerSwitch", state: { value: 1 } },
        { type: "devices.capabilities.range", instance: "brightness", state: { value: 50 } },
        { type: "devices.capabilities.property", instance: "battery", state: { value: 75 } },
      ];
      const result = planCloudCapabilityWrites(caps, false, lanStateIds);
      expect(result).toHaveLength(3);
    });

    it("silently drops capabilities that mapCloudStateValue rejects", () => {
      const caps: CloudStateCapability[] = [
        { type: "devices.capabilities.unknown_type", instance: "foo", state: { value: 1 } },
        { type: "devices.capabilities.on_off", instance: "powerSwitch", state: { value: 1 } },
      ];
      const result = planCloudCapabilityWrites(caps, false, lanStateIds);
      expect(result).toHaveLength(1);
      expect(result[0].stateId).toBe("power");
    });

    it("a setpoint and a reading sharing an id keep their own channels (audit C12)", () => {
      // An appliance declaring range/humidity (target) and property/sensorHumidity
      // (reading) — both map to the id `humidity`.
      const caps: CloudStateCapability[] = [
        { type: "devices.capabilities.range", instance: "humidity", state: { value: 55 } },
        { type: "devices.capabilities.property", instance: "sensorHumidity", state: { value: 48 } },
      ];
      expect(planCloudCapabilityWrites(caps, false, lanStateIds)).toEqual([
        { stateId: "humidity", value: 55, channel: "control" },
        { stateId: "humidity", value: 48, channel: "sensor" },
      ]);
    });

    it("handles non-array input defensively", () => {
      const result = planCloudCapabilityWrites(null as never, false, lanStateIds);
      expect(result).toEqual([]);
    });

    it("returns empty array for empty input", () => {
      expect(planCloudCapabilityWrites([], false, lanStateIds)).toEqual([]);
    });
  });

  describe("Architektur-Invarianten — LAN_STATE_IDS", () => {
    // These two tests guard the three-link chain that makes the v2.7.0
    // wipe-bug structurally impossible. Each test fails when a future
    // refactor breaks the corresponding link.

    it("Invariant 1: LAN_STATE_IDS covers all getDefaultLanStates entries", () => {
      // If someone adds a fifth field to getDefaultLanStates but doesn't extend
      // LAN_STATE_IDS: the new field runs into the cloud-owned cleanup → gets
      // deleted on the next restart.
      for (const def of getDefaultLanStates()) {
        expect(LAN_STATE_IDS.has(def.id), `LAN_STATE_IDS missing entry for ${def.id}`).toBe(true);
      }
      expect(
        LAN_STATE_IDS.size,
        "LAN_STATE_IDS has entries not backed by getDefaultLanStates — drift in the other direction",
      ).toBe(getDefaultLanStates().length);
    });

    it("Invariant 2: buildCloudStateDefs has no overlap with LAN_STATE_IDS", () => {
      // If someone forgets the LAN_STATE_IDS dedup filter in buildCloudStateDefs:
      // power/brightness/etc. are created twice — once from the LAN phase, once
      // from the cloud cap. Cleanup wipes one, the other stays; the state value
      // jumps between sources.
      const device: GoveeDevice = {
        sku: "H6172",
        deviceId: "AA:BB:CC:DD:EE:FF",
        name: "Test Light",
        type: "devices.types.light",
        lanIp: "192.168.1.10",
        scenes: [],
        diyScenes: [],
        snapshots: [],
        sceneLibrary: [],
        musicLibrary: [],
        diyLibrary: [],
        skuFeatures: null,
        state: { online: true },
        channels: { lan: true, mqtt: false, cloud: true },
        capabilities: [
          { type: "devices.capabilities.on_off", instance: "powerSwitch", parameters: { dataType: "ENUM" } },
          {
            type: "devices.capabilities.range",
            instance: "brightness",
            parameters: { dataType: "INTEGER", range: { min: 0, max: 100, precision: 1 } },
          },
          { type: "devices.capabilities.color_setting", instance: "colorRgb", parameters: { dataType: "INTEGER" } },
          {
            type: "devices.capabilities.color_setting",
            instance: "colorTemperatureK",
            parameters: { dataType: "INTEGER", range: { min: 2000, max: 9000, precision: 1 } },
          },
          {
            type: "devices.capabilities.toggle",
            instance: "gradientToggle",
            parameters: { dataType: "ENUM" },
          },
        ],
      } as never;
      const cloudDefs = buildCloudStateDefs(device);
      for (const def of cloudDefs) {
        expect(LAN_STATE_IDS.has(def.id), `buildCloudStateDefs emitted LAN-owned id ${def.id}`).toBe(false);
      }
      // Sanity: cap-derived non-LAN states (gradient_toggle) DO make it through
      expect(cloudDefs.some(d => d.id === "gradient_toggle")).toBe(true);
      // B2 coupling: the LAN device must NOT get a cloud colour duplicate — the
      // colour caps have to be shadowed away entirely (not just "not a
      // LAN_STATE_IDS member", which a drifted id would falsely satisfy).
      expect(cloudDefs.some(d => d.id === "color_rgb" || d.id === "color_temperature")).toBe(false);
    });

    it("Invariant 3: mapColorSetting ids for cloud colour caps are all LAN-owned (B2 shadowing)", () => {
      // The colour states are LAN-default. mapColorSetting must emit the SAME
      // ids LAN_STATE_IDS carries (color_rgb / color_temperature) — else a LAN
      // device gets BOTH the LAN colour state and an un-shadowed cloud duplicate.
      const colorCaps: CloudCapability[] = [
        { type: "devices.capabilities.color_setting", instance: "colorRgb", parameters: { dataType: "INTEGER" } },
        {
          type: "devices.capabilities.color_setting",
          instance: "colorTemperatureK",
          parameters: { dataType: "INTEGER", range: { min: 2000, max: 9000, precision: 1 } },
        },
      ];
      const ids = mapCapabilities(colorCaps).map(d => d.id);
      expect(ids).toEqual(["color_rgb", "color_temperature"]);
      for (const cid of ids) {
        expect(LAN_STATE_IDS.has(cid), `mapColorSetting id ${cid} not shadowed by LAN_STATE_IDS`).toBe(true);
      }
    });
  });

  describe("common.states plain-string invariant (React #31, v2.8.4)", () => {
    // Admin renders states-values as React children — a translation object
    // triggers React Error #31 → fatal "Error in GUI". These tests guard
    // that every state-def emitted has plain-string VALUES, irrespective of
    // language.

    it("info.tier VALUES are plain-string in default (en) language", () => {
      const device: GoveeDevice = {
        sku: "H6172",
        deviceId: "AA:BB:CC:DD:EE:FF",
        name: "Test",
        type: "devices.types.light",
        scenes: [],
        diyScenes: [],
        snapshots: [],
        sceneLibrary: [],
        musicLibrary: [],
        diyLibrary: [],
        skuFeatures: null,
        state: { online: true },
        channels: { lan: false, mqtt: false, cloud: true },
        capabilities: [],
      };
      const cloudDefs = buildCloudStateDefs(device);
      const tier = cloudDefs.find(d => d.id === "tier");
      expect(tier, "tier state-def must exist for non-group devices").toBeDefined();
      expect(tier!.channel, "the tier lives in the info channel (3.3.0)").toBe("info");
      expect(tier!.states, "tier state-def must have common.states").toBeDefined();
      for (const [k, v] of Object.entries(tier!.states!)) {
        expect(typeof v, `tier states[${k}] must be plain-string, got ${typeof v}`).toBe("string");
      }
    });

    it("all common.states VALUES across cloud-defs are plain-string", () => {
      const device: GoveeDevice = {
        sku: "H6172",
        deviceId: "AA:BB:CC:DD:EE:FF",
        name: "Test",
        type: "devices.types.light",
        lanIp: "192.168.1.10",
        scenes: [
          { name: "Sunset", value: { id: 1 } },
          { name: "Rainbow", value: { id: 2 } },
        ],
        diyScenes: [],
        snapshots: [],
        sceneLibrary: [],
        musicLibrary: [],
        diyLibrary: [],
        skuFeatures: null,
        state: { online: true },
        channels: { lan: true, mqtt: false, cloud: true },
        capabilities: [],
      };
      const defs = buildCloudStateDefs(device);
      for (const def of defs) {
        if (!def.states) {
          continue;
        }
        for (const [k, v] of Object.entries(def.states)) {
          expect(typeof v, `${def.id} states[${k}] must be plain-string, got ${typeof v}`).toBe("string");
        }
      }
    });
  });
});

describe("Invariant (M12-B): every value-side stateId has an owning state object", () => {
  // Directed invariant against the B12 failure class: for every capability
  // the VALUE mapper (mapCloudStateValue) handles, its stateId must be
  // creatable — either by the def side (buildCloudStateDefs of a device
  // carrying that capability) or by the synthetic table (App-API/MQTT pipe).
  // The reverse direction is deliberately NOT tested: many defs (buttons,
  // _segment_ stubs, action-only dropdowns) legitimately have no value
  // mapper. The two switches are NOT a parallel derivation — see M12-B
  // decision record (advisor review 2026-07-11).
  it("value-side ids ⊆ def-side ids ∪ synthetic ids", () => {
    const capDefs: CloudCapability[] = [
      { type: "devices.capabilities.on_off", instance: "powerSwitch", parameters: { dataType: "ENUM" } },
      { type: "devices.capabilities.toggle", instance: "gradientToggle", parameters: { dataType: "ENUM" } },
      { type: "devices.capabilities.toggle", instance: "oscillationToggle", parameters: { dataType: "ENUM" } },
      {
        type: "devices.capabilities.range",
        instance: "brightness",
        parameters: { dataType: "INTEGER", range: { min: 0, max: 100, precision: 1 } },
      },
      {
        type: "devices.capabilities.color_setting",
        instance: "colorRgb",
        parameters: { dataType: "INTEGER", range: { min: 0, max: 16777215, precision: 1 } },
      },
      {
        type: "devices.capabilities.color_setting",
        instance: "colorTemperatureK",
        parameters: { dataType: "INTEGER", range: { min: 2000, max: 9000, precision: 1 } },
      },
      {
        type: "devices.capabilities.work_mode",
        instance: "workMode",
        parameters: {
          dataType: "STRUCT",
          fields: [
            { fieldName: "workMode", dataType: "ENUM", options: [{ name: "Auto", value: 1 }] },
            { fieldName: "modeValue", dataType: "ENUM", options: [] },
          ],
        },
      },
      {
        type: "devices.capabilities.music_setting",
        instance: "musicMode",
        parameters: {
          dataType: "STRUCT",
          fields: [
            { fieldName: "musicMode", dataType: "ENUM", options: [{ name: "Rhythm", value: 3 }] },
            { fieldName: "sensitivity", dataType: "INTEGER", range: { min: 0, max: 100, precision: 1 } },
            { fieldName: "autoColor", dataType: "ENUM", options: [] },
          ],
        },
      },
      {
        type: "devices.capabilities.dynamic_scene",
        instance: "lightScene",
        parameters: { dataType: "ENUM", options: [] },
      },
      {
        type: "devices.capabilities.dynamic_scene",
        instance: "diyScene",
        parameters: { dataType: "ENUM", options: [] },
      },
      {
        type: "devices.capabilities.dynamic_scene",
        instance: "snapshot",
        parameters: { dataType: "ENUM", options: [] },
      },
      { type: "devices.capabilities.property", instance: "sensorTemperature", parameters: { dataType: "INTEGER" } },
      { type: "devices.capabilities.property", instance: "sensorHumidity", parameters: { dataType: "INTEGER" } },
      { type: "devices.capabilities.event", instance: "lackWaterEvent", parameters: { dataType: "ENUM" } },
      // Govee's real instance names (developer.govee.com/reference/subscribe-device-event).
      { type: "devices.capabilities.event", instance: "bodyAppearedEvent", parameters: { dataType: "ENUM" } },
      { type: "devices.capabilities.event", instance: "dirtDetectedEvent", parameters: { dataType: "ENUM" } },
      {
        type: "devices.capabilities.temperature_setting",
        instance: "targetTemperature",
        parameters: { dataType: "STRUCT", fields: [], unit: "unit.celsius" },
      },
      { type: "devices.capabilities.online", instance: "online", parameters: { dataType: "ENUM" } },
    ] as CloudCapability[];

    const device = createTestDevice({
      lanIp: undefined,
      capabilities: capDefs,
      scenes: [{ name: "Aurora", value: { id: 1 } }],
      diyScenes: [{ name: "MyDIY", value: { id: 2, paramId: "p" } }],
      snapshots: [{ name: "Snap", value: 7 }],
    });
    const defIds = new Set(buildCloudStateDefs(device).map(d => d.id));
    const syntheticIds = new Set(Object.keys(SYNTHETIC_STATE_META));

    const valueCaps: CloudStateCapability[] = capDefs.map(c => ({
      type: c.type,
      instance: c.instance,
      state: { value: 1 },
    }));

    for (const cap of valueCaps) {
      const mapped = mapCloudStateValue(cap);
      if (!mapped) {
        continue; // action-only / handled elsewhere — legitimate
      }
      const owned = defIds.has(mapped.stateId) || syntheticIds.has(mapped.stateId.toLowerCase());
      expect(owned, `${cap.type}/${cap.instance} → "${mapped.stateId}" has NO owning state def (B12 class)`).toBe(true);
    }
  });
});

describe("canonicalSyntheticId — one id per reading, whichever path delivers it", () => {
  it("drops Govee's redundant sensor prefix under the sensor channel", () => {
    expect(canonicalSyntheticId("sensorTemperature")).toBe("temperature");
    expect(canonicalSyntheticId("sensorHumidity")).toBe("humidity");
    expect(canonicalSyntheticId("battery")).toBe("battery");
  });

  it("names the CO2 reading co2 whatever Govee calls it", () => {
    expect(canonicalSyntheticId("carbonDioxide")).toBe("co2");
    expect(canonicalSyntheticId("co2")).toBe("co2");
    // Govee's documented instance and its short form (audit C14/N20).
    expect(canonicalSyntheticId("carbonDioxideConcentration")).toBe("co2");
    expect(canonicalSyntheticId("co2Concentration")).toBe("co2");
  });

  it("keeps events in snake_case", () => {
    expect(canonicalSyntheticId("lackWaterEvent")).toBe("lack_water_event");
    expect(canonicalSyntheticId("bodyAppearedEvent")).toBe("body_appeared_event");
  });

  it("the real event ids carry their role and name on BOTH paths (audit N16/N17)", () => {
    // bodyAppearedEvent / dirtDetectedEvent were missing from the shared tables:
    // the capability path fell back to indicator.alarm and a vendor-text name,
    // and the synthetic path had no object meta and no cleanup protection.
    for (const [instance, role, nameKey] of [
      ["bodyAppearedEvent", "sensor.motion", "bodyDetected"],
      ["dirtDetectedEvent", "indicator.maintenance", "dirtDetected"],
      ["lackWaterEvent", "indicator.maintenance", "lackOfWater"],
      ["iceFullEvent", "indicator.maintenance", "iceBucketFull"],
      // H7152 dehumidifier, recorded capability list of lasswellt/govee-homeassistant issue 114
      ["waterFullEvent", "indicator.alarm", "waterTankFull"],
    ] as const) {
      const [def] = mapCapabilities([
        { type: "devices.capabilities.event", instance, parameters: { dataType: "ENUM" } },
      ]);
      const meta = SYNTHETIC_STATE_META[def.id];
      expect(meta, `${instance} → ${def.id} has synthetic meta`).toBeDefined();
      expect(def.role).toBe(role);
      expect(meta.role).toBe(role);
      expect(def.name).toEqual({ en: nameKey, de: `${nameKey}_de` });
      expect(meta.nameKey).toBe(nameKey);
    }
  });

  it("Cloud state-def and Cloud value write agree on the id, so the value lands on the declared object", () => {
    // The state-def path (mapCapabilities) and the value path (mapCloudStateValue)
    // are two functions; until 2.28.0 both used the raw sanitized instance. If one
    // of them drifts, the reading is written next to an undeclared object.
    const def = mapCapabilities([
      { type: "devices.capabilities.property", instance: "sensorHumidity", parameters: { dataType: "INTEGER" } },
    ])[0];
    const write = mapCloudStateValue({
      type: "devices.capabilities.property",
      instance: "sensorHumidity",
      state: { value: 41 },
    });
    expect(def.id).toBe("humidity");
    expect(write?.stateId).toBe(def.id);
    // and the synthetic table (App-API / Cloud-events path) knows exactly that id
    expect(SYNTHETIC_STATE_META[def.id]).toBeDefined();
  });
});

describe("capability names", () => {
  it("a known capability gets a real translation, not the vendor wording", () => {
    // Measured in the live tree: `control.brightness` read the plain English
    // "Brightness" on the two cloud-only devices and the translated name on
    // every LAN light — the same datapoint with two different labels.
    const defs = buildCloudStateDefs(
      createTestDevice({
        lanIp: undefined,
        capabilities: [
          { type: "devices.capabilities.range", instance: "brightness", parameters: { range: { min: 1, max: 100 } } },
          { type: "devices.capabilities.toggle", instance: "gradientToggle" },
          { type: "devices.capabilities.toggle", instance: "dreamViewToggle" },
        ] as never,
      }),
    );
    // The i18n stub returns {en: key, de: `${key}_de`}, so a real translation is
    // recognisable by its per-language difference — the vendor fallback repeats
    // the same wording everywhere. Checking only "is an object" would pass on
    // the fallback too, which is exactly what a mutation probe caught.
    for (const [id, key] of [
      ["brightness", "brightness"],
      ["gradient_toggle", "capGradientToggle"],
      // The three instances the live tree actually names — spelled the way they
      // arrive from Govee (camelCase), not the way the state id ends up.
      ["dream_view_toggle", "capDreamViewToggle"],
    ] as const) {
      const name = defs.find(d => d.id === id)?.name as Record<string, string>;
      expect(name, `${id} must carry a real translation`).toMatchObject({ en: key, de: `${key}_de` });
    }
  });

  it("an unknown capability keeps the vendor wording — as a translation object", () => {
    // `common.name` is a translation object fleet-wide, and the live-tree check
    // can then tell "vendor term" apart from "forgot to translate".
    const defs = buildCloudStateDefs(
      createTestDevice({
        lanIp: undefined,
        capabilities: [{ type: "devices.capabilities.toggle", instance: "someFutureThing" }] as never,
      }),
    );
    const def = defs.find(d => d.id === "some_future_thing");
    expect(typeof def?.name).not.toBe("string");
    expect(def?.name).toMatchObject({ en: "Some Future Thing", de: "Some Future Thing" });
  });
});

describe("documented capability instances carry a translated name (audit C13)", () => {
  it("air conditioner, ice maker, dual plug, two-sided lamp and sync box instances are not left in vendor text", () => {
    const toggles: Array<[string, string]> = [
      ["swingLeafToggle", "capSwingLeafToggle"],
      ["precoolToggle", "capPrecoolToggle"],
      ["iceMakingToggle", "capIceMakingToggle"],
      ["socketToggle1", "capSocketToggle1"],
      ["socketToggle2", "capSocketToggle2"],
      ["leftLightToggle", "capLeftLightToggle"],
      ["rightLightToggle", "capRightLightToggle"],
    ];
    for (const [instance, key] of toggles) {
      const [def] = mapCapabilities([
        { type: "devices.capabilities.toggle", instance, parameters: { dataType: "ENUM" } },
      ]);
      expect(def.name, instance).toEqual({ en: key, de: `${key}_de` });
    }
    const [hdmi] = mapCapabilities([
      {
        type: "devices.capabilities.mode",
        instance: "hdmiSource",
        parameters: {
          dataType: "ENUM",
          options: [
            { name: "HDMI 1", value: 1 },
            { name: "HDMI 2", value: 2 },
          ],
        },
      },
    ]);
    expect(hdmi.name).toEqual({ en: "capHdmiSource", de: "capHdmiSource_de" });
  });
});

describe("LAN colour-temperature limits follow the device's declared range (audit M7/N19, C-O1)", () => {
  // issue-44-h6076-diag.json.txt: the H6076's Cloud capability declares 2200–6500 K.
  const h6076ColorTem = {
    type: "devices.capabilities.color_setting",
    instance: "colorTemperatureK",
    parameters: { dataType: "INTEGER", range: { min: 2200, max: 6500, precision: 1 } },
  } as CloudCapability;

  it("a LAN light with the declared block gets 2200–6500, not the generic 2000–9000", () => {
    const ct = buildLanStateDefs(
      createTestDevice({ sku: "H6076", lanIp: "192.168.1.60", capabilities: [h6076ColorTem] }),
    ).find(d => d.id === "color_temperature");
    expect({ min: ct?.min, max: ct?.max, def: ct?.def }).toEqual({ min: 2200, max: 6500, def: 2200 });
  });

  it("without a declared block the LAN default stays (a pure-LAN install has no Cloud list)", () => {
    const ct = buildLanStateDefs(createTestDevice({ sku: "H6076", lanIp: "192.168.1.60", capabilities: [] })).find(
      d => d.id === "color_temperature",
    );
    expect({ min: ct?.min, max: ct?.max }).toEqual({ min: 2000, max: 9000 });
  });

  it("a LAN light takes the brightness range its Cloud capability declares; without one the LAN 0–100 stays (D16)", () => {
    const brightnessCap = {
      type: "devices.capabilities.range",
      instance: "brightness",
      parameters: { dataType: "INTEGER", unit: "unit.percent", range: { min: 1, max: 100, precision: 1 } },
    } as CloudCapability;
    const declared = buildLanStateDefs(
      createTestDevice({ sku: "H6172", lanIp: "192.168.1.61", capabilities: [brightnessCap] }),
    ).find(d => d.id === "brightness");
    expect({ min: declared?.min, max: declared?.max, def: declared?.def }).toEqual({ min: 1, max: 100, def: 1 });
    const lanOnly = buildLanStateDefs(createTestDevice({ sku: "H6172", lanIp: "192.168.1.61", capabilities: [] })).find(
      d => d.id === "brightness",
    );
    expect({ min: lanOnly?.min, max: lanOnly?.max }).toEqual({ min: 0, max: 100 });
  });

  it("the catalog quirk still wins over the declared range", () => {
    const quirked = new DeviceRegistry({
      data: {
        devices: {
          H6076: { name: "x", type: "light", status: "verified", quirks: { colorTempRange: { min: 2700, max: 6500 } } },
        },
      },
    });
    const ct = buildLanStateDefsRaw(
      createTestDevice({ sku: "H6076", lanIp: "192.168.1.60", capabilities: [h6076ColorTem] }),
      mockLog,
      quirked,
    ).find(d => d.id === "color_temperature");
    expect({ min: ct?.min, max: ct?.max }).toEqual({ min: 2700, max: 6500 });
  });

  it("a Cloud colour-temperature capability without a range still takes the quirk (C-O1)", () => {
    const quirked = new DeviceRegistry({
      data: {
        devices: {
          H6076: { name: "x", type: "light", status: "verified", quirks: { colorTempRange: { min: 2700, max: 6500 } } },
        },
      },
    });
    const defs = applyQuirksToStatesRaw(
      "H6076",
      mapCapabilities([{ type: "devices.capabilities.color_setting", instance: "colorTemperatureK" }]),
      mockLog,
      quirked,
    );
    expect({ min: defs[0].min, max: defs[0].max }).toEqual({ min: 2700, max: 6500 });
  });

  it("a table colour is checked against the light's own range — declared, else 2000–9000 K, the quirk over both", () => {
    const quirked = new DeviceRegistry({
      data: {
        devices: {
          H6076: { name: "x", type: "light", status: "verified", quirks: { colorTempRange: { min: 2700, max: 6500 } } },
        },
      },
    });
    const wide = {
      type: "devices.capabilities.color_setting",
      instance: "colorTemperatureK",
      parameters: { dataType: "INTEGER", range: { min: 1000, max: 10000, precision: 1 } },
    } as CloudCapability;
    expect(colorTableRange(createTestDevice({ sku: "H6199", capabilities: [wide] }), emptyRegistry())).toEqual({
      min: 1000,
      max: 10000,
    });
    expect(colorTableRange(createTestDevice({ sku: "H6199", capabilities: [] }), emptyRegistry())).toEqual({
      min: 2000,
      max: 9000,
    });
    expect(colorTableRange(createTestDevice({ sku: "H6076", capabilities: [wide] }), quirked)).toEqual({
      min: 2700,
      max: 6500,
    });
  });

  it("a cloud state answer whose colour or Kelvin is empty decides nothing (GV-32)", () => {
    const caps = (rgb: unknown, kelvin: unknown): CloudStateCapability[] => [
      { type: "devices.capabilities.color_setting", instance: "colorRgb", state: { value: rgb } },
      { type: "devices.capabilities.color_setting", instance: "colorTemperatureK", state: { value: kelvin } },
    ];
    expect(withCloudColorMode(caps(0xff0000, ""), [])).toEqual([]);
    expect(withCloudColorMode(caps("", 4000), [])).toEqual([]);
  });

  it("a cloud state answer gives the two colour datapoints and nothing else (GV-32)", () => {
    const answer = (rgb: number, kelvin: number): Record<string, unknown> => {
      const caps: CloudStateCapability[] = [
        { type: "devices.capabilities.color_setting", instance: "colorRgb", state: { value: rgb } },
        { type: "devices.capabilities.color_setting", instance: "colorTemperatureK", state: { value: kelvin } },
      ];
      return Object.fromEntries(withCloudColorMode(caps, []).map(v => [v.stateId, v.value]));
    };
    expect(answer(0xffffff, 3000)).toEqual({ color_rgb: null, color_temperature: 3000 });
    expect(answer(0xff0000, 0)).toEqual({ color_rgb: "#ff0000", color_temperature: null });
    expect(answer(16768952, 0)).toEqual({ color_rgb: "#ffdfb8", color_temperature: 4500 });
  });

  it("the cloud state answer reads a table colour as Kelvin only inside that range", () => {
    // 1000 K of the app's table = #ff3800, sent as RGB with Kelvin 0
    const caps: CloudStateCapability[] = [
      { type: "devices.capabilities.color_setting", instance: "colorRgb", state: { value: 0xff3800 } },
      { type: "devices.capabilities.color_setting", instance: "colorTemperatureK", state: { value: 0 } },
    ];
    expect(withCloudColorMode(caps, [])).toEqual([
      { stateId: "color_rgb", value: "#ff3800" },
      { stateId: "color_temperature", value: null },
    ]);
    expect(withCloudColorMode(caps, [], { min: 1000, max: 10000 })).toEqual([
      { stateId: "color_rgb", value: "#ff3800" },
      { stateId: "color_temperature", value: 1000 },
    ]);
  });
});

describe("the heater's auto stop is its own dropdown (audit C-O2)", () => {
  // issue47-fixtures/list-devices-issue4-H7131-H7121.json — H7131.
  const h7131Temp = {
    type: "devices.capabilities.temperature_setting",
    instance: "targetTemperature",
    parameters: {
      dataType: "STRUCT",
      fields: [
        {
          fieldName: "autoStop",
          defaultValue: 0,
          dataType: "ENUM",
          options: [
            { name: "Auto Stop", value: 1 },
            { name: "Maintain", value: 0 },
          ],
          required: false,
        },
        { fieldName: "temperature", dataType: "INTEGER", range: { min: 5, max: 30, precision: 1 }, required: true },
        { fieldName: "unit", defaultValue: "Celsius", dataType: "ENUM", required: true },
      ],
    },
  } as CloudCapability;

  it("declares control.auto_stop with Govee's options, labelled in the system language, and default", () => {
    const def = mapCapabilities([h7131Temp]).find(d => d.id === "auto_stop");
    expect(def).toMatchObject({
      type: "string",
      role: "text",
      write: true,
      states: { 1: "optAutoStop", 0: "optMaintain" },
      def: "0",
      name: { en: "autoStop", de: "autoStop_de" },
    });
  });

  it("the default follows Govee's declared defaultValue, not the first option", () => {
    const autoStop = { ...h7131Temp.parameters!.fields![0], defaultValue: 1 };
    const variant = {
      ...h7131Temp,
      parameters: { dataType: "STRUCT", fields: [autoStop, ...h7131Temp.parameters!.fields!.slice(1)] },
    } as CloudCapability;
    expect(mapCapabilities([variant]).find(d => d.id === "auto_stop")?.def).toBe("1");
  });

  it("a temperature setting without the field gets no auto-stop datapoint", () => {
    const plain = {
      ...h7131Temp,
      parameters: { dataType: "STRUCT", fields: h7131Temp.parameters!.fields!.slice(1) },
    } as CloudCapability;
    expect(mapCapabilities([plain]).map(d => d.id)).toEqual(["target_temperature"]);
  });

  it("the state answer's STRUCT fills both datapoints", () => {
    expect(
      mapCloudStateValues({
        type: "devices.capabilities.temperature_setting",
        instance: "targetTemperature",
        state: { value: { temperature: 20, autoStop: 1 } },
      }),
    ).toEqual([
      { stateId: "target_temperature", value: 20 },
      { stateId: "auto_stop", value: "1" },
    ]);
  });
});

describe("capabilities Govee acknowledges but the device ignores (catalog quirk ignoredCloudCapabilities, audit C-O3)", () => {
  // homebridge-govee lib/utils/constants.js (#1333): the H1250 lists
  // mainLightToggle + backgroundLightToggle, Govee answers "success", the
  // device never acts. The toggle blocks are Govee's own toggle shape.
  const toggle = (instance: string): CloudCapability => ({
    type: "devices.capabilities.toggle",
    instance,
    parameters: {
      dataType: "ENUM",
      options: [
        { name: "on", value: 1 },
        { name: "off", value: 0 },
      ],
    },
  });
  const ceiling = (): GoveeDevice =>
    createTestDevice({
      sku: "H1250",
      lanIp: undefined,
      capabilities: [toggle("mainLightToggle"), toggle("backgroundLightToggle"), toggle("gradientToggle")],
    });
  const catalog = (): DeviceRegistry =>
    new DeviceRegistry({
      data: {
        devices: {
          H1250: {
            name: "18-Inch Ceiling Light Pro",
            type: "light",
            status: "seed",
            quirks: { ignoredCloudCapabilities: ["mainLightToggle", "backgroundLightToggle"] },
          },
        },
      } as never,
    });

  it("offers no datapoint for an ignored capability, the others stay", () => {
    const ids = buildCloudStateDefsRaw(ceiling(), mockLog, catalog()).map(d => d.id);
    expect(ids).not.toContain("main_light_toggle");
    expect(ids).not.toContain("background_light_toggle");
    expect(ids).toContain("gradient_toggle");
  });

  it("a model without the quirk keeps every toggle", () => {
    const ids = buildCloudStateDefsRaw({ ...ceiling(), sku: "H9999" }, mockLog, catalog()).map(d => d.id);
    expect(ids).toContain("main_light_toggle");
  });
  it("the H1771 from the real catalog offers no DreamView switch, its other two toggles stay (issue #49)", () => {
    // the three toggle instances of the user's report (issue #49, 3.1.1 export of 2026-10-04)
    const lamp = createTestDevice({
      sku: "H1771",
      lanIp: undefined,
      capabilities: [toggle("dreamViewToggle"), toggle("wallWashingLightToggle"), toggle("nightlampToggle")],
    });
    const real = new DeviceRegistry({
      filePath: path.resolve(__dirname, "..", "..", "devices.json"),
    });
    const ids = buildCloudStateDefsRaw(lamp, mockLog, real).map(d => d.id);
    expect(ids).not.toContain("dream_view_toggle");
    expect(ids).toEqual(expect.arrayContaining(["wall_washing_light_toggle", "nightlamp_toggle"]));
  });
});

describe("a reading two paths create carries ONE name (found in the AP13 upgrade run)", () => {
  // The Cloud capability path and the synthetic path (account list, cloud
  // events) both create sensor.temperature/humidity/battery/co2. Until 2.40.0
  // the Cloud path wrote Govee's wording ("Sensor Temperature") in all eleven
  // languages — the datapoint's name depended on which path ran last.
  const property = (instance: string): CloudCapability =>
    ({ type: "devices.capabilities.property", instance, parameters: {} }) as CloudCapability;

  for (const [instance, id] of [
    ["sensorHumidity", "humidity"],
    ["battery", "battery"],
    ["carbonDioxideConcentration", "co2"],
  ] as const) {
    it(`${instance} → ${id}: the synthetic path's name`, () => {
      const def = mapCapabilitiesRaw([property(instance)], mockLog).find(d => d.id === id);
      expect(def?.name).toEqual(tName(SYNTHETIC_STATE_META[id].nameKey));
    });
  }

  it("air quality and filter life are translated, not Govee's wording in every language", () => {
    for (const instance of ["airQuality", "filterLifeTime"]) {
      const name = mapCapabilitiesRaw([property(instance)], mockLog)[0]?.name as Record<string, string>;
      expect(new Set(Object.values(name)).size).toBeGreaterThan(1);
    }
  });
});

describe("scene speed slider", () => {
  // The H6199's own library (issue #26): "Easter" carries speedInfo with three
  // moveIn steps per page.
  const config = JSON.stringify([{ page: 0, defaultIndex: 2, moveIn: [242, 247, 252] }]);
  const light = (): GoveeDevice =>
    createTestDevice({
      sku: "H6199",
      sceneLibrary: [{ name: "Easter", sceneCode: 11217, speedInfo: { supSpeed: true, speedIndex: 0, config } }],
    });

  it("appears for a library with an adjustable scene, 0..steps-1, and says when it takes effect", () => {
    const def = buildCloudStateDefsRaw(light(), mockLog, emptyRegistry()).find(d => d.id === "scene_speed");
    expect(def).toMatchObject({ min: 0, max: 2, channel: "scenes" });
    expect(def?.desc).toEqual(tDesc("descSceneSpeed"));
  });
});

describe("libraryDecidesPending — the scene library decides scene_speed", () => {
  it("keeps the slider undecided while the library has not been confirmed for a light", () => {
    expect(libraryDecidesPending(createTestDevice())).toEqual(["scenes.scene_speed"]);
  });

  it("a failed or skipped library run (no stamp) leaves it undecided — a failure is no knowledge", () => {
    // scenesChecked says only that the scene job ran; it is set after a failed library call too.
    expect(libraryDecidesPending(createTestDevice({ scenesChecked: true }))).toEqual(["scenes.scene_speed"]);
  });

  it("a confirmed run or a loaded library decides it", () => {
    expect(libraryDecidesPending(createTestDevice({ librariesCheckedAt: 1 }))).toEqual([]);
    expect(libraryDecidesPending(createTestDevice({ sceneLibrary: [{ name: "Easter", sceneCode: 11217 }] }))).toEqual(
      [],
    );
  });

  it("a device that is no light has no scene library to wait for", () => {
    expect(libraryDecidesPending(createTestDevice({ type: "devices.types.thermometer" }))).toEqual([]);
  });
});

describe("mode dropdown labels — settings in the system language, Govee's content as Govee names it", () => {
  const mode = (instance: string, names: string[]): CloudCapability => ({
    type: "devices.capabilities.mode",
    instance,
    parameters: { dataType: "ENUM", options: names.map((name, i) => ({ name, value: i + 1 })) },
  });

  it("a setting (fan speed) is labelled from the adapter's own table", () => {
    const def = mapCapabilitiesRaw([mode("fanSpeedMode", ["Speed 1", "Sleep"])], mockLog)[0];
    expect(def.states).toEqual({ 0: "---", 1: "optSpeedN", 2: "optSleep" });
  });

  it("a heater's work mode gearMode is labelled as heating (govee2mqtt work_mode.rs: H7131/H7173 → Heat)", () => {
    const cap: CloudCapability = {
      type: "devices.capabilities.work_mode",
      instance: "workMode",
      parameters: {
        dataType: "STRUCT",
        fields: [
          {
            fieldName: "workMode",
            dataType: "ENUM",
            options: [
              { name: "gearMode", value: 1 },
              { name: "Fan", value: 9 },
            ],
          },
        ],
      },
    };
    expect(mapCapabilitiesRaw([cap], mockLog, "devices.types.heater")[0].states).toEqual({ 1: "optHeat", 9: "optFan" });
    expect(mapCapabilitiesRaw([cap], mockLog, "devices.types.fan")[0].states).toEqual({ 1: "optManual", 9: "optFan" });
  });

  it("the device build hands the heater's type to the builder", () => {
    const heater = createTestDevice({
      sku: "H7131",
      type: "devices.types.heater",
      lanIp: undefined,
      capabilities: [
        {
          type: "devices.capabilities.work_mode",
          instance: "workMode",
          parameters: {
            dataType: "STRUCT",
            fields: [{ fieldName: "workMode", dataType: "ENUM", options: [{ name: "gearMode", value: 1 }] }],
          },
        },
      ],
    });
    const def = buildCloudStateDefsRaw(heater, mockLog, emptyRegistry()).find(d => d.id === "work_mode");
    expect(def?.states).toEqual({ 1: "optHeat" });
  });

  it("a scene instance keeps Govee's effect names — content, not settings", () => {
    const def = mapCapabilitiesRaw([mode("nightlightScene", ["Flame", "Sleep"])], mockLog)[0];
    expect(def.states).toEqual({ 0: "---", 1: "Flame", 2: "Sleep" });
  });
});

describe("synthetic readings — one table for both paths (audit DRY-12)", () => {
  it("humidity, battery and CO₂ carry their explanation from the one table (3.3.0)", () => {
    const defs = mapCapabilitiesRaw(
      [
        { type: "devices.capabilities.property", instance: "sensorHumidity" },
        { type: "devices.capabilities.property", instance: "battery" },
        { type: "devices.capabilities.property", instance: "carbonDioxideConcentration" },
      ],
      mockLog,
    );
    expect(defs.map(d => [d.id, d.desc])).toEqual([
      ["humidity", tDesc("descSensorHumidity")],
      ["battery", tDesc("descSensorBattery")],
      ["co2", tDesc("descSensorCo2")],
    ]);
    expect(SYNTHETIC_STATE_META.battery.descKey, "the synthetic path reads the same entry").toBe("descSensorBattery");
  });

  it("a known event takes the synthetic name, explanation and role; an unknown one stays an alarm", () => {
    const [known, unknown] = mapCapabilitiesRaw(
      [
        { type: "devices.capabilities.event", instance: "lackWaterEvent" },
        { type: "devices.capabilities.event", instance: "smokeEvent" },
      ] as CloudCapability[],
      mockLog,
    );
    expect(known).toMatchObject({ id: "lack_water_event", role: "indicator.maintenance" });
    expect(known.name).toEqual(tName("lackOfWater"));
    expect(known.desc).toEqual(tDesc("descLackOfWater"));
    expect(unknown).toMatchObject({ id: "smoke_event", role: "indicator.alarm" });
  });
});
