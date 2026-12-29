import type { AppDeviceEntry } from "../govee-api-client";
import { mapKey } from "../device-key";
import { normalizeDeviceId, type GoveeDevice } from "../types";
import { applyOnlineCap } from "./cloud-merge";
import { behindGateway } from "./lookups";
import { buildCapabilitiesFromAppEntry, cloudDeviceToGoveeDevice, readingFreshUntil } from "./mapping";

/** What the gateway link needs of the device manager. */
export interface GatewayLinkHost {
  /** The adapter log. */
  readonly log: ioBroker.Logger;
  /** The devices, by session key. */
  readonly devices: Map<string, GoveeDevice>;
  /**
   * Gateways the account list names although the adapter has no device for them, by normalised id: Govee's Cloud list
   * need not carry a gateway. They only answer for the devices behind them and have no datapoints.
   */
  readonly listedGateways: Map<string, GoveeDevice>;
}

/**
 * Point every device behind a gateway at that gateway (GV-24). Runs whenever the set of devices changed; whether the
 * gateway is reachable is judged when somebody asks (`resolveDeviceReachability`), never here.
 *
 * @param host The device manager's surface
 */
export function linkGateways(host: GatewayLinkHost): void {
  const byId = new Map(host.listedGateways);
  for (const device of host.devices.values()) {
    byId.set(normalizeDeviceId(device.deviceId), device);
  }
  for (const device of host.devices.values()) {
    const gateway = device.gatewayDeviceId ? byId.get(normalizeDeviceId(device.gatewayDeviceId)) : undefined;
    if (gateway && gateway !== device) {
      device.gatewayDevice = gateway;
    } else {
      delete device.gatewayDevice;
    }
  }
}

/**
 * Take from a fresh account list what it says about the gateways: which ones it names, what it says about a gateway
 * the adapter has no device for, what a device says about its gateway (`gwonline`), and the readings that came
 * through one. An empty list says nothing, and what is known grows old by itself.
 *
 * @param host The device manager's surface
 * @param entries The account list
 * @param now Current time (ms epoch)
 */
export function readGatewaysOfList(host: GatewayLinkHost, entries: AppDeviceEntry[], now: number): void {
  if (entries.length === 0) {
    return;
  }
  const own = new Map<string, GoveeDevice>();
  const named = new Set<string>();
  for (const device of host.devices.values()) {
    own.set(normalizeDeviceId(device.deviceId), device);
    if (device.gatewayDeviceId) {
      named.add(normalizeDeviceId(device.gatewayDeviceId));
    }
  }
  const listed = new Map(entries.map(entry => [normalizeDeviceId(entry.device), entry]));
  for (const id of host.listedGateways.keys()) {
    if (!listed.has(id) || !named.has(id) || own.has(id)) {
      host.listedGateways.delete(id);
    }
  }
  for (const id of named) {
    const entry = listed.get(id);
    const known = own.get(id);
    if (known) {
      known.state.inAccountList = entry !== undefined;
    }
    if (!entry || known) {
      continue;
    }
    let gateway = host.listedGateways.get(id);
    if (!gateway) {
      gateway = cloudDeviceToGoveeDevice({
        sku: entry.sku,
        device: entry.device,
        deviceName: entry.deviceName,
        type: "",
        capabilities: [],
      });
      gateway.state = { online: false, inAccountList: true };
      host.listedGateways.set(id, gateway);
    }
    applyOnlineCap({ log: host.log }, gateway, buildCapabilitiesFromAppEntry(entry, now), "appList");
  }
  linkGateways(host);
  for (const entry of entries) {
    const device = host.devices.get(mapKey(entry.sku, entry.device));
    if (!device || !behindGateway(device) || !entry.lastData) {
      continue;
    }
    const { lastTime, gatewayOnline } = entry.lastData;
    if (typeof gatewayOnline === "boolean" && device.gatewayDevice) {
      device.gatewayDevice.state.relayedReport = { online: gatewayOnline, at: now };
    } else if (typeof gatewayOnline === "boolean") {
      device.state.gatewayReportedOnline = gatewayOnline;
      device.state.gatewayReportedAt = now;
    }
    const until = readingFreshUntil(lastTime, entry.settings?.uploadRate, now);
    if (until !== undefined && lastTime !== undefined) {
      noteReading(device, Math.min(lastTime, now), until);
    }
  }
}

/**
 * A reading of a device behind a gateway came in, and it came through the gateway: it proves the gateway for as long
 * as the reading itself is fresh. Kept at the gateway, so that every device behind it follows; at the device where
 * the account list does not name its gateway.
 *
 * @param device The device the reading is of
 * @param at When it was measured (ms epoch)
 * @param until Until when it counts as fresh (ms epoch)
 */
export function noteReading(device: GoveeDevice, at: number, until: number): void {
  if (!behindGateway(device)) {
    return;
  }
  const state = (device.gatewayDevice ?? device).state;
  const slot = device.gatewayDevice ? "relayedReading" : "ownReading";
  const known = state[slot];
  state[slot] = { at: Math.max(at, known?.at ?? 0), until: Math.max(until, known?.until ?? 0) };
}
