import "@testing-library/jest-dom/vitest";
import { describe, it, expect, vi, beforeEach } from "vitest";
import type * as DeviceListModule from "./useDeviceList";
import { act, render, screen, fireEvent, waitFor } from "@testing-library/react";
import { I18n } from "@iobroker/gui-components";

import deJson from "./i18n/de.json";
import enJson from "./i18n/en.json";

// Mock the sendTo wrapper so the tests drive the state machine through
// controlled responses (no socket). vi.hoisted keeps the mock stable across
// the hoisted vi.mock factory.
const mockApi = vi.hoisted(() => ({
  start: vi.fn(),
  yes: vi.fn(),
  no: vi.fn(),
  abort: vi.fn(),
  apply: vi.fn(),
}));

vi.mock("./useWizardApi", () => ({
  makeWizardApi: () => mockApi,
}));

// The device list is shared with the diagnostics card since 2.31.0 — the wizard
// no longer fetches its own, it filters this one.
const mockList = vi.hoisted(() => ({ listDevices: vi.fn() }));

vi.mock("./useDeviceList", async importOriginal => ({
  ...(await importOriginal<typeof DeviceListModule>()),
  makeDeviceListApi: () => mockList,
}));

import { SegmentWizard } from "./SegmentWizard";
import { DeviceListError } from "./useDeviceList";

const DEVICE = "H6160:AABB";

beforeEach(() => {
  vi.clearAllMocks();
  I18n.extendTranslations(enJson, "en");
  I18n.setLanguage("en");
  mockList.listDevices.mockResolvedValue([
    { value: DEVICE, label: "Strip Living", model: "H6160", online: true, segments: 10 },
  ]);
  mockApi.abort.mockResolvedValue({ aborted: true, done: true });
});

/** The answer to a start that opened a session. */
const OPEN = { snapshot: { phase: "measuring", total: 55, currentIndex: 0, confirmed: [] }, active: true };

function renderWizard(): ReturnType<typeof render> {
  return render(
    <SegmentWizard
      socket={{}}
      namespace="govee-smart.0"
    />,
  );
}

describe("SegmentWizard", () => {
  it("happy path: select → measure → review → apply — Finished stays local, only apply reaches the backend", async () => {
    mockApi.start.mockResolvedValue({
      snapshot: { phase: "measuring", total: 55, currentIndex: 0, confirmed: [] },
      active: true,
    });
    mockApi.yes.mockResolvedValue({
      snapshot: { phase: "measuring", total: 55, currentIndex: 1, confirmed: [0] },
    });
    mockApi.apply.mockResolvedValue({ applied: true, segmentCount: 1, list: "", hasGaps: false });

    renderWizard();

    // Devices load and the first is pre-selected → start uses it.
    fireEvent.click(await screen.findByTestId("wiz-start"));
    await waitFor(() => expect(mockApi.start).toHaveBeenCalledWith(DEVICE));

    // Measure screen: confirm segment 0 is lit.
    fireEvent.click(await screen.findByTestId("wiz-lit"));
    await waitFor(() => expect(mockApi.yes).toHaveBeenCalledTimes(1));

    // "Finished" moves to review LOCALLY — no backend call of any kind.
    const callsBeforeFinish =
      mockApi.yes.mock.calls.length + mockApi.no.mock.calls.length + mockApi.abort.mock.calls.length;
    fireEvent.click(screen.getByTestId("wiz-finish"));
    await screen.findByTestId("wiz-apply");
    expect(mockApi.yes.mock.calls.length + mockApi.no.mock.calls.length + mockApi.abort.mock.calls.length).toBe(
      callsBeforeFinish,
    );
    expect(mockApi.apply).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("wiz-apply"));

    await waitFor(() => expect(mockApi.apply).toHaveBeenCalledWith(DEVICE, [0]));
    await screen.findByTestId("wiz-success");
  });

  it("review lets you toggle a cell before applying", async () => {
    mockApi.start.mockResolvedValue({
      snapshot: { phase: "measuring", total: 55, currentIndex: 0, confirmed: [] },
      active: true,
    });
    // Answer three: 0 lit, 1 lit, 2 lit → currentIndex 3, confirmed [0,1,2]
    mockApi.yes
      .mockResolvedValueOnce({ snapshot: { phase: "measuring", total: 55, currentIndex: 1, confirmed: [0] } })
      .mockResolvedValueOnce({ snapshot: { phase: "measuring", total: 55, currentIndex: 2, confirmed: [0, 1] } })
      .mockResolvedValueOnce({ snapshot: { phase: "measuring", total: 55, currentIndex: 3, confirmed: [0, 1, 2] } });
    mockApi.apply.mockResolvedValue({ applied: true, segmentCount: 2, list: "", hasGaps: false });

    renderWizard();
    fireEvent.click(await screen.findByTestId("wiz-start"));
    fireEvent.click(await screen.findByTestId("wiz-lit"));
    await waitFor(() => expect(mockApi.yes).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByTestId("wiz-lit"));
    await waitFor(() => expect(mockApi.yes).toHaveBeenCalledTimes(2));
    fireEvent.click(screen.getByTestId("wiz-lit"));
    await waitFor(() => expect(mockApi.yes).toHaveBeenCalledTimes(3));

    fireEvent.click(screen.getByTestId("wiz-finish"));
    // Review shows 3 cells (measured); toggle cell 2 off → apply [0,1]
    fireEvent.click(await screen.findByTestId("seg-cell-2"));
    fireEvent.click(screen.getByTestId("wiz-apply"));
    await waitFor(() => expect(mockApi.apply).toHaveBeenCalledWith(DEVICE, [0, 1]));
  });

  it("routes to success (not review) when a step auto-finalizes at the protocol limit", async () => {
    mockApi.start.mockResolvedValue({
      snapshot: { phase: "measuring", total: 55, currentIndex: 0, confirmed: [] },
      active: true,
    });
    // Backend auto-finished (HARD_MAX): session already applied + closed.
    mockApi.yes.mockResolvedValue({ done: true, segmentCount: 56, hasGaps: false });

    renderWizard();
    fireEvent.click(await screen.findByTestId("wiz-start"));
    fireEvent.click(await screen.findByTestId("wiz-lit"));

    await screen.findByTestId("wiz-success");
    expect(mockApi.apply).not.toHaveBeenCalled();
    expect(screen.queryByTestId("wiz-finish")).toBeNull();
  });

  it("abort from measure resets to the select screen", async () => {
    mockApi.start.mockResolvedValue({
      snapshot: { phase: "measuring", total: 55, currentIndex: 0, confirmed: [] },
      active: true,
    });
    renderWizard();
    fireEvent.click(await screen.findByTestId("wiz-start"));
    fireEvent.click(await screen.findByTestId("wiz-cancel"));
    await waitFor(() => expect(mockApi.abort).toHaveBeenCalled());
    await screen.findByTestId("wiz-start");
  });

  it("shows an error and returns to select when a step errors", async () => {
    mockApi.start.mockResolvedValue({ error: "already active" });
    renderWizard();
    fireEvent.click(await screen.findByTestId("wiz-start"));
    await waitFor(() => expect(screen.getByTestId("wiz-error").textContent).toMatch(/already active/i));
    await screen.findByTestId("wiz-start");
  });

  it("a card unmounted mid-measurement aborts the backend session once (audit M13)", async () => {
    mockApi.start.mockResolvedValue({
      snapshot: { phase: "measuring", total: 55, currentIndex: 0, confirmed: [] },
      active: true,
    });
    const view = renderWizard();
    fireEvent.click(await screen.findByTestId("wiz-start"));
    await screen.findByTestId("wiz-finish");
    view.unmount();
    await waitFor(() => expect(mockApi.abort).toHaveBeenCalledTimes(1));
  });

  it("the measurement a re-measure started is open too — leaving the card aborts it", async () => {
    mockApi.start.mockResolvedValue({
      snapshot: { phase: "measuring", total: 55, currentIndex: 0, confirmed: [] },
      active: true,
    });
    mockApi.yes.mockResolvedValue({
      snapshot: { phase: "measuring", total: 55, currentIndex: 1, confirmed: [0] },
    });
    const view = renderWizard();
    fireEvent.click(await screen.findByTestId("wiz-start"));
    fireEvent.click(await screen.findByTestId("wiz-lit"));
    await waitFor(() => expect(mockApi.yes).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByTestId("wiz-finish"));
    fireEvent.click(await screen.findByTestId("wiz-remeasure"));
    await waitFor(() => expect(mockApi.start).toHaveBeenCalledTimes(2));
    await screen.findByTestId("wiz-lit");
    expect(mockApi.abort).toHaveBeenCalledTimes(1); // the old session
    view.unmount();
    await waitFor(() => expect(mockApi.abort).toHaveBeenCalledTimes(2));
  });

  it("a card unmounted without a session aborts nothing", async () => {
    const view = renderWizard();
    await screen.findByTestId("wiz-start");
    view.unmount();
    await new Promise(r => setTimeout(r, 0));
    expect(mockApi.abort).not.toHaveBeenCalled();
  });

  it("a card unmounted after the session was cancelled aborts nothing more", async () => {
    mockApi.start.mockResolvedValue({
      snapshot: { phase: "measuring", total: 55, currentIndex: 0, confirmed: [] },
      active: true,
    });
    const view = renderWizard();
    fireEvent.click(await screen.findByTestId("wiz-start"));
    fireEvent.click(await screen.findByTestId("wiz-cancel"));
    await screen.findByTestId("wiz-start");
    view.unmount();
    await new Promise(r => setTimeout(r, 0));
    expect(mockApi.abort).toHaveBeenCalledTimes(1);
  });

  it("a step whose sendTo rejects shows the error instead of hanging (audit N7)", async () => {
    mockApi.start.mockResolvedValue({
      snapshot: { phase: "measuring", total: 55, currentIndex: 0, confirmed: [] },
      active: true,
    });
    mockApi.yes.mockRejectedValue(new Error("socket closed"));
    renderWizard();
    fireEvent.click(await screen.findByTestId("wiz-start"));
    fireEvent.click(await screen.findByTestId("wiz-lit"));
    await waitFor(() => expect(screen.getByTestId("wiz-error").textContent).toMatch(/socket closed/));
    await screen.findByTestId("wiz-start");
  });

  it("a start that rejects shows the error on the select screen (audit N7)", async () => {
    mockApi.start.mockRejectedValue(new Error("adapter stopped"));
    renderWizard();
    fireEvent.click(await screen.findByTestId("wiz-start"));
    await waitFor(() => expect(screen.getByTestId("wiz-error").textContent).toMatch(/adapter stopped/));
  });

  it("a second click while a step runs is no second answer — the next segment was never seen", async () => {
    mockApi.start.mockResolvedValue({
      snapshot: { phase: "measuring", total: 55, currentIndex: 0, confirmed: [] },
      active: true,
    });
    let answer: (res: unknown) => void = () => undefined;
    mockApi.yes.mockImplementation(() => new Promise(resolve => (answer = resolve)));
    renderWizard();
    fireEvent.click(await screen.findByTestId("wiz-start"));
    const lit = await screen.findByTestId("wiz-lit");
    // Two clicks before React has drawn the disabled button, then one on the drawn one.
    act(() => {
      lit.click();
      lit.click();
    });
    fireEvent.click(screen.getByTestId("wiz-dark"));
    expect(mockApi.yes).toHaveBeenCalledTimes(1);
    expect(mockApi.no).not.toHaveBeenCalled();
    expect(screen.getByTestId("wiz-lit")).toBeDisabled();

    answer({ snapshot: { phase: "measuring", total: 55, currentIndex: 1, confirmed: [0] } });
    await waitFor(() => expect(screen.getByTestId("wiz-lit")).toBeEnabled());
    fireEvent.click(screen.getByTestId("wiz-lit"));
    await waitFor(() => expect(mockApi.yes).toHaveBeenCalledTimes(2));
  });

  it("Cancel works while a step gets no answer, and the next start is free", async () => {
    mockApi.start.mockResolvedValue({
      snapshot: { phase: "measuring", total: 55, currentIndex: 0, confirmed: [] },
      active: true,
    });
    mockApi.yes.mockImplementation(() => new Promise(() => undefined));
    renderWizard();
    fireEvent.click(await screen.findByTestId("wiz-start"));
    fireEvent.click(await screen.findByTestId("wiz-lit"));
    fireEvent.click(screen.getByTestId("wiz-cancel"));
    expect(await screen.findByTestId("wiz-start")).toBeEnabled();
  });

  it("the late answer of a cancelled step does not touch the measurement started after it", async () => {
    mockApi.start.mockResolvedValue({
      snapshot: { phase: "measuring", total: 55, currentIndex: 0, confirmed: [] },
      active: true,
    });
    const answers: ((res: unknown) => void)[] = [];
    mockApi.yes.mockImplementation(() => new Promise(resolve => answers.push(resolve)));
    renderWizard();
    fireEvent.click(await screen.findByTestId("wiz-start"));
    fireEvent.click(await screen.findByTestId("wiz-lit"));
    fireEvent.click(screen.getByTestId("wiz-cancel"));
    fireEvent.click(await screen.findByTestId("wiz-start"));
    fireEvent.click(await screen.findByTestId("wiz-lit"));
    expect(answers).toHaveLength(2);

    await act(async () => {
      answers[0]({ error: "no active session" });
      await Promise.resolve();
    });
    expect(screen.queryByTestId("wiz-error")).toBeNull();
    // The second measurement is still open, and its own answer is still on its way.
    expect(screen.getByTestId("wiz-lit")).toBeDisabled();
  });

  /** Measure one segment and stand on the review screen. */
  async function toReview(): Promise<void> {
    mockApi.start.mockResolvedValueOnce(OPEN);
    mockApi.yes.mockResolvedValue({ snapshot: { phase: "measuring", total: 55, currentIndex: 1, confirmed: [0] } });
    fireEvent.click(await screen.findByTestId("wiz-start"));
    fireEvent.click(await screen.findByTestId("wiz-lit"));
    await waitFor(() => expect(screen.getByTestId("wiz-finish")).toBeEnabled());
    fireEvent.click(screen.getByTestId("wiz-finish"));
    await screen.findByTestId("wiz-remeasure");
  }

  it("Cancel while Re-measure still closes the old session: no new one is started", async () => {
    renderWizard();
    await toReview();
    const aborts: ((res: unknown) => void)[] = [];
    mockApi.abort.mockImplementation(() => new Promise(resolve => aborts.push(resolve)));
    fireEvent.click(screen.getByTestId("wiz-remeasure"));
    fireEvent.click(screen.getByTestId("wiz-cancel"));
    await waitFor(() => expect(aborts).toHaveLength(2));
    await act(async () => {
      aborts[0]({ aborted: true, done: true });
      await Promise.resolve();
      await Promise.resolve();
      aborts[1]({ error: "no active session" });
      await Promise.resolve();
    });
    expect(await screen.findByTestId("wiz-start")).toBeEnabled();
    expect(mockApi.start).toHaveBeenCalledTimes(1);
  });

  it("a card left while a start is on its way closes the session that start opened", async () => {
    let answer = (_res: unknown): void => undefined;
    mockApi.start.mockImplementation(
      () =>
        new Promise(resolve => {
          answer = resolve;
        }),
    );
    const view = renderWizard();
    fireEvent.click(await screen.findByTestId("wiz-start"));
    await waitFor(() => expect(mockApi.start).toHaveBeenCalledTimes(1));
    view.unmount();
    expect(mockApi.abort).not.toHaveBeenCalled();
    await act(async () => {
      answer(OPEN);
      await Promise.resolve();
    });
    expect(mockApi.abort).toHaveBeenCalledTimes(1);
  });

  it("a start that answers after a Cancel nobody took closes its session", async () => {
    renderWizard();
    await toReview();
    let answer = (_res: unknown): void => undefined;
    mockApi.start.mockImplementation(
      () =>
        new Promise(resolve => {
          answer = resolve;
        }),
    );
    fireEvent.click(screen.getByTestId("wiz-remeasure"));
    await waitFor(() => expect(mockApi.start).toHaveBeenCalledTimes(2));
    mockApi.abort.mockRejectedValueOnce(new Error("socket closed"));
    fireEvent.click(screen.getByTestId("wiz-cancel"));
    await screen.findByTestId("wiz-start");
    mockApi.abort.mockClear();
    await act(async () => {
      answer(OPEN);
      await Promise.resolve();
    });
    expect(mockApi.abort).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId("wiz-lit")).toBeNull();
  });

  it("a list that could not be loaded is said in the user's language, not in the adapter's words", async () => {
    mockList.listDevices.mockRejectedValue(new DeviceListError("The adapter did not answer with a device list"));
    I18n.extendTranslations(deJson, "de");
    I18n.setLanguage("de");
    renderWizard();
    expect(await screen.findByTestId("list-failed")).toHaveTextContent(
      "Die Geräteliste konnte nicht geladen werden. Läuft die Instanz?",
    );
  });

  it("Finished is disabled until at least one segment is answered", async () => {
    mockApi.start.mockResolvedValue({
      snapshot: { phase: "measuring", total: 55, currentIndex: 0, confirmed: [] },
      active: true,
    });
    renderWizard();
    fireEvent.click(await screen.findByTestId("wiz-start"));
    expect((await screen.findByTestId("wiz-finish")).hasAttribute("disabled")).toBe(true);
  });

  it("shows a hint when no segment-capable devices exist", async () => {
    mockList.listDevices.mockResolvedValue([]);
    renderWizard();
    expect(await screen.findByTestId("wiz-no-devices")).toBeTruthy();
  });
});
