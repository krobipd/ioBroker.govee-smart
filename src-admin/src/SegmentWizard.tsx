import React from "react";

import { Alert, Box, Button, FormControl, InputLabel, MenuItem, Select, Stack, Typography } from "@mui/material";
import { I18n } from "@iobroker/gui-components";

import { errText } from "../../src/lib/err-text";
import { DeviceListStatus, useDeviceList } from "./DeviceListLoader";
import { SegmentGrid } from "./SegmentGrid";
import { segmentCapable } from "./useDeviceList";
import { makeWizardApi, type WizardResponse, type WizardSnapshot, type WizardSocket } from "./useWizardApi";

/** Props for the segment-wizard React component. */
export interface SegmentWizardProps {
  /** Admin socket (gui-components) used for the wizard sendTo round-trips. */
  socket: unknown;
  /** Adapter instance namespace, e.g. "govee-smart.0". */
  namespace: string;
}

type Screen = "select" | "measure" | "review" | "success";

/**
 * Indices in `[0, limit)` that are not in `confirmed` — the gaps.
 *
 * @param limit the end of the range (exclusive)
 * @param confirmed the confirmed segment indices
 */
function gapsUpTo(limit: number, confirmed: number[]): number[] {
  const set = new Set(confirmed);
  const gaps: number[] = [];
  for (let i = 0; i < limit; i++) {
    if (!set.has(i)) {
      gaps.push(i);
    }
  }
  return gaps;
}

/**
 * Interactive segment-detection wizard. Drives the tested backend (the
 * `segmentWizard` onMessage handler) through {@link makeWizardApi} and renders
 * a live {@link SegmentGrid} that fills in as each segment is measured and can
 * be corrected in the review screen before it is applied.
 *
 * The device list is NOT its own any more: since 2.31.0 both halves of the
 * Expert tab share one list command and this half narrows it with
 * {@link segmentCapable}. The backend still refuses to start on an unreachable
 * device, so that filter only decides what is offered.
 *
 * Flow: select → measure (yes/no) → "Finished" moves to review **locally**
 * (the backend session stays open) → apply finalizes with the corrected map.
 * The backend `done`/`finish` action is deliberately unused — `apply` is the
 * finalizer (see the backend wizard's `apply` branch).
 *
 * @param props Admin socket + adapter namespace
 */
export function SegmentWizard(props: SegmentWizardProps): React.JSX.Element {
  const api = React.useMemo(
    () => makeWizardApi(props.socket as WizardSocket, props.namespace),
    [props.socket, props.namespace],
  );

  const list = useDeviceList(props.socket, props.namespace);
  // The wizard shows what it can actually measure. The filter moved here in
  // 2.31.0 when both cards started sharing one list command; the backend still
  // refuses an unreachable device on `start`, so this only decides what is
  // offered.
  const devices = React.useMemo(() => (list.status === "ready" ? segmentCapable(list.devices) : []), [list]);

  const [screen, setScreen] = React.useState<Screen>("select");
  const [device, setDevice] = React.useState("");
  const [snapshot, setSnapshot] = React.useState<WizardSnapshot | null>(null);
  const [reviewTotal, setReviewTotal] = React.useState(0);
  const [reviewConfirmed, setReviewConfirmed] = React.useState<number[]>([]);
  const [appliedCount, setAppliedCount] = React.useState(0);
  const [error, setError] = React.useState("");
  // Whether a backend session is open (started, not yet applied/aborted). A
  // card that goes away mid-measurement — tab switch, dialog closed — aborts
  // it, or the backend held the global session lock and a half-lit strip
  // until its 5-minute idle timeout (audit M13).
  const sessionOpenRef = React.useRef(false);
  // One step at a time: a second click while an answer is on its way would
  // answer the NEXT segment, which the user has not seen yet. The ref decides
  // (two clicks can come before React draws the disabled buttons), the state
  // draws. It holds the running step itself: an answer that comes after Cancel
  // belongs to no step any more and must not touch the next measurement.
  const stepRef = React.useRef<symbol | null>(null);
  const [busy, setBusy] = React.useState(false);

  React.useEffect(() => {
    setDevice(devices.length ? devices[0].value : "");
  }, [devices]);

  React.useEffect(
    () => () => {
      stepRef.current = null;
      setBusy(false);
      if (sessionOpenRef.current) {
        sessionOpenRef.current = false;
        void Promise.resolve()
          .then(() => api.abort())
          .catch(() => undefined);
      }
    },
    [api],
  );

  const resetToSelect = (): void => {
    setSnapshot(null);
    setScreen("select");
  };

  /**
   * Uniform response funnel applied after every wizard step. Terminal cases
   * (error / already-applied / aborted) set the screen here; a normal
   * measuring update returns false so the caller can advance to `measure`.
   *
   * @param res Wizard response
   * @returns true if the response was terminal (screen already set)
   */
  const reduce = (res: WizardResponse): boolean => {
    if (res.error) {
      sessionOpenRef.current = false;
      setError(res.error);
      resetToSelect();
      return true;
    }
    if (res.aborted) {
      sessionOpenRef.current = false;
      setError("");
      resetToSelect();
      return true;
    }
    if (res.applied || res.done) {
      sessionOpenRef.current = false;
      // `applied` = review-corrected apply; `done` = backend auto-finalize at the
      // protocol limit (already applied + closed — no editable review).
      setAppliedCount(res.segmentCount ?? 0);
      setSnapshot(null);
      setScreen("success");
      return true;
    }
    setError("");
    if (res.snapshot) {
      setSnapshot(res.snapshot);
    }
    return false;
  };

  /**
   * A step whose sendTo rejects (adapter stopped, socket gone) shows the error
   * screen instead of leaving the card hanging on its last screen (audit N7).
   *
   * @param e What the step threw
   */
  const fail = (e: unknown): void => {
    sessionOpenRef.current = false;
    setError(errText(e));
    resetToSelect();
  };

  const lockSteps = (step: symbol | null): void => {
    stepRef.current = step;
    setBusy(step !== null);
  };

  /**
   * Run one step in place of whatever is on its way: from now on only this one moves the card.
   *
   * @param call The round-trip; it asks `isCurrent` before it sends a second command
   * @param then What follows from its answer
   */
  const takeStep = async (
    call: (isCurrent: () => boolean) => Promise<WizardResponse>,
    then: (res: WizardResponse) => void,
  ): Promise<void> => {
    const step = Symbol("wizard step");
    lockSteps(step);
    const isCurrent = (): boolean => stepRef.current === step;
    try {
      const res = await call(isCurrent);
      if (isCurrent()) {
        then(res);
      } else if (res.active && res.snapshot?.phase === "measuring" && !stepRef.current && !sessionOpenRef.current) {
        // A start nobody waits for any more opened a session: without this it held the strip until the idle abort.
        await api.abort();
      }
    } catch (e) {
      if (isCurrent()) {
        fail(e);
      }
    } finally {
      if (isCurrent()) {
        lockSteps(null);
      }
    }
  };

  /**
   * Run one wizard step — nothing while another one is on its way.
   *
   * @param step See {@link takeStep}
   */
  const runStep = async (...step: Parameters<typeof takeStep>): Promise<void> => {
    if (!stepRef.current) {
      await takeStep(...step);
    }
  };

  /**
   * What follows from the answer to a start — the ONE start sequence for Start and Re-measure (audit DRY-16).
   *
   * @param res The answer
   */
  const showMeasure = (res: WizardResponse): void => {
    if (!reduce(res)) {
      sessionOpenRef.current = true;
      setScreen("measure");
    }
  };

  const onStart = (): Promise<void> => {
    setError("");
    return runStep(() => api.start(device), showMeasure);
  };

  const onAnswer = (lit: boolean): Promise<void> => runStep(() => (lit ? api.yes() : api.no()), reduce);

  const onFinish = (): void => {
    const s = snapshot;
    if (!s || s.currentIndex < 1) {
      return;
    }
    const total = s.currentIndex; // segments answered so far (current is unanswered)
    setReviewTotal(total);
    setReviewConfirmed(s.confirmed.filter(i => i < total).sort((a, b) => a - b));
    setScreen("review");
  };

  const toggleReviewCell = (idx: number): void => {
    setReviewConfirmed(prev =>
      prev.includes(idx) ? prev.filter(i => i !== idx) : [...prev, idx].sort((a, b) => a - b),
    );
  };

  const onApply = (): Promise<void> => runStep(() => api.apply(device, reviewConfirmed), reduce);

  const onRemeasure = (): Promise<void> =>
    runStep(async isCurrent => {
      const closed = await api.abort();
      if (!isCurrent()) {
        return closed;
      }
      sessionOpenRef.current = false;
      return api.start(device);
    }, showMeasure);

  // Cancel is never locked: it is the way out of a step that gets no answer.
  const onCancel = (): Promise<void> =>
    takeStep(
      () => api.abort(),
      () => {
        sessionOpenRef.current = false;
        resetToSelect();
      },
    );

  const onClose = (): void => {
    setError("");
    setScreen("select");
  };

  const errorBanner = error ? (
    <Alert
      severity="error"
      data-testid="wiz-error"
      sx={{ mb: 2 }}
    >
      {I18n.t("gsw_error", error)}
    </Alert>
  ) : null;

  if (list.status !== "ready") {
    return <DeviceListStatus state={list} />;
  }

  if (screen === "select") {
    return (
      <Box sx={{ maxWidth: 520 }}>
        {errorBanner}
        {devices.length === 0 ? (
          <Alert
            severity="info"
            data-testid="wiz-no-devices"
          >
            {I18n.t("gsw_noDevices")}
          </Alert>
        ) : (
          <Stack spacing={2}>
            <FormControl fullWidth>
              <InputLabel>{I18n.t("gsw_deviceLabel")}</InputLabel>
              <Select
                data-testid="wiz-device-select"
                value={device}
                label={I18n.t("gsw_deviceLabel")}
                onChange={e => setDevice(e.target.value)}
              >
                {devices.map(d => (
                  <MenuItem
                    key={d.value}
                    value={d.value}
                  >
                    {I18n.t("gsw_deviceOption", d.label, String(d.segments))}
                  </MenuItem>
                ))}
              </Select>
            </FormControl>
            <Box>
              <Button
                variant="contained"
                data-testid="wiz-start"
                disabled={!device || busy}
                onClick={() => void onStart()}
              >
                {I18n.t("gsw_start")}
              </Button>
            </Box>
          </Stack>
        )}
      </Box>
    );
  }

  if (screen === "measure" && snapshot) {
    const idx = snapshot.currentIndex;
    return (
      <Box sx={{ maxWidth: 520 }}>
        <Typography
          variant="h6"
          sx={{ mb: 1 }}
        >
          {I18n.t("gsw_measureHint")}
        </Typography>
        <SegmentGrid
          total={idx + 1}
          confirmed={snapshot.confirmed}
          flashing={idx}
          gaps={gapsUpTo(idx, snapshot.confirmed)}
          editable={false}
        />
        <Typography sx={{ my: 2 }}>{I18n.t("gsw_question", idx)}</Typography>
        <Stack
          direction="row"
          spacing={1}
          sx={{ flexWrap: "wrap" }}
          useFlexGap
        >
          <Button
            variant="contained"
            color="success"
            data-testid="wiz-lit"
            disabled={busy}
            onClick={() => void onAnswer(true)}
          >
            {I18n.t("gsw_lit")}
          </Button>
          <Button
            variant="outlined"
            data-testid="wiz-dark"
            disabled={busy}
            onClick={() => void onAnswer(false)}
          >
            {I18n.t("gsw_dark")}
          </Button>
          <Button
            variant="contained"
            data-testid="wiz-finish"
            disabled={idx < 1 || busy}
            onClick={onFinish}
          >
            {I18n.t("gsw_finish")}
          </Button>
          <Button
            variant="text"
            color="secondary"
            data-testid="wiz-cancel"
            onClick={() => void onCancel()}
          >
            {I18n.t("gsw_cancel")}
          </Button>
        </Stack>
      </Box>
    );
  }

  if (screen === "review") {
    const segmentCount = reviewConfirmed.length ? Math.max(...reviewConfirmed) + 1 : 0;
    const gapCount = segmentCount - reviewConfirmed.length;
    const result =
      gapCount > 0 ? I18n.t("gsw_resultGaps", segmentCount, gapCount) : I18n.t("gsw_resultNoGaps", segmentCount);
    return (
      <Box sx={{ maxWidth: 520 }}>
        <Typography
          variant="h6"
          sx={{ mb: 1 }}
        >
          {result}
        </Typography>
        <Typography
          variant="body2"
          sx={{ mb: 1, opacity: 0.8 }}
        >
          {I18n.t("gsw_reviewHint")}
        </Typography>
        <SegmentGrid
          total={reviewTotal}
          confirmed={reviewConfirmed}
          flashing={null}
          gaps={gapsUpTo(reviewTotal, reviewConfirmed)}
          editable
          onToggle={toggleReviewCell}
        />
        <Stack
          direction="row"
          spacing={1}
          sx={{ mt: 2, flexWrap: "wrap" }}
          useFlexGap
        >
          <Button
            variant="contained"
            data-testid="wiz-apply"
            disabled={!reviewConfirmed.length || busy}
            onClick={() => void onApply()}
          >
            {I18n.t("gsw_apply")}
          </Button>
          <Button
            variant="outlined"
            data-testid="wiz-remeasure"
            disabled={busy}
            onClick={() => void onRemeasure()}
          >
            {I18n.t("gsw_remeasure")}
          </Button>
          <Button
            variant="text"
            color="secondary"
            data-testid="wiz-cancel"
            onClick={() => void onCancel()}
          >
            {I18n.t("gsw_cancel")}
          </Button>
        </Stack>
      </Box>
    );
  }

  // success
  return (
    <Box
      sx={{ maxWidth: 520 }}
      data-testid="wiz-success"
    >
      <Alert
        severity="success"
        sx={{ mb: 2 }}
      >
        {I18n.t("gsw_applied", appliedCount)}
      </Alert>
      <Button
        variant="contained"
        data-testid="wiz-close"
        onClick={onClose}
      >
        {I18n.t("gsw_close")}
      </Button>
    </Box>
  );
}
