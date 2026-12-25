// The music mode in a light's own status packet: `aa 05 <sub-mode> <effect code> <sensitivity> …`, the frame of the
// command (`buildMusicModePacket`) read back.
import { decodeBleFrame } from "./ble-frame";
import { getMusicModeOptions } from "./capability-mapper";
import { GOVEE_CAP_TYPE } from "./govee-constants";
import { localMusicEffect, localMusicName, musicNameKey } from "./music-codes";
import type { GoveeDevice } from "./types";

/** What a light says about its music mode. */
export interface MusicReport {
  /** The mode's key in the dropdown `music.music_mode`. */
  mode: string;
  /** Sensitivity 0–99; absent where the device declares none. */
  sensitivity?: number;
  /** Whether the light picks its own colours; absent where the frame of this effect has no colour field. */
  autoColor?: boolean;
  /** Whether the light is lit — one that is off reports the mode it would go on with. */
  lit: boolean;
}

/**
 * Read the music mode out of a status packet. Null when the packet names another mode, a code that is not known for
 * this device, or no mode at all — none of these says anything about the music datapoints.
 *
 * @param device The device that reported
 * @param opCommand `op.command` of the status packet (base64 frames), unchecked
 * @param lit Whether the same packet reports the light on
 */
export function decodeMusicReport(device: GoveeDevice, opCommand: unknown, lit: boolean): MusicReport | null {
  const declared = device.capabilities.find(c => c.type === GOVEE_CAP_TYPE.MUSIC_SETTING && c.instance === "musicMode");
  if (!declared || !Array.isArray(opCommand)) {
    return null;
  }
  const frame = opCommand.map(decodeBleFrame).find(f => f?.[0] === 0xaa && f[1] === 0x05);
  if (!frame) {
    return null;
  }
  const names = getMusicModeOptions(declared).map(o => o.name);
  const [subMode, code, sensitivity] = frame.subarray(2);
  const name = localMusicName(names, subMode, code);
  if (name === null || sensitivity > 100) {
    return null;
  }
  const fields = declared.parameters?.fields ?? [];
  const lead = localMusicEffect(names, name)?.colorLead;
  const ownColor = lead && fields.some(f => f?.fieldName === "autoColor") ? frame[5 + lead.length] : undefined;
  return {
    mode: String(names.findIndex(n => musicNameKey(n) === name) + 1),
    ...(fields.some(f => f?.fieldName === "sensitivity" && f.range) ? { sensitivity } : {}),
    ...(ownColor === 0 || ownColor === 1 ? { autoColor: ownColor === 0 } : {}),
    lit,
  };
}

/**
 * The datapoints a music report fills, with the value it gives each.
 *
 * @param report The report
 */
export function musicReportValues(report: MusicReport): Record<string, string | number | boolean> {
  return {
    "music.music_mode": report.mode,
    ...(report.sensitivity !== undefined ? { "music.music_sensitivity": report.sensitivity } : {}),
    ...(report.autoColor !== undefined ? { "music.music_auto_color": report.autoColor } : {}),
  };
}
