// The devices the user deleted on their card in the device manager. Govee lists a device in the account, the App API
// and the LAN search alike, so a deleted device would come back with the next list — unless every way in asks this
// list first. One file in the instance data folder (`common.dataFolder`, carried by every backup), read once at the
// start and written through the fleet master data-file.ts. The way back is the device manager's „Excluded devices…“
// action or adding the lamp again by its address (yamaha's way, krobi 2026-12-15 16:07).
import { readDataFile, setAsideDataFile, writeDataFile } from "./data-file";
import { errText } from "./err-text";
import { mapKey } from "./device-key";
import { normalizeDeviceId } from "./types";

/** The file in the instance data folder. */
export const EXCLUDED_FILE = "excluded.json";

/** Where an unreadable list is kept instead of being overwritten by the next delete. */
export const EXCLUDED_ASIDE_FILE = "excluded.unreadable.json";

/** One deleted device. */
export interface ExcludedDevice {
  /** Govee's model. */
  sku: string;
  /** Govee's device id as Govee writes it — every source carries the same id. */
  deviceId: string;
  /** The object tree the device had (`devices.h6008-ab12`) — the list the user picks from shows it. */
  tree: string;
  /** The name the device had, for the same list. */
  name: string;
}

/**
 * Whether a value read from the file is one entry.
 *
 * @param value one element of the stored list
 */
function isEntry(value: unknown): value is ExcludedDevice {
  const entry = value as Partial<ExcludedDevice> | null;
  return (
    typeof entry === "object" &&
    entry !== null &&
    typeof entry.sku === "string" &&
    entry.sku !== "" &&
    typeof entry.deviceId === "string" &&
    normalizeDeviceId(entry.deviceId) !== "" &&
    typeof entry.tree === "string" &&
    typeof entry.name === "string"
  );
}

/** The list of deleted devices of one instance. */
export class ExcludedDevices {
  private entries: ExcludedDevice[] = [];
  /** The map keys of the entries — what every intake compares against. */
  private keys = new Set<string>();

  /**
   * @param dataDir The instance data folder
   * @param log The adapter log
   */
  constructor(
    private readonly dataDir: string,
    private readonly log: Pick<ioBroker.Logger, "warn">,
  ) {}

  /**
   * Read the list. A file that cannot be used is set aside — kept for the user, never overwritten — and the adapter
   * starts with an empty list: a deleted device may come back, which a new delete undoes; refusing every delete
   * until someone repairs a file by hand would not.
   */
  load(): void {
    const read = readDataFile(this.dataDir, EXCLUDED_FILE);
    if (read.error !== undefined || (read.value !== undefined && !Array.isArray(read.value))) {
      const reason = read.error ?? "not a list";
      try {
        setAsideDataFile(this.dataDir, EXCLUDED_FILE, EXCLUDED_ASIDE_FILE);
      } catch (e) {
        this.log.warn(`The list of deleted devices (${EXCLUDED_FILE}) could not be set aside: ${errText(e)}`);
      }
      this.log.warn(
        `The list of deleted devices (${EXCLUDED_FILE}) cannot be read (${reason}) — it is kept as ${EXCLUDED_ASIDE_FILE}; devices deleted earlier may show up again`,
      );
      this.set([]);
      return;
    }
    this.set(Array.isArray(read.value) ? read.value.filter(isEntry) : []);
  }

  /**
   * Whether a device is on the list.
   *
   * @param sku Govee's model
   * @param deviceId Govee's device id, in any of its spellings
   */
  has(sku: string, deviceId: string): boolean {
    return this.keys.has(mapKey(sku, deviceId));
  }

  /**
   * Whether a device map key (`mapKey`) belongs to a deleted device.
   *
   * @param key the map key
   */
  hasKey(key: string): boolean {
    return this.keys.has(key);
  }

  /** The object trees of the deleted devices. */
  trees(): Set<string> {
    return new Set(this.entries.map(entry => entry.tree));
  }

  /** The deleted devices, in the order they were deleted. */
  list(): readonly ExcludedDevice[] {
    return this.entries;
  }

  /**
   * Put a device on the list and write it — before its tree goes, so a list arriving in between cannot bring it
   * back. Throws when the file cannot be written; the list in memory then stays as it was.
   *
   * @param entry the deleted device
   */
  add(entry: ExcludedDevice): void {
    const next = [...this.entries.filter(e => mapKey(e.sku, e.deviceId) !== mapKey(entry.sku, entry.deviceId)), entry];
    writeDataFile(this.dataDir, EXCLUDED_FILE, next);
    this.set(next);
  }

  /**
   * Take devices off the list and write it. Throws when the file cannot be written; the list in memory then stays.
   *
   * @param deviceIds Govee's device ids, in any of their spellings
   * @returns the entries taken off
   */
  lift(deviceIds: readonly string[]): ExcludedDevice[] {
    const ids = new Set(deviceIds.map(normalizeDeviceId));
    const lifted = this.entries.filter(entry => ids.has(normalizeDeviceId(entry.deviceId)));
    if (lifted.length === 0) {
      return [];
    }
    const next = this.entries.filter(entry => !ids.has(normalizeDeviceId(entry.deviceId)));
    writeDataFile(this.dataDir, EXCLUDED_FILE, next);
    this.set(next);
    return lifted;
  }

  /**
   * Replace the list in memory.
   *
   * @param entries the new list
   */
  private set(entries: ExcludedDevice[]): void {
    this.entries = entries;
    this.keys = new Set(entries.map(entry => mapKey(entry.sku, entry.deviceId)));
  }
}
