/**
 * Store-level fail-closed invariants.
 *
 * The pure gate functions (airlock, publication, sinks) have their own unit
 * tests; this file checks that the store *wires them together* so nothing
 * private, locked or uncommitted ever reaches an outbound sink — under random
 * sequences of ingest / mode changes / unlock / lock / commit / discard.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fc from "fast-check";
import { useGuardStore } from "@/lib/store";
import { resolvePrivacyMode } from "@/lib/privacy/airlock";
import { buildExportBundle, canExport } from "@/lib/export";
import {
  INTENT_CLASSES,
  type IntentClass,
  type IntentionSample,
  type PrivacyMode,
} from "@/lib/types";

const g = () => useGuardStore.getState();

let seq = 0;
function raw(
  intentClass: IntentClass,
  confidence: number,
  extra: Partial<IntentionSample> = {},
): IntentionSample {
  seq += 1;
  return {
    id: `t-${seq}`,
    t: 1_700_000_000_000 + seq * 50,
    vx: 0.2,
    vy: -0.1,
    clickProb: 0.05,
    intentClass,
    confidence,
    publication: "draft",
    ...extra,
  };
}

function lockedNow(): boolean {
  return g().auth.locked || g()._policy.sessionLocked;
}

function modeNow(): PrivacyMode {
  return resolvePrivacyMode(g().privacy);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_700_000_000_000);
  g().resetSession();
});

afterEach(() => {
  g().resetSession();
  vi.useRealTimers();
});

describe("store commit gate — regressions", () => {
  it("private draft captured while SEALED cannot be committed after unlocking", () => {
    const s = raw("private_thought", 0.95);
    g().ingestSample(s);
    expect(g().lastGatedSample).toBeNull();

    g().setPrivacyMode("unlocked");
    expect(modeNow()).toBe("unlocked");

    expect(g().commitDraft(s.id)).toBe(false);
    expect(g().committedSamples).toHaveLength(0);
    expect(g().lastForwardedSample).toBeNull();
    expect(g().lastPublicationReason).toMatch(/captured while sealed/i);
  });

  it("draft captured while session LOCKED cannot be committed after unlock", () => {
    g().lockSession();
    const s = raw("pointer", 0.95);
    g().ingestSample(s);

    expect(g().unlockWithPassphrase("focus", true)).toBe(true);
    expect(lockedNow()).toBe(false);

    expect(g().commitDraft(s.id)).toBe(false);
    expect(g().committedSamples).toHaveLength(0);
  });

  it("private class captured while unlocked is refused once re-sealed", () => {
    g().setPrivacyMode("unlocked");
    const s = raw("inner_speech", 0.95);
    g().ingestSample(s);
    g().sealPrivacy();
    expect(g().commitDraft(s.id)).toBe(false);
  });

  it("private class captured and committed while unlocked is allowed", () => {
    g().setPrivacyMode("unlocked");
    const s = raw("inner_speech", 0.95);
    g().ingestSample(s);
    expect(g().commitDraft(s.id)).toBe(true);
    expect(g().committedSamples.map((x) => x.id)).toEqual([s.id]);
  });

  it("commit while SEALED stays local — never forwarded to the suite bus", () => {
    const s = raw("pointer", 0.95);
    g().ingestSample(s);
    expect(g().commitDraft(s.id)).toBe(true);
    expect(g().lastForwardedSample).toBeNull();
    expect(g().privacyAudit.blockedSinkAttempts).toBe(1);
  });

  it("commit while PUBLIC-ONLY is not forwarded to the suite bus", () => {
    g().setPrivacyMode("public_only");
    const s = raw("click", 0.95);
    g().ingestSample(s);
    expect(g().commitDraft(s.id)).toBe(true);
    expect(g().lastForwardedSample).toBeNull();
  });

  it("commit while UNLOCKED forwards the committed sample", () => {
    g().setPrivacyMode("unlocked");
    const s = raw("pointer", 0.95);
    g().ingestSample(s);
    expect(g().commitDraft(s.id)).toBe(true);
    expect(g().lastForwardedSample?.id).toBe(s.id);
    expect(g().lastForwardedSample?.publication).toBe("committed");
  });

  it("ignores spoofed inbound publication and capture context", () => {
    const s = raw("private_thought", 0.95, {
      publication: "committed",
      commitSource: "explicit_confirm",
      capture: {
        privacyMode: "unlocked",
        sessionLocked: false,
        isPrivate: false,
        passedGate: true,
      },
    });
    g().ingestSample(s);
    const stored = g()._samples.find((x) => x.id === s.id);
    expect(stored?.publication).toBe("draft");
    expect(stored?.capture).toMatchObject({
      privacyMode: "sealed",
      isPrivate: true,
      passedGate: false,
    });
    g().setPrivacyMode("unlocked");
    expect(g().commitDraft(s.id)).toBe(false);
  });

  it("export keeps redacting a sample that was private at capture after its class is made public", () => {
    g().setPrivacyMode("unlocked");
    const s = raw("inner_speech", 0.95);
    g().ingestSample(s);
    expect(g().commitDraft(s.id)).toBe(true);
    g().togglePrivacyClass("inner_speech"); // no longer private

    const bundle = buildExportBundle([], [], [], g().privacy, g().committedSamples);
    const out = bundle.samples?.find((x) => x.id === s.id);
    expect(out?.meta?.redacted).toBe(true);
    expect(out?.confidence).toBe(0);
  });

  it("redacted exports drop the intentClass field on private log entries", () => {
    g().setPrivacyMode("public_only");
    const s = raw("private_thought", 0.95);
    g().ingestSample(s); // first private block is logged with intentClass
    g().commitDraft(s.id); // refusal is logged with intentClass
    const logged = g().log.filter((e) => e.intentClass === "private_thought");
    expect(logged.length).toBeGreaterThan(0);

    const bundle = buildExportBundle([], [], g().log, g().privacy, []);
    expect(bundle.log.some((e) => e.intentClass === "private_thought")).toBe(false);
    expect(JSON.stringify(bundle.log)).not.toContain("private_thought");
  });

  it("low-confidence drafts never commit", () => {
    g().setPrivacyMode("unlocked");
    const s = raw("pointer", 0.1);
    g().ingestSample(s);
    expect(g().commitDraft(s.id)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Property-based invariants
// ---------------------------------------------------------------------------

type Action =
  | {
      kind: "ingest";
      intentClass: IntentClass;
      confidence: number;
      spoof: boolean;
    }
  | { kind: "mode"; mode: PrivacyMode }
  | { kind: "unlock"; correct: boolean; confirm: boolean }
  | { kind: "seal" }
  | { kind: "lock" }
  | { kind: "toggleClass"; intentClass: IntentClass }
  | { kind: "commit"; pick: number | null }
  | { kind: "discard"; pick: number | null }
  | { kind: "tick"; ms: number };

const classArb = fc.constantFrom(...INTENT_CLASSES);
// null → latest sample (the UI's Commit button); otherwise an older draft
const pickArb = fc.option(fc.nat(1000), { nil: null, freq: 2 });

const actionArb: fc.Arbitrary<Action> = fc.oneof(
  {
    weight: 6,
    arbitrary: fc.record({
      kind: fc.constant("ingest" as const),
      intentClass: classArb,
      // Bias toward commit-eligible confidence so commits actually happen
      confidence: fc.oneof(
        { weight: 3, arbitrary: fc.double({ min: 0.6, max: 1, noNaN: true }) },
        { weight: 1, arbitrary: fc.double({ min: 0, max: 1, noNaN: true }) },
      ),
      spoof: fc.boolean(),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("mode" as const),
      mode: fc.constantFrom<PrivacyMode>("sealed", "public_only", "unlocked"),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("unlock" as const),
      // Mostly the valid ceremony, so locked sessions do get reopened
      correct: fc.integer({ min: 0, max: 9 }).map((n) => n < 8),
      confirm: fc.integer({ min: 0, max: 9 }).map((n) => n < 8),
    }),
  },
  { weight: 1, arbitrary: fc.constant({ kind: "seal" as const }) },
  { weight: 1, arbitrary: fc.constant({ kind: "lock" as const }) },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("toggleClass" as const),
      intentClass: classArb,
    }),
  },
  {
    weight: 6,
    arbitrary: fc.record({ kind: fc.constant("commit" as const), pick: pickArb }),
  },
  {
    weight: 1,
    arbitrary: fc.record({ kind: fc.constant("discard" as const), pick: pickArb }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("tick" as const),
      ms: fc.integer({ min: 0, max: 90_000 }),
    }),
  },
);

/** What the test itself observed about each sample when it was ingested. */
interface Ledger {
  mode: PrivacyMode;
  isPrivate: boolean;
  locked: boolean;
  confidence: number;
}

interface RunStats {
  commits: number;
  forwards: number;
  privateCommits: number;
}

function run(actions: Action[], stats?: RunStats): void {
  g().resetSession();
  const ledger = new Map<string, Ledger>();
  const ids: string[] = [];

  const pickId = (pick: number | null): string | undefined =>
    pick == null || ids.length === 0 ? undefined : ids[pick % ids.length];

  for (const a of actions) {
    switch (a.kind) {
      case "ingest": {
        const s = raw(
          a.intentClass,
          a.confidence,
          a.spoof
            ? {
                publication: "committed",
                commitSource: "explicit_confirm",
                committedAt: 1,
                capture: {
                  privacyMode: "unlocked",
                  sessionLocked: false,
                  isPrivate: false,
                  passedGate: true,
                },
              }
            : {},
        );
        const before: Ledger = {
          mode: modeNow(),
          isPrivate: g().privacy.privateClasses.includes(a.intentClass),
          locked: lockedNow(),
          confidence: a.confidence,
        };
        ledger.set(s.id, before);
        ids.push(s.id);
        g().ingestSample(s);

        // INV: ingest never yields anything but a draft
        expect(g().lastSample?.publication).toBe("draft");
        // INV: gated stream never carries private-while-not-unlocked or locked samples
        const gated = g().lastGatedSample;
        if (gated) {
          expect(before.locked).toBe(false);
          expect(before.isPrivate && before.mode !== "unlocked").toBe(false);
          expect(gated.publication).toBe("draft");
        }
        break;
      }
      case "mode":
        g().setPrivacyMode(a.mode);
        break;
      case "unlock":
        g().unlockWithPassphrase(a.correct ? "focus" : "nope", a.confirm);
        break;
      case "seal":
        g().sealPrivacy();
        break;
      case "lock":
        g().lockSession();
        break;
      case "toggleClass":
        g().togglePrivacyClass(a.intentClass);
        break;
      case "tick":
        vi.advanceTimersByTime(a.ms); // may fire auto re-seal
        break;
      case "discard":
        g().discardDraft(pickId(a.pick));
        break;
      case "commit": {
        const modeAtCommit = modeNow();
        const lockedAtCommit = lockedNow();
        const privateClassesAtCommit = [...g().privacy.privateClasses];
        const prevCommitted = g().committedSamples.length;
        const prevForwarded = g().lastForwardedSample;

        const ok = g().commitDraft(pickId(a.pick));

        const committed = g().committedSamples;
        if (!ok) {
          expect(committed.length).toBe(prevCommitted);
          expect(g().lastForwardedSample).toBe(prevForwarded);
          break;
        }
        const c = committed[committed.length - 1];
        const at = ledger.get(c.id);
        if (stats) {
          stats.commits += 1;
          if (at?.isPrivate) stats.privateCommits += 1;
          if (g().lastForwardedSample !== prevForwarded) stats.forwards += 1;
        }
        expect(at).toBeDefined();
        // INV: commit-time gate
        expect(lockedAtCommit).toBe(false);
        expect(
          privateClassesAtCommit.includes(c.intentClass) &&
            modeAtCommit !== "unlocked",
        ).toBe(false);
        // INV: capture-time gate (the 0.5 fix)
        expect(at!.locked).toBe(false);
        expect(at!.isPrivate && at!.mode !== "unlocked").toBe(false);
        expect(at!.confidence).toBeGreaterThanOrEqual(
          g().thresholds.minCommitConfidence,
        );
        // INV: suite bus only receives commits made while unlocked
        if (g().lastForwardedSample !== prevForwarded) {
          expect(modeAtCommit).toBe("unlocked");
          expect(g().lastForwardedSample?.id).toBe(c.id);
          expect(g().lastForwardedSample?.publication).toBe("committed");
        }
        break;
      }
    }

    // Global invariants after every step
    for (const c of g().committedSamples) {
      expect(c.publication).toBe("committed");
      expect(c.capture).toBeDefined();
      expect(ledger.has(c.id)).toBe(true);
    }

    const privacy = g().privacy;
    const mode = modeNow();
    if (mode === "sealed") {
      expect(canExport(privacy, "committed").allow).toBe(false);
    }
    expect(canExport(privacy, "draft").allow).toBe(false);

    const bundle = buildExportBundle(
      g().stateHistory,
      g().recentActions,
      g().log,
      privacy,
      [...g().committedSamples, ...g()._samples], // drafts must be filtered out
    );
    const redact = privacy.alwaysRedactExports || mode !== "unlocked";
    if (redact) {
      for (const e of bundle.log) {
        expect(
          e.intentClass != null && privacy.privateClasses.includes(e.intentClass),
        ).toBe(false);
      }
    }
    for (const s of bundle.samples ?? []) {
      expect(s.publication).toBe("committed");
      const at = ledger.get(s.id)!;
      if (redact && (at.isPrivate || privacy.privateClasses.includes(s.intentClass))) {
        if (s.meta?.redacted) {
          expect(s.confidence).toBe(0);
          expect(s.vx).toBe(0);
        } else {
          // only reachable via dropPrivateOnExport=false paths for public data
          expect(at.isPrivate).toBe(false);
          expect(privacy.privateClasses.includes(s.intentClass)).toBe(false);
        }
      }
    }
  }
}

describe("store fail-closed invariants (property-based)", () => {
  it("holds across random ingest / mode / unlock / lock / commit sequences", () => {
    const stats: RunStats = { commits: 0, forwards: 0, privateCommits: 0 };
    fc.assert(
      fc.property(fc.array(actionArb, { minLength: 1, maxLength: 80 }), (actions) => {
        run(actions, stats);
      }),
      { numRuns: 400 },
    );
    // Guard against a vacuous pass: the success paths must be exercised
    console.info(`[store invariants] ${JSON.stringify(stats)}`);
    // Floors sit well under observed minimums (~110 commits / ~24 forwards)
    expect(stats.commits).toBeGreaterThan(40);
    expect(stats.forwards).toBeGreaterThan(8);
  }, 30_000);
});
