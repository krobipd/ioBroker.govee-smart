// The music command: the three music datapoints in one command, over LAN where the light has a local API and the effect's
// own code is known, otherwise as one STRUCT over the Cloud. Its own module so the group fan-out and the state router
// share it without importing each other.
import { getMusicModeOptions } from "../capability-mapper";
import type { DeviceManager } from "../device-manager";
import type { DeviceRegistry } from "../device-registry";
import { GOVEE_CAP_TYPE } from "../govee-constants";
import type { GoveeLanClient } from "../govee-lan-client";
import { musicSensitivityByte } from "../ble-frame";
import { localMusicEffect } from "../music-codes";
import { API_STATUS_AFTER_COMMAND_MS } from "../timing-constants";
import type { GoveeDevice } from "../types";
import { hexToRgb } from "../color";

/** The adapter surface the music command needs. */
export interface MusicCommandAdapter {
  /** The adapter log. */
  readonly log: ioBroker.Logger;
  /** The instance namespace, e.g. `govee-smart.0`. */
  readonly namespace: string;
  /** The device manager — null until the start built it. */
  readonly deviceManager: DeviceManager | null;
  /** This instance's device catalog — a model may route its music over the Cloud. */
  readonly deviceRegistry: DeviceRegistry;
  /** The LAN client. */
  readonly lanClient: GoveeLanClient | null;
  /** Read one own state. */
  getStateAsync(id: string): Promise<ioBroker.State | null | undefined>;
}

/** What a music command sent. */
export interface MusicSent {
  /** The sensitivity as it went out — the LAN frame carries at most 99. */
  sensitivity: number;
  /** The music datapoints a report of the light can name for this effect (`decodeMusicReport`). */
  reportable: readonly string[];
}

/**
 * Build and send the music command from the written datapoint and its two siblings.
 *
 * @param adapter Adapter surface
 * @param device Target device
 * @param prefix The device's state-tree prefix
 * @param changedSuffix Which music datapoint the user wrote
 * @param newValue The written value
 * @returns What went out (the caller confirms the state), or null when nothing did
 */
export async function sendMusicCommand(
  adapter: MusicCommandAdapter,
  device: GoveeDevice,
  prefix: string,
  changedSuffix: string,
  newValue: ioBroker.StateValue,
): Promise<MusicSent | null> {
  const musicBase = `${adapter.namespace}.${prefix}.music`;

  const modeState = await adapter.getStateAsync(`${musicBase}.music_mode`);
  const sensState = await adapter.getStateAsync(`${musicBase}.music_sensitivity`);
  const autoState = await adapter.getStateAsync(`${musicBase}.music_auto_color`);

  const selectedIndex =
    changedSuffix === "music.music_mode" ? parseInt(String(newValue), 10) : parseInt(String(modeState?.val ?? 0), 10);
  const sensitivity =
    changedSuffix === "music.music_sensitivity" ? (newValue as number) : ((sensState?.val as number) ?? 100);
  const autoColor = changedSuffix === "music.music_auto_color" ? (newValue ? 1 : 0) : autoState?.val ? 1 : 0;

  // Index 0 = the "---" sentinel = nothing selected. Gate the skip on the
  // INDEX, not the resolved device value: on a 0-based SKU index 1 resolves to
  // device value 0 (a real mode) which must NOT be swallowed here (A1).
  // The `<= 0` half has no test of its own on purpose: index 0 would resolve to
  // `options[-1]` → undefined → NaN and fall through the guard below anyway, so
  // dropping it only changes which debug line appears (equivalent mutant,
  // 2026-08-22 test audit). It stays because it names the intent.
  if (!Number.isFinite(selectedIndex) || selectedIndex <= 0) {
    adapter.log.debug("Music mode not selected, skipping command");
    return null;
  }

  // Resolve the dropdown index to the device's actual mode value through the
  // SAME option list the dropdown was built from (getMusicModeOptions), so the
  // index→value mapping can't drift: index N → options[N-1].value.
  const musicCap = device.capabilities.find(c => c.type === GOVEE_CAP_TYPE.MUSIC_SETTING && c.instance === "musicMode");
  const options = musicCap ? getMusicModeOptions(musicCap) : [];
  const chosen = options[selectedIndex - 1];
  const musicMode = chosen ? Number(chosen.value) : NaN;
  if (!Number.isFinite(musicMode)) {
    adapter.log.debug(`Music mode index ${selectedIndex} has no matching numeric option, skipping command`);
    return null;
  }

  const effect = localMusicEffect(
    options.map(o => o.name),
    chosen.name,
  );
  const reportable = effect
    ? ["music.music_mode", "music.music_sensitivity", ...(effect.colorLead ? ["music.music_auto_color"] : [])]
    : [];

  if (device.lanIp && adapter.lanClient) {
    const quirks = effect && adapter.deviceRegistry.getQuirks(device.sku);
    if (effect && !quirks?.brokenLanFrames && quirks?.transportOverrides?.music !== "cloud") {
      // Auto colour switched off = the light's own colour. Only a frame with a colour field says that; the others go
      // over the Cloud, which carries the switch for every mode.
      const ownColor = changedSuffix === "music.music_auto_color" ? !newValue : autoState?.val === false;
      const colorState =
        ownColor && effect.colorLead
          ? await adapter.getStateAsync(`${adapter.namespace}.${prefix}.control.color_rgb`)
          : null;
      const color = colorState?.val && typeof colorState.val === "string" ? hexToRgb(colorState.val) : undefined;
      if (!ownColor || color) {
        try {
          await adapter.lanClient.setMusicMode(device.lanIp, effect, sensitivity, color);
        } catch (e) {
          // The light is asked once, over the way that reports the mode where there is one (GV-13)
          if (!device.iotTopic) {
            adapter.deviceManager?.askAfterFailure(device);
          }
          throw e;
        } finally {
          if (device.iotTopic) {
            adapter.deviceManager?.askAfterMusic(device);
          }
        }
        return { sensitivity: musicSensitivityByte(sensitivity), reportable };
      }
    }
  }

  const structValue: Record<string, unknown> = {
    musicMode,
    sensitivity,
    autoColor,
  };

  await adapter.deviceManager!.sendCapabilityCommand(device, GOVEE_CAP_TYPE.MUSIC_SETTING, "musicMode", structValue);
  if (effect && device.iotTopic) {
    adapter.deviceManager!.askAfterMusic(device, API_STATUS_AFTER_COMMAND_MS);
  }
  return { sensitivity, reportable };
}
