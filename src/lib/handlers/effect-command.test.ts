import { describe, expect, it, vi } from "vitest";
import en from "../../../admin/i18n/en.json";

vi.mock("@iobroker/adapter-core", () => ({
  I18n: {
    getTranslatedObject: (key: string) => ({ en: (en as Record<string, string>)[key] }),
    translate: (key: string) => (en as Record<string, string>)[key],
  },
}));

import devicesFile from "../../../devices.json";
import type { DeviceEntry } from "../device-catalog";
import { DeviceRegistry } from "../device-registry";
import { effectsOf, type EffectOrder } from "../effects";
import { sendEffectCommand, type EffectCommandAdapter, type EffectValues } from "./effect-command";
import { createTestDevice } from "../../../test/test-helpers";

const catalog = devicesFile.devices as unknown as Record<string, DeviceEntry>;
const PREFIX = "devices.h612f-5a07";

function makeRig(
  sku: string,
  stored: Record<string, ioBroker.StateValue> = {},
): { sent: EffectOrder[]; write: (id: string, value: ioBroker.StateValue) => Promise<EffectValues> } {
  const sent: EffectOrder[] = [];
  const adapter = {
    namespace: "govee-smart.0",
    deviceRegistry: new DeviceRegistry({ data: { devices: { [sku]: catalog[sku] } } }),
    deviceManager: {
      sendCommand: (_device: unknown, command: string, order: EffectOrder) => {
        expect(command).toBe("effect");
        sent.push(order);
        return Promise.resolve(order);
      },
    },
    getStateAsync: (id: string) => {
      const value = stored[id.replace(`govee-smart.0.${PREFIX}.`, "")];
      return Promise.resolve(value === undefined ? null : ({ val: value } as ioBroker.State));
    },
  } as unknown as EffectCommandAdapter;
  const device = createTestDevice({ sku });
  return { sent, write: (id, value) => sendEffectCommand(adapter, device, PREFIX, id, value) };
}

// The number a named effect has in the dropdown
const place = (sku: string, name: string): string =>
  String(effectsOf(catalog[sku].quirks).findIndex(e => e.name === name) + 1);
const BREATHE = place("H612F", "Breathe");

const STORED = {
  "effects.effect_colors": "#ff5000",
  "effects.effect_background": "#101010",
  "effects.effect_speed": 80,
};

describe("sendEffectCommand", () => {
  it("a chosen effect goes out with the colours, the background and the speed of the datapoints", async () => {
    const rig = makeRig("H612F", STORED);
    expect(await rig.write("effects.effect", BREATHE)).toEqual({ "effects.effect": BREATHE });
    expect(rig.sent.map(o => [o.effect, o.look])).toEqual([
      ["Breathe", { colors: ["#ff5000"], background: "#101010", speed: 80 }],
    ]);
    expect(rig.sent[0].frames).toHaveLength(3);
  });

  it("before the user chose a look, the start values count", async () => {
    const rig = makeRig("H612F", { "effects.effect_colors": "", "effects.effect_speed": null });
    await rig.write("effects.effect", BREATHE);
    expect(rig.sent[0].look).toEqual({ colors: ["#ff0000", "#00ff00", "#0000ff"], background: "#000000", speed: 50 });
  });

  it("--- sends nothing, a number the list does not have is refused", async () => {
    const rig = makeRig("H612F", STORED);
    expect(await rig.write("effects.effect", "0")).toEqual({ "effects.effect": "0" });
    await expect(rig.write("effects.effect", "999")).rejects.toThrow('"999" is no effect of this light');
    expect(rig.sent).toEqual([]);
  });

  it("a colour, background or speed goes out with the running effect, in the form it is confirmed in", async () => {
    const rig = makeRig("H612F", { ...STORED, "effects.effect": BREATHE });
    expect(await rig.write("effects.effect_colors", "00FF00, 0000ff")).toEqual({
      "effects.effect_colors": "#00ff00,#0000ff",
    });
    expect(await rig.write("effects.effect_background", "#ABCDEF")).toEqual({ "effects.effect_background": "#abcdef" });
    expect(await rig.write("effects.effect_speed", 20)).toEqual({ "effects.effect_speed": 20 });
    expect(rig.sent.map(o => o.look)).toEqual([
      { colors: ["#00ff00", "#0000ff"], background: "#101010", speed: 80 },
      { colors: ["#ff5000"], background: "#abcdef", speed: 80 },
      { colors: ["#ff5000"], background: "#101010", speed: 20 },
    ]);
  });

  it("with no effect running a new look is only taken for the next one", async () => {
    const rig = makeRig("H612F", { ...STORED, "effects.effect": "0" });
    expect(await rig.write("effects.effect_speed", 20)).toEqual({ "effects.effect_speed": 20 });
    expect(rig.sent).toEqual([]);
  });

  it.each([
    ["effects.effect_colors", "red"],
    ["effects.effect_colors", ""],
    ["effects.effect_background", "#111111,#222222"],
    ["effects.effect_speed", 0],
  ])("%s refuses %s and sends nothing", async (id, value) => {
    const rig = makeRig("H612F", { ...STORED, "effects.effect": BREATHE });
    await expect(rig.write(id, value)).rejects.toThrow(`does not fit ${id}`);
    expect(rig.sent).toEqual([]);
  });

  it("the command line sends the effect and moves every datapoint to it", async () => {
    const rig = makeRig("H612F", STORED);
    expect(await rig.write("effects.command", " Breathe:#00ff00:30 ")).toEqual({
      "effects.command": "Breathe:#00ff00:30",
      "effects.effect": BREATHE,
      "effects.effect_colors": "#00ff00",
      "effects.effect_speed": 30,
      "effects.effect_background": "#101010",
    });
    expect(rig.sent.map(o => o.effect)).toEqual(["Breathe"]);
  });

  it("a mix has no entry in the choice", async () => {
    const rig = makeRig("H612F", STORED);
    const values = await rig.write("effects.command", "Twinkle 2+Chasing");
    expect(values["effects.effect"]).toBe("0");
    expect(rig.sent.map(o => o.effect)).toEqual(["Twinkle 2+Chasing 1"]);
  });

  it("an empty line sends nothing, and a light without a background gets no such value", async () => {
    const rig = makeRig("H60B2", { "effects.effect_colors": "#ff5000" });
    await expect(rig.write("effects.command", "")).resolves.toEqual({ "effects.command": "" });
    expect(rig.sent).toEqual([]);
    expect(Object.keys(await rig.write("effects.command", "Breathe"))).not.toContain("effects.effect_background");
  });
});
