// The datapoints of a light's own effects, in their own channel (`effects.ts` turns them into bytes).
import type { StateDefinition } from "./capability-mapper";
import { buildUniqueLabelMap } from "./dropdown-labels";
import { EFFECTS_CHANNEL } from "./effect-ids";
import { effectLabel, hasBackground, type Effect, type EffectLook } from "./effects";
import { tDesc, tName } from "./i18n";

/** The look of an effect until the user chooses one. */
export const DEFAULT_LOOK: EffectLook = { colors: ["#ff0000", "#00ff00", "#0000ff"], background: "#000000", speed: 50 };

/**
 * The datapoints for the effects of one light. The background exists only where one of its effects has one.
 *
 * @param effects The light's effects, at least one
 */
export function effectStateDefs(effects: readonly Effect[]): StateDefinition[] {
  const local = { write: true, capabilityType: "local", capabilityInstance: "effects", channel: EFFECTS_CHANNEL };
  const defs: StateDefinition[] = [
    {
      ...local,
      id: "effect",
      name: tName("effectSelection"),
      desc: tDesc("descEffect"),
      type: "string",
      role: "text",
      states: buildUniqueLabelMap(effects.map(effect => ({ name: effectLabel(effect) }))),
      def: "0",
    },
    {
      ...local,
      id: "effect_colors",
      name: tName("effectColors"),
      desc: tDesc("descEffectColors"),
      type: "string",
      role: "text",
      def: DEFAULT_LOOK.colors.join(","),
    },
    {
      ...local,
      id: "effect_speed",
      name: tName("effectSpeed"),
      desc: tDesc("descEffectSpeed"),
      type: "number",
      role: "level",
      min: 1,
      max: 100,
      def: DEFAULT_LOOK.speed,
    },
    {
      ...local,
      id: "command",
      name: tName("effectCommand"),
      desc: tDesc("descEffectCommand"),
      type: "string",
      role: "text",
      def: "",
    },
  ];
  if (effects.some(hasBackground)) {
    defs.push({
      ...local,
      id: "effect_background",
      name: tName("effectBackground"),
      desc: tDesc("descEffectBackground"),
      type: "string",
      role: "level.color.rgb",
      def: DEFAULT_LOOK.background,
    });
  }
  return defs;
}
