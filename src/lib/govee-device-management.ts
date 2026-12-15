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
import { deviceManagerLog } from "./dm-log";
import { errText } from "./err-text";
import type { ExcludedDevice } from "./excluded-devices";
import { discoveryModeOf, type DiscoveryMode } from "./govee-lan-client";
import {
  addLightByAddress,
  admitExcluded,
  cardById,
  deleteDeviceCard,
  deviceCards,
  editLightAddress,
  enteredAddressList,
  excludedDeviceList,
  type AddressOutcome,
  type DeviceCard,
  type DeviceCardsHost,
  type DeviceWay,
} from "./handlers/device-cards";
import { tName, tNameWith, type I18nKey } from "./i18n";
import { DOTTED_IPV4_PATTERN, LIGHT_ADDRESS_PATTERN } from "./ipv4";
import { deviceLabel } from "./types";

/** The badge text and its explanation per way — the two internet ways are called „API“ and „Govee-Account“. */
const WAY_TEXTS: Record<DeviceWay, { text: I18nKey; tooltip: I18nKey }> = {
  lan: { text: "dmWayLan", tooltip: "dmWayLanTooltip" },
  account: { text: "dmWayAccount", tooltip: "dmWayAccountTooltip" },
  api: { text: "dmWayApi", tooltip: "dmWayApiTooltip" },
};

/**
 * The address form of "+ Add" and "Edit address": one address of the user's network that no other light was entered
 * with. The browser checks it before the dialog closes (dm-utils `validator`); the adapter checks it again.
 *
 * @param taken the addresses entered for other lights
 * @param optional whether an empty field is allowed (the edit: it removes the entered address)
 */
export function buildAddressForm(taken: readonly string[], optional: boolean): JsonFormSchema {
  const valid = `new RegExp(${JSON.stringify(DOTTED_IPV4_PATTERN)}).test(data.ip) && new RegExp(${JSON.stringify(LIGHT_ADDRESS_PATTERN)}).test(data.ip) && !${JSON.stringify([...taken])}.includes(data.ip)`;
  return {
    type: "panel",
    items: {
      ip: {
        type: "text",
        label: tName("dmIpField"),
        help: tName(optional ? "dmEditHelp" : "dmAddHelp"),
        validator: optional ? `!data.ip || (${valid})` : `!!data.ip && ${valid}`,
        validatorErrorText: tName("dmIpInvalid"),
        validatorNoSaveOnError: true,
        sm: 12,
      },
    },
  } as unknown as JsonFormSchema;
}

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
   * dm-utils logs every message it receives whole at debug — a dialog's answer with what the user typed into it. The
   * fleet master `dm-log.ts` keeps the command and drops the message.
   */
  protected override get log(): ioBroker.Logger {
    return deviceManagerLog(this.adapter.log);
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

  /** Where the adapter searches for lights — set in the instance settings, fixed while it runs. */
  private discovery(): DiscoveryMode {
    return discoveryModeOf(this.adapter.config.discovery);
  }

  /**
   * The label of the identifier line (the LAN address), "+ Add" (not when the adapter only searches the network) and the
   * way back for a deleted device.
   */
  protected getInstanceInfo(): InstanceDetails {
    return {
      apiVersion: "v3",
      identifierLabel: tName("dmIpLabel"),
      actions: [
        ...(this.discovery() === "search"
          ? []
          : [
              {
                id: "add",
                icon: "add",
                description: tName("dmAdd"),
                handler: async (context: ActionContext) =>
                  this.runAction("add", undefined, context, () => this.addLight(context), { refresh: true }),
              },
            ]),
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
        // A light's address can be entered (not an app group's, not another device's), unless the adapter only searches.
        ...(card.light && this.discovery() !== "search"
          ? [
              {
                id: "edit",
                icon: "edit" as const,
                description: tName("dmEdit"),
                handler: async (id: string, context?: ActionContext) =>
                  this.runAction<{ refresh: "devices" }>(
                    "edit",
                    id,
                    context,
                    async () => {
                      await this.editLight(id, card, context);
                      return { refresh: "devices" };
                    },
                    { refresh: "devices" },
                  ),
              },
            ]
          : []),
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
        entered: line("dmDetailsEntered", card?.entered),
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

  /**
   * "+ Add": the address of a light, asked once — the light that answers is added.
   *
   * @param context the action context
   * @returns whether the card list reloads
   */
  private async addLight(context: ActionContext): Promise<{ refresh: boolean }> {
    const taken = enteredAddressList(this.host).map(entry => entry.ip);
    const data = await context.showForm(buildAddressForm(taken, false), { title: tName("dmAddTitle") });
    if (!data || typeof data.ip !== "string" || !data.ip.trim()) {
      return { refresh: false };
    }
    const outcome = await addLightByAddress(this.host, data.ip);
    await this.say(context, outcome, data.ip.trim());
    return { refresh: outcome.kind === "stored" };
  }

  /**
   * "Edit address": the address entered for a light — changed, or removed with an empty field.
   *
   * @param id the card id
   * @param card the card the action belongs to
   * @param context the action context
   */
  private async editLight(id: string, card: DeviceCard, context: ActionContext | undefined): Promise<void> {
    if (!context) {
      return;
    }
    const taken = enteredAddressList(this.host)
      .filter(entry => entry.deviceId !== card.deviceId)
      .map(entry => entry.ip);
    const data = await context.showForm(buildAddressForm(taken, true), {
      title: tNameWith("dmEditTitle", card.name),
      data: { ip: card.entered ?? card.address ?? "" },
    });
    if (!data) {
      return;
    }
    const typed = typeof data.ip === "string" ? data.ip : "";
    await this.say(context, await editLightAddress(this.host, id, typed), typed.trim());
  }

  /**
   * Say what entering an address came to — nothing when it went as asked: the card list shows it.
   *
   * @param context the action context
   * @param outcome what happened
   * @param ip the address as typed
   */
  private async say(context: ActionContext, outcome: AddressOutcome, ip: string): Promise<void> {
    const text = ((): ioBroker.StringOrTranslated | undefined => {
      switch (outcome.kind) {
        case "invalid":
          return tName("dmIpInvalid");
        case "silent":
          return tNameWith("dmAddSilent", ip);
        case "storedSilent":
          return tName("dmEditSilent");
        case "otherDevice":
          return tNameWith("dmEditOther", `${outcome.answer.sku} ${outcome.answer.device}`);
        case "limit":
          return tName("dmProbeLimit");
        case "notListening":
          return tName("dmProbeNotListening");
        case "stored":
          return outcome.admitted ? tNameWith("dmAddAdmitted", deviceLabel(outcome.device)) : undefined;
        default:
          return undefined;
      }
    })();
    if (text !== undefined) {
      await context.showMessage(text);
    }
  }
}
