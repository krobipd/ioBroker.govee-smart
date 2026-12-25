/**
 * Which command byte an effect of the music mode has on the device itself.
 *
 * Govee's API numbers the modes of `music_setting` by their place in the list; the light knows its effects by a code of
 * its own. The codes stand in the Govee app, one list per lamp type, and the names Govee's API gives a device tell the
 * type: a list is looked up only when the device declares exactly its names. Lists whose names several types share with
 * different codes (Energic/Rhythm/Spectrum/Rolling alone) are left out on purpose — the caller sends those over the API,
 * and so does a model whose catalog entry routes `music` there.
 */
/** How one effect is addressed in the `33 05 …` frame. */
export interface MusicEffect {
  /** The mode byte behind `33 05`. */
  readonly subMode: number;
  /** The effect's code. */
  readonly code: number;
  /** The bytes between sensitivity and colour field; absent = the frame of this effect has no colour field. */
  readonly colorLead?: readonly number[];
}

interface MusicFamily {
  readonly subMode: number;
  /** Mode name (letters and digits, lower case) → code; null = declared, but its code is not known. */
  readonly codes: Readonly<Record<string, number | null>>;
  /** Mode name → the bytes in front of its colour field. */
  readonly colorLead?: Readonly<Record<string, readonly number[]>>;
}

const FAMILIES: readonly MusicFamily[] = [
  // Strips and TV lights (H61xx, H6097, H6099 …); measured on an H61BE
  {
    subMode: 0x13,
    codes: {
      energic: 0x05,
      rhythm: 0x03,
      spectrum: 0x04,
      rolling: 0x06,
      separation: 0x32,
      hopping: 0x33,
      pianokeys: 0x34,
      fountain: 0x35,
      dayandnight: 0x37,
      sprouting: 0x30,
      shiny: 0x31,
    },
    // Energic carries sensitivity alone in the app; the colour field of the others is recorded on an H6199
    colorLead: { rhythm: [0], spectrum: [0], rolling: [0] },
  },
  // H6062
  {
    subMode: 0x13,
    codes: {
      energic: 0x05,
      rhythm: 0x44,
      bounce: 0x47,
      hopping: 0x48,
      strike: 0x45,
      vibrate: 0x46,
      separation: 0x32,
      pianokeys: 0x34,
      fountain: 0x35,
      dayandnight: 0x37,
      sprouting: 0x30,
      shiny: 0x31,
    },
  },
  // Floor lamps H6072, H6076
  {
    subMode: 0x0f,
    codes: {
      energic: 0x00,
      dynamic: null,
      calm: null,
      bounce: 0x08,
      hopping: 0x02,
      strike: 0x06,
      vibrate: 0x07,
      skittles: 0x4d,
      torch: 0x50,
      candycrush: 0x4e,
      fusion: 0x4f,
      luminous: 0x51,
      separation: 0x32,
    },
    colorLead: { energic: [], bounce: [], hopping: [], strike: [], vibrate: [] },
  },
  // H607C
  {
    subMode: 0x13,
    codes: {
      touching: 0x73,
      rhythm: 0x72,
      hopping: 0x33,
      blend: 0x4f,
      luminous: 0x51,
      fantasy: 0x74,
      stippling: 0x83,
      splash: 0x84,
      spring: 0x85,
    },
  },
  // Curtain H70B1; Dream Color confirmed by the device's own report
  {
    subMode: 0x13,
    codes: {
      meteorshower: 0x65,
      crossing: 0x57,
      dreamcolor: 0x66,
      floatingmist: 0x56,
      spectrum: 0x54,
      fallingsand: 0x67,
    },
  },
  // H6871
  {
    subMode: 0x13,
    codes: {
      energic: 0x05,
      rhythm: 0x03,
      separation: 0x32,
      hopping: 0x33,
      pianokeys: 0x34,
      fountain: 0x35,
      dayandnight: 0x37,
      flow: 0x80,
      spin: 0x82,
      blend: 0x91,
      spring: 0x81,
      ripple: 0x92,
    },
  },
  // H1630
  {
    subMode: 0x13,
    codes: {
      rhythm: 0x4b,
      shiny: 0x31,
      energic: 0x39,
      hopping: 0x48,
      rolling: 0x49,
      stippling: 0x83,
      colorful: 0x63,
      smudge: 0xaf,
      flexing: 0xae,
      spin: null,
    },
  },
  // H1771
  {
    subMode: 0x13,
    codes: { rhythm: 0x04, flexing: 0xae, pianokeys: 0x34, hopping: 0x48, luminous: 0x51, rolling: 0x49 },
  },
  // H60B2
  {
    subMode: 0x13,
    codes: {
      stippling: 0x83,
      rhythm: 0x4b,
      hopping: 0x48,
      colorful: 0x63,
      luminous: 0x51,
      rolling: 0x49,
      sprouting: 0x43,
    },
  },
  // H60C1
  {
    subMode: 0x13,
    codes: { stippling: 0x83, hopping: 0x48, colorful: 0x63, luminous: 0x51, rolling: 0x52, pianokeys: 0x64 },
  },
];

/**
 * A music-mode name reduced to letters and digits, lower case — Govee writes
 * the same mode as "PianoKeys" on one model and "Piano Keys" on another.
 *
 * @param name Mode name
 */
export function musicNameKey(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/**
 * The lamp type whose list is exactly the names this device declares.
 *
 * @param modeNames Every mode name the device declares
 */
function familyOf(modeNames: readonly string[]): MusicFamily | undefined {
  const declared = new Set(modeNames.map(musicNameKey));
  return FAMILIES.find(f => {
    const known = Object.keys(f.codes);
    return known.length === declared.size && known.every(k => declared.has(k));
  });
}

/**
 * The mode a device names in its own report, as {@link musicNameKey} — the way back of {@link localMusicEffect}. Null
 * when the bytes are no effect known for this device.
 *
 * @param modeNames Every mode name the device declares
 * @param subMode The mode byte of the report
 * @param code The effect's code in the report
 */
export function localMusicName(modeNames: readonly string[], subMode: number, code: number): string | null {
  const family = familyOf(modeNames);
  if (family?.subMode !== subMode) {
    return null;
  }
  return Object.keys(family.codes).find(name => family.codes[name] === code) ?? null;
}

/**
 * The effect a mode name stands for on this device, or null when its code is not known for certain.
 *
 * @param modeNames Every mode name the device declares
 * @param name The chosen one
 */
export function localMusicEffect(modeNames: readonly string[], name: string): MusicEffect | null {
  const family = familyOf(modeNames);
  const key = musicNameKey(name);
  const code = family?.codes[key];
  if (!family || code === undefined || code === null) {
    return null;
  }
  const colorLead = family.colorLead?.[key];
  return { subMode: family.subMode, code, ...(colorLead ? { colorLead } : {}) };
}
