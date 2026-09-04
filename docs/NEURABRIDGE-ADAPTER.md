# Neurabridge-compatible intention adapter

NeuraGuard includes a **stub** only (`src/lib/adapter/neurabridge-stub.ts`). Soft integration preferred.

## Suite intent events → IntentionSample

| Suite event | Mapping |
|-------------|---------|
| `velocity_2d` | `vx/vy` → pointer sample |
| `class_label` | label → `intentClass` + confidence |
| `switch_binary` | active → select / clickProb |
| `synthetic` | system marker |

Inbound samples are tagged `publication: "draft"` via `withDraftPublication()`.

## Commit gate (outbound, fail closed)

Only **`publication === "committed"`** may leave Guard toward suite_bus / external WS.

Use `forwardCommittedSample(sample)` — returns `null` for draft/suggested.

Committed payload includes: `publication`, `committedAt`, `commitSource` (`explicit_confirm` | `unlock_ceremony` | `none`).

Private / sealed / low-confidence samples stay draft and never forward until an explicit Commit (and airlock allow).

## Contract stability

Prefer shared suite vocabulary names. Do not invent implant-specific fields. Computer-side simulation only.
