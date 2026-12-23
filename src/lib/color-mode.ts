// The colour mode of a Govee light, read from its own report (krobi 2026-10-20 02:16 "perfect, then do it" on the
// colour-mode plan).
//
// Every colour report carries the mode: `colorTemInKelvin > 0` is colour temperature, `0` is RGB — the convention of
// the push, the LAN `devStatus` answer and the cloud state (`colorRgb` + `colorTemperatureK`), and the one govee2mqtt
// builds its two light modes on. Until 3.2.1 the adapter wrote both datapoints blindly: in colour-temperature mode
// `color_rgb` carried Govee's placeholder (black on the H1741/H600D/H66A1/H1630, white on the H6062/H6093/H6199 — all
// stored reports), in RGB mode `color_temperature` kept its last value, and a local snapshot restored that stale Kelvin
// instead of the colour.
//
// Some models emulate colour temperature with RGB: the Govee app sends the table colour of the Kelvin with Kelvin 0, and
// the device reports it the same way (#57 H6199: 4 app commands, each exactly one table entry; #40 H1310 status
// 255/178/91 = 2800 K). An exact table match is therefore read as colour temperature — a model with real white LEDs
// reports Kelvin > 0 and never reaches the table.

/** What a colour report means for the two datapoints; `null` = no value in this mode. */
export interface ColorMode {
  /** `control.color_rgb` (`#rrggbb`), null in colour-temperature mode. */
  colorRgb: string | null;
  /** `control.color_temperature` (Kelvin), null in RGB mode. */
  colorTemperature: number | null;
}

/**
 * Govee's colour-temperature table, 1000–10000 K in 100-K steps, two colours per step (the tint a colour-temperature
 * frame sends, and the second one the device answers with).
 *
 * Source: the Govee Home app's own table, `com.govee.base2kt.utils.ColorUtils.e()` (app 7.7.10), in the app's order.
 * Three colours stand at two steps (`#fff9fd` 6500/6600, `#f7f5ff` 6900/7000, `#eff0ff` 7300/7400); the app's map
 * keeps the later one, and so does {@link KELVIN_OF_TABLE_COLOR}. The 51 steps of pygovee-h6199-ble (2000–9000 K),
 * the table before, carry the same colours; #56 reports 9000 K as `#d9e1ff`.
 */
const TABLE: ReadonlyArray<readonly [number, string, string]> = [
  [1000, "ff3300", "ff3800"],
  [1100, "ff4500", "ff4700"],
  [1200, "ff5200", "ff5300"],
  [1300, "ff5d00", "ff5d00"],
  [1400, "ff6600", "ff6500"],
  [1500, "ff6f00", "ff6d00"],
  [1600, "ff7600", "ff7300"],
  [1700, "ff7c00", "ff7900"],
  [1800, "ff8200", "ff7e00"],
  [1900, "ff8700", "ff8300"],
  [2000, "ff8d0b", "ff8912"],
  [2100, "ff921d", "ff8e21"],
  [2200, "ff9829", "ff932c"],
  [2300, "ff9d33", "ff9836"],
  [2400, "ffa23c", "ff9d3f"],
  [2500, "ffa645", "ffa148"],
  [2600, "ffaa4d", "ffa54f"],
  [2700, "ffae54", "ffa957"],
  [2800, "ffb25b", "ffad5e"],
  [2900, "ffb662", "ffb165"],
  [3000, "ffb969", "ffb46b"],
  [3100, "ffbd6f", "ffb872"],
  [3200, "ffc076", "ffbb78"],
  [3300, "ffc37c", "ffbe7e"],
  [3400, "ffc682", "ffc184"],
  [3500, "ffc987", "ffc489"],
  [3600, "ffcb8d", "ffc78f"],
  [3700, "ffce92", "ffc994"],
  [3800, "ffd097", "ffcc99"],
  [3900, "ffd39c", "ffce9f"],
  [4000, "ffd5a1", "ffd1a3"],
  [4100, "ffd7a6", "ffd3a8"],
  [4200, "ffd9ab", "ffd5ad"],
  [4300, "ffdbaf", "ffd7b1"],
  [4400, "ffddb4", "ffd9b6"],
  [4500, "ffdfb8", "ffdbba"],
  [4600, "ffe1bc", "ffddbe"],
  [4700, "ffe2c0", "ffdfc2"],
  [4800, "ffe4c4", "ffe1c6"],
  [4900, "ffe5c8", "ffe3ca"],
  [5000, "ffe7cc", "ffe4ce"],
  [5100, "ffe8d0", "ffe6d2"],
  [5200, "ffead3", "ffe8d5"],
  [5300, "ffebd7", "ffe9d9"],
  [5400, "ffedda", "ffebdc"],
  [5500, "ffeede", "ffece0"],
  [5600, "ffefe1", "ffeee3"],
  [5700, "fff0e4", "ffefe6"],
  [5800, "fff1e7", "fff0e9"],
  [5900, "fff3ea", "fff2ec"],
  [6000, "fff4ed", "fff3ef"],
  [6100, "fff5f0", "fff4f2"],
  [6200, "fff6f3", "fff5f5"],
  [6300, "fff7f7", "fff6f8"],
  [6400, "fff8f8", "fff8fb"],
  [6500, "fff9fb", "fff9fd"],
  [6600, "fff9fd", "fef9ff"],
  [6700, "fefaff", "fcf7ff"],
  [6800, "fcf8ff", "f9f6ff"],
  [6900, "faf7ff", "f7f5ff"],
  [7000, "f7f5ff", "f5f3ff"],
  [7100, "f5f4ff", "f3f2ff"],
  [7200, "f3f3ff", "f0f1ff"],
  [7300, "f1f1ff", "eff0ff"],
  [7400, "eff0ff", "edefff"],
  [7500, "eeefff", "ebeeff"],
  [7600, "eceeff", "e9edff"],
  [7700, "eaedff", "e7ecff"],
  [7800, "e9ecff", "e6ebff"],
  [7900, "e7eaff", "e4eaff"],
  [8000, "e5e9ff", "e3e9ff"],
  [8100, "e4e9ff", "e1e8ff"],
  [8200, "e3e8ff", "e0e7ff"],
  [8300, "e1e7ff", "dee6ff"],
  [8400, "e0e6ff", "dde6ff"],
  [8500, "dfe5ff", "dce5ff"],
  [8600, "dde4ff", "dae4ff"],
  [8700, "dce3ff", "d9e3ff"],
  [8800, "dbe2ff", "d8e3ff"],
  [8900, "dae2ff", "d7e2ff"],
  [9000, "d9e1ff", "d6e1ff"],
  [9100, "d8e0ff", "d4e1ff"],
  [9200, "d7dfff", "d3e0ff"],
  [9300, "d6dfff", "d2dfff"],
  [9400, "d5deff", "d1dfff"],
  [9500, "d4ddff", "d0deff"],
  [9600, "d3ddff", "cfdfff"],
  [9700, "d2dcff", "cfdcff"],
  [9800, "d1dcff", "cedcff"],
  [9900, "d0dbff", "cdcdff"],
  [10000, "cfdaff", "ccdbff"],
];

/**
 * The range the app checks a colour against when it knows nothing of the light (`KelvinConfig.Config.a`, 7.7.10): a
 * table colour counts as a colour temperature only inside the light's own range.
 */
export const DEFAULT_COLOR_TABLE_RANGE: Readonly<{ min: number; max: number }> = { min: 2000, max: 9000 };

/** Table colour (`#rrggbb`, lower case) → Kelvin; both columns. */
export const KELVIN_OF_TABLE_COLOR: ReadonlyMap<string, number> = new Map(
  TABLE.flatMap(([kelvin, first, second]) => [
    [`#${first}`, kelvin],
    [`#${second}`, kelvin],
  ]),
);

/**
 * The table colour (`#rrggbb`) of a colour temperature — the nearest 100-K step inside the table.
 *
 * @param kelvin The colour temperature
 */
export function tableColorOf(kelvin: number): string {
  const step = Math.max(0, Math.min(TABLE.length - 1, Math.round((kelvin - TABLE[0][0]) / 100)));
  return `#${TABLE[step][1]}`;
}

/**
 * `#rrggbb` of three channels, each clamped to 0–255.
 *
 * @param r Red
 * @param g Green
 * @param b Blue
 */
function hexOf(r: number, g: number, b: number): string {
  const part = (v: number): string =>
    Math.max(0, Math.min(255, Math.round(v)))
      .toString(16)
      .padStart(2, "0");
  return `#${part(r)}${part(g)}${part(b)}`;
}

/**
 * What one colour report means — only for a report that carries BOTH fields; a report without one of them decides
 * nothing (a `brightness` echo, silence, an offline device keep the datapoints as they are).
 *
 * @param rgb The reported colour, 0–255 per channel
 * @param rgb.r Red
 * @param rgb.g Green
 * @param rgb.b Blue
 * @param kelvin The reported `colorTemInKelvin` / `colorTemperatureK`
 * @param range The light's colour-temperature range (`colorTableRange` in capability-mapper); a table colour outside it is a colour
 * @returns The two datapoint values
 */
export function colorModeOf(
  rgb: { r: number; g: number; b: number },
  kelvin: number,
  range: Readonly<{ min: number; max: number }> = DEFAULT_COLOR_TABLE_RANGE,
): ColorMode {
  if (kelvin > 0) {
    // Govee's colour in this mode is a placeholder (black or white, per model), not the light's colour.
    return { colorRgb: null, colorTemperature: kelvin };
  }
  const colorRgb = hexOf(rgb.r, rgb.g, rgb.b);
  // Like the app (`KelvinConfig.i`): a table colour outside the light's range stays a colour.
  const tableKelvin = KELVIN_OF_TABLE_COLOR.get(colorRgb);
  const inRange = tableKelvin !== undefined && tableKelvin >= range.min && tableKelvin <= range.max;
  return { colorRgb, colorTemperature: inRange ? tableKelvin : null };
}

/**
 * Whether a saved colour is Govee's colour-temperature placeholder — a local snapshot taken in colour-temperature mode
 * stored `#000000` (no colour) or, before the colour mode, the placeholder itself.
 *
 * @param colorRgb A saved `#rrggbb`
 */
export function isColorPlaceholder(colorRgb: string): boolean {
  const c = colorRgb.toLowerCase();
  return c === "#000000" || c === "#ffffff";
}

/**
 * Whether a saved colour state comes back as a colour temperature — local snapshots and the segment wizard's baseline.
 * True for a Kelvin with no colour (colour-temperature mode, GV-32) or with Govee's placeholder (a state saved before
 * the colour mode). A Kelvin next to a real colour is either the stale value of RGB mode (the defect #56/#57 exposed)
 * or a table colour — both come back as the colour, the way the device showed them.
 *
 * @param colorRgb The saved colour, if any
 * @param kelvin The saved Kelvin, if any
 */
export function restoresAsColorTemperature(
  colorRgb: string | null | undefined,
  kelvin: number | null | undefined,
): boolean {
  return typeof kelvin === "number" && kelvin > 0 && (typeof colorRgb !== "string" || isColorPlaceholder(colorRgb));
}
