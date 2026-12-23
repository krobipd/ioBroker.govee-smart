import { deviceLabel, errText, type GoveeDevice } from "./types";
import { sessionKey } from "./device-key";
import { describeError } from "./error-category";
import { memberMusicModes } from "./capability-mapper";
import { musicNameKey } from "./music-codes";

/**
 * Resolve a group's member references to the actual device objects. Builds a
 * once-per-call lookup index (sessionKey → device) instead of N×Array.find —
 * the canonical resolver shared by the GroupFanoutHandler class and the
 * group-fanout-handler glue (which re-exports it).
 *
 * @param group BaseGroup device with groupMembers
 * @param devices Full device list to search
 */
export function resolveGroupMembers(group: GoveeDevice, devices: GoveeDevice[]): GoveeDevice[] {
  if (!group.groupMembers) {
    return [];
  }
  const byKey = new Map<string, GoveeDevice>();
  for (const d of devices) {
    byKey.set(sessionKey(d.sku, d.deviceId), d);
  }
  const out: GoveeDevice[] = [];
  for (const m of group.groupMembers) {
    const d = byKey.get(sessionKey(m.sku, m.deviceId));
    if (d) {
      out.push(d);
    }
  }
  return out;
}

/**
 * Host interface for GroupFanoutHandler — the adapter functions the handler
 * needs without depending directly on the adapter class.
 *
 * Same pattern as `WizardHost` and `SnapshotHandlerHost`. main.ts stays slim
 * and the group fan-out path is isolated and testable.
 */
export interface GroupFanoutHost {
  /** Adapter logger. */
  log: ioBroker.Logger;
  /** Adapter namespace prefix (e.g. "govee-smart.0"). */
  namespace: string;
  /** Device list — typically DeviceManager.getDevices(). */
  getDevices: () => GoveeDevice[];
  /** Send-command via LAN → account broker → Cloud routing (DeviceManager.sendCommand). */
  sendCommand: (device: GoveeDevice, command: string, value: unknown) => Promise<void>;
  /**
   * Whether the member's last command can only be confirmed by its own report — it went over the account broker,
   * whose publish has no receipt (K18, DeviceManager.transportUsed).
   */
  awaitsReport: (device: GoveeDevice, command: string) => boolean;
  /** Resolved object prefix for a device. */
  devicePrefix: (device: GoveeDevice) => string;
  /** State-suffix → command-name lookup (main.ts STATE_TO_COMMAND map). */
  stateToCommand: (stateSuffix: string) => string | undefined;
  /** Get-object — for the common.states lookup during scene/music mapping. */
  getObject: (id: string) => Promise<ioBroker.Object | null | undefined>;
  /**
   * Music command sender (wraps the music_mode/sensitivity/auto_color STRUCT).
   * Resolves `false` when nothing was sent — a LAN light cannot take
   * sensitivity/auto-colour, an unknown mode goes nowhere (F2).
   */
  sendMusicCommand: (
    device: GoveeDevice,
    devicePrefix: string,
    stateSuffix: string,
    value: ioBroker.StateValue,
  ) => Promise<boolean>;
}

/**
 * Group fan-out handler — dispatches group commands to the individual members
 * with a capability match. Previously 4 private methods (~100 lines) in main.ts.
 *
 * The scene/music special paths match the group dropdown name against the
 * member dropdown name — not 1:1 indices, because the members can have
 * different scene lists.
 */
export class GroupFanoutHandler {
  /**
   * @param host Adapter dependencies via the host interface
   */
  constructor(private readonly host: GroupFanoutHost) {}

  /**
   * Fan out a group command to all online member devices.
   * Basic controls (power/brightness/color) pass straight through.
   * Scenes/music are mapped by name.
   *
   * @param group BaseGroup device
   * @param stateSuffix State suffix (e.g. "control.power" or "scenes.light_scene")
   * @param value Command value
   */
  async fanOut(group: GoveeDevice, stateSuffix: string, value: ioBroker.StateValue): Promise<boolean> {
    if (!group.groupMembers) {
      return false;
    }
    const command = this.host.stateToCommand(stateSuffix);
    if (!command) {
      return false;
    }
    // Dropdown reset — no command needed, but a legit no-op the caller should ack.
    if ((command === "lightScene" || command === "music") && (value === "0" || value === 0)) {
      return true;
    }
    const devices = this.host.getDevices();
    // Who has to take the command for the group to be confirmed: every member —
    // for a music mode every member that has music at all (krobi 2026-10-08:
    // a member without music would leave the group unconfirmed forever).
    const all = this.resolveMembers(group, devices);
    const counted = command === "music" ? all.filter(d => memberMusicModes(d).length > 0) : all;
    // A member gets the command when a channel can carry it. For LAN lights the
    // online flag is trustworthy (LAN-reply TTL) and an offline one is skipped.
    // A cloud-only member (no local API) is always attempted: Govee's cloud
    // online marker is known to flap while control keeps working, and a real
    // Cloud rejection surfaces as a failed send below anyway — silently
    // dropping the member on the flag alone left half the group dark.
    const members = all.filter(d => d.state.online || (d.channels.cloud && !d.lanIp));
    if (members.length === 0) {
      // Used to return silently while the caller acked "success" (L3/A6). Signal
      // failure so the caller withholds the ack, and warn once so the user knows.
      this.warnGroupOnce(group, "no reachable members for fan-out — command not sent");
      return false;
    }
    let succeeded = 0;
    // A member that took the command over the account broker has not confirmed it yet — its report will (K18).
    let awaitingReport = false;
    // A group has no report of its own: it is confirmed only when every member
    // that has to take the command took it without an error (GV-13). A skipped
    // member counts against it like a failed one.
    const failed: Array<{ member: GoveeDevice; reason: string }> = counted
      .filter(d => !members.includes(d))
      .map(member => ({ member, reason: "not reachable over LAN" }));
    // What a member outside `counted` did not take is no failure of the group.
    const fail = (member: GoveeDevice, reason: string): void => {
      if (counted.includes(member)) {
        failed.push({ member, reason });
      }
    };
    for (const member of members) {
      try {
        if (command === "lightScene") {
          // Same rule as music: a member without the scene took nothing (C10).
          if (!(await this.fanOutScene(group, member, value))) {
            fail(member, "does not know this scene");
            continue;
          }
        } else if (command === "music") {
          // A member that took nothing is not "reached" (F10): until 2026-09-14
          // the answer was ignored and a group of LAN lights acked a
          // sensitivity write no member could apply.
          if (!(await this.fanOutMusic(group, member, stateSuffix, value))) {
            fail(member, "took no music command");
            continue;
          }
        } else {
          await this.host.sendCommand(member, command, value);
          if (counted.includes(member) && this.host.awaitsReport(member, command)) {
            awaitingReport = true;
          }
        }
        succeeded += 1;
        this.warnedMembers.delete(`${group.deviceId}:${member.deviceId}`); // took it → re-arm its warning
      } catch (err) {
        this.host.log.debug(`Group fan-out to ${deviceLabel(member)}: ${errText(err)}`);
        fail(member, describeError(err));
      }
    }
    if (succeeded === 0) {
      this.warnGroupOnce(group, `all ${counted.length} member command(s) failed — command not sent`);
      return false;
    }
    this.warnedGroups.delete(group.deviceId); // recovered → re-arm the warn-once
    if (failed.length > 0) {
      this.reportFailedMembers(group, failed);
      return false;
    }
    // Nothing failed, but a member's own report is still due: the group stays unconfirmed, without a warning.
    return !awaitingReport;
  }

  /** Group members already warned about (`group:member`) — warn once, then debug until the member takes a command. */
  private readonly warnedMembers = new Set<string>();

  /**
   * One line for the members a group command did not reach while others took it
   * (issue #51): the group's datapoint stays unconfirmed (GV-13), and until 3.1.1
   * the members that did not switch stood in the debug log only. Warn while a
   * member in it is new to the warning, debug when all were named before — a
   * script writing to the group would otherwise repeat the line.
   *
   * @param group The group
   * @param failed The members that did not take the command, with the reason
   */
  private reportFailedMembers(group: GoveeDevice, failed: Array<{ member: GoveeDevice; reason: string }>): void {
    const names = failed.map(f => deviceLabel(f.member)).join(", ");
    const reasons = [...new Set(failed.map(f => f.reason))].join("; ");
    const msg = `Command failed for ${names} (group "${group.name}"): ${reasons}`;
    const keys = failed.map(f => `${group.deviceId}:${f.member.deviceId}`);
    if (keys.some(k => !this.warnedMembers.has(k))) {
      keys.forEach(k => this.warnedMembers.add(k));
      this.host.log.warn(msg);
    } else {
      this.host.log.debug(msg);
    }
  }

  /** Groups already warned about (unreachable / all-failed) — warn once, then debug. */
  private readonly warnedGroups = new Set<string>();

  /**
   * Warn once per group about a failed fan-out, then demote repeats to debug
   * until the group recovers (a successful fan-out re-arms it).
   *
   * @param group The group whose fan-out failed
   * @param reason Human-readable reason appended to the log line
   */
  private warnGroupOnce(group: GoveeDevice, reason: string): void {
    const msg = `Group "${group.name}": ${reason}`;
    if (this.warnedGroups.has(group.deviceId)) {
      this.host.log.debug(msg);
    } else {
      this.warnedGroups.add(group.deviceId);
      this.host.log.warn(msg);
    }
  }

  /**
   * Resolve group member references to actual device objects.
   *
   * @param group BaseGroup device with groupMembers
   * @param devices Full device list to search
   */
  resolveMembers(group: GoveeDevice, devices: GoveeDevice[]): GoveeDevice[] {
    return resolveGroupMembers(group, devices);
  }

  /**
   * Fan out a scene command: match group scene name → member scene index.
   *
   * @param group BaseGroup device
   * @param member Target member device
   * @param value Dropdown index value
   * @returns true when a command went out to this member
   */
  private async fanOutScene(group: GoveeDevice, member: GoveeDevice, value: ioBroker.StateValue): Promise<boolean> {
    const groupPrefix = this.host.devicePrefix(group);
    const obj = await this.host.getObject(`${this.host.namespace}.${groupPrefix}.scenes.light_scene`);
    const groupStates = obj?.common?.states as Record<string, string> | undefined;
    const sceneName = groupStates?.[String(value)];
    if (!sceneName) {
      return false;
    }
    const memberIdx = member.scenes.findIndex(s => s.name === sceneName);
    if (memberIdx < 0) {
      return false; // this member does not know the scene — nothing sent
    }
    await this.host.sendCommand(member, "lightScene", memberIdx + 1);
    return true;
  }

  /**
   * Fan out a music command: match group music name → member music index.
   *
   * @param group BaseGroup device
   * @param member Target member device
   * @param stateSuffix Music-state-suffix
   * @param value Command value
   */
  private async fanOutMusic(
    group: GoveeDevice,
    member: GoveeDevice,
    stateSuffix: string,
    value: ioBroker.StateValue,
  ): Promise<boolean> {
    // Sensitivity/auto_color are forwarded directly
    if (stateSuffix !== "music.music_mode") {
      return this.host.sendMusicCommand(member, this.host.devicePrefix(member), stateSuffix, value);
    }
    const groupPrefix = this.host.devicePrefix(group);
    const obj = await this.host.getObject(`${this.host.namespace}.${groupPrefix}.music.music_mode`);
    const groupStates = obj?.common?.states as Record<string, string> | undefined;
    const musicName = groupStates?.[String(value)];
    if (!musicName) {
      return false;
    }
    // The member's OWN declared modes, by normalised name — the same list its
    // send resolves the index against (M5). A member without music_setting
    // does not know the mode: nothing is sent, and it does not count.
    const key = musicNameKey(musicName);
    const memberIdx = memberMusicModes(member).findIndex(m => musicNameKey(m.name) === key);
    if (memberIdx < 0) {
      return false;
    }
    return this.host.sendMusicCommand(member, this.host.devicePrefix(member), "music.music_mode", memberIdx + 1);
  }
}
