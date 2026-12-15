import type { AdapterInstance } from "@iobroker/adapter-core";
import {
  DeviceManagement,
  type ActionContext,
  type DeviceDetails,
  type DeviceInfo,
  type DeviceLoadContext,
  type InstanceDetails,
  type JsonFormSchema,
} from "@iobroker/dm-utils";
import { errText } from "./err-text";
import type { ExcludedDevice } from "./excluded-devices";
import {
  admitExcluded,
  cardById,
  deleteDeviceCard,
  deviceCards,
  excludedDeviceList,
  type DeviceCard,
  type DeviceCardsHost,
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
 * The "Excluded devices…" dialog: one checkbox per deleted device — ticked means "take it back". Keyed by position: a
 * Govee device id carries colons, and a form key is a path.
 *
 * @param entries the deleted devices
 */
export function buildExcludedForm(entries: readonly ExcludedDevice[]): JsonFormSchema {
  const items: Record<string, unknown> = {};
  entries.forEach((entry, index) => {
    items[`excluded${index}`] = {
      type: "checkbox",
      label: `${entry.name} (${entry.sku}, ${entry.tree})`,
      ...(index === 0 ? { help: tName("dmExcludedHelp") } : {}),
      sm: 12,
    };
  });
  return { type: "panel", items } as unknown as JsonFormSchema;
}

/**
 * The device manager of the admin (dm-utils; yamaha's way adapted to govee, krobi 2026-12-15 16:07): one card per device
 * and app group the adapter runs, with icon, model, LAN address, the live reachability (`info.online`) and one badge per
 * way the adapter reaches the device; a card deletes its device for good, and "Excluded devices…" admits it again. The
 * work lives in `handlers/device-cards.ts`; this class only speaks dm-utils.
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
    private readonly host: DeviceCardsHost,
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

  /** The label of the identifier line (the LAN address) and the way back for a deleted device. */
  protected getInstanceInfo(): InstanceDetails {
    return {
      apiVersion: "v3",
      identifierLabel: tName("dmIpLabel"),
      actions: [
        // The way back for a deleted device: without it a delete would be invisible and for good.
        {
          id: "excluded",
          icon: "lines",
          description: tName("dmExcluded"),
          handler: async (context: ActionContext) =>
            this.runAction("excluded devices", undefined, context, () => this.excludedDevices(context), {
              refresh: true,
            }),
        },
      ],
    };
  }

  /**
   * Run one action and turn its failure into a log line and a dialog — never an unanswered admin.
   *
   * @param action what the user did, for the log
   * @param id the card, when the action is a card's
   * @param context the action context, for the dialog
   * @param run the action
   * @param fallback the answer when it failed
   */
  private async runAction<T>(
    action: string,
    id: string | undefined,
    context: ActionContext | undefined,
    run: () => Promise<T>,
    fallback: T,
  ): Promise<T> {
    try {
      return await run();
    } catch (e) {
      this.adapter.log.error(`device manager: ${action}${id ? ` of ${id}` : ""} failed (${errText(e)})`);
      try {
        await context?.showMessage(tNameWith("dmActionFailed", errText(e)));
      } catch {
        // the dialog is already gone — the log line above carries it
      }
      return fallback;
    }
  }

  /**
   * One card: the reachability from the device's own `info.online`, one green badge per way, and the delete.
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
      actions: [
        {
          id: "delete",
          icon: "delete",
          description: tName("dmDelete"),
          // The admin asks BEFORE the handler runs (dm-utils `confirmation`), and the text names what goes with the
          // device (yamaha Y-13).
          confirmation: tNameWith("dmDeleteConfirm", card.name),
          handler: async (id: string, context?: ActionContext) =>
            this.runAction<{ delete: string } | { refresh: "devices" }>(
              "delete",
              id,
              context,
              async () => {
                await deleteDeviceCard(this.host, id);
                return { delete: id };
              },
              { refresh: "devices" },
            ),
        },
      ],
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

  /**
   * The deleted devices as a checkbox list — the ticked ones are admitted again.
   *
   * @param context the action context
   * @returns whether the card list reloads
   */
  private async excludedDevices(context: ActionContext): Promise<{ refresh: boolean }> {
    const entries = excludedDeviceList(this.host);
    if (entries.length === 0) {
      await context.showMessage(tName("dmExcludedNone"));
      return { refresh: false };
    }
    const data = await context.showForm(buildExcludedForm(entries), {
      title: tName("dmExcludedTitle"),
      buttons: ["apply", "cancel"],
    });
    const ticked = entries.filter((_entry, index) => data?.[`excluded${index}`] === true);
    if (ticked.length === 0) {
      return { refresh: false };
    }
    await admitExcluded(
      this.host,
      ticked.map(entry => entry.deviceId),
    );
    return { refresh: true };
  }
}
