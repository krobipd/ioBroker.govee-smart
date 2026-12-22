import { errText } from "../types";
import { markCloudPaths, updateConnectionState, type ConnectionStateAdapter } from "./connection-state";
import * as groupFanoutHandler from "./group-fanout-handler";

/** What the 20-second round needs: the connection contract, the group contract, and whether the adapter stops. */
export type OnlineSyncAdapter = ConnectionStateAdapter &
  groupFanoutHandler.GroupFanoutHandlerAdapter & {
    readonly unloading: boolean;
  };

/**
 * One round of the 20-second re-evaluation: every device's `info.online`,
 * the groups' reachability, the rollup and `info.connection`.
 *
 * @param adapter The adapter surface
 */
export async function runOnlineSyncRound(adapter: OnlineSyncAdapter): Promise<void> {
  // The body is one try: the group and connection updates are synchronous,
  // and a throw there would be an unhandled rejection of the timer's promise
  // — which ends the process, every 20 s again (fleet rule: top-level
  // try/catch in the async body).
  try {
    if (adapter.unloading || !adapter.stateManager || !adapter.deviceManager) {
      return;
    }
    // the cloud paths first — a cloud-only device without one shows offline in this round (GV-16)
    markCloudPaths(adapter);
    for (const device of adapter.deviceManager.getDevices()) {
      await adapter.stateManager.syncInfoOnline(device).catch(() => undefined);
    }
    // The groups ride on every round, not on a change: a member can go offline
    // without anyone reporting it (its evidence ran out, no cloud path left),
    // and a restart must not keep the list of the last run. An unchanged value
    // is not written again (`writeReadOnly`).
    groupFanoutHandler.updateGroupReachability(adapter);
    // The rollup rides on the same round: it is derived from exactly the
    // markers that were just re-evaluated, so it can never drift away from
    // what the individual devices say.
    await adapter.stateManager.writeDeviceRollup().catch(e => {
      adapter.log.debug(`Device rollup failed: ${errText(e)}`);
    });
    // info.connection rides on the same round: the evidence of the last
    // device ages out here, and no other event would notice (audit B7 —
    // it stayed green until the next channel change).
    if (!adapter.unloading) {
      updateConnectionState(adapter);
    }
  } catch (e) {
    adapter.log.debug(`Online sync round failed: ${errText(e)}`);
  }
}
