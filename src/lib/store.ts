/**
 * NeuraGuard Zustand store — stream loop, state history, policies, privacy, logs.
 * Client-side only; no real neural hardware.
 */

"use client";

import { create } from "zustand";
import type {
  AuthState,
  BandwidthState,
  CognitiveState,
  IntentionSample,
  PolicyAction,
  PolicyThresholds,
  PrivacySettings,
  PublicationState,
  SessionLogEntry,
  SimulatorInjection,
  StreamFeatures,
  StreamSource,
} from "@/lib/types";
import {
  DEFAULT_PRIVACY,
  DEFAULT_THRESHOLDS,
} from "@/lib/types";
import { SyntheticStream } from "@/lib/stream/synthetic";
import { extractFeatures } from "@/lib/stream/features";
import {
  createEstimatorState,
  estimateState,
  captureBaseline,
  type EstimatorConfig,
  type EstimatorInternal,
} from "@/lib/estimate/state-estimator";
import {
  applyBandwidth,
  createPolicyEngineState,
  evaluatePolicies,
  type PolicyEngineState,
} from "@/lib/policy/engine";
import { attemptUnlock } from "@/lib/auth/biometric";
import { CsvReplay, parseIntentionCsv } from "@/lib/stream/csv-loader";
import { MockIntentionSocket } from "@/lib/stream/mock-ws";
import {
  DEFAULT_AUDIT,
  decideAirlock,
  decidePublication,
  recordBlock,
  recordExportRedaction,
  recordSinkBlock,
  decideCaptureCommit,
  resolvePrivacyMode,
  sinkAllowed,
  type PrivacyAudit,
  type PrivacyMode,
} from "@/lib/privacy/airlock";
import { forwardCommittedSample } from "@/lib/adapter/neurabridge-stub";
import { withDraftPublication } from "@/lib/utils";

const MAX_SAMPLES = 600; // ~30s at 20Hz kept for features; charts use state history
const MAX_STATE_HISTORY = 600; // ~10 min at 1Hz tick; we tick at 10–20Hz so ~30–60s dense; we'll downsample store pushes
const MAX_LOG = 200;

export interface GuardStore {
  // runtime
  running: boolean;
  source: StreamSource;
  injection: SimulatorInjection;
  hz: number;
  wsUrl: string;

  // latest
  lastSample: IntentionSample | null;
  lastGatedSample: IntentionSample | null;
  /** Display-safe class label (may be REDACTED when sealed) */
  lastDisplayClass: string | null;
  lastAirlockReason: string | null;
  /** Latest authorship status for badge: draft | suggested | committed | blocked */
  lastPublication: PublicationState | "blocked";
  lastPublicationReason: string | null;
  lastCommitEligible: boolean;
  /** Last sample forwarded to suite stub (committed only) */
  lastForwardedSample: IntentionSample | null;
  features: StreamFeatures | null;
  state: CognitiveState;
  bandwidth: BandwidthState;
  recentActions: PolicyAction[];
  privacyAudit: PrivacyAudit;

  // history
  stateHistory: CognitiveState[];
  log: SessionLogEntry[];
  /** Committed samples retained for export / history */
  committedSamples: IntentionSample[];

  // config
  thresholds: PolicyThresholds;
  privacy: PrivacySettings;
  auth: AuthState;

  // internals (not for direct UI mutation of logic)
  _samples: IntentionSample[];
  _estimator: EstimatorInternal;
  _estConfig: EstimatorConfig;
  _policy: PolicyEngineState;
  _synth: SyntheticStream | null;
  _csv: CsvReplay | null;
  _ws: MockIntentionSocket | null;
  _timer: ReturnType<typeof setInterval> | null;
  _relockTimer: ReturnType<typeof setTimeout> | null;
  _tickCount: number;

  // actions
  start: () => void;
  stop: () => void;
  resetSession: () => void;
  setSource: (s: StreamSource) => void;
  setInjection: (i: SimulatorInjection) => void;
  setHz: (hz: number) => void;
  setWsUrl: (url: string) => void;
  setThresholds: (partial: Partial<PolicyThresholds>) => void;
  setPrivacy: (partial: Partial<PrivacySettings>) => void;
  setPrivacyMode: (mode: PrivacyMode) => void;
  togglePrivacyClass: (c: PrivacySettings["privateClasses"][number]) => void;
  unlockWithPassphrase: (pass: string, secondConfirm?: boolean) => boolean;
  sealPrivacy: () => void;
  lockSession: () => void;
  dismissBreak: () => void;
  captureAuthBaseline: () => void;
  loadCsvText: (text: string) => void;
  setDriftAdaptEnabled: (enabled: boolean) => void;
  setDriftConfig: (
    partial: Partial<
      Pick<
        EstimatorConfig,
        "driftAlpha" | "driftAnomalyMax" | "driftStableTicks" | "anomalyAlpha"
      >
    >,
  ) => void;
  noteExportRedaction: () => void;
  noteSinkBlock: (reason: string) => void;
  /** Explicit authorship commit — never auto-fires */
  commitDraft: (id?: string) => boolean;
  discardDraft: (id?: string) => boolean;
  pushLog: (entry: Omit<SessionLogEntry, "t"> & { t?: number }) => void;
  ingestSample: (sample: IntentionSample) => void;
}

function initialCognitive(t = Date.now()): CognitiveState {
  return {
    t,
    cognitiveLoad: 25,
    focus: 70,
    fatigue: 12,
    agency: 75,
    anomalyScore: 5,
    biometricMatch: 90,
    driftAdapting: false,
    baselineDrift: 0,
    stableTicks: 0,
  };
}

function initialBandwidth(): BandwidthState {
  return {
    factor: 1,
    lowEffortMode: false,
    breakSuggested: false,
    breakForced: false,
    sensitivePaused: false,
    privateBlocked: true,
    privacyMode: "sealed",
  };
}

function clearRelockTimer(get: () => GuardStore): void {
  const t = get()._relockTimer;
  if (t) clearTimeout(t);
}

export const useGuardStore = create<GuardStore>((set, get) => {
  const est = createEstimatorState();

  return {
    running: false,
    source: "synthetic",
    injection: "none",
    hz: 20,
    wsUrl: "",

    lastSample: null,
    lastGatedSample: null,
    lastDisplayClass: null,
    lastAirlockReason: null,
    lastPublication: "draft",
    lastPublicationReason: null,
    lastCommitEligible: false,
    lastForwardedSample: null,
    features: null,
    state: initialCognitive(),
    bandwidth: initialBandwidth(),
    recentActions: [],
    privacyAudit: { ...DEFAULT_AUDIT },

    stateHistory: [],
    committedSamples: [],
    log: [
      {
        t: Date.now(),
        kind: "system",
        message:
          "NeuraGuard ready — research simulation only. Not a medical device.",
      },
      {
        t: Date.now(),
        kind: "privacy",
        message:
          "Privacy airlock SEALED by default — private intention classes fail-closed.",
      },
    ],

    thresholds: { ...DEFAULT_THRESHOLDS },
    privacy: { ...DEFAULT_PRIVACY },
    auth: {
      baselineReady: false,
      locked: false,
      lastUnlockAt: null,
      failCount: 0,
    },

    _samples: [],
    _estimator: est.state,
    _estConfig: est.config,
    _policy: createPolicyEngineState(),
    _synth: null,
    _csv: null,
    _ws: null,
    _timer: null,
    _relockTimer: null,
    _tickCount: 0,

    pushLog: (entry) => {
      const full: SessionLogEntry = {
        t: entry.t ?? Date.now(),
        kind: entry.kind,
        message: entry.message,
        data: entry.data,
        publication: entry.publication,
        sinkDecision: entry.sinkDecision,
        intentClass: entry.intentClass,
        confidence: entry.confidence,
        sampleId: entry.sampleId,
      };
      set((s) => ({ log: [full, ...s.log].slice(0, MAX_LOG) }));
    },

    ingestSample: (raw) => {
      const s = get();
      // Fail closed: every inbound sample is a draft until explicit commit
      const draft = withDraftPublication({
        ...raw,
        publication: "draft",
        commitSource: "none",
        committedAt: undefined,
        capture: undefined, // never trust inbound capture context
      });
      const features = extractFeatures(
        [...s._samples, draft].slice(-MAX_SAMPLES),
        draft.t,
      );
      const { state, internal } = estimateState(
        features,
        s._estimator,
        s._estConfig,
        s.injection,
      );

      const authLocked = s.auth.locked;
      const sessionLocked =
        s._policy.sessionLocked || authLocked;
      const policyResult = evaluatePolicies(
        state,
        s.thresholds,
        s.privacy,
        s._policy,
        authLocked,
      );

      // Privacy airlock (fail-closed) then policy allowClass
      const lockedAtIngest = sessionLocked || policyResult.engine.sessionLocked;
      const airlock = decideAirlock(draft, s.privacy, lockedAtIngest);
      const pub = decidePublication(
        draft,
        s.privacy,
        lockedAtIngest,
        s.thresholds,
      );
      const allowed =
        airlock.allow && policyResult.allowClass(draft.intentClass);

      // Stamp capture-time gate context — commit later requires it to pass
      const sample: IntentionSample = {
        ...draft,
        capture: {
          privacyMode: resolvePrivacyMode(s.privacy),
          sessionLocked: lockedAtIngest,
          isPrivate: airlock.isPrivate,
          passedGate: allowed,
        },
      };
      const samples = [...s._samples, sample].slice(-MAX_SAMPLES);
      const throttled = applyBandwidth(
        sample.vx,
        sample.vy,
        sample.clickProb,
        policyResult.bandwidth.factor,
      );

      let privacyAudit = s.privacyAudit;
      if (!airlock.allow && airlock.isPrivate) {
        privacyAudit = recordBlock(
          privacyAudit,
          airlock.reason,
          sample.intentClass,
          sample.t,
        );
      }

      // Local UI gated preview — drafts may show when airlock allows class
      const gated: IntentionSample | null = allowed
        ? {
            ...sample,
            ...throttled,
            publication: "draft",
            meta: {
              ...sample.meta,
              gated: true,
              bandwidth: policyResult.bandwidth.factor,
              airlock: "pass",
              publication: "draft",
            },
          }
        : null;

      const lastPublication: PublicationState | "blocked" = !airlock.allow
        ? "blocked"
        : pub.publication;
      const lastPublicationReason = !airlock.allow
        ? airlock.reason
        : pub.reason;

      // Log new policy actions (dedupe spam: only when type set changes)
      const prevTypes = new Set(s.recentActions.slice(0, 5).map((a) => a.type));
      for (const a of policyResult.actions) {
        if (
          a.type === "none" ||
          a.type === "block_private" ||
          a.type === "airlock_sealed"
        ) {
          continue;
        }
        if (!prevTypes.has(a.type)) {
          get().pushLog({
            kind: "policy",
            message: `${a.type}: ${a.reason}`,
            data: { severity: a.severity },
            t: a.t,
            publication: "draft",
            sinkDecision: "blocked",
          });
        }
      }

      // Sparse privacy / authorship block log (every ~20 private blocks)
      if (
        !airlock.allow &&
        airlock.isPrivate &&
        privacyAudit.blockedPrivateSamples % 20 === 1
      ) {
        get().pushLog({
          kind: "privacy",
          message: airlock.reason,
          t: sample.t,
          publication: "draft",
          sinkDecision: "blocked",
          intentClass: sample.intentClass,
          confidence: sample.confidence,
          sampleId: sample.id,
          data: {
            almostLeaked: privacyAudit.almostLeaked,
            mode: policyResult.bandwidth.privacyMode,
          },
        });
      }

      // Auto-lock on severe biometric drop
      let auth = s.auth;
      if (
        !auth.locked &&
        state.biometricMatch < s.thresholds.biometricLock &&
        internal.baseline
      ) {
        auth = { ...auth, locked: true };
        get().pushLog({
          kind: "auth",
          message: "Session auto-locked — biometric match dropped (simulated).",
          t: state.t,
          publication: "draft",
          sinkDecision: "blocked",
        });
      }

      const tick = s._tickCount + 1;
      // Keep ~2Hz history for charts (every N ticks)
      const every = Math.max(1, Math.round(s.hz / 2));
      let history = s.stateHistory;
      if (tick % every === 0) {
        history = [...s.stateHistory, state].slice(-MAX_STATE_HISTORY);
      }

      set({
        lastSample: sample,
        lastGatedSample: gated,
        lastDisplayClass: airlock.displayClass,
        lastAirlockReason: airlock.allow ? null : airlock.reason,
        lastPublication,
        lastPublicationReason,
        lastCommitEligible: pub.canCommit && allowed,
        features,
        state,
        bandwidth: policyResult.bandwidth,
        recentActions: policyResult.actions,
        privacyAudit,
        stateHistory: history,
        _samples: samples,
        _estimator: {
          ...internal,
          baseline: internal.baseline,
        },
        _policy: {
          ...policyResult.engine,
          sessionLocked: auth.locked || policyResult.engine.sessionLocked,
        },
        auth: {
          ...auth,
          baselineReady: !!internal.baseline,
        },
        _tickCount: tick,
      });
    },

    start: () => {
      const s = get();
      if (s.running) return;
      get().stop();

      const estFresh = createEstimatorState({
        sessionStart: Date.now(),
      });

      set({
        running: true,
        _estimator: estFresh.state,
        _estConfig: estFresh.config,
        _policy: createPolicyEngineState(),
        _samples: [],
        stateHistory: [],
        state: initialCognitive(),
        bandwidth: initialBandwidth(),
        auth: {
          ...get().auth,
          locked: false,
          baselineReady: false,
        },
        _tickCount: 0,
      });

      get().pushLog({
        kind: "stream",
        message: `Stream started (${get().source}) at ${get().hz} Hz — Simulator Mode.`,
      });

      const source = get().source;

      if (source === "mock_ws") {
        const ws = new MockIntentionSocket({
          url: get().wsUrl || undefined,
          hz: get().hz,
          onSample: (sample) => {
            if (get().running) get().ingestSample(sample);
          },
          onStatus: (st, detail) => {
            get().pushLog({
              kind: "stream",
              message: `WebSocket ${st}${detail ? `: ${detail}` : ""}`,
            });
          },
        });
        ws.connect();
        set({ _ws: ws, _synth: null, _csv: null, _timer: null });
        return;
      }

      if (source === "csv") {
        const csv = get()._csv;
        if (!csv) {
          get().pushLog({
            kind: "system",
            message: "No CSV loaded — falling back to synthetic.",
          });
          set({ source: "synthetic" });
        }
      }

      const synth = new SyntheticStream({
        hz: get().hz,
        injection: get().injection,
      });
      set({ _synth: synth });

      const timer = setInterval(() => {
        const cur = get();
        if (!cur.running) return;

        let sample: IntentionSample | null = null;
        if (cur.source === "csv" && cur._csv) {
          sample = cur._csv.next();
          if (!sample) {
            // loop replay
            cur._csv.reset();
            sample = cur._csv.next();
          }
        } else {
          cur._synth?.setInjection(cur.injection);
          sample = cur._synth?.next() ?? synth.next();
        }
        if (sample) cur.ingestSample(sample);
      }, 1000 / get().hz);

      set({ _timer: timer, _ws: null });
    },

    stop: () => {
      const s = get();
      if (s._timer) clearInterval(s._timer);
      s._ws?.disconnect();
      set({
        running: false,
        _timer: null,
        _ws: null,
      });
      if (s.running) {
        get().pushLog({ kind: "stream", message: "Stream stopped." });
      }
    },

    resetSession: () => {
      get().stop();
      clearRelockTimer(get);
      const estFresh = createEstimatorState({ sessionStart: Date.now() });
      set({
        lastSample: null,
        lastGatedSample: null,
        lastDisplayClass: null,
        lastAirlockReason: null,
        lastPublication: "draft",
        lastPublicationReason: null,
        lastCommitEligible: false,
        lastForwardedSample: null,
        features: null,
        state: initialCognitive(),
        bandwidth: initialBandwidth(),
        recentActions: [],
        privacyAudit: { ...DEFAULT_AUDIT },
        stateHistory: [],
        committedSamples: [],
        _samples: [],
        _estimator: estFresh.state,
        _estConfig: estFresh.config,
        _policy: createPolicyEngineState(),
        _csv: null,
        injection: "none",
        auth: {
          baselineReady: false,
          locked: false,
          lastUnlockAt: null,
          failCount: 0,
        },
        privacy: { ...DEFAULT_PRIVACY },
        log: [
          {
            t: Date.now(),
            kind: "system",
            message: "Session reset. Research simulation only.",
          },
          {
            t: Date.now(),
            kind: "privacy",
            message: "Privacy airlock re-SEALED on reset.",
          },
        ],
        _tickCount: 0,
        _relockTimer: null,
      });
    },

    setSource: (source) => {
      const was = get().running;
      get().stop();
      set({ source });
      get().pushLog({ kind: "stream", message: `Source set to ${source}.` });
      if (was) get().start();
    },

    setInjection: (injection) => {
      set({ injection });
      get()._synth?.setInjection(injection);
      get().pushLog({
        kind: "stream",
        message: `Simulator injection: ${injection}`,
      });
    },

    setHz: (hz) => {
      const was = get().running;
      get().stop();
      set({ hz: Math.max(5, Math.min(60, hz)) });
      if (was) get().start();
    },

    setWsUrl: (wsUrl) => set({ wsUrl }),

    setThresholds: (partial) => {
      set((s) => ({ thresholds: { ...s.thresholds, ...partial } }));
      get().pushLog({ kind: "policy", message: "Policy thresholds updated." });
    },

    setPrivacy: (partial) => {
      set((s) => {
        const next = { ...s.privacy, ...partial };
        // Keep mode / unlocked / gateActive consistent
        if (partial.mode === "unlocked") {
          next.unlocked = true;
          next.gateActive = false;
        } else if (partial.mode === "sealed" || partial.mode === "public_only") {
          next.unlocked = false;
          next.gateActive = true;
        } else if (partial.unlocked === true) {
          next.mode = "unlocked";
          next.gateActive = false;
        } else if (partial.unlocked === false) {
          next.mode = next.mode === "public_only" ? "public_only" : "sealed";
          next.gateActive = true;
        }
        return { privacy: next };
      });
      get().pushLog({
        kind: "privacy",
        message: `Privacy settings updated (${Object.keys(partial).join(", ")}).`,
      });
    },

    setPrivacyMode: (mode) => {
      get().setPrivacy({ mode });
      get().pushLog({
        kind: "privacy",
        message: `Privacy airlock mode → ${mode}`,
      });
    },

    togglePrivacyClass: (c) => {
      set((s) => {
        const has = s.privacy.privateClasses.includes(c);
        const privateClasses = has
          ? s.privacy.privateClasses.filter((x) => x !== c)
          : [...s.privacy.privateClasses, c];
        return { privacy: { ...s.privacy, privateClasses } };
      });
    },

    unlockWithPassphrase: (pass, secondConfirm = false) => {
      const s = get();
      if (s.privacy.requireSecondConfirm && !secondConfirm) {
        get().pushLog({
          kind: "privacy",
          message: "Unlock requires second confirm (release private classes).",
        });
        return false;
      }
      const result = attemptUnlock({
        passphrase: pass,
        expected: s.privacy.mentalPassphrase,
        biometricMatch: s.state.biometricMatch,
        minMatch: Math.max(25, s.thresholds.biometricLock - 10),
      });
      if (result.ok) {
        clearRelockTimer(get);
        set({
          auth: {
            ...s.auth,
            locked: false,
            lastUnlockAt: Date.now(),
            failCount: 0,
          },
          privacy: {
            ...s.privacy,
            unlocked: true,
            mode: "unlocked",
            gateActive: false,
          },
          _policy: { ...s._policy, sessionLocked: false },
        });
        get().pushLog({ kind: "auth", message: result.reason });
        get().pushLog({
          kind: "privacy",
          message:
            "Airlock OPEN — private classes may pass gated stream (simulated, computer-side only).",
        });
        const ms = get().privacy.autoRelockMs;
        if (ms > 0) {
          const timer = setTimeout(() => {
            get().sealPrivacy();
            get().pushLog({
              kind: "privacy",
              message: `Auto re-seal after ${Math.round(ms / 1000)}s unlock window.`,
            });
          }, ms);
          set({ _relockTimer: timer });
        }
        return true;
      }
      set({
        auth: { ...s.auth, failCount: s.auth.failCount + 1 },
      });
      get().pushLog({ kind: "auth", message: result.reason });
      return false;
    },

    sealPrivacy: () => {
      clearRelockTimer(get);
      set((s) => ({
        privacy: {
          ...s.privacy,
          mode: "sealed",
          unlocked: false,
          gateActive: true,
        },
        _relockTimer: null,
      }));
      get().pushLog({
        kind: "privacy",
        message: "Privacy airlock SEALED — private classes fail-closed.",
      });
    },

    lockSession: () => {
      clearRelockTimer(get);
      set((s) => ({
        auth: { ...s.auth, locked: true },
        privacy: {
          ...s.privacy,
          unlocked: false,
          mode: "sealed",
          gateActive: true,
        },
        _policy: { ...s._policy, sessionLocked: true },
        _relockTimer: null,
      }));
      get().pushLog({ kind: "auth", message: "Session locked by user." });
      get().pushLog({
        kind: "privacy",
        message: "Airlock sealed with session lock.",
      });
    },

    dismissBreak: () => {
      set((s) => ({
        _policy: { ...s._policy, breakUntil: null, highLoadSince: null },
        bandwidth: {
          ...s.bandwidth,
          breakForced: false,
          breakSuggested: false,
        },
      }));
      get().pushLog({
        kind: "policy",
        message: "Break dismissed / acknowledged (simulation).",
      });
    },

    captureAuthBaseline: () => {
      const next = captureBaseline(get()._estimator);
      set({
        _estimator: next,
        auth: { ...get().auth, baselineReady: !!next.baseline },
      });
      get().pushLog({
        kind: "auth",
        message: next.baseline
          ? "Auth baseline captured from current stream stats."
          : "Need more samples before baseline capture (run stream ~2s).",
      });
    },

    setDriftAdaptEnabled: (enabled) => {
      set((s) => ({
        _estConfig: { ...s._estConfig, driftAdaptEnabled: enabled },
      }));
      get().pushLog({
        kind: "system",
        message: `Online drift adaptation ${enabled ? "enabled" : "disabled"}.`,
      });
    },

    setDriftConfig: (partial) => {
      set((s) => ({
        _estConfig: { ...s._estConfig, ...partial },
      }));
      get().pushLog({
        kind: "system",
        message: `Drift config updated (${Object.keys(partial).join(", ")}).`,
      });
    },

    loadCsvText: (text) => {
      const samples = parseIntentionCsv(text);
      if (samples.length === 0) {
        get().pushLog({
          kind: "system",
          message: "CSV parse failed or empty.",
        });
        return;
      }
      set({
        _csv: new CsvReplay(samples),
        source: "csv",
      });
      get().pushLog({
        kind: "stream",
        message: `Loaded ${samples.length} CSV samples.`,
      });
    },

    noteExportRedaction: () => {
      set((s) => ({
        privacyAudit: recordExportRedaction(s.privacyAudit),
      }));
    },

    noteSinkBlock: (reason) => {
      set((s) => ({
        privacyAudit: recordSinkBlock(s.privacyAudit, reason),
      }));
      get().pushLog({
        kind: "privacy",
        message: reason,
        publication: "draft",
        sinkDecision: "blocked",
      });
    },

    commitDraft: (id) => {
      const s = get();
      const sessionLocked = s.auth.locked || s._policy.sessionLocked;
      const targetId = id ?? s.lastSample?.id;
      if (!targetId) {
        get().pushLog({
          kind: "commit",
          message: "Commit failed — no draft sample selected.",
          publication: "draft",
          sinkDecision: "blocked",
        });
        return false;
      }
      const idx = s._samples.findIndex((x) => x.id === targetId);
      const sample = idx >= 0 ? s._samples[idx] : s.lastSample;
      if (!sample || sample.id !== targetId) {
        get().pushLog({
          kind: "commit",
          message: "Commit failed — draft not found.",
          publication: "draft",
          sinkDecision: "blocked",
          sampleId: targetId,
        });
        return false;
      }

      const airlock = decideAirlock(sample, s.privacy, sessionLocked);
      const pub = decidePublication(
        sample,
        s.privacy,
        sessionLocked,
        s.thresholds,
      );
      const atCapture = decideCaptureCommit(sample);
      if (!airlock.allow || !pub.canCommit || !atCapture.allow) {
        const refusal = !atCapture.allow
          ? atCapture.reason
          : !airlock.allow
            ? airlock.reason
            : pub.reason;
        get().pushLog({
          kind: "commit",
          message: `Commit refused — ${refusal}`,
          publication: "draft",
          sinkDecision: "blocked",
          intentClass: sample.intentClass,
          confidence: sample.confidence,
          sampleId: sample.id,
        });
        set({
          lastPublication: "blocked",
          lastPublicationReason: refusal,
          lastCommitEligible: false,
        });
        return false;
      }

      const committed: IntentionSample = {
        ...sample,
        publication: "committed",
        committedAt: Date.now(),
        commitSource: "explicit_confirm",
      };
      const samples = [...s._samples];
      if (idx >= 0) samples[idx] = committed;
      // Suite bus is an outbound sink: sealed / public_only block it
      const busCheck = sinkAllowed("suite_bus", s.privacy, committed.publication);
      const forwarded = busCheck.allow
        ? forwardCommittedSample(committed)
        : null;
      if (!busCheck.allow) {
        set({ privacyAudit: recordSinkBlock(get().privacyAudit, busCheck.reason) });
      }
      set({
        _samples: samples,
        lastSample: committed,
        lastGatedSample: {
          ...committed,
          meta: { ...committed.meta, gated: true, publication: "committed" },
        },
        lastPublication: "committed",
        lastPublicationReason: "Explicit commit — outbound sinks may receive",
        lastCommitEligible: false,
        lastForwardedSample: forwarded ?? s.lastForwardedSample,
        committedSamples: [...s.committedSamples, committed].slice(-200),
      });
      get().pushLog({
        kind: "commit",
        message: `Committed ${committed.intentClass} (conf=${committed.confidence.toFixed(2)})`,
        publication: "committed",
        sinkDecision: "suite_bus",
        intentClass: committed.intentClass,
        confidence: committed.confidence,
        sampleId: committed.id,
        data: { commitSource: "explicit_confirm" },
      });
      get().pushLog({
        kind: "authorship",
        message: forwarded
          ? "Forwarded committed sample to suite stub (sim)."
          : `Commit recorded locally; suite forward skipped — ${busCheck.reason}`,
        publication: "committed",
        sinkDecision: forwarded ? "suite_bus" : "blocked",
        sampleId: committed.id,
        intentClass: committed.intentClass,
        confidence: committed.confidence,
      });
      return true;
    },

    discardDraft: (id) => {
      const s = get();
      const targetId = id ?? s.lastSample?.id;
      if (!targetId) return false;
      const samples = s._samples.filter((x) => x.id !== targetId);
      const last =
        s.lastSample?.id === targetId
          ? samples[samples.length - 1] ?? null
          : s.lastSample;
      set({
        _samples: samples,
        lastSample: last,
        lastGatedSample:
          s.lastGatedSample?.id === targetId ? null : s.lastGatedSample,
        lastPublication: last?.publication ?? "draft",
        lastPublicationReason: "Draft discarded",
        lastCommitEligible: false,
      });
      get().pushLog({
        kind: "authorship",
        message: `Discarded draft ${targetId}`,
        publication: "draft",
        sinkDecision: "blocked",
        sampleId: targetId,
      });
      return true;
    },
  };
});
