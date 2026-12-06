# Changelog

## 0.5.0 — 2026-12-05

### Fail-closed hardening + store invariants + CI

- **Capture-time commit gate** — every sample is stamped with `capture` (airlock mode, session lock, private, passed gate) at ingest. A draft that arrived sealed, locked, private-while-not-unlocked, or blocked on the gated stream can **never** be committed, even after a later unlock. Inbound `publication` / `capture` fields are ignored.
- **Fix: suite bus leak** — `commitDraft` forwarded to the Neurabridge stub even while SEALED / Public-only. Forwarding now requires `sinkAllowed("suite_bus")`; blocked forwards count as sink blocks in the privacy audit.
- **Fix: export redaction leak** — a sample private at capture stays redacted after its class is removed from the private set.
- **Fix: log export leak** — redacted exports drop the `intentClass` field on private log entries (previously only message text was scrubbed).
- **Store invariant tests** (`src/lib/store.test.ts`) — regression cases plus a fast-check property test driving random ingest / mode / unlock / lock / toggle / commit / discard / timer sequences, asserting fail-closed invariants after every step and that the commit + forward paths are actually exercised.
- **CI** — GitHub Actions runs lint, typecheck, tests, and build on push to `main` and on PRs.

## 0.4.0 — 2026-08-09

### Commit gate + authorship log

- Every intention sample is tagged `publication: draft | suggested | committed` (default **draft**)
- Private / sealed / low-confidence samples **cannot** commit — fail closed
- Only **committed** samples may leave `suite_bus` / `external_ws` / `export`
- Store actions: `commitDraft` / `discardDraft` (explicit confirm only — no auto-commit)
- Session log entries carry `publication` + `sinkDecision`; `/history` filter All|Draft|Committed|Blocked
- Neurabridge stub: `forwardCommittedSample()` drops non-committed
- UI: DRAFT/COMMITTED/BLOCKED badge + Commit / Discard on stream controls

## 0.3.0 — 2026-08-09

### Privacy Airlock (MindGuard privacy pack)

- **Modes:** `sealed` (default) · `public_only` · `unlocked`
- **Fail-closed gated stream** — private intention classes never leave on `lastGatedSample` while sealed/public-only
- **Outbound sink rules** — SEALED blocks export / suite bus / external WS; Public-only allows redacted local export
- **Export redaction** — private class names/samples scrubbed (or dropped) by default
- **Unlock ceremony** — passphrase + optional second confirm + timed auto re-seal
- **Privacy audit** — blocked private counts, almost-leaked, export redactions, sink blocks
- **UI** — persistent PRIVATE SEALED badge, Privacy airlock panel on dashboard
- Disclaimer/banner: airlock = computer-side intention-class containment, not implant encryption
- Unit tests for airlock decisions, sinks, redaction (33 total)

## 0.2.0 — 2026-08-09

### Online baseline drift adaptation (MindGuard session intelligence)

- **Online drift** — when smoothed anomaly stays low for N ticks, slowly EMA-update the auth/anomaly baseline toward current stream features
- **Anomaly hysteresis** — EMA on anomaly score reduces flapping from brief spikes
- **Freeze on shock** — drift disabled during high anomaly / anomaly injection so sudden shifts still trip policies
- **Drift panel** on Live Dashboard — status, stable-tick gate, drift meter, α slider, hard-reset baseline
- **Inspectable formulas** — `formulas.ts` documents drift + smoothed anomaly
- Unit tests for adapt / freeze / disable paths (22 total)

## 0.1.0 — 2026-08-09

Initial MindGuard / NeuraGuard MVP + Beach listing polish:

### Product
- Live synthetic intention stream with fatigue, distraction, private, anomaly injections
- CSV replay and mock WebSocket ingest
- Real-time cognitive-state estimation (load, focus, fatigue, agency, anomaly, biometric match)
- Configurable policy engine and privacy gate
- Dashboard, policy editor, session history, how-it-works, disclaimer, demo tour
- JSON/CSV export
- Neurabridge adapter stub
- Unit tests for estimator, policy, and feature modules

### Beach / suite packaging
- `LISTING.md` with absolute demo, a11y, and screenshot URLs (Shell/Binder parity)
- `neurabeach-manifest.json` with `screenshots[]`, `a11y_url`, `featured`, `col-neura-suite`
- Catalog SVGs: `public/screenshots/01–05` + polished `og.svg`
- `/a11y` accessibility scorecard
- `docs/WHAT-IS-NEURAGUARD.md` suite one-pager
