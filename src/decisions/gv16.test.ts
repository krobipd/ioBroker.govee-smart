// GV-16 — Without a connection to the cloud, a device that runs only over the cloud does not show green.
// krobi 2026-10-01 11:55: "that would be falsification if the adapter showed green although it has no connection, because
// — as you listed — his devices run exclusively over the cloud"; 2026-10-07 20:27: "sure, a cloud-only device without cloud
// is offline"
import { describe, expect, it, vi } from "vitest";

// connection-state pulls device-manager → i18n → @iobroker/adapter-core, whose import-time controller lookup exits
// outside a js-controller.
vi.mock("@iobroker/adapter-core", () => ({
  I18n: {
    getTranslatedObject: (key: string) => ({ en: key }),
    translate: (key: string) => key,
  },
}));

import { runOnlineSyncRound } from "../lib/handlers/online-sync";
import { StateManager } from "../lib/state-manager";
import { DeviceManager } from "../lib/device-manager";
import { DeviceIdRegistry } from "../lib/device-id";
import { DeviceRegistry } from "../lib/device-registry";
import type { GoveeDevice } from "../lib/types";

const log: ioBroker.Logger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
  silly: () => {},
  level: "info",
};

/** A light with no local API. It pushed over the account broker once; Govee said "online" a minute ago. */
function cloudOnlyLight(): GoveeDevice {
  return {
    sku: "H6199",
    deviceId: "AA:BB:CC:DD:EE:FF:00:16",
    name: "Strip",
    type: "devices.types.light",
    capabilities: [{ type: "devices.capabilities.on_off", instance: "powerSwitch" }],
    scenes: [],
    diyScenes: [],
    snapshots: [],
    sceneLibrary: [],
    musicLibrary: [],
    diyLibrary: [],
    skuFeatures: null,
    state: { online: true, cloudReportedOnline: true, cloudReportedOnlineAt: Date.now() - 60_000 },
    channels: { lan: false, mqtt: true, cloud: true },
  };
}

/**
 * One 20-second round of the adapter without a connection to the cloud: real calls say it is down, and the account broker
 * is not connected either. What the device's `info.online` shows afterwards: it was green before, so a round that writes
 * nothing leaves it green.
 */
async function shownWithoutCloud(): Promise<unknown> {
  const online = "devices.h6199-0016.info.online";
  const shown = new Map<string, unknown>([[online, true]]);
  // A state is written as an object with its value or as the bare value.
  const record = (id: string, state: unknown): Promise<void> => {
    const val = typeof state === "object" && state !== null ? (state as { val: unknown }).val : state;
    shown.set(id.replace("govee-smart.0.", ""), val);
    return Promise.resolve();
  };
  const timers = {
    setInterval: () => undefined,
    clearInterval: () => undefined,
    clearTimeout: () => undefined,
    setTimeout: () => undefined,
    delay: () => Promise.resolve(),
  } as never;
  const registry = new DeviceRegistry({ data: { devices: {} } });
  const dm = new DeviceManager(log, timers, registry, new DeviceIdRegistry());
  (dm as unknown as { devices: Map<string, GoveeDevice> }).devices.set("k", cloudOnlyLight());
  const adapter = {
    log,
    namespace: "govee-smart.0",
    config: {},
    unloading: false,
    groupReachabilityPrimed: true,
    deviceManager: dm,
    cloudClient: {},
    cloudWasConnected: true,
    cloudOutage: { confirmed: true },
    mqttClient: { connected: false },
    openapiMqttClient: null,
    lanClient: { isListening: () => true },
    lanScanDone: true,
    statesReady: true,
    cloudInitDone: true,
    appApiInitialPollDone: true,
    readyLogged: true,
    lastConnectionState: null,
    getObjectViewAsync: () => Promise.resolve({ rows: [] }),
    setState: record,
    setStateChangedAsync: record,
  };
  (adapter as { stateManager?: StateManager }).stateManager = new StateManager(adapter as never, registry);
  await runOnlineSyncRound(adapter as never);
  return shown.get(online);
}

describe("GV-16 a cloud-only device without cloud is not green", () => {
  it("without a connection to the cloud it is not green — although Govee's last word was 'online' and it once pushed", async () => {
    expect(await shownWithoutCloud()).not.toBe(true);
  });
});
