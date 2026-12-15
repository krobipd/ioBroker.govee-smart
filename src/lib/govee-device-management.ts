import type { AdapterInstance } from "@iobroker/adapter-core";
import {
  DeviceManagement,
  type DeviceDetails,
  type DeviceInfo,
  type DeviceLoadContext,
  type InstanceDetails,
  type JsonFormSchema,
} from "@iobroker/dm-utils";
import {
  cardById,
  deviceCards,
  type DeviceCard,
  type DeviceCardsAdapter,
  type DeviceWay,
} from "./handlers/device-cards";
import { tName, tNameWith, type I18nKey } from "./i18n";

/** The badge text and its explanation per way — the two internet ways are called „API“ and „Govee-Account“. */
const WAY_TEXTS: Record<DeviceWay, { text: I18nKey; tooltip: I18nKey }> = {
  lan: { text: "dmWayLan", tooltip: "dmWayLanTooltip" },
  account: { text: "dmWayAccount", tooltip: "dmWayAccountTooltip" },
  api: { text: "dmWayApi", tooltip: "dmWayApiTooltip" },
};

/**
 * The device manager of the admin (dm-utils; yamaha's way adapted to govee, krobi 2026-12-15 16:07): one card per device
 * and app group the adapter runs, with icon, model, LAN address, the live reachability (`info.online`) and one badge per
 * way the adapter reaches the device. The work lives in `handlers/device-cards.ts`; this class only speaks dm-utils.
 *
 * Built in `prepareInstance` right after `I18n.init` — dm-utils listens for the admin's messages from its constructor
 * (package check `i18n-before-messages`). No communication state: the cards read their live values from the device's
 * own datapoints, so the object tree stays as it is.
 */
export class GoveeDeviceManagement extends DeviceManagement<AdapterInstance> {
  /**
   * @param adapter The adapter — dm-utils hooks into its messages
   * @param host What the cards read of the running adapter
   */
  constructor(
    adapter: AdapterInstance,
    private readonly host: DeviceCardsAdapter,
  ) {
    super(adapter);
  }

  /**
   * The cards. While the start has not built the device manager yet the list is empty — the admin's reload shows the
   * devices a moment later.
   *
   * @param context the load context
   */
  protected loadDevices(context: DeviceLoadContext<string>): void {
    const cards = deviceCards(this.host) ?? [];
    context.setTotalDevices(cards.length);
    for (const card of cards) {
      context.addDevice(this.toDeviceInfo(card));
    }
  }

  /** The label of the identifier line (the LAN address). */
  protected getInstanceInfo(): InstanceDetails {
    return {
      apiVersion: "v3",
      identifierLabel: tName("dmIpLabel"),
    };
  }

  /**
   * One card: the reachability from the device's own `info.online`, one green badge per way.
   *
   * @param card the device
   */
  private toDeviceInfo(card: DeviceCard): DeviceInfo<string> {
    const base = `${this.adapter.namespace}.${card.id}`;
    return {
      id: card.id,
      name: card.name,
      icon: card.icon,
      model: card.sku,
      identifier: card.address ?? "",
      status: {
        connection: { stateId: `${base}.info.online`, mapping: { true: "connected", false: "disconnected" } },
      },
      // No icon on the badges: dm-gui renders a few `fa-*` names and data URLs only — the text carries the way.
      indicators: card.ways.map((way, index) => ({
        id: `way-${way}`,
        value: true,
        text: tName(WAY_TEXTS[way].text),
        tooltip: tName(WAY_TEXTS[way].tooltip),
        colorOn: "ok" as const,
        order: index + 1,
      })),
      hasDetails: true,
    };
  }

  /**
   * The card's "more" panel: model, Govee's device id, the object id and the LAN address.
   *
   * @param id the card id (the device's tree)
   */
  protected getDeviceDetails(id: string): DeviceDetails<string> {
    const card = cardById(this.host, id);
    const line = (key: I18nKey, value: string | null | undefined): unknown => ({
      type: "staticText",
      text: tNameWith(key, value || "–"),
      newLine: true,
      sm: 12,
    });
    const schema = {
      type: "panel",
      items: {
        model: line("dmDetailsModel", card?.sku),
        deviceId: line("dmDetailsDeviceId", card?.deviceId),
        tree: line("dmDetailsTree", id),
        address: line("dmDetailsAddress", card?.address),
      },
    } as unknown as JsonFormSchema;
    return { id, schema };
  }
}
