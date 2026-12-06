# NeuraGuard TODO

## Done (0.3.0 Privacy Airlock)

- [x] Privacy modes: sealed · public_only · unlocked
- [x] Fail-closed gated stream for private classes
- [x] Outbound sink rules (export / suite bus / WS)
- [x] Export redaction + SEALED blocks export
- [x] Unlock ceremony (passphrase + second confirm + auto re-seal)
- [x] Privacy audit counters + almost-leaked
- [x] PRIVATE SEALED badge + airlock panel
- [x] Honest disclaimer language (not implant encryption)
- [x] Unit tests (airlock + policy + estimator)

## Ship 0.3.0

- [x] Commit + push
- [x] Redeploy Vercel
- [x] Re-seed Beach version/description

## Done (fail-closed hardening)

- [x] Capture-time commit gate (no retroactive release on unlock)
- [x] Suite-bus forward respects sealed / public-only
- [x] Export redaction keyed on capture-time privacy; log `intentClass` redacted
- [x] Store invariant tests (fast-check) + GitHub Actions CI

## Ship 0.5.0

- [x] Commit + push
- [x] Redeploy Vercel (auto from main)
- [x] Re-seed Beach version/description (covers skipped 0.4.0 re-seed)

## Next (privacy roadmap)

- [ ] Encrypted local private vault (Web Crypto)
- [ ] Neurabridge soft-link that never forwards private unless unlocked
- [ ] Timed release window UI polish / dual-channel unlock
