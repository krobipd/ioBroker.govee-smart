// The vocabulary of devices.json: device types, trust tiers, quirk fields and the commands a quirk may route.
// devices.schema.json carries the same words for editors and `npm run validate-devices`; device-catalog.test.ts
// holds both in step, so a new word is written here and in the schema — nowhere else (audit S9). No imports:
// the wiki generator under tools/ reads this file too.

/**
 * Per-SKU quirk overrides — fields the adapter checks at runtime to adapt
 * its behaviour for a specific Govee device. New fields are added here as
 * the schema evolves; the loader silently ignores unknown fields so a
 * v2.x devices.json on a v2.0 adapter still works.
 *
 * Each field listed here MUST be wired up in code (capability-mapper,
 * command-router, device-manager, …). Documentation-only fields are not
 * allowed — SKU-specific notes go into the per-release issue tracker or
 * the Wiki Devices page, not into the schema.
 *
 * Pattern families of the observed Govee quirks:
 *  1. Range-Override: API reports a wrong numeric range (colorTempRange)
 *  2. Boolean-Flag: per-SKU behaviour toggle (brokenPlatformApi, brokenBrokerCommands)
 *  3. Map-Override: per-operation routing/behaviour map (transportOverrides)
 *  4. Number-Override: API reports a wrong scalar (segmentCount, statusCmdVersion)
 *  5. Unit-Override: API names no unit for a value (brightnessUnit)
 *  6. Capability-Ignore: API offers a capability the device never acts on (ignoredCloudCapabilities)
 *  7. Decoder-Select: which decoder reads the device's own status push (pushDecoder)
 *     or encodes its library scenes (sceneEncoding) or its segments (segmentEncoding) for the LAN
 */
export interface DeviceQuirks {
  /** Override color-temperature range (Govee API often claims a flat 2000-9000K, real range is narrower). */
  colorTempRange?: { min: number; max: number };
  /**
   * Override the segment count. Govee's segment capabilities sometimes advertise
   * more slots than the strip physically has. A HARD cap: overrides Cloud, the
   * cache AND the live MQTT count. Intended for cloud-only SKUs that never push
   * AA-A5 status packets and therefore can't self-correct — LAN/MQTT devices
   * usually correct themselves once a complete status push arrives. Also gives a light its segments whose API names
   * none (H60A6: 13 parts in the Govee app and in a user's snapshots, no segment capability — issue #120).
   */
  segmentCount?: number;
  /** Cloud platform-API metadata is unreliable — adapter skips Cloud-cap mapping and falls back to LAN-default states. */
  brokenPlatformApi?: boolean;
  /**
   * The account broker does not carry this model's light commands (K18) — power, brightness, colour and colour
   * temperature go LAN → Cloud instead of LAN → broker → Cloud. No catalog entry carries it today: govee2mqtt's
   * exclusion of H6121/H6154/H6176 (`quirks.rs`, issues #40/#49) came from commands sent without the account topic,
   * and homebridge-govee (11.39.1) controls all three over the account like any light (#64). Applies whatever the
   * entry's status, like every quirk (GV-25).
   */
  brokenBrokerCommands?: boolean;
  /**
   * Per-command transport override — forces a command through Cloud or LAN
   * regardless of the default LAN-first heuristic. Use for SKUs where
   * Govee's LAN bridge silently drops a specific protocol family (e.g. H70B3
   * pixel-display snapshots: Loxforum-verified that A4-frames are filtered
   * by the WiFi firmware before reaching the BLE side).
   *
   * Value "cloud" forces sendCloudCommand. Value "lan" is a no-op (identical
   * to omitting the field) and exists for schema symmetry. `segmentBatch`
   * routes the batch command (`segments.command`) only; the per-segment
   * commands carry no override. `music` is for a model whose mode names are
   * those of another lamp type while its frame differs (`music-codes.ts`).
   */
  transportOverrides?: Partial<Record<ConfigurableOverrideCommand, TransportTarget>>;
  /**
   * `cmdVersion` of the status request over the account broker (2.39.0).
   * Govee's devices answer version 2 (measured 2026-09-22); homebridge-govee
   * carries one exception, H6121 ("requires cmdVersion 1 for status requests",
   * `lib/utils/device-capabilities.js`). A device sent the wrong version stays
   * silent — grey after the TTL, never a false green. Applies whatever the
   * entry's status, like every quirk (GV-25).
   */
  statusCmdVersion?: 1 | 2;
  /**
   * The unit of `brightness` where Govee declares a range and no unit. Only for a model whose value is taken as a
   * percentage — a range of 1 to 100 alone is no percentage. A unit Govee declares stays.
   */
  brightnessUnit?: "%";
  /**
   * Cloud capability instances Govee lists and acknowledges with "success"
   * that the device never acts on — no datapoint is offered for them, so a
   * user is not left with a switch that does nothing. Sources: homebridge-govee
   * `lib/utils/constants.js` (H1250 `mainLightToggle`/`backgroundLightToggle`,
   * "its cloud answers {"status":"success"} to both, but the command never
   * reaches the device", #1333) and `lib/utils/device-capabilities.js` (H8120:
   * "the OpenAPI colorRgb write is accepted but does nothing on this model").
   */
  ignoredCloudCapabilities?: string[];
  /**
   * The decoder that reads the device's own status push (`op.command` BLE frames, `appliance-frames.ts`) into its
   * datapoints. One decoder per measured device family; a model without the quirk gets nothing from its push (GV-01:
   * the catalogue adapts a model, no model is written into the code).
   */
  pushDecoder?: PushDecoder;
  /**
   * How the model's library scenes of Govee's `sceneType` 5 go over the LAN (`ble-frame.ts`, `sceneCommandAndData`).
   * `h6022` is the app's scene switch 12 (`ScenesOp`). govee2mqtt PR #716 carries its two cases that Govee's H6022
   * library uses (first byte `41` and `00`), proven on a H6022 by two users (#126); the `40` case and the else branch
   * come from the app alone. A model without the quirk keeps the generic form (command `02`, data whole).
   */
  sceneEncoding?: SceneEncoding;
  /**
   * How single segments are addressed over the LAN (`ble-frame.ts`, `SEGMENT_FORMS`). `panel` is the app's form for the
   * wall panels (H6061 and its relatives): the segment mask starts three bytes earlier. `h60b0` is the side light of the
   * H60B0, whose frames start with `2c 02` instead of `15` — proven on the device (lasswellt/govee-homeassistant #211).
   * A model without the quirk keeps the strip form.
   */
  segmentEncoding?: SegmentEncoding;
  /**
   * The toggle capabilities that switch one part of the lamp each, in the order of the part number the device knows
   * them by (the first is part 0). Such a toggle goes over the LAN as `33 30 <part> <on>`, and the device's own
   * `aa 30 <part 0> <part 1>` fills the datapoints — Govee's API never carries their state, and on some models it
   * confirms the command without effect (H607C #15; H1252, lasswellt/govee-homeassistant #223).
   */
  partSwitches?: string[];
  /**
   * The frame of the part switches (`ble-frame.ts`, `partSwitchFrame`). `h60b2` is the three-headed floor lamp, whose
   * heads switch with `33 36 <head> <on>` and report as `aa 36 <head 0> <head 1> <head 2>` — proven on the device by eye
   * and by its report (homebridge-govee #1395). A model without the quirk keeps `30`.
   */
  partSwitchEncoding?: PartSwitchEncoding;
  /**
   * The frame of the gradient switch (`ble-frame.ts`, `buildGradientPacket`). `h6127` is the first RGBIC generation,
   * which takes `33 14 <on>` — the Govee app's `color/Config` (7.7.10) sends it to the device type of the H6145 family
   * and, while their protocol number (`pactType`) is below 10, to type 17 (H6116, H6125, H6126, H6127, H6161) and type
   * 18 (H6102); `OldDreamColorUtil` names the models of both. ha-govee-led-ble does the same for H6102, H6125 and H6127.
   * A model without the quirk takes `33 a3 <on>`.
   */
  gradientEncoding?: GradientEncoding;
  /**
   * The first hardware generation of the model (`versionHard` 1.x) counts brightness from this value to 254 over the
   * Govee account, in the command and in its status, instead of 1 to 100 (`broker-commands.ts`). Model list and formula
   * are the Govee app's (`BrightnessConfig`, 7.7.10); proven on the device for the H6054: 50 % is reported as 136,
   * 100 % as 254 (lasswellt/govee-homeassistant #307), and its 100 % arrived as 35–39 % when sent unscaled
   * (homebridge-govee #1262). A later generation counts in percent whatever the model — owners of a H6159, H6182 and
   * H6199 confirmed it (homebridge-govee `awsBrightnessNoScale`, 2023-03).
   */
  accountBrightnessMin?: number;
  /**
   * The first hardware generation of the model (`versionHard` 1.x) takes colour and colour temperature over the Govee
   * account as `color` and `colorTem` instead of `colorwc` (the Govee app's `CmdColor`/`CmdColorTem`, 7.7.10).
   */
  accountOldColor?: true;
  /**
   * The first hardware generation of the model (`versionHard` 1.x) takes colour and colour temperature over the Govee
   * account as one colour frame in the command `bulb` (the Govee app's `Comm.makeColorCmd4IotComm` for `pactType` 1,
   * 6.7.12) instead of `colorwc`, and reports the frame's Kelvin field beside every colour, a plain red included — so
   * the colour alone names its mode (`modeKelvin`). Reports proven on a H6199 with hardware 1.00.01 (#135).
   */
  accountColorFrame?: true;
  /**
   * The light ignores raw frames (`ptReal`) over the LAN and takes them over the Govee account only. Single segments go
   * that way, every other command made of frames (scene, snapshot, music, gradient, part switch) goes to the API; the
   * plain LAN commands (power, brightness, colour) stay. Proven on a H60A6 with firmware 1.00.49: the datagram goes out
   * and nothing changes, the same frames over the account work (lasswellt/govee-homeassistant #346).
   */
  brokenLanFrames?: true;
  /**
   * The light is a laser and aurora projector whose settings are one block of bytes (`projector.ts`): its own status
   * push fills the channels `laser` and `aurora`, and a write sends the last reported block back over the Govee account
   * with one setting changed. Reading proven on the H7073 of #91; the frames that write it are the Govee app's (7.7.10).
   */
  projector?: true;
  /**
   * The list in effects.json with the own effects this model takes (`effects.ts`) — which ones and in which bytes is read
   * from the Govee app (7.7.10); a light the app offers none for carries no list. Proven on a H612F by eye.
   */
  effects?: string;
  /**
   * How many LED groups the painted effects are laid on, as the Govee app counts them for the model. Only on a model
   * whose app page offers painted effects.
   */
  effectLeds?: number;
}

/** The push decoders a catalogue entry may name, each after the first model it was read on (`appliance-frames.ts`). */
export const PUSH_DECODERS = [
  "h7127-purifier",
  "h1741-battery",
  "h7130-heater",
  "h7131-heater",
  "h7133-heater",
  "h7175-kettle",
  "h5140-co2",
  "h5106-air",
  "h7107-fan",
  "h7142-humidifier",
  "h7143-humidifier",
  "h7145-humidifier",
] as const;

/** A push decoder name. */
export type PushDecoder = (typeof PUSH_DECODERS)[number];

/** The scene encodings a catalogue entry may name — each proven on the device it is named after (`ble-frame.ts`). */
export const SCENE_ENCODINGS = ["h6022"] as const;

/** A scene encoding name. */
export type SceneEncoding = (typeof SCENE_ENCODINGS)[number];

/** The segment encodings a catalogue entry may name (`ble-frame.ts`). */
export const SEGMENT_ENCODINGS = ["panel", "h60b0"] as const;

/** A segment encoding name. */
export type SegmentEncoding = (typeof SEGMENT_ENCODINGS)[number];

/** The part switch encodings a catalogue entry may name (`ble-frame.ts`). */
export const PART_SWITCH_ENCODINGS = ["h60b2"] as const;

/** A part switch encoding name. */
export type PartSwitchEncoding = (typeof PART_SWITCH_ENCODINGS)[number];

/** The gradient encodings a catalogue entry may name (`ble-frame.ts`). */
export const GRADIENT_ENCODINGS = ["h6127"] as const;

/** A gradient encoding name. */
export type GradientEncoding = (typeof GRADIENT_ENCODINGS)[number];

/**
 * The commands that may appear as a key of `transportOverrides` in devices.json.
 * The per-segment commands (segmentColor:N, segmentBrightness:N) carry no
 * dynamic-suffix key and no override.
 */
export const CONFIGURABLE_OVERRIDE_COMMANDS = [
  "power",
  "brightness",
  "colorRgb",
  "colorTemperature",
  "lightScene",
  "diyScene",
  "snapshot",
  "gradientToggle",
  "segmentBatch",
  "music",
] as const;

/** A command that may carry a transport override in devices.json. */
export type ConfigurableOverrideCommand = (typeof CONFIGURABLE_OVERRIDE_COMMANDS)[number];

/** Where a transport override may send a command. */
export const TRANSPORT_TARGETS = ["cloud", "lan"] as const;

/** Target transport for a command override. */
export type TransportTarget = (typeof TRANSPORT_TARGETS)[number];

/** Trust tiers: multiple reports / one report with diagnostics / imported and untested. */
export const DEVICE_STATUSES = ["verified", "reported", "seed"] as const;

/** One of the {@link DEVICE_STATUSES} — it is shown, a model's quirks apply on every tier (GV-25). */
export type DeviceStatus = (typeof DEVICE_STATUSES)[number];

/**
 * Device categories — Govee's API type without the `devices.types.` prefix, in the order the
 * wiki lists them. A Govee gateway is a device of its own: the sensor behind it is supported
 * THROUGH it, so it needs a catalog entry (2.39.0, krobi 2026-09-22).
 */
export const DEVICE_TYPES = [
  "light",
  "thermometer",
  "sensor",
  "heater",
  "humidifier",
  "dehumidifier",
  "fan",
  "air_purifier",
  "socket",
  "kettle",
  "ice_maker",
  "rice_cooker",
  "aroma_diffuser",
  "button",
  "gateway",
  "composter",
] as const;

/** A device category of the catalog. */
export type DeviceType = (typeof DEVICE_TYPES)[number];

/** A single SKU entry in devices.json. */
export interface DeviceEntry {
  /** Govee app name — what users see in the Govee Home app. */
  name: string;
  /** Device category (Govee API type without `devices.types.` prefix). */
  type: DeviceType;
  /** Trust tier (see DeviceStatus). */
  status: DeviceStatus;
  /** Adapter version when this device was first supported (semver). Optional. */
  since?: string;
  /** Per-SKU quirks the adapter applies at runtime. Optional. */
  quirks?: DeviceQuirks;
}

/** Top-level structure of devices.json. */
export interface DevicesFile {
  /** Free text at the top of the file, ignored by the loader. */
  _comment?: string;
  /** SKU → entry. */
  devices: Record<string, DeviceEntry>;
}
