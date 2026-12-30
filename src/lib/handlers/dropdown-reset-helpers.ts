import { EFFECT_IDS } from "../effect-ids";
import { PROJECTOR_COMMAND, PROJECTOR_IDS } from "../projector";

/**
 * Adapter surface required by the dropdown-reset helpers. Loose
 * `setState` shape for utils.Adapter structural matching.
 */
export interface GroupStateHelpersAdapter {
  /** The instance namespace, e.g. `govee-smart.0`. */
  readonly namespace: string;
  /** Read one own state. */
  getStateAsync(id: string): Promise<ioBroker.State | null | undefined>;
  /** Write one own state. */
  setState(id: string, state: ioBroker.SettableState | ioBroker.StateValue): Promise<unknown>;
}

/**
 * State-suffix → command-name lookup for writable states. Segment indices
 * are dynamic and handled by regex in {@link stateToCommand} — everything
 * else is a straight string mapping.
 */
export const STATE_TO_COMMAND: Readonly<Record<string, string>> = {
  "control.power": "power",
  "control.brightness": "brightness",
  "control.color_rgb": "colorRgb",
  "control.color_temperature": "colorTemperature",
  "control.scene": "scene",
  "control.gradient_toggle": "gradientToggle",
  "control.work_mode": "workMode",
  "control.mode_value": "workMode",
  "control.target_temperature": "targetTemperature",
  "control.auto_stop": "targetTemperature",
  "scenes.light_scene": "lightScene",
  "scenes.diy_scene": "diyScene",
  "scenes.scene_speed": "sceneSpeed",
  "music.music_mode": "music",
  "music.music_sensitivity": "music",
  "music.music_auto_color": "music",
  "snapshots.snapshot_cloud": "snapshot",
  "segments.command": "segmentBatch",
  [EFFECT_IDS.effect]: "effect",
  [EFFECT_IDS.colors]: "effect",
  [EFFECT_IDS.background]: "effect",
  [EFFECT_IDS.speed]: "effect",
  [EFFECT_IDS.command]: "effect",
};

/** Dropdowns whose value is a mode-selection — reset to "---" (0) when the mode stops. */
export const MODE_DROPDOWNS: readonly string[] = [
  "scenes.light_scene",
  "scenes.diy_scene",
  "snapshots.snapshot_cloud",
  "snapshots.snapshot_local",
  "music.music_mode",
  EFFECT_IDS.effect,
];

/** Map command → its own dropdown path (excluded from reset when that mode is the one that was just activated). */
export const COMMAND_DROPDOWN: Readonly<Record<string, string>> = {
  lightScene: "scenes.light_scene",
  diyScene: "scenes.diy_scene",
  snapshot: "snapshots.snapshot_cloud",
  snapshotLocal: "snapshots.snapshot_local",
  music: "music.music_mode",
  effect: EFFECT_IDS.effect,
  colorRgb: "",
  colorTemperature: "",
};

/**
 * Map state suffix to command name. Simple suffixes live in
 * {@link STATE_TO_COMMAND}; segment indices need regex extraction because
 * they're dynamic. The three music states all route to the same "music"
 * command — the handler reads sibling values.
 *
 * @param suffix State ID suffix (e.g. "power", "brightness")
 */
export function stateToCommand(suffix: string): string | null {
  const direct = STATE_TO_COMMAND[suffix];
  if (direct) {
    return direct;
  }
  if (PROJECTOR_IDS.includes(suffix)) {
    return `${PROJECTOR_COMMAND}${suffix}`;
  }
  const segColorMatch = /^segments\.(\d+)\.color$/.exec(suffix);
  if (segColorMatch) {
    return `segmentColor:${segColorMatch[1]}`;
  }
  const segBrightMatch = /^segments\.(\d+)\.brightness$/.exec(suffix);
  if (segBrightMatch) {
    return `segmentBrightness:${segBrightMatch[1]}`;
  }
  return null;
}

/**
 * What a written datapoint does to the mode dropdowns — the ONE rule for a device and a group (until 3.1.0 the
 * group reset only after a scene or music mode, so a group switched off or set to a colour kept showing its old
 * scene; audit DRY-4): power off resets every mode, a mode or a colour resets the other modes, the music
 * sensitivity and auto colour and the look of an effect change no mode.
 *
 * @param adapter ioBroker adapter surface
 * @param prefix Device or group state prefix
 * @param stateSuffix The written datapoint (`control.power`, `scenes.light_scene`, …)
 * @param val The value that went out
 * @param since When the user wrote it — a selection made at that moment or later stays
 */
export async function resetAfterWrite(
  adapter: GroupStateHelpersAdapter,
  prefix: string,
  stateSuffix: string,
  val: ioBroker.StateValue,
  since?: number,
): Promise<void> {
  const command = stateToCommand(stateSuffix);
  if (!command) {
    return;
  }
  // One setting of the projector switches it to its own mode, whatever scene ran before.
  if ((command === "power" && val === false) || command.startsWith(PROJECTOR_COMMAND)) {
    await resetModeDropdowns(adapter, prefix, "", since);
    return;
  }
  if (command === "music" && stateSuffix !== "music.music_mode") {
    return;
  }
  if (command === "effect" && stateSuffix !== EFFECT_IDS.effect && stateSuffix !== EFFECT_IDS.command) {
    return;
  }
  await resetRelatedDropdowns(adapter, prefix, command, since);
}

/**
 * Reset related dropdown states when switching between scenes/snapshots/colors.
 * Each mode-switch resets all OTHER mode dropdowns to "---" (0).
 *
 * @param adapter ioBroker adapter surface
 * @param prefix Device state prefix
 * @param activeCommand The command that was just executed
 * @param since When the user wrote it, see {@link resetAfterWrite}
 */
export async function resetRelatedDropdowns(
  adapter: GroupStateHelpersAdapter,
  prefix: string,
  activeCommand: string,
  since?: number,
): Promise<void> {
  if (!(activeCommand in COMMAND_DROPDOWN)) {
    return;
  }
  const ownDropdown = COMMAND_DROPDOWN[activeCommand];
  await resetModeDropdowns(adapter, prefix, ownDropdown, since);
}

/**
 * Whether the user chose this selection at `since` or later. Its last change says so, not its timestamp alone — the
 * confirmation of an earlier choice renews that; the same entry chosen again changes nothing and is still unconfirmed.
 *
 * @param selection The dropdown's state
 * @param since The moment to compare with
 */
function chosenSince(selection: ioBroker.State, since: number): boolean {
  return selection.lc >= since || (!selection.ack && selection.ts >= since);
}

/**
 * Reset every mode dropdown except `keep` (empty = reset all). Used both for
 * mode-switches (keep the new mode's own dropdown) and for power-off
 * (reset everything — a device that's off has no active mode).
 *
 * @param adapter ioBroker adapter surface
 * @param prefix Device state prefix
 * @param keep   Dropdown path to leave untouched (e.g. "music.music_mode"), or "" to reset all
 * @param since When the user wrote the mode that ends the others. The reset runs after the send, and a selection made
 *   meanwhile is the newer wish: without this the colour of a moment ago set the music mode chosen after it to "---",
 *   confirmed, while its command was still on its way. A report of the device carries no such moment.
 */
export async function resetModeDropdowns(
  adapter: GroupStateHelpersAdapter,
  prefix: string,
  keep: string,
  since = Infinity,
): Promise<void> {
  await Promise.all(
    MODE_DROPDOWNS.filter(d => d !== keep).map(async dropdown => {
      const stateId = `${adapter.namespace}.${prefix}.${dropdown}`;
      const current = await adapter.getStateAsync(stateId);
      if (current?.val && current.val !== "0" && current.val !== 0 && !chosenSince(current, since)) {
        await adapter.setState(stateId, { val: "0", ack: true });
      }
    }),
  );
}
