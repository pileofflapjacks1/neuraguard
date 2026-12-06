/**
 * Privacy Airlock — fail-closed containment for private intention classes.
 *
 * Computer-side research simulation only. Does not protect real implants,
 * vendor clouds, or physical device compromise. Blocks private intention
 * tags from gated output, exports, and untrusted sinks until the user unlocks.
 */

import type {
  IntentClass,
  IntentionSample,
  PolicyThresholds,
  PrivacySettings,
  PublicationState,
  SessionLogEntry,
  SinkDecision,
} from "@/lib/types";

/** Airlock modes — sealed is default-deny for private + untrusted sinks. */
export type PrivacyMode = "sealed" | "public_only" | "unlocked";

/** Outbound sink trust levels. */
export type PrivacySink =
  | "local_ui"
  | "export"
  | "suite_bus"
  | "external_ws";

export interface PrivacyAudit {
  blockedPrivateSamples: number;
  blockedExports: number;
  redactedExports: number;
  blockedSinkAttempts: number;
  lastBlockReason: string | null;
  lastBlockAt: number | null;
  lastBlockClass: IntentClass | null;
  /** Samples that almost left via gated path (same as blocked for airlock) */
  almostLeaked: number;
}

export interface AirlockDecision {
  allow: boolean;
  reason: string;
  /** True if sample is in privateClasses */
  isPrivate: boolean;
  /** Display class (may be redacted for UI when sealed) */
  displayClass: IntentClass | "REDACTED" | string;
}

export const DEFAULT_AUDIT: PrivacyAudit = {
  blockedPrivateSamples: 0,
  blockedExports: 0,
  redactedExports: 0,
  blockedSinkAttempts: 0,
  lastBlockReason: null,
  lastBlockAt: null,
  lastBlockClass: null,
  almostLeaked: 0,
};

export function resolvePrivacyMode(privacy: PrivacySettings): PrivacyMode {
  // mode is source of truth; keep unlocked flag in sync via store actions
  if (privacy.mode === "unlocked" || (privacy.unlocked && !privacy.gateActive)) {
    return "unlocked";
  }
  if (privacy.mode === "public_only") return "public_only";
  if (privacy.mode === "sealed") return "sealed";
  // Legacy bridge
  if (!privacy.gateActive) return "unlocked";
  if (privacy.unlocked) return "unlocked";
  return "sealed";
}

export function isPrivateClass(
  c: IntentClass,
  privateClasses: IntentClass[],
): boolean {
  return privateClasses.includes(c);
}

/**
 * Fail-closed: private classes blocked unless mode === unlocked.
 * public_only and sealed both block private classes on the gated stream.
 */
export function decideAirlock(
  sample: IntentionSample,
  privacy: PrivacySettings,
  sessionLocked: boolean,
): AirlockDecision {
  const mode = resolvePrivacyMode(privacy);
  const isPrivate = isPrivateClass(sample.intentClass, privacy.privateClasses);

  if (sessionLocked) {
    return {
      allow: false,
      reason: "Session locked — all intention output sealed",
      isPrivate,
      displayClass:
        isPrivate && mode !== "unlocked" ? "REDACTED" : sample.intentClass,
    };
  }

  if (isPrivate && mode !== "unlocked") {
    return {
      allow: false,
      reason:
        mode === "sealed"
          ? "Privacy airlock SEALED — private class blocked (fail-closed)"
          : "Public-only mode — private class blocked",
      isPrivate: true,
      displayClass: privacy.redactLabelsWhenSealed ? "REDACTED" : sample.intentClass,
    };
  }

  return {
    allow: true,
    reason: "Allowed through airlock",
    isPrivate,
    displayClass: sample.intentClass,
  };
}

/**
 * Whether an outbound sink may receive raw/gated stream data.
 * sealed → only local_ui (and even then private is already stripped)
 * public_only → local_ui + export (redacted) ; suite_bus/ws only public
 * unlocked → all sinks (still computer-side sim)
 */
export function sinkAllowed(
  sink: PrivacySink,
  privacy: PrivacySettings,
  publication?: PublicationState,
): { allow: boolean; reason: string } {
  const mode = resolvePrivacyMode(privacy);

  // Commit gate: outbound authorship sinks require committed publication
  if (
    (sink === "export" || sink === "suite_bus" || sink === "external_ws") &&
    publication != null &&
    publication !== "committed"
  ) {
    return {
      allow: false,
      reason: `Commit gate — ${sink} blocked for publication="${publication}" (need committed)`,
    };
  }

  if (mode === "unlocked") {
    return { allow: true, reason: "Airlock unlocked — sink permitted (sim)" };
  }

  if (mode === "sealed") {
    if (sink === "local_ui") {
      return {
        allow: true,
        reason: "Local UI only while sealed (private still fail-closed)",
      };
    }
    return {
      allow: false,
      reason: `SEALED — outbound sink "${sink}" blocked`,
    };
  }

  // public_only
  if (sink === "external_ws" || sink === "suite_bus") {
    return {
      allow: false,
      reason: `Public-only — untrusted sink "${sink}" blocked`,
    };
  }
  return { allow: true, reason: "Public-only — trusted local sink" };
}

export interface PublicationDecision {
  /** Forced publication for this sample (always draft until explicit commit) */
  publication: PublicationState;
  /** Whether this sample is eligible to be committed later */
  canCommit: boolean;
  /** Whether suite_bus / external_ws / export may receive this sample now */
  allowOutboundSink: boolean;
  reason: string;
  isPrivate: boolean;
}

/**
 * Authorship / commit gate (0.4+).
 * Fail closed: private, sealed/public_only, session lock, or low confidence → stay draft.
 * Even eligible samples start as draft until explicit commitDraft().
 */
export function decidePublication(
  sample: Pick<IntentionSample, "intentClass" | "confidence" | "publication">,
  privacy: PrivacySettings,
  sessionLocked: boolean,
  thresholds: Pick<PolicyThresholds, "minCommitConfidence">,
): PublicationDecision {
  const mode = resolvePrivacyMode(privacy);
  const isPrivate = isPrivateClass(sample.intentClass, privacy.privateClasses);
  const lowConf = sample.confidence < thresholds.minCommitConfidence;

  // Already committed — outbound ok only if still airlock-eligible
  if (sample.publication === "committed") {
    if (sessionLocked || (isPrivate && mode !== "unlocked")) {
      return {
        publication: "committed",
        canCommit: false,
        allowOutboundSink: false,
        reason:
          "Previously committed but airlock/session now blocks outbound sinks",
        isPrivate,
      };
    }
    return {
      publication: "committed",
      canCommit: false,
      allowOutboundSink: true,
      reason: "Committed — outbound sinks permitted (sim)",
      isPrivate,
    };
  }

  if (sessionLocked) {
    return {
      publication: "draft",
      canCommit: false,
      allowOutboundSink: false,
      reason: "Session locked — stay draft, no outbound",
      isPrivate,
    };
  }

  if (isPrivate && mode !== "unlocked") {
    return {
      publication: "draft",
      canCommit: false,
      allowOutboundSink: false,
      reason: `Private class while ${mode} — must stay draft (fail-closed)`,
      isPrivate: true,
    };
  }

  if (mode !== "unlocked" && isPrivate) {
    return {
      publication: "draft",
      canCommit: false,
      allowOutboundSink: false,
      reason: "Private class requires unlocked airlock to commit",
      isPrivate: true,
    };
  }

  if (lowConf) {
    return {
      publication: sample.publication === "suggested" ? "suggested" : "draft",
      canCommit: false,
      allowOutboundSink: false,
      reason: `Confidence ${sample.confidence.toFixed(2)} < minCommitConfidence ${thresholds.minCommitConfidence} — stay draft`,
      isPrivate,
    };
  }

  // Public (or unlocked private), high enough confidence — still draft until commit
  return {
    publication: sample.publication === "suggested" ? "suggested" : "draft",
    canCommit: true,
    allowOutboundSink: false,
    reason: "Eligible draft — explicit commit required before outbound sinks",
    isPrivate,
  };
}

/**
 * Capture-time commit check (0.5+). A draft may be committed only if it was
 * eligible when it arrived — the current gate is checked separately by the
 * caller. Missing capture context → refuse (fail closed).
 */
export function decideCaptureCommit(
  sample: Pick<IntentionSample, "capture">,
): { allow: boolean; reason: string } {
  const c = sample.capture;
  if (!c) {
    return {
      allow: false,
      reason: "No capture context — cannot prove draft was eligible at ingest",
    };
  }
  if (c.sessionLocked) {
    return {
      allow: false,
      reason: "Captured while session locked — draft stays sealed permanently",
    };
  }
  if (c.isPrivate && c.privacyMode !== "unlocked") {
    return {
      allow: false,
      reason: `Private class captured while ${c.privacyMode} — unlocking later does not release it`,
    };
  }
  if (!c.passedGate) {
    return {
      allow: false,
      reason: "Draft was blocked on the gated stream at ingest (airlock/policy)",
    };
  }
  return { allow: true, reason: "Eligible at capture time" };
}

/** Combined airlock + commit gate for a specific sink. */
export function canSendToSink(
  sample: IntentionSample,
  sink: PrivacySink,
  privacy: PrivacySettings,
  sessionLocked: boolean,
  thresholds: Pick<PolicyThresholds, "minCommitConfidence">,
): { allow: boolean; reason: string; sinkDecision: SinkDecision } {
  // Local UI may observe drafts (labels still redacted by airlock UI rules).
  if (sink === "local_ui") {
    return {
      allow: true,
      reason: "local_ui may observe drafts",
      sinkDecision: "local_ui",
    };
  }

  const pub = decidePublication(sample, privacy, sessionLocked, thresholds);
  if (sample.publication !== "committed" || !pub.allowOutboundSink) {
    return {
      allow: false,
      reason:
        sample.publication !== "committed"
          ? `Commit gate — ${sink} blocked for publication="${sample.publication}"`
          : pub.reason,
      sinkDecision: "blocked",
    };
  }

  const sinkCheck = sinkAllowed(sink, privacy, sample.publication);
  return {
    allow: sinkCheck.allow,
    reason: sinkCheck.reason,
    sinkDecision: sinkCheck.allow ? (sink as SinkDecision) : "blocked",
  };
}

/** Redact private classes from log messages / structured data for export. */
export function redactLogEntry(
  entry: SessionLogEntry,
  privacy: PrivacySettings,
): SessionLogEntry {
  if (resolvePrivacyMode(privacy) === "unlocked" && !privacy.alwaysRedactExports) {
    return entry;
  }
  let message = entry.message;
  for (const c of privacy.privateClasses) {
    message = message.split(c).join("REDACTED");
  }
  const data = entry.data ? { ...entry.data } : undefined;
  if (data) {
    for (const [k, v] of Object.entries(data)) {
      if (typeof v === "string") {
        let s = v;
        for (const c of privacy.privateClasses) {
          s = s.split(c).join("REDACTED");
        }
        data[k] = s;
      }
    }
  }
  const intentClass =
    entry.intentClass && isPrivateClass(entry.intentClass, privacy.privateClasses)
      ? undefined
      : entry.intentClass;
  if (intentClass !== entry.intentClass) {
    message = message.includes("REDACTED") ? message : `${message} [class REDACTED]`;
  }
  return { ...entry, message, data, intentClass };
}

export function redactSampleForExport(
  sample: IntentionSample,
  privacy: PrivacySettings,
): IntentionSample | null {
  const mode = resolvePrivacyMode(privacy);
  // Private at capture stays private: removing a class from the private set
  // later must not un-redact samples captured while it was private.
  const priv =
    sample.capture?.isPrivate === true ||
    isPrivateClass(sample.intentClass, privacy.privateClasses);
  if (priv && (mode !== "unlocked" || privacy.alwaysRedactExports)) {
    if (privacy.dropPrivateOnExport) return null;
    return {
      ...sample,
      intentClass: "private_thought", // kept for type; meta marks redacted
      vx: 0,
      vy: 0,
      clickProb: 0,
      confidence: 0,
      // keep publication for authorship honesty in exports
      publication: sample.publication,
      meta: {
        ...sample.meta,
        redacted: true,
        originalClass: "REDACTED",
        airlock: true,
      },
    };
  }
  return sample;
}

export function recordBlock(
  audit: PrivacyAudit,
  reason: string,
  cls: IntentClass | null,
  t = Date.now(),
): PrivacyAudit {
  return {
    ...audit,
    blockedPrivateSamples: audit.blockedPrivateSamples + 1,
    almostLeaked: audit.almostLeaked + 1,
    lastBlockReason: reason,
    lastBlockAt: t,
    lastBlockClass: cls,
  };
}

export function recordSinkBlock(audit: PrivacyAudit, reason: string): PrivacyAudit {
  return {
    ...audit,
    blockedSinkAttempts: audit.blockedSinkAttempts + 1,
    lastBlockReason: reason,
    lastBlockAt: Date.now(),
  };
}

export function recordExportRedaction(audit: PrivacyAudit): PrivacyAudit {
  return {
    ...audit,
    redactedExports: audit.redactedExports + 1,
  };
}

export function privacyModeLabel(mode: PrivacyMode): string {
  switch (mode) {
    case "sealed":
      return "PRIVATE SEALED";
    case "public_only":
      return "PUBLIC ONLY";
    case "unlocked":
      return "AIRLOCK OPEN";
  }
}
