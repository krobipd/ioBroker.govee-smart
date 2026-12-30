// The effect datapoints: any of them written becomes one effect sent whole — the light takes no single setting of it.
import type { DeviceManager } from "../device-manager";
import type { DeviceRegistry } from "../device-registry";
import { EFFECT_IDS } from "../effect-ids";
import { DEFAULT_LOOK } from "../effect-states";
import {
  effectFrames,
  effectsOf,
  hasBackground,
  parseColors,
  parseEffectCommand,
  parseSpeed,
  type Effect,
  type EffectLook,
  type EffectOrder,
} from "../effects";
import type { GoveeDevice } from "../types";

/** The adapter surface the effect command needs. */
export interface EffectCommandAdapter {
  /** The instance namespace, e.g. `govee-smart.0`. */
  readonly namespace: string;
  /** The device manager — null until the start built it. */
  readonly deviceManager: DeviceManager | null;
  /** This instance's device catalog — it names the effects of a model. */
  readonly deviceRegistry: DeviceRegistry;
  /** Read one own state. */
  getStateAsync(id: string): Promise<ioBroker.State | null | undefined>;
}

/** The value of each datapoint to confirm, by its id below the device. */
export type EffectValues = Record<string, ioBroker.StateValue>;

/**
 * The effect a dropdown value names, or undefined for the "---" entry.
 *
 * @param effects The light's effects
 * @param value The dropdown's value
 */
const selected = (effects: readonly Effect[], value: ioBroker.StateValue | undefined): Effect | undefined =>
  effects[parseInt(String(value ?? 0), 10) - 1];

/**
 * Read the look the datapoints show, with the written value in place of the old one.
 *
 * @param adapter Adapter surface
 * @param prefix The device's state-tree prefix
 * @param changed The written datapoint
 * @param value The written value
 */
async function lookOf(
  adapter: EffectCommandAdapter,
  prefix: string,
  changed: string,
  value: ioBroker.StateValue,
): Promise<EffectLook> {
  const read = async <T>(id: string, parse: (written: unknown) => T | null, preset: T): Promise<T> => {
    const raw = id === changed ? value : (await adapter.getStateAsync(`${adapter.namespace}.${prefix}.${id}`))?.val;
    if (id !== changed && (raw === null || raw === undefined || raw === "")) {
      return preset;
    }
    const parsed = parse(raw);
    if (parsed === null) {
      throw new Error(`${JSON.stringify(raw)} does not fit ${id}`);
    }
    return parsed;
  };
  const oneColor = (written: unknown): string | null => {
    const colors = parseColors(written);
    return colors?.length === 1 ? colors[0] : null;
  };
  return {
    colors: await read(EFFECT_IDS.colors, parseColors, [...DEFAULT_LOOK.colors]),
    background: await read(EFFECT_IDS.background, oneColor, DEFAULT_LOOK.background),
    speed: await read(EFFECT_IDS.speed, parseSpeed, DEFAULT_LOOK.speed),
  };
}

/**
 * Send what a written effect datapoint asks for. A colour, background or speed goes out with the effect that runs; with
 * none running it is only taken for the next one.
 *
 * @param adapter Adapter surface
 * @param device Target device
 * @param prefix The device's state-tree prefix
 * @param changed The written datapoint below the device
 * @param value The written value
 * @returns The values to confirm once this returns; a value that cannot be read, or a send that fails, throws
 */
export async function sendEffectCommand(
  adapter: EffectCommandAdapter,
  device: GoveeDevice,
  prefix: string,
  changed: string,
  value: ioBroker.StateValue,
): Promise<EffectValues> {
  const known = effectsOf(adapter.deviceRegistry.getQuirks(device.sku));
  const present = await lookOf(adapter, prefix, changed, value);
  const send = async (effects: readonly Effect[], look: EffectLook): Promise<void> => {
    const order: EffectOrder = {
      effect: effects.map(effect => (effect.number > 0 ? `${effect.name} ${effect.number}` : effect.name)).join("+"),
      look,
      frames: effectFrames(effects, look),
    };
    await adapter.deviceManager!.sendCommand(device, "effect", order);
  };

  if (changed === EFFECT_IDS.command) {
    const line = String(value ?? "").trim();
    if (line === "") {
      return { [changed]: "" };
    }
    const { effects, look } = parseEffectCommand(known, line, present);
    await send(effects, look);
    return {
      [changed]: line,
      // The selection names one effect; a mix has no entry there
      [EFFECT_IDS.effect]: effects.length === 1 ? String(known.indexOf(effects[0]) + 1) : "0",
      [EFFECT_IDS.colors]: look.colors.join(","),
      [EFFECT_IDS.speed]: look.speed,
      ...(known.some(hasBackground) ? { [EFFECT_IDS.background]: look.background } : {}),
    };
  }

  if (changed === EFFECT_IDS.effect) {
    const effect = selected(known, value);
    if (effect) {
      await send([effect], present);
    } else if (value !== 0 && value !== "0" && value !== "") {
      throw new Error(`${JSON.stringify(value)} is no effect of this light`);
    }
    return { [changed]: effect ? value : "0" };
  }

  const running = selected(
    known,
    (await adapter.getStateAsync(`${adapter.namespace}.${prefix}.${EFFECT_IDS.effect}`))?.val,
  );
  if (running) {
    await send([running], present);
  }
  switch (changed) {
    case EFFECT_IDS.colors:
      return { [changed]: present.colors.join(",") };
    case EFFECT_IDS.background:
      return { [changed]: present.background };
    default:
      return { [changed]: present.speed };
  }
}
