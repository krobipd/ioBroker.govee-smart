import {
  COMMAND_DROPDOWN,
  MODE_DROPDOWNS,
  STATE_TO_COMMAND,
  resetAfterWrite,
  resetModeDropdowns,
  resetRelatedDropdowns,
  stateToCommand,
  type GroupStateHelpersAdapter,
} from "./dropdown-reset-helpers";

function makeAdapter(initial: Record<string, ioBroker.StateValue> = {}): {
  adapter: GroupStateHelpersAdapter;
  states: Map<string, ioBroker.StateValue>;
  writes: Array<{ id: string; val: ioBroker.StateValue }>;
} {
  const states = new Map<string, ioBroker.StateValue>(Object.entries(initial));
  const writes: Array<{ id: string; val: ioBroker.StateValue }> = [];
  return {
    states,
    writes,
    adapter: {
      namespace: "govee-smart.0",
      getStateAsync: id =>
        Promise.resolve(states.has(id) ? ({ val: states.get(id), ack: true } as ioBroker.State) : null),
      setState: (id, state) => {
        const val = (state as { val: ioBroker.StateValue }).val;
        states.set(id, val);
        writes.push({ id, val });
        return Promise.resolve();
      },
    },
  };
}

const PREFIX = "devices.h6160_0011";
const id = (dropdown: string): string => `govee-smart.0.${PREFIX}.${dropdown}`;

describe("stateToCommand", () => {
  it("extracts dynamic segment-index commands via regex (not in the static table)", () => {
    expect(stateToCommand("segments.3.color")).toBe("segmentColor:3");
    expect(stateToCommand("segments.12.brightness")).toBe("segmentBrightness:12");
  });

  it("does NOT match non-numeric or nested segment paths", () => {
    expect(stateToCommand("segments.abc.color")).toBeNull();
    expect(stateToCommand("segments.3.color.extra")).toBeNull();
    expect(stateToCommand("segments.command.color")).toBeNull();
  });

  it("returns null for unmapped suffixes so the generic-capability path takes over", () => {
    expect(stateToCommand("control.unknown_toggle")).toBeNull();
    expect(stateToCommand("info.online")).toBeNull();
  });

  it("routes all three music states to the one shared 'music' command (handler reads siblings)", () => {
    expect(stateToCommand("music.music_mode")).toBe("music");
    expect(stateToCommand("music.music_sensitivity")).toBe("music");
    expect(stateToCommand("music.music_auto_color")).toBe("music");
  });

  it("maps the snake_case colour state ids to their (camelCase) command tokens (B2 write path)", () => {
    // The user writes the renamed control.color_rgb / control.color_temperature
    // states; the internal command token stays camelCase (it mirrors the cloud
    // capability instance it targets). This is the guarantee the rename didn't
    // orphan the control path.
    expect(stateToCommand("control.color_rgb")).toBe("colorRgb");
    expect(stateToCommand("control.color_temperature")).toBe("colorTemperature");
    // The old camelCase suffixes no longer resolve (hard-cut).
    expect(stateToCommand("control.colorRgb")).toBeNull();
    expect(stateToCommand("control.colorTemperature")).toBeNull();
  });
});

describe("table invariants", () => {
  it("every MODE_DROPDOWN that is writable has a STATE_TO_COMMAND route (except local-only snapshot_local)", () => {
    // snapshot_local is handled by a dedicated branch in onStateChange (the
    // local snapshot store), not via STATE_TO_COMMAND — everything else in
    // MODE_DROPDOWNS must be routable or a user write would dead-end.
    for (const dropdown of MODE_DROPDOWNS) {
      if (dropdown === "snapshots.snapshot_local") {
        continue;
      }
      expect(STATE_TO_COMMAND[dropdown], `${dropdown} must have a command route`).toBeDefined();
    }
  });

  it("every non-empty COMMAND_DROPDOWN target is a known MODE_DROPDOWN (reset would silently no-op otherwise)", () => {
    for (const [command, dropdown] of Object.entries(COMMAND_DROPDOWN)) {
      if (dropdown === "") {
        continue; // colorRgb/colorTemperature reset ALL dropdowns by design
      }
      expect(MODE_DROPDOWNS, `${command} → ${dropdown}`).toContain(dropdown);
    }
  });
});

describe("resetModeDropdowns", () => {
  it("resets every active dropdown except `keep` to '0'", async () => {
    const { adapter, states } = makeAdapter({
      [id("scenes.light_scene")]: "2",
      [id("scenes.diy_scene")]: "1",
      [id("music.music_mode")]: "5",
    });
    await resetModeDropdowns(adapter, PREFIX, "music.music_mode");
    expect(states.get(id("scenes.light_scene"))).toBe("0");
    expect(states.get(id("scenes.diy_scene"))).toBe("0");
    expect(states.get(id("music.music_mode"))).toBe("5"); // kept
  });

  it("keep='' resets everything (power-off semantics: an off device has no active mode)", async () => {
    const { adapter, states } = makeAdapter({
      [id("scenes.light_scene")]: "2",
      [id("music.music_mode")]: "5",
      [id("snapshots.snapshot_cloud")]: "1",
    });
    await resetModeDropdowns(adapter, PREFIX, "");
    expect(states.get(id("scenes.light_scene"))).toBe("0");
    expect(states.get(id("music.music_mode"))).toBe("0");
    expect(states.get(id("snapshots.snapshot_cloud"))).toBe("0");
  });

  it("does not write dropdowns that are already reset (0/'0'/empty) — no ack churn", async () => {
    const { adapter, writes } = makeAdapter({
      [id("scenes.light_scene")]: "0",
      [id("scenes.diy_scene")]: 0,
      [id("music.music_mode")]: "",
    });
    await resetModeDropdowns(adapter, PREFIX, "");
    expect(writes).toHaveLength(0);
  });

  it("tolerates missing dropdown states (device without music/snapshots)", async () => {
    const { adapter, writes } = makeAdapter({});
    await resetModeDropdowns(adapter, PREFIX, "");
    expect(writes).toHaveLength(0);
  });
});

describe("a selection made after the write that ends the other modes", () => {
  const selection = (ack: boolean, ts: number, lc: number): ioBroker.State => ({ val: "2", ack, ts, lc, from: "" });
  it.each([
    ["chosen later, not confirmed yet", selection(false, 1003, 1003), false],
    ["chosen later and confirmed", selection(true, 1005, 1003), false],
    ["the same entry chosen again later", selection(false, 1003, 500), false],
    ["chosen before, confirmed after", selection(true, 1005, 997), true],
    ["chosen before and never confirmed", selection(false, 997, 997), true],
  ])("%s", async (_name, stored, reset) => {
    const { adapter, writes } = makeAdapter();
    adapter.getStateAsync = stateId =>
      Promise.resolve(structuredClone(stateId === id("music.music_mode") ? stored : null));
    await resetAfterWrite(adapter, PREFIX, "control.color_rgb", "#123456", 1000);
    expect(writes.map(w => w.id)).toEqual(reset ? [id("music.music_mode")] : []);
  });

  it("power off reported by the device ends every mode", async () => {
    const { adapter, writes } = makeAdapter();
    adapter.getStateAsync = stateId =>
      Promise.resolve(stateId === id("music.music_mode") ? selection(true, 1005, 1003) : null);
    await resetModeDropdowns(adapter, PREFIX, "");
    expect(writes.map(w => w.id)).toEqual([id("music.music_mode")]);
  });
});

describe("resetRelatedDropdowns", () => {
  it("resets the OTHER mode dropdowns but keeps the command's own", async () => {
    const { adapter, states } = makeAdapter({
      [id("scenes.light_scene")]: "3",
      [id("snapshots.snapshot_cloud")]: "2",
    });
    await resetRelatedDropdowns(adapter, PREFIX, "lightScene");
    expect(states.get(id("scenes.light_scene"))).toBe("3"); // the activated mode survives
    expect(states.get(id("snapshots.snapshot_cloud"))).toBe("0");
  });

  it("colorRgb resets ALL mode dropdowns (static color ends any scene/music mode)", async () => {
    const { adapter, states } = makeAdapter({
      [id("scenes.light_scene")]: "3",
      [id("music.music_mode")]: "1",
    });
    await resetRelatedDropdowns(adapter, PREFIX, "colorRgb");
    expect(states.get(id("scenes.light_scene"))).toBe("0");
    expect(states.get(id("music.music_mode"))).toBe("0");
  });

  it("is a no-op for commands without a dropdown mapping (power, brightness, segment ops)", async () => {
    const { adapter, writes } = makeAdapter({ [id("scenes.light_scene")]: "3" });
    await resetRelatedDropdowns(adapter, PREFIX, "brightness");
    await resetRelatedDropdowns(adapter, PREFIX, "segmentColor:3");
    expect(writes).toHaveLength(0);
  });
});

describe("resetAfterWrite — one rule for a device and a group (audit DRY-4)", () => {
  const active = (): Record<string, ioBroker.StateValue> => ({
    [id("scenes.light_scene")]: "3",
    [id("music.music_mode")]: "2",
  });

  it("power off resets every mode", async () => {
    const { adapter, writes } = makeAdapter(active());
    await resetAfterWrite(adapter, PREFIX, "control.power", false);
    expect(writes.map(w => w.id).sort()).toEqual([id("music.music_mode"), id("scenes.light_scene")]);
  });

  it("power on and the brightness change no mode", async () => {
    const { adapter, writes } = makeAdapter(active());
    await resetAfterWrite(adapter, PREFIX, "control.power", true);
    await resetAfterWrite(adapter, PREFIX, "control.brightness", 40);
    expect(writes).toEqual([]);
  });

  it("a colour ends every mode, a scene keeps its own dropdown", async () => {
    const colour = makeAdapter(active());
    await resetAfterWrite(colour.adapter, PREFIX, "control.color_rgb", "#ff0000");
    expect(colour.writes).toHaveLength(2);
    const scene = makeAdapter(active());
    await resetAfterWrite(scene.adapter, PREFIX, "scenes.light_scene", "3");
    expect(scene.writes.map(w => w.id)).toEqual([id("music.music_mode")]);
  });

  it("the music sensitivity and auto colour change no mode — only the music mode does", async () => {
    const { adapter, writes } = makeAdapter(active());
    await resetAfterWrite(adapter, PREFIX, "music.music_sensitivity", 80);
    await resetAfterWrite(adapter, PREFIX, "music.music_auto_color", true);
    expect(writes).toEqual([]);
    await resetAfterWrite(adapter, PREFIX, "music.music_mode", "2");
    expect(writes.map(w => w.id)).toEqual([id("scenes.light_scene")]);
  });

  it("a running effect ends with every other mode, and an effect ends them; its look alone ends nothing (K17)", async () => {
    const running = { ...active(), [id("effects.effect")]: "5" };
    for (const [suffix, value] of [
      ["control.power", false],
      ["control.color_rgb", "#ff0000"],
      ["scenes.light_scene", "3"],
      ["music.music_mode", "2"],
    ] as const) {
      const { adapter, writes } = makeAdapter(running);
      await resetAfterWrite(adapter, PREFIX, suffix, value);
      expect(
        writes.map(w => w.id),
        suffix,
      ).toContain(id("effects.effect"));
    }
    for (const suffix of ["effects.effect", "effects.command"]) {
      const { adapter, writes } = makeAdapter(running);
      await resetAfterWrite(adapter, PREFIX, suffix, "5");
      expect(writes.map(w => w.id).sort(), suffix).toEqual([id("music.music_mode"), id("scenes.light_scene")]);
    }
    for (const suffix of ["effects.effect_colors", "effects.effect_background", "effects.effect_speed"]) {
      const { adapter, writes } = makeAdapter(running);
      await resetAfterWrite(adapter, PREFIX, suffix, "#ff0000");
      expect(writes, suffix).toEqual([]);
    }
  });
});
