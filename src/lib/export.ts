/**
 * Session log export — JSON / CSV with privacy airlock redaction + commit gate.
 */

import type {
  CognitiveState,
  IntentionSample,
  PolicyAction,
  PrivacySettings,
  PublicationState,
  SessionLogEntry,
} from "@/lib/types";
import { downloadBlob } from "@/lib/utils";
import {
  redactLogEntry,
  redactSampleForExport,
  resolvePrivacyMode,
  sinkAllowed,
} from "@/lib/privacy/airlock";

export interface ExportBundle {
  exportedAt: string;
  disclaimer: string;
  privacyMode: string;
  redacted: boolean;
  states: CognitiveState[];
  policies: PolicyAction[];
  log: SessionLogEntry[];
  /** Only committed samples — drafts never leave via export */
  samples?: IntentionSample[];
}

const DISCLAIMER =
  "NeuraGuard research simulation only. Not a medical device. Not implant software. Not affiliated with Neuralink. Privacy airlock + commit gate are computer-side intention-class containment — not implant encryption.";

export function buildExportBundle(
  states: CognitiveState[],
  policies: PolicyAction[],
  log: SessionLogEntry[],
  privacy?: PrivacySettings,
  samples?: IntentionSample[],
): ExportBundle {
  const mode = privacy ? resolvePrivacyMode(privacy) : "unlocked";
  const shouldRedact =
    !!privacy &&
    (privacy.alwaysRedactExports || mode !== "unlocked");

  const safeLog = privacy
    ? log.map((e) => redactLogEntry(e, privacy))
    : log;

  let safeSamples: IntentionSample[] | undefined;
  if (samples && privacy) {
    safeSamples = samples
      .filter((s) => s.publication === "committed")
      .map((s) => redactSampleForExport(s, privacy))
      .filter((s): s is IntentionSample => s != null);
  } else if (samples) {
    safeSamples = samples.filter((s) => s.publication === "committed");
  }

  return {
    exportedAt: new Date().toISOString(),
    disclaimer: DISCLAIMER,
    privacyMode: mode,
    redacted: shouldRedact,
    states,
    policies,
    log: safeLog,
    samples: safeSamples,
  };
}

/**
 * Export sink check. Pass publication for authorship gate.
 * Draft/suggested → blocked. Committed still subject to sealed airlock.
 */
export function canExport(
  privacy: PrivacySettings,
  publication: PublicationState = "committed",
): { allow: boolean; reason: string } {
  return sinkAllowed("export", privacy, publication);
}

export function exportJson(bundle: ExportBundle): void {
  const blob = new Blob([JSON.stringify(bundle, null, 2)], {
    type: "application/json",
  });
  downloadBlob(`neuraguard-session-${Date.now()}.json`, blob);
}

export function exportCsv(bundle: ExportBundle): void {
  const header =
    "t,cognitiveLoad,focus,fatigue,agency,anomalyScore,biometricMatch\n";
  const rows = bundle.states
    .map(
      (s) =>
        `${s.t},${s.cognitiveLoad.toFixed(2)},${s.focus.toFixed(2)},${s.fatigue.toFixed(2)},${s.agency.toFixed(2)},${s.anomalyScore.toFixed(2)},${s.biometricMatch.toFixed(2)}`,
    )
    .join("\n");

  let authorship = "\n\nsampleId,t,intentClass,confidence,publication,committedAt,commitSource\n";
  if (bundle.samples?.length) {
    authorship += bundle.samples
      .map(
        (s) =>
          `${s.id},${s.t},${s.intentClass},${s.confidence.toFixed(3)},${s.publication},${s.committedAt ?? ""},${s.commitSource ?? ""}`,
      )
      .join("\n");
  }

  const logHeader =
    "\n\nlog_t,kind,publication,sinkDecision,intentClass,confidence,message\n";
  const logRows = bundle.log
    .map(
      (e) =>
        `${e.t},${e.kind},${e.publication ?? ""},${e.sinkDecision ?? ""},${e.intentClass ?? ""},${e.confidence ?? ""},"${(e.message ?? "").replace(/"/g, "'")}"`,
    )
    .join("\n");

  const blob = new Blob([header + rows + authorship + logHeader + logRows], {
    type: "text/csv",
  });
  downloadBlob(`neuraguard-session-${Date.now()}.csv`, blob);
}
