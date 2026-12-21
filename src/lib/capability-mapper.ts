import {
  capMatchesControl,
  deviceLabel,
  type AccountTemperature,
  errText,
  type CapabilityField,
  type CapabilityOption,
  type NamedCapabilityOption,
  type CloudCapability,
  type CloudStateCapability,
  type ControlKind,
  type GoveeDevice,
} from "./types";
import { buildUniqueLabelMap } from "./dropdown-labels";
import { rgbToHex } from "./color";
import { colorModeOf, DEFAULT_COLOR_TABLE_RANGE } from "./color-mode";
import type { DeviceRegistry } from "./device-registry";
import { isSensorDataFresh } from "./device-manager/mapping";
import { GOVEE_CAP_TYPE, GOVEE_DEVICE_TYPE, isAppGroup } from "./govee-constants";
import { resolveLabel, tDesc, tName, type I18nKey } from "./i18n";
import { optionLabel } from "./value-labels";

/** ioBroker state definition derived from a Govee capability */
export interface StateDefinition {
  /** State ID suffix (e.g. "power", "brightness", "color_rgb") */
  id: string;
  /**
   * Display name. Plain string for capability-derived names (e.g. from
   * `humanize(cap.instance)` of an unknown Govee capability — those aren't
   * predictable). For known states, a translation object `{en, de, ru, ...}`
   * built via `tName()` — Admin/vis/Object-Browser pick the user's language
   * automatically.
   */
  name: string | Record<string, string>;
  /**
   * Human-readable description shown in the object browser — used to clarify
   * ambiguous state names (e.g. cloud vs local snapshots) where the id alone
   * isn't enough for a user to know what the state does.
   */
  desc?: string | Record<string, string>;
  /** ioBroker value type */
  type: ioBroker.CommonType;
  /** ioBroker role */
  role: string;
  /** Whether state is writable */
  write: boolean;
  /** Unit string */
  unit?: string;
  /** Min value for numbers */
  min?: number;
  /** Max value for numbers */
  max?: number;
  /**
   * Predefined values for a select (value → label).
   *
   * **Labels MUST be plain-string** — Admin renders states-values as React
   * children and a `{en, de, …}` translation object triggers React Error #31
   * → fatal "Error in GUI" on dropdown open (verified 2026-05-12). For
   * localized labels, resolve via {@link resolveLabel} with the adapter's
   * `system.config.language` value once.
   */
  states?: Record<string, string>;
  /** Default value for new states */
  def?: ioBroker.StateValue;
  /** Original capability type */
  capabilityType: string;
  /** Original capability instance */
  capabilityInstance: string;
  /** Target channel (control, scenes, music, snapshots). Defaults to "control". */
  channel?: string;
}

/**
 * Coerce arbitrary value to boolean. Accepts true/1/"1"/"true" as truthy.
 *
 * @param v Raw value from API
 */
function coerceBool(v: unknown): boolean {
  return v === true || v === 1 || v === "1" || v === "true";
}

/**
 * Stringify an unknown raw API value for an ioBroker state. Objects /
 * functions go through JSON.stringify (so we don't get `[object Object]`);
 * everything else takes the primitive `String()` path. Centralised to keep
 * the no-base-to-string lint rule happy at the call sites without
 * sprinkling type assertions all over.
 *
 * @param v Raw value from API
 */
function safeStringify(v: unknown): string {
  switch (typeof v) {
    case "string":
      return v;
    case "number":
    case "bigint":
    case "boolean":
    case "symbol":
      return v.toString();
    case "undefined":
      return "undefined";
    default:
      // object, function, null
      return JSON.stringify(v);
  }
}

/**
 * Coerce arbitrary value to finite number, or null if not parseable.
 *
 * @param v Raw value from API
 */
function coerceNum(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) {
    return v;
  }
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    if (Number.isFinite(n)) {
      return n;
    }
  }
  return null;
}

/**
 * Maps Govee Cloud API capabilities to ioBroker state definitions.
 * Pure function — no side effects, easily testable.
 *
 * @param capabilities Device capabilities from Cloud API
 * @param log Adapter logger — per-cap skip-decisions land on debug.
 * @param deviceType Govee's type of the device — a label can depend on it (a heater's gearMode)
 */
export function mapCapabilities(
  capabilities: CloudCapability[],
  log: ioBroker.Logger,
  deviceType?: string,
): StateDefinition[] {
  const states: StateDefinition[] = [];

  if (!Array.isArray(capabilities)) {
    return states;
  }

  let mapped = 0;
  let skipped = 0;
  for (const cap of capabilities) {
    const result = mapSingleCapability(cap, deviceType);
    if (result) {
      states.push(...result);
      mapped++;
    } else {
      skipped++;
      // Unknown / unhandled cap shape — log so bug reports can see what
      // Govee sent that we didn't know what to do with. Includes type+
      // instance because that's enough to grep against device-registry
      // entries when adding support for a new SKU.
      log.debug(
        `Cap skipped: type=${cap?.type ?? "?"} instance=${cap?.instance ?? "?"} — no mapping (capability not handled or malformed)`,
      );
    }
  }
  log.debug(`mapCapabilities: ${mapped} mapped, ${skipped} skipped, ${states.length} state def(s) produced`);

  return states;
}

/**
 * Probe `capabilities` for a `devices.capabilities.dynamic_scene` entry of
 * the given instance (lightScene / diyScene / snapshot). Used to gate the
 * scene/snapshot dropdowns capability-driven instead of data-driven — a
 * device that exposes the cap should always show the dropdown, even if
 * the scene list hasn't been fetched yet.
 *
 * @param capabilities Device capabilities from Cloud API
 * @param instance The dynamic_scene instance to look up
 */
export function hasDynamicSceneCapability(
  capabilities: CloudCapability[],
  instance: "lightScene" | "diyScene" | "snapshot",
): boolean {
  if (!Array.isArray(capabilities)) {
    return false;
  }
  return capabilities.some(
    cap =>
      typeof cap?.type === "string" &&
      typeof cap?.instance === "string" &&
      (cap.type === GOVEE_CAP_TYPE.DYNAMIC_SCENE || cap.type === "dynamic_scene") &&
      cap.instance === instance,
  );
}

/**
 * Single source of truth for "this state-id belongs to LAN territory". Used by:
 * - cleanupCloudOwnedStates → skip these ids when wiping cloud-owned states in the control channel
 * - buildCloudStateDefs → dedup capability-derived defs against LAN ownership (prevents double-create)
 * - cloud-state-loader → filter out LAN-state-ids when applying cloud values
 *
 * Adding a new LAN-default state means: extend this set AND add the entry in getDefaultLanStates.
 * The capability-tag-invariant test enforces both stay in lock-step.
 */
export const LAN_STATE_IDS: ReadonlySet<string> = new Set(["power", "brightness", "color_rgb", "color_temperature"]);

/**
 * Default state definitions for LAN-only devices (no Cloud capabilities).
 * All LAN-capable Govee lights support: power, brightness, color, color temperature.
 *
 * State IDs MUST match LAN_STATE_IDS above. Invariant test in capability-mapper.test.ts
 * fails if these drift apart.
 */
export function getDefaultLanStates(): StateDefinition[] {
  return [
    {
      id: "power",
      name: tName("power"),
      desc: tDesc("descPower"),
      type: "boolean",
      role: "switch",
      write: true,
      def: false,
      capabilityType: "lan",
      capabilityInstance: "powerSwitch",
    },
    {
      id: "brightness",
      name: tName("brightness"),
      desc: tDesc("descBrightness"),
      type: "number",
      role: "level.dimmer",
      write: true,
      min: 0,
      max: 100,
      unit: "%",
      def: 0,
      capabilityType: "lan",
      capabilityInstance: "brightness",
    },
    {
      id: "color_rgb",
      name: tName("colorRgb"),
      desc: tDesc("descColorRgb"),
      type: "string",
      role: "level.color.rgb",
      write: true,
      def: "#000000",
      capabilityType: "lan",
      capabilityInstance: "colorRgb",
    },
    {
      id: "color_temperature",
      name: tName("colorTemperature"),
      desc: tDesc("descColorTemperature"),
      type: "number",
      role: "level.color.temperature",
      write: true,
      min: 2000,
      max: 9000,
      unit: "K",
      def: 2000,
      capabilityType: "lan",
      capabilityInstance: "colorTemperatureK",
    },
  ];
}

/**
 * Map a single capability to state definition(s)
 *
 * @param cap Cloud capability to map
 * @param deviceType Govee's type of the device, where a label depends on it
 */
function mapSingleCapability(cap: CloudCapability, deviceType?: string): StateDefinition[] | null {
  if (!cap || typeof cap.type !== "string" || typeof cap.instance !== "string") {
    return null;
  }
  const shortType = cap.type.replace("devices.capabilities.", "");

  switch (shortType) {
    case "on_off":
      return [
        {
          id: "power",
          name: tName("power"),
          desc: tDesc("descPower"),
          type: "boolean",
          role: "switch",
          write: true,
          def: false,
          capabilityType: cap.type,
          capabilityInstance: cap.instance,
        },
      ];

    case "range":
      return mapRange(cap);

    case "color_setting":
      return mapColorSetting(cap);

    case "toggle":
      return [
        {
          id: sanitizeId(cap.instance),
          name: capabilityName(cap.instance),
          desc: capabilityDesc(cap.instance),
          type: "boolean",
          role: "switch",
          write: true,
          def: false,
          capabilityType: cap.type,
          capabilityInstance: cap.instance,
        },
      ];

    case "mode":
      return mapMode(cap);

    case "property":
      return mapProperty(cap);

    case "online":
      // Handled separately — not a regular state
      return null;

    case "segment_color_setting":
      // Segments are handled specially by state-manager
      return [
        {
          id: `_segment_${sanitizeId(cap.instance)}`,
          name: capabilityName(cap.instance),
          desc: capabilityDesc(cap.instance),
          type: "string",
          role: "json",
          write: true,
          capabilityType: cap.type,
          capabilityInstance: cap.instance,
        },
      ];

    case "dynamic_scene":
      // lightScene / diyScene / snapshot get real dropdowns built later in
      // buildCloudStateDefs from the scenes/snapshots arrays — skip the
      // generic stub here so we don't create and immediately delete it.
      if (cap.instance === "lightScene" || cap.instance === "diyScene" || cap.instance === "snapshot") {
        return null;
      }
      return [
        {
          id: sanitizeId(cap.instance),
          name: capabilityName(cap.instance),
          desc: capabilityDesc(cap.instance),
          type: "string",
          role: "json",
          write: true,
          def: "",
          capabilityType: cap.type,
          capabilityInstance: cap.instance,
        },
      ];

    case "work_mode":
      return mapWorkMode(cap, deviceType);

    case "temperature_setting":
      return mapTemperatureSetting(cap);

    case "event":
      return mapEvent(cap);

    case "music_setting":
      return mapMusicSetting(cap);

    default:
      return null;
  }
}

/**
 * Map range capability (brightness, humidity, etc.)
 *
 * @param cap Cloud range capability
 */
function mapRange(cap: CloudCapability): StateDefinition[] {
  const range = cap.parameters?.range;
  const isBrightness = cap.instance.toLowerCase().includes("brightness");

  return [
    {
      id: sanitizeId(cap.instance),
      name: capabilityName(cap.instance),
      desc: capabilityDesc(cap.instance),
      type: "number",
      // ioBroker's role catalog: `level.dimmer` is a brightness in percent, `level.brightness` a luminance in lux
      role: isBrightness ? "level.dimmer" : "level",
      write: true,
      // Only the limits Govee reported — an invented 0–100 on a range it did not
      // describe clamps a legitimate value in every UI (audit C-O1).
      min: range?.min,
      max: range?.max,
      unit: normalizeUnit(cap.parameters?.unit),
      def: range?.min ?? 0,
      capabilityType: cap.type,
      capabilityInstance: cap.instance,
    },
  ];
}

/**
 * Map color_setting capability (RGB or color temperature)
 *
 * @param cap Cloud color setting capability
 */
function mapColorSetting(cap: CloudCapability): StateDefinition[] {
  if (cap.instance === "colorRgb") {
    return [
      {
        id: "color_rgb",
        name: tName("colorRgb"),
        desc: tDesc("descColorRgb"),
        type: "string",
        role: "level.color.rgb",
        write: true,
        def: "#000000",
        capabilityType: cap.type,
        capabilityInstance: cap.instance,
      },
    ];
  }

  if (cap.instance.includes("colorTem")) {
    const range = cap.parameters?.range;
    return [
      {
        id: "color_temperature",
        name: tName("colorTemperature"),
        desc: tDesc("descColorTemperature"),
        type: "number",
        role: "level.color.temperature",
        write: true,
        // Only the limits Govee reported (audit C-O1); the catalog quirk can
        // still set them (applyQuirksToStates).
        min: range?.min,
        max: range?.max,
        unit: "K",
        def: range?.min ?? 2000,
        capabilityType: cap.type,
        capabilityInstance: cap.instance,
      },
    ];
  }

  return [];
}

/**
 * Map mode capability (scenes with ENUM options)
 *
 * @param cap Cloud mode capability
 */
function mapMode(cap: CloudCapability): StateDefinition[] {
  // Any `mode` instance, not just presetScene. `api-referenz.md:135-136`
  // documents both `presetScene` and `nightlightScene`, and the captures in
  // the recorded answers of issue #47 carry `nightlightScene` twice —
  // declared with its option list on the H7131 heater, and answered with a
  // value by `/device/state`. The instance check dropped the definition AND
  // `mapCloudStateValue` dropped the value, so the data arrived and was thrown
  // away without a datapoint, a log line or a warning. Gating on the option
  // list rather than on a name list is what keeps the next instance Govee
  // invents from falling into the same hole.
  if (typeof cap.instance !== "string" || !Array.isArray(cap.parameters?.options)) {
    return [];
  }

  // Sentinel entry, keyed "0" like every other dropdown in this adapter.
  // It used to be "", which was wrong twice: `resetModeDropdowns` writes "0"
  // (`dropdown-reset-helpers.ts:119`), so after any mode switch the value was
  // not a key of this map and the "Resetting stale dropdown" pass rewrote it
  // on the next start, every start. And while the dropdowns were `mixed`, the
  // repochecker required the `def` to parse as JSON (`objectStructure.js:130-139`);
  // "" does not, so the datapoint tripped E1006 the moment a device carrying it
  // reached the object inventory. `onStateChange` already accepted "0", 0 and
  // "" as the reset for this command (`state-change-router.ts:522`).
  //
  // The options are written after the sentinel: a Govee option that really
  // used the value 0 would take the slot, which is the same property every
  // value-keyed dropdown here has.
  const states: Record<string, string> = { 0: "---" };
  // A scene instance lists Govee's content (effect names) — kept as Govee names
  // it; any other instance lists settings (`Speed 1`), labelled in the system language.
  const content = /scene$/i.test(cap.instance);
  for (const opt of cap.parameters.options) {
    if (!opt || typeof opt.name !== "string") {
      continue;
    }
    const val = safeStringify(opt.value);
    states[val] = content ? opt.name : optionLabel(opt.name);
  }

  return [
    {
      // `presetScene` keeps the id it has had since the beginning — renaming it
      // would orphan the datapoint on every existing installation. Every other
      // instance takes its own sanitised name (nightlightScene →
      // nightlight_scene), the same rule the rest of the mapper follows.
      id: cap.instance === "presetScene" ? "scene" : sanitizeId(cap.instance),
      // `capabilityName` is the shared resolver every other generic branch
      // uses: it hands back the translation object for a known instance
      // (`capNightlightScene` has existed in all 11 languages the whole time —
      // only `mapMode` never asked for it) and the vendor text for an unknown
      // one. `humanize()` here would put a plain string into `common.name`,
      // which the object-inventory gate rejects fleet-wide.
      name: cap.instance === "presetScene" ? tName("scene") : capabilityName(cap.instance),
      desc: capabilityDesc(cap.instance),
      type: "string",
      role: "text",
      write: true,
      states,
      def: "0",
      capabilityType: cap.type,
      capabilityInstance: cap.instance,
    },
  ];
}

/**
 * Resolve a written value against an option list: key first, then label.
 *
 * @param options Option list to search
 * @param raw     Written datapoint value
 */
export function pickOption(
  options: readonly CapabilityOption[],
  raw: ioBroker.StateValue,
): CapabilityOption | undefined {
  if (raw === null || raw === undefined) {
    return undefined;
  }
  const s = String(raw).trim();
  if (!s) {
    return undefined;
  }
  return (
    options.find(o => o && o.value !== undefined && o.value !== null && safeStringify(o.value) === s) ??
    options.find(o => o && typeof o.name === "string" && o.name.toLowerCase() === s.toLowerCase())
  );
}

/**
 * The value Govee declared for a written dropdown key. A `mode` dropdown is
 * keyed by the option value as TEXT (`states: {"3": "Rhythm"}`, `type: string`),
 * so the write arrives as `"3"` — Govee's options and examples are integers
 * (H7131 `nightlightScene`, issue47 fixture). Until 2.40.0 the text went out
 * unchanged (audit M16). An ENUM capability hands back its option's own value;
 * anything else (no declared options, no match) passes unchanged.
 *
 * @param declared The device's declared capabilities
 * @param type     Capability type
 * @param instance Capability instance
 * @param raw      Written datapoint value
 */
export function declaredOptionValue(
  declared: readonly CloudCapability[],
  type: string,
  instance: string,
  raw: unknown,
): unknown {
  const cap = declared.find(c => c && c.type === type && c.instance === instance);
  const options = cap?.parameters?.dataType === "ENUM" ? cap.parameters.options : undefined;
  if (!Array.isArray(options) || options.length === 0) {
    return raw;
  }
  const opt = pickOption(options, raw as ioBroker.StateValue);
  return opt ? opt.value : raw;
}

/**
 * Canonical (role, unit) for the numeric Govee sensor kinds — the single
 * source of truth shared between {@link mapProperty} (Cloud property caps) and
 * state-manager's synthetic-state table, so a reading gets the same role + unit
 * whether it arrives via the Cloud-capability path or the App-API/MQTT path.
 */
export const SENSOR_ROLE_UNIT = {
  temperature: { role: "value.temperature", unit: "°C" },
  humidity: { role: "value.humidity", unit: "%" },
  battery: { role: "value.battery", unit: "%" },
  co2: { role: "value.co2", unit: "ppm" },
} as const;

/**
 * Single source for the roles of event states (events/ channel) — consumed by
 * mapEvent (Cloud-capability path) AND state-manager's SYNTHETIC_STATE_META
 * (App-API / OpenAPI-MQTT path). Both paths extend the SAME state object;
 * two diverging role literals made the persisted role flap depending on
 * which path wrote last (M5). Keys are the canonical state ids
 * ({@link canonicalSyntheticId}).
 */
export const EVENT_STATE_ROLES = {
  lack_water: { role: "indicator.maintenance" },
  lack_water_event: { role: "indicator.maintenance" },
  ice_full: { role: "indicator.maintenance" },
  ice_full_event: { role: "indicator.maintenance" },
  body_appeared: { role: "sensor.motion" },
  body_appeared_event: { role: "sensor.motion" },
  dirt_detected: { role: "indicator.maintenance" },
  dirt_detected_event: { role: "indicator.maintenance" },
} as const;

// One spelling per ID — the canonical id from capability-mapper's
// canonicalSyntheticId (`temperature`, not `sensor_temperature`; `lack_water`,
// not `lackwater`). An id that is NOT in this table is not a synthetic state:
// cleanupCloudOwnedStates treats it as stale and removes it on the next
// Cloud-phase rebuild — that is how the pre-2.28.0 spellings leave an
// upgraded install.

/**
 * Per-stateId metadata of the synthetic datapoints — the readings and events that two paths create
 * (the Cloud capability and the account list / Cloud-events push). ONE table for both: until 3.1.0
 * the Cloud path took names, descriptions and units from its own tables, and a temperature declared
 * in °F got °F from one path and °C from the other (the value is always °C; audit DRY-12). The
 * `channel` is the single source of truth for state-manager's `inferChannelFromStateId`,
 * so the routing and the state definition never drift apart.
 */
export interface SyntheticStateMeta {
  /** Value type — a reading is a number, an event a boolean. */
  type: "boolean" | "number";
  /** State role from the catalog. */
  role: string;
  /** Unit of a reading — the unit the value ARRIVES in. */
  unit?: string;
  /** i18n key for the name. */
  nameKey: I18nKey;
  /**
   * i18n key for the explanation. Absent where the name already says
   * everything — an invented sentence is worse than none; the deliberate
   * omissions are declared, with their reason and krobi's grant in the fleet
   * register, in `test/self-explaining.json`.
   */
  descKey?: I18nKey;
  /** Semantic channel — sensor readings vs. device events. */
  channel: "sensor" | "events";
}
/**
 * Numeric-sensor meta with role + unit pulled from the shared
 * {@link SENSOR_ROLE_UNIT}, so the App-API/MQTT path can't drift from the
 * Cloud-capability path. Booleans/events stay inline — they're heterogeneous.
 *
 * @param kind Sensor kind keying into {@link SENSOR_ROLE_UNIT}
 * @param nameKey i18n key for the state's display name
 * @param descKey i18n key for the explanation — that a new reading shows its `def` 0 until the first report, and that
 *   it is written only when it changes, so its timestamp is the last change (`storeReadOnly`), not the last report
 */
const numSensor = (kind: keyof typeof SENSOR_ROLE_UNIT, nameKey: I18nKey, descKey?: I18nKey): SyntheticStateMeta => ({
  type: "number",
  role: SENSOR_ROLE_UNIT[kind].role,
  unit: SENSOR_ROLE_UNIT[kind].unit,
  nameKey,
  ...(descKey !== undefined ? { descKey } : {}),
  channel: "sensor",
});
export const SYNTHETIC_STATE_META: Record<string, SyntheticStateMeta> = {
  temperature: numSensor("temperature", "temperature", "descSensorTemperature"),
  humidity: numSensor("humidity", "humidity", "descSensorHumidity"),
  battery: numSensor("battery", "battery", "descSensorBattery"),
  co2: numSensor("co2", "co2", "descSensorCo2"),
  // No `online` entry here on purpose. Reachability lives in `info.online` and
  // is fed by applyOnlineCap; the synthetic pipe never produces it, because the
  // cloud-value translator has no `online` branch and the capability falls into
  // its default. Keeping a dead entry was not free: this table doubles as the
  // "leave it alone" list for the cloud-phase sweep, so a `sensor.online` left
  // by an old install was exempt from cleanup and could never be removed —
  // against the rule that the adapter owns its datapoint inventory. Without the
  // entry that leftover leaves on the next cloud rebuild, migration-free.
  lack_water: {
    type: "boolean",
    role: EVENT_STATE_ROLES.lack_water.role,
    nameKey: "lackOfWater",
    descKey: "descLackOfWater",
    channel: "events",
  },
  lack_water_event: {
    type: "boolean",
    role: EVENT_STATE_ROLES.lack_water_event.role,
    nameKey: "lackOfWater",
    descKey: "descLackOfWater",
    channel: "events",
  },
  ice_full: {
    type: "boolean",
    role: EVENT_STATE_ROLES.ice_full.role,
    nameKey: "iceBucketFull",
    descKey: "descIceBucketFull",
    channel: "events",
  },
  ice_full_event: {
    type: "boolean",
    role: EVENT_STATE_ROLES.ice_full_event.role,
    nameKey: "iceBucketFull",
    descKey: "descIceBucketFull",
    channel: "events",
  },
  body_appeared: {
    type: "boolean",
    role: EVENT_STATE_ROLES.body_appeared.role,
    nameKey: "bodyDetected",
    descKey: "descBodyDetected",
    channel: "events",
  },
  body_appeared_event: {
    type: "boolean",
    role: EVENT_STATE_ROLES.body_appeared_event.role,
    nameKey: "bodyDetected",
    descKey: "descBodyDetected",
    channel: "events",
  },
  dirt_detected: {
    type: "boolean",
    role: EVENT_STATE_ROLES.dirt_detected.role,
    nameKey: "dirtDetected",
    descKey: "descDirtDetected",
    channel: "events",
  },
  dirt_detected_event: {
    type: "boolean",
    role: EVENT_STATE_ROLES.dirt_detected_event.role,
    nameKey: "dirtDetected",
    descKey: "descDirtDetected",
    channel: "events",
  },
};

/**
 * What an event's value means. Govee's messages carry `state[0].value`
 * (developer.govee.com/reference/subscribe-device-event): H7172/H7151
 * `lackWaterEvent` 1 = the alarm, H5127 `bodyAppearedEvent` 1 = presence and
 * 2 = absence (homebridge-govee `openapi.js`: `!(Number(value) - 1)`). An event
 * without a declared all-clear only ever sets `true`; its datapoint holds the
 * last reported event until another report says otherwise (audit N42).
 */
const EVENT_VALUES: Record<string, { on: number; off?: number }> = {
  bodyAppearedEvent: { on: 1, off: 2 },
};

/**
 * The datapoint value of one event report, or null for a value the event does
 * not declare (never guessed into `true`/`false`).
 *
 * @param instance Govee event instance, e.g. `bodyAppearedEvent`
 * @param raw The reported value
 */
function eventStateValue(instance: string, raw: unknown): boolean | null {
  const meaning = EVENT_VALUES[instance] ?? { on: 1 };
  const n = typeof raw === "boolean" ? (raw ? 1 : 0) : coerceNum(raw);
  if (n === meaning.on) {
    return true;
  }
  if (meaning.off !== undefined && n === meaning.off) {
    return false;
  }
  return null;
}

/** Sanitised instance ids that all mean the CO2 reading. */
const CO2_IDS = new Set(["carbon_dioxide", "carbondioxide", "carbon_dioxide_concentration", "co2concentration"]);

/**
 * The one state id for a sensor reading or an event, whichever path delivers
 * it (Cloud capability, App-API poll, Cloud-events push). Govee names the
 * readings `sensorTemperature` / `sensorHumidity`; under the `sensor` channel
 * that prefix says nothing, so the id is `temperature` / `humidity`. The CO2
 * reading is `co2` whatever Govee calls it. Events keep their snake_case name
 * (`lackWaterEvent` → `lack_water_event`).
 *
 * Until 2.28.0 the id was the raw sanitized instance (`sensor_temperature`) —
 * the old objects are swept by cleanupCloudOwnedStates on the first
 * Cloud-phase rebuild, because they are no longer in SYNTHETIC_STATE_META.
 *
 * @param instance Govee capability instance name
 */
export function canonicalSyntheticId(instance: string): string {
  const id = sanitizeId(instance).replace(/^sensor_/, "");
  // `carbonDioxideConcentration` is Govee's documented CO2 instance, and
  // `co2Concentration` the short form — both ended as their own datapoint
  // next to an unused `sensor.co2` until 2.40.0 (audit C14/N20).
  if (CO2_IDS.has(id)) {
    return "co2";
  }
  return id;
}

/**
 * Map property capability (read-only sensors). Routes to the `sensor`
 * channel so a Heater's temperature reading sits cleanly next to other
 * sensor-style states instead of in `control`.
 *
 * @param cap Cloud property capability
 */
function mapProperty(cap: CloudCapability): StateDefinition[] {
  const id = canonicalSyntheticId(cap.instance);
  const known = SYNTHETIC_STATE_META[id];
  if (known?.type === "number") {
    // A reading the synthetic path creates too: its name, role and unit — the
    // value arrives in that unit whatever Govee declares (°C, see platformTempUnit).
    return [
      {
        id,
        name: tName(known.nameKey),
        desc: known.descKey ? tDesc(known.descKey) : undefined,
        type: "number",
        role: known.role,
        write: false,
        unit: known.unit,
        def: 0, // avoid null in vis until the first sensor reading (consistency — B11)
        capabilityType: cap.type,
        capabilityInstance: cap.instance,
        channel: "sensor",
      },
    ];
  }
  const instance = cap.instance.toLowerCase();
  let role = "value";
  let unit: string | undefined;

  if (instance.includes("temperature")) {
    ({ role, unit } = SENSOR_ROLE_UNIT.temperature);
  } else if (instance.includes("humidity")) {
    ({ role, unit } = SENSOR_ROLE_UNIT.humidity);
  } else if (instance.includes("battery")) {
    ({ role, unit } = SENSOR_ROLE_UNIT.battery);
  } else if (instance.includes("co2") || instance.includes("carbondioxide")) {
    ({ role, unit } = SENSOR_ROLE_UNIT.co2);
  } else if (instance === "filterlifetime") {
    // Govee declares the purifiers' property capabilities without parameters
    // (issue #47 export), so no unit ever arrives — the reading is a percentage
    // (the H7127's 72 was the app's 72 %). No catalogue role fits a filter.
    unit = "%";
  }

  return [
    {
      id,
      name: capabilityName(cap.instance),
      desc: capabilityDesc(cap.instance),
      type: "number",
      role,
      write: false,
      unit: normalizeUnit(cap.parameters?.unit) ?? unit,
      def: 0, // avoid null in vis until the first sensor reading (consistency — B11)
      capabilityType: cap.type,
      capabilityInstance: cap.instance,
      channel: "sensor",
    },
  ];
}

/** One selectable level of one work mode, flattened out of the option tree. */
interface ModeLevel {
  /** The mode group this level belongs to (empty for a flat option list). */
  group: string;
  value: number;
  name?: string;
}

/**
 * Decide what control the `modeValue` field deserves.
 *
 * @param options Raw option list of the `modeValue` field
 */
export function classifyModeLevels(
  options: readonly CapabilityOption[],
):
  | { kind: "dropdown"; states: Record<string, string> }
  | { kind: "number"; min: number; max: number }
  | { kind: "none" } {
  const levels: ModeLevel[] = [];
  const ranges: { min: number; max: number }[] = [];

  for (const opt of options) {
    if (!opt) {
      continue;
    }
    const group = typeof opt.name === "string" ? opt.name : "";
    if (Array.isArray(opt.options) && opt.options.length > 0) {
      for (const sub of opt.options) {
        const n = coerceNum(sub?.value);
        if (n !== null) {
          levels.push({ group, value: n, name: typeof sub.name === "string" ? sub.name : undefined });
        }
      }
      continue;
    }
    const range = (opt as { range?: { min?: unknown; max?: unknown } }).range;
    const rMin = coerceNum(range?.min);
    const rMax = coerceNum(range?.max);
    if (rMin !== null && rMax !== null) {
      ranges.push({ min: rMin, max: rMax });
      continue;
    }
    const n = coerceNum(opt.value);
    if (n !== null) {
      levels.push({ group: "", value: n, name: group || undefined });
    }
  }

  if (levels.length === 0 && ranges.length === 0) {
    return { kind: "none" };
  }

  const named = levels.every(l => l.name !== undefined);
  const owners = new Map<number, string>();
  let collision = false;
  for (const l of levels) {
    const seen = owners.get(l.value);
    if (seen !== undefined && seen !== l.group) {
      collision = true;
      break;
    }
    owners.set(l.value, l.group);
  }

  if (named && !collision && ranges.length === 0) {
    const states: Record<string, string> = {};
    for (const l of levels) {
      states[safeStringify(l.value)] = optionLabel(l.name!);
    }
    return { kind: "dropdown", states };
  }

  const all = [...levels.map(l => l.value), ...ranges.map(r => r.min), ...ranges.map(r => r.max)];
  return { kind: "number", min: Math.min(...all), max: Math.max(...all) };
}

/**
 * Turn the two datapoint values into the STRUCT the Govee control endpoint requires.
 *
 * @param cap           The device's work_mode capability
 * @param workModeKey   Current/changed value of `control.work_mode`
 * @param modeValueKey  Current/changed value of `control.mode_value`
 * @param changed       Which of the two the user just wrote
 */
export function resolveWorkModeStruct(
  cap: CloudCapability,
  workModeKey: ioBroker.StateValue,
  modeValueKey: ioBroker.StateValue,
  changed: "workMode" | "modeValue",
): { workMode: number; modeValue: number } | null {
  const fields = cap.parameters?.fields ?? [];
  const modeOptions = fields.find(f => f && f.fieldName === "workMode")?.options ?? [];
  const levelOptions = fields.find(f => f && f.fieldName === "modeValue")?.options ?? [];

  const pick = pickOption;

  const groups = levelOptions.filter(o => o && Array.isArray(o.options) && o.options.length > 0);
  const flatLevels = levelOptions.filter(
    o => o && !Array.isArray(o.options) && o.value !== undefined && o.value !== null,
  );

  let modeOpt: CapabilityOption | undefined;
  if (changed === "modeValue" && groups.length > 0 && classifyModeLevels(levelOptions).kind === "dropdown") {
    const owner = groups.find(g => pick(g.options!, modeValueKey) !== undefined);
    modeOpt = owner ? modeOptions.find(o => o.name === owner.name) : undefined;
  }
  modeOpt ??= pick(modeOptions, workModeKey);
  const workMode = coerceNum(modeOpt?.value);
  if (modeOpt === undefined || workMode === null) {
    return null;
  }

  const groupEntry = levelOptions.find(o => o && o.name === modeOpt.name);
  const ownLevels =
    Array.isArray(groupEntry?.options) && groupEntry.options.length > 0 ? groupEntry.options : flatLevels;

  if (ownLevels.length > 0) {
    const chosen = pick(ownLevels, modeValueKey) ?? ownLevels[0];
    const modeValue = coerceNum(chosen.value);
    return modeValue === null ? null : { workMode, modeValue };
  }

  const range = (groupEntry as { range?: { min?: unknown; max?: unknown } } | undefined)?.range;
  const rMin = coerceNum(range?.min);
  const rMax = coerceNum(range?.max);
  if (rMin !== null && rMax !== null) {
    const written = coerceNum(modeValueKey);
    const modeValue = written === null ? rMin : Math.min(Math.max(written, rMin), rMax);
    return { workMode, modeValue };
  }

  const fallback = coerceNum(groupEntry?.defaultValue);
  return { workMode, modeValue: fallback ?? 0 };
}

/**
 * Map work_mode capability (STRUCT — Govee Heater/Humidifier/Fan/...).
 *
 * Two states max:
 *   - `work_mode` — main mode dropdown (a text list, so users can write
 *     either the mode value or the label name)
 *   - `mode_value` — secondary parameter (e.g. fan-speed level for the
 *     "manual" mode); only created if the API actually exposes one
 *
 * @param cap Cloud work_mode capability
 * @param deviceType Govee's type of the device — a heater's gearMode is its heating mode
 */
function mapWorkMode(cap: CloudCapability, deviceType?: string): StateDefinition[] {
  const fields = cap.parameters?.fields;
  if (!fields || fields.length === 0) {
    return [
      {
        id: "work_mode",
        name: tName("workMode"),
        desc: tDesc("descWorkMode"),
        type: "string",
        role: "text",
        write: true,
        def: "",
        capabilityType: cap.type,
        capabilityInstance: cap.instance,
      },
    ];
  }

  const states: StateDefinition[] = [];
  const modeField = fields.find(f => f && f.fieldName === "workMode");
  if (modeField?.options && modeField.options.length > 0) {
    const modeStates: Record<string, string> = {};
    for (const opt of modeField.options) {
      if (opt && typeof opt.name === "string") {
        modeStates[safeStringify(opt.value)] = optionLabel(opt.name, deviceType);
      }
    }
    states.push({
      id: "work_mode",
      name: tName("workMode"),
      desc: tDesc("descWorkMode"),
      type: "string",
      role: "text",
      write: true,
      states: modeStates,
      def: modeField.options[0] ? safeStringify(modeField.options[0].value) : "",
      capabilityType: cap.type,
      capabilityInstance: cap.instance,
    });
  }

  const valueField = fields.find(f => f && f.fieldName === "modeValue");
  if (valueField) {
    if (valueField.options && valueField.options.length > 0) {
      const level = classifyModeLevels(valueField.options);
      if (level.kind === "dropdown") {
        const firstKey = Object.keys(level.states)[0];
        states.push({
          id: "mode_value",
          name: tName("modeValue"),
          desc: tDesc("descModeValue"),
          type: "string",
          role: "text",
          write: true,
          states: level.states,
          def: firstKey,
          capabilityType: cap.type,
          capabilityInstance: cap.instance,
        });
      } else if (level.kind === "number") {
        states.push({
          id: "mode_value",
          name: tName("modeValue"),
          desc: tDesc("descModeValue"),
          type: "number",
          role: "level",
          write: true,
          min: level.min,
          max: level.max,
          def: level.min,
          capabilityType: cap.type,
          capabilityInstance: cap.instance,
        });
      }
      // kind "none": every mode carries only a defaultValue — the level IS the
      // mode (H7121). A control here would be an empty dropdown.
    } else if (valueField.range) {
      states.push({
        id: "mode_value",
        name: tName("modeValue"),
        desc: tDesc("descModeValue"),
        type: "number",
        role: "level",
        write: true,
        min: valueField.range.min,
        max: valueField.range.max,
        def: valueField.range.min,
        capabilityType: cap.type,
        capabilityInstance: cap.instance,
      });
    }
  }

  return states;
}

/**
 * The `autoStop` field of a heater's temperature setting (H7131, issue #4
 * fixture: ENUM `Auto Stop` = 1 / `Maintain` = 0, `defaultValue` 0,
 * `required: false`): stop heating at the target, or keep it. Its own
 * dropdown, sent inside the same STRUCT as the temperature (audit C-O2).
 * Nothing for a capability that does not declare the field.
 *
 * @param cap Cloud temperature_setting capability
 */
function mapAutoStop(cap: CloudCapability): StateDefinition[] {
  const field = cap.parameters?.fields?.find(f => f && f.fieldName === "autoStop");
  const options = field?.dataType === "ENUM" && Array.isArray(field.options) ? field.options : [];
  const states: Record<string, string> = {};
  for (const opt of options) {
    if (opt && typeof opt.name === "string" && opt.value !== undefined && opt.value !== null) {
      states[safeStringify(opt.value)] = optionLabel(opt.name);
    }
  }
  if (Object.keys(states).length === 0) {
    return [];
  }
  const declaredDefault = field?.defaultValue;
  const def =
    declaredDefault !== undefined && declaredDefault !== null && safeStringify(declaredDefault) in states
      ? safeStringify(declaredDefault)
      : Object.keys(states)[0];
  return [
    {
      id: "auto_stop",
      name: tName("autoStop"),
      desc: tDesc("descAutoStop"),
      type: "string",
      role: "text",
      write: true,
      states,
      def,
      capabilityType: cap.type,
      capabilityInstance: cap.instance,
    },
  ];
}

/**
 * Map temperature_setting capability — Heater target-temp slider. The datapoint is always in °C (GV-11); a range
 * Govee gives in °F is converted by `targetTemperatureInCelsius`, which knows the device's catalog entry.
 *
 * @param cap Cloud temperature_setting capability
 */
function mapTemperatureSetting(cap: CloudCapability): StateDefinition[] {
  const fields = cap.parameters?.fields;
  if (Array.isArray(fields) && fields.length > 0) {
    const tempField = fields.find(f => {
      if (!f || typeof f.fieldName !== "string") {
        return false;
      }
      if (f.fieldName === "targetTemperature") {
        return true;
      }
      return f.fieldName.toLowerCase().includes("temperature");
    });
    if (tempField?.range) {
      const unit = "°C";
      return [
        {
          id: "target_temperature",
          name: tName("targetTemperature"),
          desc: tDesc("descTargetTemperature"),
          type: "number",
          role: "level.temperature",
          write: true,
          min: tempField.range.min,
          max: tempField.range.max,
          unit,
          def: tempField.range.min,
          capabilityType: cap.type,
          capabilityInstance: cap.instance,
        },
        ...mapAutoStop(cap),
      ];
    }
  }

  const range = cap.parameters?.range;
  if (range) {
    const unit = "°C";
    return [
      {
        id: "target_temperature",
        name: tName("targetTemperature"),
        desc: tDesc("descTargetTemperature"),
        type: "number",
        role: "level.temperature",
        write: true,
        min: range.min,
        max: range.max,
        unit,
        def: range.min,
        capabilityType: cap.type,
        capabilityInstance: cap.instance,
      },
    ];
  }

  // No usable schema — expose the raw payload so the user at least sees
  // the attempt and can report it. Stays JSON to avoid pretending we
  // understand the structure.
  return [
    {
      id: "target_temperature",
      name: tName("targetTemperature"),
      type: "string",
      role: "json",
      write: true,
      def: "",
      capabilityType: cap.type,
      capabilityInstance: cap.instance,
    },
  ];
}

/**
 * Map event capability (asynchronous OpenAPI-MQTT alarms — read-only).
 * Each event becomes a boolean indicator in the events/ channel
 * (lackWater, iceFull, bodyAppeared, dirtDetected, …).
 *
 * @param cap Cloud event capability
 */
function mapEvent(cap: CloudCapability): StateDefinition[] {
  const id = canonicalSyntheticId(cap.instance);
  // A known event is the synthetic path's datapoint: its name, explanation and
  // role (M5, N17); a genuinely unknown event is an alarm under Govee's name.
  const known = SYNTHETIC_STATE_META[id];
  return [
    {
      id,
      name: known ? tName(known.nameKey) : capabilityName(cap.instance),
      desc: known ? (known.descKey ? tDesc(known.descKey) : undefined) : capabilityDesc(cap.instance),
      type: "boolean",
      role: known?.role ?? "indicator.alarm",
      write: false,
      def: false,
      capabilityType: cap.type,
      capabilityInstance: cap.instance,
      channel: "events",
    },
  ];
}

/**
 * Whether a music mode carries a custom RGB colour in the ptReal LAN packet
 * (`33 05 01 <mode> R G B`). Spectrum + Rolling are colour-reactive; Energic,
 * Rhythm and any other mode use the device's own auto-colours.
 *
 * Keyed on the mode NAME, not its numeric value: Govee's music-mode values are
 * SKU-specific (the fleet has 0-based and 1-based SKUs — see A1), so a
 * value-based gate would append/withhold RGB on the wrong mode for a SKU whose
 * Spectrum/Rolling isn't at value 1/2. An unknown mode name (e.g. "Sprouting")
 * returns false — the safe default is to send no RGB rather than push bytes a
 * mode may not expect.
 *
 * @param name Music mode name from the capability option
 */
export function musicModeNameUsesRgb(name: string | undefined): boolean {
  if (typeof name !== "string") {
    return false;
  }
  const n = name.trim().toLowerCase();
  return n === "spectrum" || n === "rolling";
}

/**
 * A music-mode name reduced to letters and digits, lower case — Govee writes
 * the same mode as "PianoKeys" on one model and "Piano Keys" on another.
 *
 * @param name Mode name
 */
export function musicNameKey(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/**
 * The music modes a device declares in its Cloud `music_setting`, or [].
 *
 * @param device The device
 */
export function memberMusicModes(device: GoveeDevice): NamedCapabilityOption[] {
  const cap = (Array.isArray(device.capabilities) ? device.capabilities : []).find(
    c => c && c.type === GOVEE_CAP_TYPE.MUSIC_SETTING && c.instance === "musicMode",
  );
  return cap ? getMusicModeOptions(cap) : [];
}

/**
 * Ordered list of valid music-mode options from a music_setting capability.
 * Both the dropdown builder ({@link mapMusicSetting}) and the send path
 * (`sendMusicCommand` in state-change-router) resolve music modes through THIS
 * function, so the index→value mapping can never drift between what the user
 * selects and what is sent to the device.
 *
 * @param cap A music_setting capability
 * @returns The `musicMode` field's options (string name only), in API order
 */
export function getMusicModeOptions(cap: CloudCapability): NamedCapabilityOption[] {
  const fields = cap.parameters?.fields;
  if (!Array.isArray(fields)) {
    return [];
  }
  const modeField = fields.find(f => f && typeof f.fieldName === "string" && f.fieldName === "musicMode");
  if (!modeField?.options || !Array.isArray(modeField.options)) {
    return [];
  }
  return modeField.options.filter((o): o is NamedCapabilityOption => !!o && typeof o.name === "string");
}

/**
 * Map music_setting capability to user-friendly states.
 * Parses STRUCT fields into: mode dropdown, sensitivity slider, auto-color toggle.
 *
 * @param cap Cloud music_setting capability
 */
function mapMusicSetting(cap: CloudCapability): StateDefinition[] {
  const fields = cap.parameters?.fields;
  if (!Array.isArray(fields) || fields.length === 0) {
    // No field details from API — can't create usable states
    return [];
  }

  const states: StateDefinition[] = [];

  // Mode dropdown — only if API provides actual mode options. Index-based
  // (0 = "---" sentinel), consistent with every other dropdown; the device
  // value for index N is modeOptions[N-1].value, resolved at send time through
  // the SAME getMusicModeOptions() list so build and send never drift. The old
  // value-keyed scheme collided with the sentinel on 0-based SKUs, making the
  // first music mode unreachable (A1).
  const modeOptions = getMusicModeOptions(cap);
  if (modeOptions.length > 0) {
    states.push({
      id: "music_mode",
      name: tName("musicMode"),
      desc: tDesc("descMusicMode"),
      type: "string",
      role: "text",
      write: true,
      states: buildUniqueLabelMap(modeOptions),
      def: "0",
      capabilityType: cap.type,
      capabilityInstance: cap.instance,
    });
  }

  // Sensitivity slider
  const sensField = fields.find(f => f && typeof f.fieldName === "string" && f.fieldName === "sensitivity");
  if (sensField?.range) {
    states.push({
      id: "music_sensitivity",
      name: tName("musicSensitivity"),
      desc: tDesc("descMusicSensitivity"),
      type: "number",
      role: "level",
      write: true,
      min: sensField.range.min,
      max: sensField.range.max,
      unit: "%",
      def: sensField.range.max,
      capabilityType: cap.type,
      capabilityInstance: cap.instance,
    });
  }

  // Auto color toggle
  const autoColorField = fields.find(f => f && typeof f.fieldName === "string" && f.fieldName === "autoColor");
  if (autoColorField) {
    states.push({
      id: "music_auto_color",
      name: tName("musicAutoColor"),
      desc: tDesc("descMusicAutoColor"),
      type: "boolean",
      role: "switch",
      write: true,
      def: true,
      capabilityType: cap.type,
      capabilityInstance: cap.instance,
    });
  }

  // All music states belong to the music channel
  for (const s of states) {
    s.channel = "music";
  }
  return states;
}

/**
 * Apply device quirks to mapped state definitions.
 * Corrects wrong or missing API data (color temperature range, the unit of a brightness) for specific SKUs.
 *
 * @param sku Device model (e.g. "H60A1")
 * @param states State definitions to adjust
 * @param log Adapter logger — quirk-applied events land on debug.
 * @param registry This instance's device catalog
 */
export function applyQuirksToStates(
  sku: string,
  states: StateDefinition[],
  log: ioBroker.Logger,
  registry: DeviceRegistry,
): StateDefinition[] {
  const brightnessUnit = registry.getQuirks(sku)?.brightnessUnit;
  for (const state of states) {
    // Only where Govee names no unit; a unit it declares stays
    if (state.id === "brightness" && brightnessUnit && !state.unit) {
      state.unit = brightnessUnit;
      log.debug(`Quirk applied for ${sku}: brightness unit ${brightnessUnit}`);
    }
    if (state.id === "color_temperature") {
      const quirk = registry.getQuirks(sku)?.colorTempRange;
      if (!quirk) {
        continue;
      }
      const corrected = registry.applyColorTempQuirk(sku, state.min ?? quirk.min, state.max ?? quirk.max);
      if (corrected.min !== state.min || corrected.max !== state.max) {
        log.debug(
          `Quirk applied for ${sku}: color_temperature range ${state.min}-${state.max}K → ${corrected.min}-${corrected.max}K`,
        );
      }
      state.min = corrected.min;
      state.max = corrected.max;
      state.def = corrected.min;
    }
  }
  return states;
}

/** Known Govee API unit strings → ioBroker units */
const UNIT_MAP: Record<string, string> = {
  "unit.percent": "%",
  "unit.kelvin": "K",
  "unit.celsius": "°C",
  "unit.fahrenheit": "°F",
  // The temperature_setting STRUCT names its unit like this (H7131 capture).
  Celsius: "°C",
  Fahrenheit: "°F",
};

/**
 * The unit a temperature_setting declares. Govee puts it in a STRUCT FIELD
 * with a `defaultValue`, not in `cap.parameters.unit` — reading the latter
 * silently labelled a 5-30 °C heater as °F (H7131 capture, issue #47 sweep).
 *
 * @param cap Cloud temperature_setting capability
 */
function temperatureUnit(cap: CloudCapability): string | undefined {
  const fields = cap.parameters?.fields;
  const unitField = fields?.find(f => f && f.fieldName === "unit");
  const declared = typeof unitField?.defaultValue === "string" ? unitField.defaultValue : undefined;
  // Second source: some payloads carry the unit on the `temperature` field
  // itself (`unit.celsius`) instead of declaring a separate `unit` field.
  const onTemperature = fields?.find(f => f && f.fieldName === "temperature")?.unit;
  // Nothing declared → no unit: an invented "°F" labelled the only recorded
  // heater (5–30, declared °C) wrongly — the mapper invents no unit, like no limit.
  return normalizeUnit(declared) ?? normalizeUnit(onTemperature) ?? normalizeUnit(cap.parameters?.unit);
}

/**
 * Whether a temperature_setting's numbers are in °F: the unit Govee declares for it, else the catalog's
 * `platformTempUnit` quirk; nothing declared and no quirk is °C (GV-11, krobi 2026-10-07: temperatures always in °C).
 *
 * @param cap The device's temperature_setting capability
 * @param platformFahrenheit Whether the catalog marks the model as reporting °F
 */
export function targetTemperatureInFahrenheit(cap: CloudCapability | undefined, platformFahrenheit: boolean): boolean {
  const declared = cap ? temperatureUnit(cap) : undefined;
  return declared ? declared === "°F" : platformFahrenheit;
}

/**
 * °F → °C, one decimal.
 *
 * @param f Degrees Fahrenheit
 */
export function fahrenheitToCelsius(f: number): number {
  return Math.round((((f - 32) * 5) / 9) * 10) / 10;
}

/**
 * °C → whole °F, the step a Govee heater takes.
 *
 * @param c Degrees Celsius
 */
export function celsiusToFahrenheit(c: number): number {
  return Math.round((c * 9) / 5 + 32);
}

/**
 * The target temperature in °C (GV-11): a range Govee gives in °F becomes °C, and the unit is stated.
 *
 * @param stateDefs The device's state definitions
 * @param device The device
 * @param registry This instance's device catalog
 */
function targetTemperatureInCelsius(stateDefs: StateDefinition[], device: GoveeDevice, registry: DeviceRegistry): void {
  const def = stateDefs.find(d => d.id === "target_temperature" && d.type === "number");
  if (!def) {
    return;
  }
  const cap = device.capabilities.find(c => c.type === GOVEE_CAP_TYPE.TEMPERATURE_SETTING);
  if (targetTemperatureInFahrenheit(cap, registry.getQuirks(device.sku)?.platformTempUnit === "F")) {
    for (const key of ["min", "max", "def"] as const) {
      const value = def[key];
      if (typeof value === "number") {
        def[key] = fahrenheitToCelsius(value);
      }
    }
  }
  def.unit = "°C";
}

/**
 * `/device/state` target temperatures in °C (GV-11): a value the answer marks as Fahrenheit, or one without a unit
 * of a device whose target temperature is in °F, becomes °C.
 *
 * @param caps One `/device/state` answer
 * @param fahrenheit Whether the device's target temperature is in °F (`targetTemperatureInFahrenheit`)
 */
export function targetReadingsToCelsius(caps: CloudStateCapability[], fahrenheit: boolean): CloudStateCapability[] {
  return caps.map(cap => {
    if (cap?.type !== GOVEE_CAP_TYPE.TEMPERATURE_SETTING) {
      return cap;
    }
    const raw = cap.state?.value;
    const direct = coerceNum(raw);
    if (direct !== null) {
      return fahrenheit ? { ...cap, state: { value: fahrenheitToCelsius(direct) } } : cap;
    }
    if (typeof raw !== "object" || raw === null) {
      return cap;
    }
    const struct = raw as Record<string, unknown>;
    const unit = struct.unit ?? struct.temperatureUnit;
    const inFahrenheit = typeof unit === "string" ? /^f/i.test(unit) || unit === "unit.fahrenheit" : fahrenheit;
    if (!inFahrenheit) {
      return cap;
    }
    const value: Record<string, unknown> = { ...struct };
    for (const key of ["targetTemperature", "temperature", "temp"]) {
      const n = coerceNum(struct[key]);
      if (n !== null) {
        value[key] = fahrenheitToCelsius(n);
      }
    }
    return { ...cap, state: { value } };
  });
}

/**
 * Normalize Govee API unit string to ioBroker standard
 *
 * @param unit Raw unit string from API
 */
function normalizeUnit(unit?: string): string | undefined {
  if (!unit) {
    return undefined;
  }
  return UNIT_MAP[unit] ?? unit;
}

/**
 * Sanitize a string for use as ioBroker state ID
 *
 * @param str Input string to sanitize
 */
function sanitizeId(str: string): string {
  return str
    .replace(/([a-z])([A-Z])/g, "$1_$2")
    .replace(/[^a-zA-Z0-9_]/g, "_")
    .toLowerCase();
}

/** The eleven languages every ioBroker translation object carries. */
const LANGUAGES = ["en", "de", "ru", "pt", "nl", "fr", "it", "es", "pl", "uk", "zh-cn"] as const;

/**
 * Govee capability instances the adapter has a proper translation for. Anything
 * not listed falls back to {@link capabilityName}'s vendor-text form.
 *
 * The list is written for the WHOLE Govee range, not for one household — a
 * humidifier's warm mist and a fan's oscillation belong here even where nobody
 * we know owns one.
 */
const CAPABILITY_NAME_KEYS: Record<string, I18nKey> = {
  // Names the adapter already owns from its LAN defaults — a cloud-only device
  // must not end up with a different label for the same datapoint. That was
  // measured: `control.brightness` read "Brightness" on the two cloud-only
  // devices and the translated name everywhere else.
  brightness: "brightness",
  powerSwitch: "power",
  gradientToggle: "capGradientToggle",
  dreamViewToggle: "capDreamViewToggle",
  nightlightToggle: "capNightlightToggle",
  oscillationToggle: "capOscillationToggle",
  thermostatToggle: "capThermostatToggle",
  warmMistToggle: "capWarmMistToggle",
  airDeflectorToggle: "capAirDeflectorToggle",
  nightlightScene: "capNightlightScene",
  presetScene: "capPresetScene",
  fanSpeed: "capFanSpeed",
  humidity: "capHumidity",
  // The light zones and the fan of the combination devices — a ceiling-fan
  // light (H1310) and a floor lamp with two lit parts (H607C). Captures show
  // them since issue #15/#40; until 2026-09-12 they reached the tree with
  // Govee's own wording in all eleven languages because no fixture carried them.
  mainLightToggle: "capMainLightToggle",
  backgroundLightToggle: "capBackgroundLightToggle",
  fanToggle: "capFanToggle",
  fanSpeedMode: "capFanSpeedMode",
  reverseAirflowToggle: "capReverseAirflowToggle",
  pillarLightToggle: "capPillarLightToggle",
  baseLightToggle: "capBaseLightToggle",
  // Documented instances of the air conditioner, ice maker, dual smart plug,
  // two-sided lamp and HDMI sync box (audit C13) — until 2.40.0 they reached
  // the tree with Govee's own wording in all eleven languages.
  swingLeafToggle: "capSwingLeafToggle",
  precoolToggle: "capPrecoolToggle",
  iceMakingToggle: "capIceMakingToggle",
  socketToggle1: "capSocketToggle1",
  socketToggle2: "capSocketToggle2",
  leftLightToggle: "capLeftLightToggle",
  rightLightToggle: "capRightLightToggle",
  hdmiSource: "capHdmiSource",
  airQuality: "capAirQuality",
  filterLifeTime: "capFilterLifeTime",
};

/**
 * Govee capability instances with something to explain beyond their name — what
 * confirms a command, what a value is measured against, which sibling datapoint
 * belongs to it. A capability with nothing to add gets no sentence repeating its
 * name; such an omission stands in `test/self-explaining.json` with krobi's
 * grant in the fleet register — the gate D08 blocks on a datapoint that is in
 * neither place, and on an entry without a grant.
 */
const CAPABILITY_DESC_KEYS: Record<string, I18nKey> = {
  brightness: "descBrightness",
  humidity: "descTargetHumidity",
  gradientToggle: "descGradientToggle",
  dreamViewToggle: "descDreamViewToggle",
  airQuality: "descAirQuality",
  filterLifeTime: "descFilterLifeTime",
  oscillationToggle: "descOscillationToggle",
  nightlightToggle: "descNightlightToggle",
  nightlightScene: "descNightlightScene",
  // What the name alone does not say: which way a ceiling fan blows, which part
  // of a two-zone lamp or a ceiling-fan light a switch belongs to, that the speed
  // steps are the model's own, and that "warm mist" means the humidifier heats
  // the water.
  reverseAirflowToggle: "descReverseAirflowToggle",
  pillarLightToggle: "descPillarLightToggle",
  baseLightToggle: "descBaseLightToggle",
  mainLightToggle: "descMainLightToggle",
  backgroundLightToggle: "descBackgroundLightToggle",
  fanToggle: "descFanToggle",
  fanSpeedMode: "descFanSpeedMode",
  warmMistToggle: "descWarmMistToggle",
  // `control.scene` reaches no fixture (no capture shows a device reporting
  // `mode/presetScene`), so a self-explaining entry for it would be a pattern
  // matching nothing — which the D08 gate reports in its own right. It gets the
  // explanation instead (audit 2026-09-12); until 3.3.0 `mapMode` never asked
  // this table, so the sentence existed and reached no datapoint.
  presetScene: "descPresetScene",
};

/**
 * The explanation for a Govee capability, or undefined where its name says it all.
 *
 * @param instance Govee capability instance, e.g. `gradientToggle`
 */
function capabilityDesc(instance: string): ioBroker.StringOrTranslated | undefined {
  const key = CAPABILITY_DESC_KEYS[instance];
  return key ? tDesc(key) : undefined;
}

/**
 * The display name for a Govee capability.
 *
 * Known instances get a real translation. An unknown one keeps the vendor's own
 * wording — but as a translation OBJECT carrying that wording in every language,
 * not as a bare string. Two reasons: `common.name` is a translation object
 * fleet-wide, and the live-tree check can then tell "vendor term, untranslatable"
 * apart from "someone forgot to translate this" instead of reporting both.
 *
 * @param instance Govee capability instance, e.g. `gradientToggle`
 */
function capabilityName(instance: string): ioBroker.StringOrTranslated {
  const key = CAPABILITY_NAME_KEYS[instance];
  if (key) {
    return tName(key);
  }
  const vendorText = humanize(instance);
  return LANGUAGES.reduce<Record<string, string>>((acc, lang) => {
    acc[lang] = vendorText;
    return acc;
  }, {}) as ioBroker.StringOrTranslated;
}

/**
 * Convert camelCase to human-readable name
 *
 * @param str camelCase input string
 */
function humanize(str: string): string {
  // Order: first underscore → space, then camelCase split, then trim +
  // uppercase the first character. Previously leading-underscore IDs
  // (e.g. `_segment_color`) became ` segment color` with a leading space
  // and no capitalization (^\w matches a space, not a word char).
  return str
    .replace(/_/g, " ")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .trim()
    .replace(/^./, c => c.toUpperCase());
}

/** Mapped Cloud state value: state ID + converted value */
export interface CloudStateValue {
  /** State ID in control/ channel (e.g. "power", "brightness", "gradient_toggle") */
  stateId: string;
  /** Converted value ready for ioBroker setState */
  value: ioBroker.StateValue;
  /**
   * The channel the value belongs to, where the id alone is ambiguous — a
   * setpoint (`control`) and a reading (`sensor`) can share an id (audit C12).
   * Absent: the channel map of the state manager decides.
   */
  channel?: string;
  /** When the device measured it (ms epoch), where the source says so (D9). */
  ts?: number;
}

/**
 * Map a Cloud device state capability to a state ID + converted value.
 * Uses the same ID logic as mapCapabilities so IDs always match.
 *
 * @param cap Cloud state capability with current value
 */
export function mapCloudStateValue(cap: CloudStateCapability): CloudStateValue | null {
  if (!cap || typeof cap.type !== "string" || typeof cap.instance !== "string") {
    return null;
  }
  const shortType = cap.type.replace("devices.capabilities.", "");
  const raw = cap.state?.value;
  // Govee's "" is "no statement", not a value: a light not in white mode
  // reports lightScene:"" and gradientToggle:"" (H61A8 capture), a sensor with
  // no reading sensorTemperature:"" (#18). coerceNum already drops it; the
  // boolean and string branches turned it into `false` / "" on the datapoint.
  if (raw === undefined || raw === null || raw === "") {
    return null;
  }

  switch (shortType) {
    case "on_off":
      return { stateId: "power", value: coerceBool(raw) };

    case "range": {
      const n = coerceNum(raw);
      if (n === null) {
        return null;
      }
      // The channel travels with the value: `range/humidity` (setpoint) and
      // `property/sensorHumidity` (reading) share the id `humidity` (audit C12).
      return { stateId: sanitizeId(cap.instance), value: n, channel: "control" };
    }

    case "color_setting":
      if (cap.instance === "colorRgb") {
        const num = coerceNum(raw) ?? 0;
        return {
          stateId: "color_rgb",
          value: rgbToHex((num >> 16) & 0xff, (num >> 8) & 0xff, num & 0xff),
        };
      }
      if (cap.instance.includes("colorTem")) {
        const n = coerceNum(raw);
        // 0 = "not in white-light mode" — the convention the MQTT status path
        // applies as well (parseMqttStateUpdate drops colorTemInKelvin 0).
        if (n === null || n <= 0) {
          return null;
        }
        return { stateId: "color_temperature", value: n };
      }
      return null;

    case "toggle":
      return { stateId: sanitizeId(cap.instance), value: coerceBool(raw) };

    case "mode":
      // Mirror mapMode: every `mode` instance has a datapoint, so every one
      // has a value. Dropping all but presetScene threw away the
      // `nightlightScene` value the captures carry (issue #47 sweep).
      if (typeof cap.instance !== "string") {
        return null;
      }
      return {
        stateId: cap.instance === "presetScene" ? "scene" : sanitizeId(cap.instance),
        value: safeStringify(raw),
      };

    case "dynamic_scene":
      // No datapoint takes this value. The scene dropdowns are keyed by INDEX
      // (buildUniqueLabelMap: "0" = ---, "1".."n"), so a raw Govee value can
      // never match a key — and every capture of this endpoint carries ""
      // here anyway (H61A8, H7143). Until a capture shows the shape of an
      // active scene there is nothing to resolve; snapshot never had a status
      // at all (its real state id is snapshot_cloud — B12).
      return null;

    case "work_mode": {
      // Govee sends `{workMode, modeValue}` and BOTH halves matter — the level
      // is not "MQTT only" as this comment used to claim; the real H7143
      // response in `issue47-fixtures/get_device_state.json` carries it. The
      // level rides along in `mapCloudStateValues`, which is what the writers
      // call; this function keeps its one-result shape for its own callers.
      const struct = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : undefined;
      const n = coerceNum(struct ? struct.workMode : raw);
      if (n === null) {
        return null;
      }
      return { stateId: "work_mode", value: safeStringify(n) };
    }

    case "temperature_setting": {
      // STRUCT: { targetTemperature: <number>, temperatureUnit?: ... }
      // — fall back to direct number for adapters that simplify.
      const direct = coerceNum(raw);
      if (direct !== null) {
        return { stateId: "target_temperature", value: direct };
      }
      if (typeof raw === "object" && raw !== null) {
        const struct = raw as Record<string, unknown>;
        const temp = struct.targetTemperature ?? struct.temperature ?? struct.temp;
        const n = coerceNum(temp);
        if (n !== null) {
          return { stateId: "target_temperature", value: n };
        }
      }
      return null;
    }

    case "event": {
      const value = eventStateValue(cap.instance, raw);
      if (value === null) {
        return null;
      }
      return { stateId: canonicalSyntheticId(cap.instance), value, channel: "events" };
    }

    case "music_setting": {
      // Govee's mode VALUE from the STRUCT; the dropdown key is its position in the
      // declared list, which only mapCloudStateValues can look up (audit DRY-7).
      const mode =
        typeof raw === "object" && raw !== null ? coerceNum((raw as Record<string, unknown>).musicMode) : null;
      return mode === null ? null : { stateId: "music_mode", value: mode };
    }

    case "property": {
      const n = coerceNum(raw);
      if (n === null) {
        return null;
      }
      return { stateId: canonicalSyntheticId(cap.instance), value: n, channel: "sensor" };
    }

    default:
      return null;
  }
}

/**
 * `/device/state` readings of a model whose platform API reports temperature
 * in °F (catalog quirk `platformTempUnit`, audit M18) → °C, one decimal. Only
 * `property/sensorTemperature`; everything else passes unchanged.
 *
 * @param caps One `/device/state` answer
 */
export function platformReadingsToCelsius(caps: CloudStateCapability[]): CloudStateCapability[] {
  return caps.map(cap => {
    if (cap?.type !== "devices.capabilities.property" || cap.instance !== "sensorTemperature") {
      return cap;
    }
    const f = coerceNum(cap.state?.value);
    if (f === null) {
      return cap;
    }
    return { ...cap, state: { value: fahrenheitToCelsius(f) } };
  });
}

/** How much better one unit must fit than the other (°C) — homebridge-govee's margin (v11.30.0, #1269). */
const UNIT_FIT_MARGIN_C = 0.5;
/**
 * How far the fitting unit may still lie from the account's reading (°C). Both numbers are Govee's last measurement
 * of the same sensor; one that is further off is another measurement and proves no unit.
 */
const UNIT_FIT_TOLERANCE_C = 2;

/**
 * Whether a `/device/state` temperature came in °F, judged against the account list's reading of the same device,
 * which is always °C. Govee's OpenAPI sends `sensorTemperature` in a unit it does not name (homebridge-govee #1269:
 * `tem: 3050` beside `86.9` at the same moment). °F only when that reading is current, the number fits it in °F
 * and clearly worse in °C; otherwise the number keeps its unit (GV-11: °C unless the catalogue says °F).
 *
 * @param caps      One `/device/state` answer
 * @param reference The account's reading of the device, if the account list carried one
 * @param now       Current time (ms epoch)
 */
export function cloudTemperatureInFahrenheit(
  caps: CloudStateCapability[],
  reference: AccountTemperature | undefined,
  now: number,
): boolean {
  if (!reference || !isSensorDataFresh(reference.at, reference.uploadRate, now)) {
    return false;
  }
  const cap = caps.find(c => c?.type === "devices.capabilities.property" && c.instance === "sensorTemperature");
  const value = coerceNum(cap?.state?.value);
  if (value === null) {
    return false;
  }
  const asCelsius = Math.abs(value - reference.celsius);
  const asFahrenheit = Math.abs(((value - 32) * 5) / 9 - reference.celsius);
  return asFahrenheit <= UNIT_FIT_TOLERANCE_C && asFahrenheit + UNIT_FIT_MARGIN_C < asCelsius;
}

/**
 * Plan the per-state writes for a list of synthesised Cloud-state
 * capabilities. Used by the App-API poll and the OpenAPI-MQTT event
 * handler (both call into `applyCloudCapabilities` on the adapter side).
 *
 * Returns the resolved `(stateId, value)` pairs for capabilities that:
 *   - decode via `mapCloudStateValue` to a non-null result, AND
 *   - aren't shadowed by the LAN-state set when the device is LAN-capable
 *     (lights with `lanIp` shouldn't have their LAN sub-second updates
 *      overwritten by a Cloud-source value).
 *
 * Pure function — no adapter state, no I/O — so the LAN-shadow logic is
 * unit-testable independent of the live state-write pipeline.
 *
 * @param caps Capabilities to consider
 * @param hasLanIp Whether the target device has a known LAN IP
 * @param lanStateIds Default-LAN state IDs that LAN delivers authoritatively
 * @param declared The device's declared capabilities, for work_mode level typing
 * @param range The device's colour-temperature range for the table colours ({@link colorTableRange})
 */
export function planCloudCapabilityWrites(
  caps: CloudStateCapability[],
  hasLanIp: boolean,
  lanStateIds: ReadonlySet<string>,
  declared?: readonly CloudCapability[],
  range?: Readonly<{ min: number; max: number }>,
): CloudStateValue[] {
  const writes: CloudStateValue[] = [];
  if (!Array.isArray(caps)) {
    return writes;
  }
  // Flattened on purpose: one capability can now carry two datapoints
  // (work_mode → mode + level), and the LAN-shadow rule below has to be
  // applied per RESULT, not per capability. Keeping it a single loop also
  // keeps that rule at one nesting level.
  for (const cap of caps) {
    for (const mapped of mapCloudStateValues(cap, declared)) {
      if (hasLanIp && lanStateIds.has(mapped.stateId)) {
        continue;
      }
      writes.push(typeof cap?.ts === "number" ? { ...mapped, ts: cap.ts } : mapped);
    }
  }
  return hasLanIp ? writes : withCloudColorMode(caps, writes, range);
}

/**
 * The colour mode of a cloud state answer (GV-32): `colorRgb` and `colorTemperatureK` are two capabilities, so the mode
 * is decided over the whole list — only when both carry a number (Govee's `""` says nothing). The per-capability
 * values of the two datapoints are replaced by the mode's; the other datapoint gets `null`.
 *
 * @param caps The capabilities of one answer
 * @param values Their mapped values
 * @param range The device's colour-temperature range for the table colours ({@link colorTableRange})
 * @returns The values with the colour mode applied
 */
export function withCloudColorMode(
  caps: readonly CloudStateCapability[],
  values: CloudStateValue[],
  range?: Readonly<{ min: number; max: number }>,
): CloudStateValue[] {
  const raw = (pick: (instance: string) => boolean): number | null => {
    const cap = caps.find(c => c && typeof c.instance === "string" && pick(c.instance));
    const v = cap?.state?.value;
    return typeof v === "number" && Number.isFinite(v) ? v : null;
  };
  const rgb = raw(i => i === "colorRgb");
  const kelvin = raw(i => i.includes("colorTem"));
  if (rgb === null || kelvin === null) {
    return values;
  }
  const mode = colorModeOf({ r: (rgb >> 16) & 0xff, g: (rgb >> 8) & 0xff, b: rgb & 0xff }, kelvin, range);
  return [
    ...values.filter(v => v.stateId !== "color_rgb" && v.stateId !== "color_temperature"),
    { stateId: "color_rgb", value: mode.colorRgb },
    { stateId: "color_temperature", value: mode.colorTemperature },
  ];
}

/**
 * Every datapoint one cloud-state capability carries.
 *
 * Only `work_mode` yields more than one: Govee's `/device/state` returns the
 * whole struct, and dropping `modeValue` left the level datapoint on its
 * default while the mode updated (issue #47).
 *
 * A value for a datapoint with a value list is kept only when the list the
 * builder makes from the DECLARED capability carries it — the same builder,
 * so the two cannot disagree. Until 3.1.0 any number Govee sent landed in the
 * dropdown (a fan-speed mode showed `50`, a level in Auto mode `0`), a value no
 * label explains and no command can send back.
 *
 * @param cap      One capability from the cloud-state response
 * @param declared The device's declared capabilities, if the caller has them
 */
export function mapCloudStateValues(
  cap: CloudStateCapability,
  declared?: readonly CloudCapability[],
): CloudStateValue[] {
  const values = cloudStateValuesOf(cap, declared);
  const own = declared?.find(c => c.type === cap.type && c.instance === cap.instance);
  if (!own) {
    return values;
  }
  const lists = new Map<string, Record<string, string>>();
  for (const def of mapSingleCapability(own) ?? []) {
    if (def.states) {
      lists.set(def.id, def.states);
    }
  }
  return values.filter(v => {
    const list = lists.get(v.stateId);
    return list === undefined || safeStringify(v.value) in list;
  });
}

/**
 * {@link mapCloudStateValues} before the value-list check.
 *
 * @param cap      One capability from the cloud-state response
 * @param declared The device's declared capabilities, if the caller has them
 */
function cloudStateValuesOf(cap: CloudStateCapability, declared?: readonly CloudCapability[]): CloudStateValue[] {
  const primary = mapCloudStateValue(cap);
  if (!primary) {
    return [];
  }
  if (primary.stateId === "music_mode") {
    // The dropdown is keyed by position (mapMusicSetting: 1..N, 0 = "---"), Govee answers the
    // mode's value — translated through the SAME getMusicModeOptions() list the send path uses.
    // Until 3.1.0 the value itself was written: on a 0-based list Govee's 1 showed the first mode.
    const own = declared?.find(c => c.type === cap.type && c.instance === cap.instance);
    const index = own ? getMusicModeOptions(own).findIndex(o => coerceNum(o.value) === primary.value) : -1;
    return index < 0 ? [] : [{ ...primary, value: String(index + 1) }];
  }
  if (primary.stateId === "target_temperature") {
    // The heater's STRUCT answer carries `autoStop` next to the temperature (C-O2).
    const struct = cap.state?.value;
    const autoStop =
      typeof struct === "object" && struct !== null ? coerceNum((struct as Record<string, unknown>).autoStop) : null;
    return autoStop === null ? [primary] : [primary, { stateId: "auto_stop", value: safeStringify(autoStop) }];
  }
  if (primary.stateId !== "work_mode") {
    return [primary];
  }
  const raw = cap.state?.value;
  if (typeof raw !== "object" || raw === null) {
    return [primary];
  }
  const level = coerceNum((raw as Record<string, unknown>).modeValue);
  if (level === null) {
    return [primary];
  }
  // The state response carries no `parameters` (measured). Whether the level
  // datapoint is a dropdown, a number or absent is decided by the DECLARED
  // capability, which lives on the device — the same decision the builder
  // made. With none in hand, assume the common case.
  const kind = declared
    ? modeLevelKind(
        declared
          .find(c => c.type === cap.type && c.instance === cap.instance)
          ?.parameters?.fields?.find(f => f && f.fieldName === "modeValue"),
      )
    : "dropdown";
  if (kind === "none") {
    return [primary];
  }
  return [primary, { stateId: "mode_value", value: kind === "number" ? level : safeStringify(level) }];
}

/**
 * The shape the `mode_value` datapoint was built with (`mapWorkMode`): a dropdown or a number from
 * the level options, a number from a bare range, and no datapoint at all where every mode carries
 * only a default (H7121 — the level IS the mode) or no level is declared.
 *
 * @param field the declared `modeValue` field of the work-mode capability
 * @returns the datapoint's shape, or `none` when the builder created none
 */
function modeLevelKind(field: CapabilityField | undefined): "dropdown" | "number" | "none" {
  if (field?.options && field.options.length > 0) {
    return classifyModeLevels(field.options).kind;
  }
  return field?.range ? "number" : "none";
}

/**
 * Scene-dropdown rules — three states with identical shape (dropdown over a
 * device-content array, capabilityType `dynamic_scene`). Adding a new
 * scene-style dropdown means: append one entry here. The 8 other Cloud-derived
 * states (scene_speed, refresh_cloud, snapshot_local/save/delete, info.tier)
 * have genuinely different shapes and stay inline — not the same anti-pattern.
 */
const SCENE_DROPDOWN_RULES: ReadonlyArray<{
  id: string;
  cap: "lightScene" | "diyScene" | "snapshot";
  nameKey: Parameters<typeof tName>[0];
  descKey?: Parameters<typeof tDesc>[0];
  channel: "scenes" | "snapshots";
  source: (d: GoveeDevice) => { name: string }[];
}> = [
  {
    id: "light_scene",
    cap: "lightScene",
    nameKey: "lightScene",
    descKey: "descLightScene",
    channel: "scenes",
    source: d => d.scenes,
  },
  {
    id: "diy_scene",
    cap: "diyScene",
    nameKey: "diyScene",
    descKey: "descDiyScene",
    channel: "scenes",
    source: d => d.diyScenes,
  },
  {
    id: "snapshot_cloud",
    cap: "snapshot",
    nameKey: "cloudSnapshot",
    descKey: "cloudSnapshotDesc",
    channel: "snapshots",
    source: d => d.snapshots,
  },
];

/**
 * The colour-temperature range a device's Cloud capability declares, or null.
 *
 * @param device The device
 */
export function declaredColorTempRange(device: GoveeDevice): { min: number; max: number } | null {
  const caps = Array.isArray(device.capabilities) ? device.capabilities : [];
  const cap = caps.find(
    c =>
      c &&
      c.type === "devices.capabilities.color_setting" &&
      typeof c.instance === "string" &&
      c.instance.includes("colorTem"),
  );
  return usableRange(cap?.parameters?.range);
}

/**
 * The range a colour from Govee's colour-temperature table is checked against (GV-32), like the app's
 * `KelvinConfig.i`: the range the device declares, else the app's default 2000–9000 K, and the catalog quirk over both.
 *
 * @param device The device
 * @param registry This instance's device catalog
 */
export function colorTableRange(device: GoveeDevice, registry: DeviceRegistry): { min: number; max: number } {
  const own = declaredColorTempRange(device) ?? DEFAULT_COLOR_TABLE_RANGE;
  return registry.applyColorTempQuirk(device.sku, own.min, own.max);
}

/**
 * The brightness range a device's Cloud capability declares, or null — Govee
 * declares 1–100 where the LAN default says 0–100 (fleet rule D16: a limit the
 * device reports is the datapoint's limit).
 *
 * @param device The device
 */
export function declaredBrightnessRange(device: GoveeDevice): { min: number; max: number } | null {
  const caps = Array.isArray(device.capabilities) ? device.capabilities : [];
  const cap = caps.find(c => c && c.type === "devices.capabilities.range" && c.instance === "brightness");
  return usableRange(cap?.parameters?.range);
}

/**
 * The brightness range a device's Cloud capability declares for one segment
 * (`segmentedBrightness`, field `brightness`), or null — H6172 declares 1–100,
 * most strips 0–100 (fleet rule D16).
 *
 * @param device The device
 */
export function declaredSegmentBrightnessRange(device: GoveeDevice): { min: number; max: number } | null {
  const caps = Array.isArray(device.capabilities) ? device.capabilities : [];
  const cap = caps.find(c => c && c.instance === "segmentedBrightness");
  const fields = Array.isArray(cap?.parameters?.fields) ? cap.parameters.fields : [];
  return usableRange(fields.find(f => f && f.fieldName === "brightness")?.range);
}

/**
 * A declared range with a number on both ends and the minimum below the maximum, or null.
 *
 * @param range The capability's `parameters.range`
 */
function usableRange(range: { min?: unknown; max?: unknown } | undefined): { min: number; max: number } | null {
  if (!range || typeof range.min !== "number" || typeof range.max !== "number" || range.min >= range.max) {
    return null;
  }
  return { min: range.min, max: range.max };
}

/**
 * Build LAN-owned state definitions for a device. Returns the four
 * lan-default states (power/brightness/colorRgb/colorTemperature) with quirks
 * applied, or [] for devices without a LAN address (sensors, appliances,
 * groups).
 *
 * Phase architecture: belongs to the LAN phase. Called when a device becomes
 * visible via LAN discovery or is loaded with a lanIp from the cache.
 *
 * @param device Govee device
 * @param log Adapter logger — forwarded to applyQuirksToStates.
 * @param registry This instance's device catalog
 */
export function buildLanStateDefs(
  device: GoveeDevice,
  log: ioBroker.Logger,
  registry: DeviceRegistry,
): StateDefinition[] {
  if (!device.lanIp) {
    return [];
  }
  return applyOwnRanges(getDefaultLanStates(), device, log, registry);
}

/**
 * Give the colour-temperature and brightness definitions in `stateDefs` the
 * range of THIS device: the one its Cloud capability declares (H6076:
 * 2200–6500, issue #44 — the LAN default 2000–9000 is Govee's generic LAN
 * range, not this lamp's; audit M7/N19; brightness 1–100 where the LAN default
 * says 0–100, fleet rule D16), then the catalog quirk, which still wins. The
 * one rule for a light's own datapoint and for a group's intersection.
 *
 * @param stateDefs Definitions (changed in place, returned)
 * @param device The device whose range applies
 * @param log Adapter logger — forwarded to applyQuirksToStates
 * @param registry This instance's device catalog
 */
function applyOwnRanges(
  stateDefs: StateDefinition[],
  device: GoveeDevice,
  log: ioBroker.Logger,
  registry: DeviceRegistry,
): StateDefinition[] {
  const declared = declaredColorTempRange(device);
  if (declared) {
    const ct = stateDefs.find(d => d.id === "color_temperature");
    if (ct) {
      ct.min = declared.min;
      ct.max = declared.max;
      ct.def = declared.min;
    }
  }
  const brightness = declaredBrightnessRange(device);
  if (brightness) {
    const b = stateDefs.find(d => d.id === "brightness");
    if (b) {
      b.min = brightness.min;
      b.max = brightness.max;
      b.def = brightness.min;
    }
  }
  applyQuirksToStates(device.sku, stateDefs, log, registry);
  return stateDefs;
}

/**
 * The range of `id` (colour temperature or brightness) every member can take —
 * the largest minimum and the smallest maximum of the members' own ranges, or
 * null when they do not overlap. A group offering more sent values outside a
 * member's range to it (Cloud members get no LAN clamp).
 *
 * @param members The controllable members
 * @param id The LAN-default state whose range is shared
 * @param log Adapter logger
 * @param registry This instance's device catalog
 */
function sharedRange(
  members: GoveeDevice[],
  id: string,
  log: ioBroker.Logger,
  registry: DeviceRegistry,
): { min: number; max: number } | null {
  let min = -Infinity;
  let max = Infinity;
  for (const member of members) {
    const own = applyOwnRanges(getDefaultLanStates(), member, log, registry).find(d => d.id === id);
    min = Math.max(min, own?.min ?? -Infinity);
    max = Math.min(max, own?.max ?? Infinity);
  }
  return Number.isFinite(min) && Number.isFinite(max) && min <= max ? { min, max } : null;
}

/**
 * The trust tier of a real device, in its `info` channel (3.3.0, krobi 2026-10-27: no folder of its own for it).
 * Groups get none (no group handler; Pattern 33). Until 3.2.1 it was `diag.tier`; `migrateLegacyDiagnostics`
 * moves it and removes the `diag` channel.
 *
 * @param tierDef Initial value for the info.tier state
 */
function buildDiagStateDefs(tierDef: string): StateDefinition[] {
  const defs: StateDefinition[] = [];
  defs.push({
    id: "tier",
    name: tName("deviceTier"),
    desc: tDesc("descDeviceTier"),
    type: "string",
    role: "text",
    write: false,
    def: tierDef,
    states: {
      verified: resolveLabel("deviceTierVerified"),
      reported: resolveLabel("deviceTierReported"),
      seed: resolveLabel("deviceTierSeed"),
      unknown: resolveLabel("deviceTierUnknown"),
    },
    capabilityType: "local",
    capabilityInstance: "diagnosticsTier",
    channel: "info",
  });
  return defs;
}

/**
 * The capability instances the catalog marks as acknowledged-but-ignored for
 * a SKU (quirk `ignoredCloudCapabilities`) — empty when there are none.
 *
 * @param sku Govee SKU
 * @param registry Device catalog of this instance
 */
export function ignoredCloudCapabilities(sku: string, registry: DeviceRegistry): ReadonlySet<string> {
  return new Set(registry.getQuirks(sku)?.ignoredCloudCapabilities ?? []);
}

/**
 * Build Cloud-owned state definitions for a device — everything that needs
 * Cloud capabilities or local synthetic decoration. Excludes LAN-default IDs
 * (the LAN phase owns those). Returns intersection state for BaseGroup
 * devices.
 *
 * Phase architecture: belongs to the Cloud phase. Called when capabilities for
 * a device become available from the cache or a fresh cloud load.
 *
 * @param device Govee device
 * @param log Adapter logger — forwarded to mapCapabilities / applyQuirksToStates.
 * @param registry This instance's device catalog (quirks)
 * @param localSnapshots Optional local snapshot names
 * @param memberDevices Resolved member devices (only for BaseGroup)
 */
export function buildCloudStateDefs(
  device: GoveeDevice,
  log: ioBroker.Logger,
  registry: DeviceRegistry,
  localSnapshots?: { name: string }[],
  memberDevices?: GoveeDevice[],
): StateDefinition[] {
  if (isAppGroup(device)) {
    return buildGroupStateDefs(memberDevices || [], log, registry);
  }

  // Per-SKU quirk: brokenPlatformApi → don't trust the platform-cap tree.
  // Skip capability-derived defs AND the scene/snapshot dropdowns (they're
  // gated by hasDynamicSceneCapability which reads device.capabilities, i.e.
  // the same untrusted source). LAN-phase still creates power / brightness /
  // colorRgb / colorTemperature defaults so the device stays controllable.
  const quirks = registry.getQuirks(device.sku);
  const skipCapabilities = quirks?.brokenPlatformApi === true;

  // Capability-derived states. A LAN-owning light (lanIp set) lets the LAN
  // phase own the four control ids (power/brightness/colorRgb/colorTemperature)
  // — they are filtered out here so they are not double-created in the same
  // channel. Without a lanIp there is NO LAN phase to provide them and nothing
  // to double-create, so keep the cap-derived control states: a cloud-only
  // light (owner never enabled the local API) stays controllable via the Cloud,
  // and appliances (which never have a LAN phase) keep their on/off too. The
  // command-router routes these via Cloud (`no-lan` / `light-no-lan-fallback`).
  // Local-first stays, local-only does not. Sensors carry no such caps; groups
  // returned earlier. LAN lights are unchanged.
  const noLanPhase = !device.lanIp;
  // Capabilities Govee acknowledges but the device ignores get no datapoint
  // (catalog quirk ignoredCloudCapabilities, audit C-O3).
  const ignored = ignoredCloudCapabilities(device.sku, registry);
  const stateDefs: StateDefinition[] = skipCapabilities
    ? []
    : mapCapabilities(
        device.capabilities.filter(c => !ignored.has(c.instance)),
        log,
        device.type,
      ).filter(d => noLanPhase || !LAN_STATE_IDS.has(d.id));

  if (skipCapabilities) {
    log.debug(`${device.sku}: brokenPlatformApi quirk active — skipping capability-derived states + dropdowns`);
  }

  applyQuirksToStates(device.sku, stateDefs, log, registry);
  targetTemperatureInCelsius(stateDefs, device, registry);

  // Light-only synthetic state defs — scenes / snapshots / music / scene_speed
  // only make sense for lights. Sensors and appliances would otherwise see
  // empty snapshot dropdowns and a useless save/delete button pair.
  const isLight = device.type === GOVEE_DEVICE_TYPE.LIGHT;

  // Three structurally-identical Cloud dropdowns — collapsed into one loop.
  for (const r of SCENE_DROPDOWN_RULES) {
    if (skipCapabilities || !isLight || !hasDynamicSceneCapability(device.capabilities, r.cap)) {
      continue;
    }
    stateDefs.push({
      id: r.id,
      name: tName(r.nameKey),
      desc: r.descKey ? tDesc(r.descKey) : undefined,
      // A text list (fleet datapoint form: no `mixed`, no role `state`); users
      // write the index ("1"), the index as number (1) or the entry name
      // ("Aurora") — the onStateChange handler resolves all three forms via
      // the common.states map.
      type: "string",
      role: "text",
      write: true,
      states: buildUniqueLabelMap(r.source(device)),
      def: "0",
      capabilityType: GOVEE_CAP_TYPE.DYNAMIC_SCENE,
      capabilityInstance: r.cap,
      channel: r.channel,
    });
  }

  // Scene speed slider — only if any scene supports speed adjustment
  // (the scene library decides; see {@link libraryDecidesPending}).
  // Stays inline: depends on a computed maxSpeedLevel that doesn't fit the
  // dropdown-rule shape.
  const maxSpeedLevel = device.sceneLibrary.reduce((max, entry) => {
    if (entry.speedInfo?.supSpeed && entry.speedInfo.config) {
      try {
        const parsed = JSON.parse(entry.speedInfo.config) as unknown;
        // Config can drift — if not an array, skip this entry silently
        if (!Array.isArray(parsed)) {
          return max;
        }
        for (const cfg of parsed as Array<{ moveIn?: number[] }>) {
          if (cfg && Array.isArray(cfg.moveIn) && cfg.moveIn.length - 1 > max) {
            max = cfg.moveIn.length - 1;
          }
        }
      } catch (e) {
        log.debug(`${deviceLabel(device)}: speed-config parse failed for scene "${entry.name}": ${errText(e)}`);
      }
    }
    return max;
  }, -1);
  if (isLight && maxSpeedLevel > 0) {
    stateDefs.push({
      id: "scene_speed",
      name: tName("sceneSpeed"),
      desc: tDesc("descSceneSpeed"),
      type: "number",
      role: "level",
      write: true,
      min: 0,
      max: maxSpeedLevel,
      def: 0,
      capabilityType: "local",
      capabilityInstance: "sceneSpeed",
      channel: "scenes",
    });
  }

  // Per-device refresh button — gated on ANY dynamic-scene capability.
  // OR-gate over three caps doesn't fit a rules-table.
  // brokenPlatformApi gate skips this too: the refresh action would post a
  // user-facing button for a Cloud endpoint that wasn't trustable to begin
  // with.
  if (
    !skipCapabilities &&
    isLight &&
    (hasDynamicSceneCapability(device.capabilities, "lightScene") ||
      hasDynamicSceneCapability(device.capabilities, "diyScene") ||
      hasDynamicSceneCapability(device.capabilities, "snapshot"))
  ) {
    stateDefs.push({
      id: "refresh_cloud",
      name: tName("refreshCloud"),
      desc: tDesc("refreshCloudDesc"),
      type: "boolean",
      role: "button",
      write: true,
      def: false,
      capabilityType: "local",
      capabilityInstance: "refreshCloud",
      channel: "snapshots",
    });
  }

  // Local snapshots — three states with different shapes (text dropdown vs
  // plain string-write fields). Inline because a rules-table would need a
  // discriminator field with no payoff.
  if (isLight) {
    stateDefs.push({
      id: "snapshot_local",
      name: tName("localSnapshot"),
      desc: tDesc("localSnapshotDesc"),
      type: "string",
      role: "text",
      write: true,
      states: buildUniqueLabelMap(localSnapshots ?? []),
      def: "0",
      capabilityType: "local",
      capabilityInstance: "snapshotLocal",
      channel: "snapshots",
    });
    stateDefs.push({
      id: "snapshot_save",
      name: tName("saveLocalSnapshot"),
      desc: tDesc("saveLocalSnapshotDesc"),
      type: "string",
      role: "text",
      write: true,
      def: "",
      capabilityType: "local",
      capabilityInstance: "snapshotSave",
      channel: "snapshots",
    });
    stateDefs.push({
      id: "snapshot_delete",
      name: tName("deleteLocalSnapshot"),
      desc: tDesc("deleteLocalSnapshotDesc"),
      type: "string",
      role: "text",
      write: true,
      def: "",
      capabilityType: "local",
      capabilityInstance: "snapshotDelete",
      channel: "snapshots",
    });
  }

  // Trust tier (info.tier). Default "unknown" for a real device (its actual
  // tier comes from the registry).
  stateDefs.push(...buildDiagStateDefs("unknown"));

  return stateDefs;
}

/** Maps the snake_case LAN control state-id (getDefaultLanStates ids) to its cloud-instance kind. */
const CONTROL_STATE_ID_TO_KIND: Record<string, ControlKind> = {
  power: "power",
  brightness: "brightness",
  color_rgb: "colorRgb",
  color_temperature: "colorTemperature",
};

/**
 * Check if a member device supports a given control state.
 * LAN-capable devices support all basic controls.
 *
 * @param member Group member device
 * @param stateId Control state ID (e.g. "power", "brightness")
 */
function memberHasControlState(member: GoveeDevice, stateId: string): boolean {
  if (member.lanIp) {
    return true;
  }
  const kind = CONTROL_STATE_ID_TO_KIND[stateId];
  if (!kind) {
    return false;
  }
  const caps = Array.isArray(member.capabilities) ? member.capabilities : [];
  return caps.some(c => capMatchesControl(c, kind));
}

/**
 * The datapoints the scene LIBRARY decides — `scenes.scene_speed` — while that
 * library has not been confirmed for this light: no library entry and no
 * confirmed run (`librariesCheckedAt` is stamped only when every library
 * endpoint answered — a failed, skipped or dropped call is no answer). Absence
 * then proves nothing, so the cloud-owned cleanup keeps them (deletion needs
 * knowledge, not absence). Until 3.0.1 a start without the cache deleted the
 * slider before the library arrived and created it anew — its value and the
 * user's recording were gone.
 *
 * @param device The device being built
 * @returns full-local ids below the device (`scenes.scene_speed`), empty once the library is known
 */
export function libraryDecidesPending(device: GoveeDevice): string[] {
  const isLight = device.type === GOVEE_DEVICE_TYPE.LIGHT;
  return isLight && device.sceneLibrary.length === 0 && device.librariesCheckedAt === undefined
    ? ["scenes.scene_speed"]
    : [];
}

/**
 * The group's own explanation for a control it shares with its members — a device is confirmed by its report or a
 * clean send, a group only when every member took the command (GV-13). Colour and colour temperature keep the device's
 * sentence: it says nothing about the confirmation.
 */
const GROUP_CONTROL_DESC_KEYS: Readonly<Record<string, I18nKey>> = {
  power: "descGroupPower",
  brightness: "descGroupBrightness",
};

/**
 * Build state definitions for a BaseGroup device.
 * Capabilities = intersection of controllable member devices.
 * No snapshots, no segments, no diag channel (a group's report is built but not stamped).
 *
 * @param members Resolved member devices
 * @param log Adapter logger
 * @param registry This instance's device catalog (the members' quirks)
 */
function buildGroupStateDefs(
  members: GoveeDevice[],
  log: ioBroker.Logger,
  registry: DeviceRegistry,
): StateDefinition[] {
  const controllable = members.filter(m => m.lanIp || m.channels.cloud);
  if (controllable.length === 0) {
    return [];
  }

  const stateDefs: StateDefinition[] = [];

  // Control states: intersection of member capabilities
  for (const ld of getDefaultLanStates()) {
    if (!controllable.every(m => memberHasControlState(m, ld.id))) {
      continue;
    }
    if (ld.id === "color_temperature" || ld.id === "brightness") {
      const shared = sharedRange(controllable, ld.id, log, registry);
      if (!shared) {
        continue; // no value every member can take
      }
      ld.min = shared.min;
      ld.max = shared.max;
      ld.def = shared.min;
    }
    // A group has no report of its own: it is confirmed when every member took the command (GV-13)
    const groupDesc = GROUP_CONTROL_DESC_KEYS[ld.id];
    if (groupDesc) {
      ld.desc = tDesc(groupDesc);
    }
    stateDefs.push(ld);
  }

  // Scenes: intersection of member scene names
  if (controllable.every(m => m.scenes.length > 0)) {
    const firstNames = controllable[0].scenes.map(s => s.name);
    const commonNames = firstNames.filter(name => controllable.every(m => m.scenes.some(s => s.name === name)));
    if (commonNames.length > 0) {
      stateDefs.push({
        id: "light_scene",
        name: tName("lightScene"),
        desc: tDesc("descGroupLightScene"),
        type: "string",
        role: "text",
        write: true,
        states: buildUniqueLabelMap(commonNames.map(name => ({ name }))),
        def: "0",
        capabilityType: GOVEE_CAP_TYPE.DYNAMIC_SCENE,
        capabilityInstance: "lightScene",
        channel: "scenes",
      });
    }
  }

  // Music: the modes every music-capable member DECLARES (its Cloud
  // `music_setting` options) — the same list the member's own send resolves
  // against. Until 2.40.0 the group offered the app-library names, and the
  // member resolved the library index against the Cloud list: another order,
  // another mode (audit M5). Names match normalised — Govee writes
  // "PianoKeys" on one model and "Piano Keys" on another (#41 vs #25).
  const memberModes = controllable.map(memberMusicModes).filter(modes => modes.length > 0);
  if (memberModes.length > 0) {
    const common = memberModes[0].filter(o =>
      memberModes.every(modes => modes.some(m => musicNameKey(m.name) === musicNameKey(o.name))),
    );
    if (common.length > 0) {
      stateDefs.push({
        id: "music_mode",
        name: tName("musicMode"),
        desc: tDesc("descGroupMusicMode"),
        type: "string",
        role: "text",
        write: true,
        states: buildUniqueLabelMap(common.map(o => ({ name: o.name }))),
        def: "0",
        capabilityType: GOVEE_CAP_TYPE.MUSIC_SETTING,
        capabilityInstance: "musicMode",
        channel: "music",
      });
    }
  }

  // NO diag states for groups: a report was never built for a group (the
  // admin card offers real devices only), StateManager.createInfoStates
  // removes a leftover
  // groups.*.diag channel, and Pattern 33 documents groups without
  // diagnostics. Creating the states here only produced a dead button that
  // was deleted and re-created on every group refresh.

  return stateDefs;
}
