// IPv4 addresses as Govee carries them and as a user types them — import-free, so the diagnostics report, the account
// broker, the LAN client and the device manager read them by one rule.

/** Only digits. */
const DIGITS_RE = /^\d+$/;

/**
 * A dotted IPv4 address, every part 0–255 without a leading zero — as text, so the form of the device manager checks
 * the same in the browser.
 */
export const DOTTED_IPV4_PATTERN =
  "^(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)(?:\\.(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)){3}$";

/** {@link DOTTED_IPV4_PATTERN} as a regular expression. */
const DOTTED_RE = new RegExp(DOTTED_IPV4_PATTERN);

/**
 * The networks a Govee light can stand in: the private ranges of RFC 1918 and link-local. As text, so the form of the device
 * manager checks the same in the browser; the LAN limits only admit a private target
 * (`api-limits.json`, `network: "private"`).
 */
export const LIGHT_ADDRESS_PATTERN =
  "^(?:10\\.\\d{1,3}|172\\.(?:1[6-9]|2\\d|3[01])|192\\.168|169\\.254)\\.\\d{1,3}\\.\\d{1,3}$";

/** {@link LIGHT_ADDRESS_PATTERN} as a regular expression. */
const LIGHT_ADDRESS_RE = new RegExp(LIGHT_ADDRESS_PATTERN);

/**
 * Decode a little-endian IPv4 number, or undefined when it is not one — Govee's `lanInfo.addr` (#13, #49, #50).
 *
 * @param value The number as it appeared
 */
export function littleEndianIpv4(value: unknown): string | undefined {
  const n =
    typeof value === "number" ? value : typeof value === "string" && DIGITS_RE.test(value) ? Number(value) : NaN;
  if (!Number.isInteger(n) || n <= 0 || n > 0xffffffff) {
    return undefined;
  }
  return [n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, (n >>> 24) & 0xff].join(".");
}

/**
 * Whether a text is the address of a device in the user's own network: a dotted IPv4 address in a private range or
 * link-local — never loopback, multicast or a broadcast to everyone.
 *
 * @param value The address as typed or reported
 */
export function isLightAddress(value: unknown): value is string {
  return typeof value === "string" && DOTTED_RE.test(value) && LIGHT_ADDRESS_RE.test(value);
}
