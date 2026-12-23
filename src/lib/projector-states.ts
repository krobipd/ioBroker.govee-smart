// The datapoints of the laser and aurora projector (`laser.*`, `aurora.*`) — what each is called and offers. Which byte
// a setting is, its kind and its range stand in `projector.ts`; here they only get their ioBroker form.
import type { StateDefinition } from "./capability-mapper";
import { resolveLabel, tDesc, tName, type I18nKey } from "./i18n";
import { PROJECTOR_COLORS, PROJECTOR_FIELDS, type ProjectorId } from "./projector";

/** The pictures every colour of the laser can draw, by Govee's number from 1 on. */
const SHARED_PATTERNS: readonly I18nKey[] = [
  "patternStarrySky",
  "patternCrossStar",
  "patternStarRing",
  "patternMapleLeaf",
  "patternCake",
];

/**
 * A pattern list: 0 = no picture, then the shared pictures, then the ones of this colour (Govee Home 7.7.10, module
 * `pact_h6092`).
 *
 * @param own The pictures of this colour, from Govee's number 6 on
 */
const patterns = (...own: I18nKey[]): readonly I18nKey[] => ["patternNone", ...SHARED_PATTERNS, ...own];

/** What a setting is called, and for a choice its labels from the lowest number on. */
interface ProjectorText {
  name: I18nKey;
  desc: I18nKey;
  choices?: readonly I18nKey[];
}

/** One row per datapoint — the compiler keeps the list complete. */
const PROJECTOR_TEXTS: Readonly<Record<ProjectorId, ProjectorText>> = {
  "laser.power": { name: "laserPower", desc: "descLaserPower" },
  "laser.brightness": { name: "laserBrightness", desc: "descLaserBrightness" },
  "laser.pattern_red": {
    name: "laserPatternRed",
    desc: "descLaserPattern",
    choices: patterns(
      "patternStars",
      "patternSnowflake",
      "patternBell",
      "patternTrickOrTreat",
      "patternChristmasSock",
      "patternGhost",
      "patternSpiderWeb",
      "patternSkull",
      "patternPumpkin",
      "patternBat",
      "patternSpiral",
    ),
  },
  "laser.pattern_green": {
    name: "laserPatternGreen",
    desc: "descLaserPattern",
    choices: patterns(
      "patternStars",
      "patternSnowflake",
      "patternBell",
      "patternGift",
      "patternChristmasSock",
      "patternReindeer",
      "patternChristmasTree",
      "patternCandyCane",
      "patternPumpkin",
      "patternSpider",
      "patternSpiral",
    ),
  },
  "laser.pattern_blue": {
    name: "laserPatternBlue",
    desc: "descLaserPattern",
    choices: patterns(
      "patternHeart",
      "patternSnowflake",
      "patternStars",
      "patternGift",
      "patternReindeer",
      "patternChristmasTree",
      "patternCandyCane",
      "patternSpiderWeb",
      "patternGhost",
      "patternBat",
      "patternSpiral",
    ),
  },
  "laser.breathing": { name: "laserBreathing", desc: "descLaserBreathing" },
  "laser.breathing_speed": { name: "laserBreathingSpeed", desc: "descLaserBreathingSpeed" },
  "laser.orbit": { name: "laserOrbit", desc: "descLaserOrbit" },
  "laser.orbit_speed": { name: "laserOrbitSpeed", desc: "descLaserOrbitSpeed" },
  "aurora.power": { name: "auroraPower", desc: "descAuroraPower" },
  "aurora.flow_speed": { name: "auroraFlowSpeed", desc: "descAuroraFlowSpeed" },
  "aurora.brightness": { name: "auroraBrightness", desc: "descAuroraBrightness" },
  "aurora.color_change": {
    name: "auroraColorChange",
    desc: "descAuroraColorChange",
    choices: ["changeFade", "changeBreathe", "changeBlink", "changeStream"],
  },
  "aurora.color_change_speed": { name: "auroraColorChangeSpeed", desc: "descAuroraColorChangeSpeed" },
  "aurora.colors": { name: "auroraColors", desc: "descAuroraColors" },
};

/**
 * Type, role, range and start value of a setting — the start value is its lowest one, until the first report.
 *
 * @param id The datapoint, e.g. `laser.brightness`
 */
function formOf(id: ProjectorId): Pick<StateDefinition, "type" | "role" | "def" | "unit" | "min" | "max" | "states"> {
  if (id === PROJECTOR_COLORS) {
    return { type: "string", role: "text", def: "" };
  }
  const { kind, min, max } = PROJECTOR_FIELDS[id];
  switch (kind) {
    case "switch":
      return { type: "boolean", role: "switch", def: false };
    case "brightness":
      return { type: "number", role: "level.dimmer", unit: "%", min, max, def: min };
    case "speed":
      return { type: "number", role: "level.speed", min, max, def: min };
    case "choice": {
      const labels = PROJECTOR_TEXTS[id].choices ?? [];
      const states = Object.fromEntries(labels.map((key, index) => [String(min + index), resolveLabel(key)]));
      return { type: "string", role: "text", states, def: String(min) };
    }
  }
}

/** The definitions of the projector's datapoints, in the channels `laser` and `aurora`. */
export function projectorStateDefs(): StateDefinition[] {
  return (Object.keys(PROJECTOR_TEXTS) as ProjectorId[]).map(id => {
    const [channel, stateId] = id.split(".");
    const { name, desc } = PROJECTOR_TEXTS[id];
    return {
      id: stateId,
      channel,
      name: tName(name),
      desc: tDesc(desc),
      write: true,
      ...formOf(id),
      capabilityType: "local",
      capabilityInstance: "projector",
    };
  });
}
