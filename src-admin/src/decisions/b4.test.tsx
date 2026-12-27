// B4 — Login and the two-factor code run through a connection card of their own with live status, instead of a flat list
// of buttons.
// krobi 2026-08 (note): "full consequence"; approved 2026-10-08 09:39 ("b4 yes, it is admin, yes")
/// <reference types="node" />
import * as fs from "node:fs";
import * as path from "node:path";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { I18n } from "@iobroker/gui-components";
import { beforeEach, describe, expect, it } from "vitest";

import enJson from "../i18n/en.json";
import ConnectionConfig from "../ConnectionConfig";

type Handler = (id: string, state: { val: unknown } | null | undefined) => void;

function fakeSocket(states: Record<string, unknown>): {
  socket: unknown;
  sent: Array<{ command: string; data: Record<string, unknown> }>;
  emit: (id: string, val: unknown) => void;
} {
  const subs = new Map<string, Handler[]>();
  const sent: Array<{ command: string; data: Record<string, unknown> }> = [];
  const socket = {
    sendTo: (_ns: string, command: string, data: unknown) => {
      sent.push({ command, data: data as Record<string, unknown> });
      return Promise.resolve({ status: "verifyRequired" });
    },
    getState: (id: string) => Promise.resolve(id in states ? { val: states[id] } : null),
    subscribeState: (id: string, cb: Handler) => {
      subs.set(id, [...(subs.get(id) ?? []), cb]);
      return Promise.resolve();
    },
    unsubscribeState: (id: string, cb: Handler) => {
      subs.set(
        id,
        (subs.get(id) ?? []).filter(h => h !== cb),
      );
    },
  };
  return { socket, sent, emit: (id, val) => (subs.get(id) ?? []).forEach(cb => cb(id, { val })) };
}

/**
 * The card as the admin mounts it: the jsonConfig custom component with the instance's settings.
 *
 * @param states the adapter states the card reads live
 */
function renderCard(states: Record<string, unknown> = {}): ReturnType<typeof fakeSocket> {
  const fake = fakeSocket(states);
  const props = {
    oContext: {
      adapterName: "govee-smart",
      instance: 0,
      socket: fake.socket,
      themeType: "light",
      forceUpdate: () => {},
    },
    data: { apiKey: "", goveeEmail: "user@example.com", goveePassword: "secret", mqttVerificationCode: "" },
    originalData: {},
    schema: { type: "custom" },
    attr: "_connection",
    onChange: () => {},
    onError: () => {},
    themeType: "light",
    alive: true,
  };
  render(<ConnectionConfig {...(props as unknown as React.ComponentProps<typeof ConnectionConfig>)} />);
  return fake;
}

beforeEach(() => {
  I18n.extendTranslations(enJson, "en");
  I18n.setLanguage("en");
});

/**
 * The values that left the card with a message.
 *
 * @param message the message
 */
const carried = (message: { data: Record<string, unknown> } | undefined): unknown[] =>
  Object.values(message?.data ?? {});

/** The settings a login is made of. */
const LOGIN_SETTINGS = /goveeEmail|goveePassword|mqttVerificationCode/;
/** Words for logging in. "the log in a new tab" is none. */
const LOGIN_WORDS =
  /\blogins?\b|\b(?:log|sign)[ -]?(?:in|on)\b(?!\s+(?:an?|the|your|this)\b)|\bsignin\b|\bauthenticat(?:e|es|ion)\b/;
/** Words for the two-factor code. A code of something else, an error or a scene, is none. */
const CODE_WORDS = new RegExp(
  [
    "2\\s?fa|\\b(?:two|second)[ -]?factor|\\botp\\b|\\bverification\\b",
    "\\b(?:security|confirmation|access|one[ -]time) codes?\\b",
    "\\b(?:send|submit|enter|type|confirm|check|verify|request|resend|get|use|apply)\\s+(?:(?:an?|the|your|this|new|e-?mail|sms)\\s+)*code\\b(?!\\s+(?:of|for)\\b)",
    "\\bcode\\s+(?:send|submit|confirm|check|verify)\\b",
    "^(?:the\\s+)?code$",
  ].join("|"),
);

/** A button of the settings page, as far as the user or the adapter gets something from it. */
interface FlatButton {
  type?: unknown;
  command?: unknown;
  label?: unknown;
  title?: unknown;
  data?: unknown;
  jsonData?: unknown;
}

/**
 * Whether a button of the settings page logs in or sends the two-factor code: by what it hands over — `data` or
 * `jsonData`; `useNative` only takes an answer back —, else by its command and by what the user reads on it.
 *
 * @param button the button
 * @param texts the English texts of the settings page
 */
function logsIn(button: FlatButton, texts: Record<string, string>): boolean {
  if (LOGIN_SETTINGS.test(JSON.stringify([button.data, button.jsonData]))) {
    return true;
  }
  return [button.command, button.label, button.title]
    .map(said => (said && typeof said === "object" ? (said as { en?: unknown }).en : said))
    .filter(said => typeof said === "string")
    .map(said =>
      (texts[said] ?? said)
        .replace(/([a-z])([A-Z\d])/g, "$1 $2")
        .replace(/_/g, " ")
        .toLowerCase()
        .trim(),
    )
    .some(said => LOGIN_WORDS.test(said) || CODE_WORDS.test(said));
}

describe("B4 login and two-factor code in the connection card", () => {
  it("the settings page mounts the connection card, and no flat button beside it sends the login or the code", async () => {
    const { sent } = renderCard();
    fireEvent.click(await screen.findByRole("button", { name: I18n.t("gsw_conn_connect_btn") }));
    await act(() => Promise.resolve());
    // Both messages of the card: the login, and the one that carries the code Govee then asks for.
    const field = screen.queryByLabelText(I18n.t("gsw_conn_code_label"));
    if (field) {
      fireEvent.change(field, { target: { value: "123456" } });
      fireEvent.click(await screen.findByRole("button", { name: I18n.t("gsw_conn_connect_btn") }));
      await act(() => Promise.resolve());
    }
    const ofTheCard = new Set(sent.map(message => message.command));

    const page = path.join(process.cwd(), "..", "admin");
    const texts = JSON.parse(fs.readFileSync(path.join(page, "i18n", "en.json"), "utf-8")) as Record<string, string>;
    const names: string[] = [];
    const flat: string[] = [];
    JSON.parse(fs.readFileSync(path.join(page, "jsonConfig.json"), "utf-8"), (key, value: unknown) => {
      if (key === "name" && typeof value === "string") {
        names.push(value);
      }
      const button = (value ?? {}) as FlatButton;
      const command = typeof button.command === "string" ? button.command : "send";
      const sends = typeof button.command === "string" || /sendto$/i.test(String(button.type));
      if (sends && (ofTheCard.has(command) || logsIn(button, texts))) {
        flat.push(command);
      }
      return value;
    });
    expect(names.some(n => n.endsWith("/ConnectionConfig"))).toBe(true);
    expect(flat).toEqual([]);
  });

  it("the login runs through the card: its button sends it", async () => {
    const { sent } = renderCard();
    fireEvent.click(await screen.findByRole("button", { name: I18n.t("gsw_conn_connect_btn") }));
    await act(() => Promise.resolve());
    expect(sent).not.toEqual([]);
  });

  it("the two-factor code Govee asks for is typed into the card and leaves it from there", async () => {
    const { sent } = renderCard();
    fireEvent.click(await screen.findByRole("button", { name: I18n.t("gsw_conn_connect_btn") }));
    await act(() => Promise.resolve());
    const field = screen.queryByLabelText(I18n.t("gsw_conn_code_label"));
    expect(field).not.toBeNull();
    fireEvent.change(field!, { target: { value: "123456" } });
    fireEvent.click(await screen.findByRole("button", { name: I18n.t("gsw_conn_connect_btn") }));
    await act(() => Promise.resolve());
    expect(carried(sent[sent.length - 1])).toContain("123456");
  });

  it("the card shows the state of the connection live: it changes while the card is open", async () => {
    const { emit } = renderCard({ "govee-smart.0.info.mqttConnected": false });
    const shown = (): string | null | undefined => screen.queryByTestId("dot-mqtt")?.getAttribute("data-on");
    await waitFor(() => expect(shown()).toBe("false"));
    act(() => emit("govee-smart.0.info.mqttConnected", true));
    await waitFor(() => expect(shown()).toBe("true"));
  });
});
