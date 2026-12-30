// Where a light's own effects stand in the object tree. No imports: the dropdown reset needs the ids and nothing else.

/** The channel of the effects. */
export const EFFECTS_CHANNEL = "effects";

/** Where each part of an effect stands, below the device. */
export const EFFECT_IDS = {
  effect: "effects.effect",
  colors: "effects.effect_colors",
  background: "effects.effect_background",
  speed: "effects.effect_speed",
  command: "effects.command",
} as const;
