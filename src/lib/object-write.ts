// Writing an object only when it changes — fleet rule (round 61): every object write goes to the database and to
// every subscriber, and the inventory run fails on a write that changes nothing. Whether a write changes something
// decides the fleet master known-objects.ts.
import { coveredBy } from "./known-objects";

/** The two object calls {@link extendIfChanged} needs. */
export interface ObjectWriter {
  /** Reads one object (namespace-less id). */
  getObjectAsync(id: string): Promise<ioBroker.Object | null | undefined>;
  /** Merges into one object (namespace-less id). */
  extendObject(id: string, patch: ioBroker.PartialObject): Promise<unknown>;
}

/**
 * `extendObject` only when the patch changes something — one read instead of a write that reaches every subscriber.
 *
 * @param adapter The adapter's object calls
 * @param id Namespace-less object id
 * @param patch What `extendObject` would merge
 * @returns true when the object was written
 */
export async function extendIfChanged(
  adapter: ObjectWriter,
  id: string,
  patch: ioBroker.PartialObject,
): Promise<boolean> {
  if (coveredBy(patch, await adapter.getObjectAsync(id))) {
    return false;
  }
  await adapter.extendObject(id, patch);
  return true;
}

/**
 * The object writes and deletes under way. js-controller goes on behind the object itself: a created state gets the
 * value of its `def`, a deleted one loses its value and its rooms and functions (8.0.2 `adapter.ts`
 * `_setObjectWithDefaultValue`, `extendObject`, `_delForeignObject`). A stop that calls back in between cuts that off,
 * so `onUnload` waits for {@link settled} before its callback (fleet suite D4), and once stopping nothing new starts.
 */
export class ObjectWrites {
  private readonly underWay = new Set<Promise<unknown>>();
  private readonly isStopping: () => boolean;

  /**
   * @param isStopping Reads the adapter's `unloading` flag
   */
  constructor(isStopping: () => boolean) {
    this.isStopping = isStopping;
  }

  /**
   * Run one write, unless the instance is stopping.
   *
   * @param write The write, with the read it depends on
   * @param skipped What the caller gets when nothing was written
   */
  async run<T>(write: () => Promise<T>, skipped: T): Promise<T> {
    if (this.isStopping()) {
      return skipped;
    }
    const running = write();
    this.underWay.add(running);
    try {
      return await running;
    } finally {
      this.underWay.delete(running);
    }
  }

  /** Resolves once every write under way has ended, also a failed one. */
  async settled(): Promise<void> {
    await Promise.allSettled([...this.underWay]);
  }
}
