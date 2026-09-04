import { describe, it, expect } from "vitest";
import {
  canSendToSink,
  decidePublication,
  redactSampleForExport,
  sinkAllowed,
} from "./airlock";
import {
  DEFAULT_PRIVACY,
  DEFAULT_THRESHOLDS,
  type IntentionSample,
  type PrivacySettings,
} from "@/lib/types";
import { withDraftPublication } from "@/lib/utils";
import { forwardCommittedSample } from "@/lib/adapter/neurabridge-stub";
import { buildExportBundle, canExport } from "@/lib/export";

function sample(
  partial: Partial<IntentionSample> &
    Pick<IntentionSample, "intentClass" | "confidence">,
): IntentionSample {
  return withDraftPublication({
    t: Date.now(),
    vx: 0.2,
    vy: -0.1,
    clickProb: partial.intentClass === "click" ? 0.9 : 0.05,
    ...partial,
  });
}

function privacy(partial: Partial<PrivacySettings> = {}): PrivacySettings {
  return { ...DEFAULT_PRIVACY, ...partial };
}

describe("commit / publication gate", () => {
  it("private_thought while sealed never becomes commit-eligible", () => {
    const s = sample({ intentClass: "private_thought", confidence: 0.95 });
    const d = decidePublication(
      s,
      privacy({ mode: "sealed", unlocked: false }),
      false,
      DEFAULT_THRESHOLDS,
    );
    expect(d.publication).toBe("draft");
    expect(d.canCommit).toBe(false);
    expect(d.allowOutboundSink).toBe(false);

    // Even if caller stamps committed, outbound sinks stay blocked while sealed+private
    const forced = { ...s, publication: "committed" as const };
    const send = canSendToSink(
      forced,
      "export",
      privacy({ mode: "sealed" }),
      false,
      DEFAULT_THRESHOLDS,
    );
    // sealed blocks export regardless; also decidePublication blocks outbound
    expect(send.allow).toBe(false);
  });

  it("public click with explicit commit becomes committed and is exportable", () => {
    const draft = sample({ intentClass: "click", confidence: 0.9 });
    const before = decidePublication(
      draft,
      privacy({ mode: "public_only", unlocked: false }),
      false,
      DEFAULT_THRESHOLDS,
    );
    expect(before.canCommit).toBe(true);
    expect(before.allowOutboundSink).toBe(false);

    const committed: IntentionSample = {
      ...draft,
      publication: "committed",
      committedAt: Date.now(),
      commitSource: "explicit_confirm",
    };
    const after = decidePublication(
      committed,
      privacy({ mode: "public_only" }),
      false,
      DEFAULT_THRESHOLDS,
    );
    expect(after.allowOutboundSink).toBe(true);

    const exp = canExport(privacy({ mode: "public_only" }), "committed");
    expect(exp.allow).toBe(true);

    const bundle = buildExportBundle(
      [],
      [],
      [],
      privacy({ mode: "public_only", alwaysRedactExports: false }),
      [committed, draft],
    );
    expect(bundle.samples).toHaveLength(1);
    expect(bundle.samples![0].publication).toBe("committed");
    expect(bundle.samples![0].intentClass).toBe("click");
  });

  it("suite_bus and export of draft are blocked", () => {
    const draft = sample({ intentClass: "pointer", confidence: 0.9 });
    expect(
      sinkAllowed("export", privacy({ mode: "unlocked", unlocked: true, gateActive: false }), "draft")
        .allow,
    ).toBe(false);
    expect(
      sinkAllowed(
        "suite_bus",
        privacy({ mode: "unlocked", unlocked: true, gateActive: false }),
        "draft",
      ).allow,
    ).toBe(false);

    const send = canSendToSink(
      draft,
      "suite_bus",
      privacy({ mode: "unlocked", unlocked: true, gateActive: false }),
      false,
      DEFAULT_THRESHOLDS,
    );
    expect(send.allow).toBe(false);
    expect(send.sinkDecision).toBe("blocked");
    expect(forwardCommittedSample(draft)).toBeNull();
  });

  it("redact still works on committed private after re-seal", () => {
    const committed = sample({
      intentClass: "inner_speech",
      confidence: 0.9,
      publication: "committed",
      committedAt: Date.now(),
      commitSource: "explicit_confirm",
    });
    const sealed = privacy({
      mode: "sealed",
      unlocked: false,
      alwaysRedactExports: true,
    });
    const redacted = redactSampleForExport(committed, sealed);
    expect(redacted).not.toBeNull();
    expect(redacted!.meta?.redacted).toBe(true);
    expect(redacted!.vx).toBe(0);
    // publication tag preserved for authorship honesty
    expect(redacted!.publication).toBe("committed");
  });

  it("low confidence stays non-committable", () => {
    const s = sample({ intentClass: "click", confidence: 0.2 });
    const d = decidePublication(
      s,
      privacy({ mode: "unlocked", unlocked: true, gateActive: false }),
      false,
      DEFAULT_THRESHOLDS,
    );
    expect(d.canCommit).toBe(false);
    expect(d.publication).toBe("draft");
  });
});
