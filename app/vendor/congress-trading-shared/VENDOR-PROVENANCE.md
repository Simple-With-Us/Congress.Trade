# congress-trading-shared provenance

- Upstream: `https://github.com/Simple-With-Us/congress-trading-shared`
- Immutable release: `v2.10.0`
- Commit: `a8b4d517b44cad259657ec24379cfca5d01bc4ce`
- Imported: `2026-12-11`
- Imported paths: `src/`, `package.json`, `package-lock.json`, `CHANGELOG.md`, `README.md`, and `LICENSE`
- Vendor bump (2026-12-11, CTS-336, ECHO under the owner's pin-alignment delegation): `v2.9.0` -> `v2.10.0` @ `a8b4d517b44cad259657ec24379cfca5d01bc4ce` (the v2.10.0 tag object; Usage-Monitor main and Socratic-Trade #5587 pin the same). Upstream delta: `src/infisicalSettings.ts` adds service-token auth with an exactly-one-credential-form construction guard, plus its tests; `package.json` / `package-lock.json` (version 2.10.0), `CHANGELOG.md` and `README.md` refreshed. `AGENTS.md` carries upstream v2.10.0 wording plus the local Always Tagged commit-prefix clarification below. `APPROVED-DRIFT.patch` is unchanged: `schemas.ts` and `schemas.test.ts` blobs are tag-identical across v2.9.0/v2.10.0 and the patch was verified to apply clean against the v2.10.0 tree.
- Docs refresh (2026-10-23): `AGENTS.md` copied from upstream `main` at `9c254844b8e6e8ab8a439e75542a8fbf7bb70340` (#402, the one-rule sentence-gap text).  Upstream `main` differs from `v2.9.0` only in `AGENTS.md`, so `src/` and the imported paths above still match the `v2.9.0` release and the pin check is unchanged.
- Docs refresh (2026-10-27): `AGENTS.md` coordination stanza edited in place, without regenerating the vendor tree, so the vendored copy carries the canonical fleet shape (`~/apps/FLEET-PROTOCOL.md`, `simple-chat`, `simple-board`, `#Work-In-Progress` work topics named `<ID> <subject>`).  Upstream `main` carries the same canonical shape in its own `AGENTS.md` at a later commit; this is a local wording change to the vendored copy only, and `src/` and the imported paths are untouched, so the pin check is unchanged.
- Docs-only hand-sync (2026-11-13, AFC-786): `AGENTS.md` coordination, peer-request, fleet-header, sentence-gap and verified-seat text follows the reviewed [CTS PR #422](https://github.com/Simple-With-Us/congress-trading-shared/pull/422) source at `642451281a4922d708f1a9ac048eb94c6377911d`, including the [November 11 peer-request ruling](https://simplewithus.zulipchat.com/#narrow/near/639610865) and the current owner-directed header and three-pane sentence-gap rules.  That reviewed head subsequently merged to upstream main as `d8345a5602eec5532ab7f2d93098212398dcbb24`; this row records the original hand-sync provenance.  The immutable `v2.9.0` source release, commit, imported paths, approved source drift and Deno import-map resolution below remain unchanged.
- Docs refresh (2026-11-13, AFC-786): `AGENTS.md` refreshed from actual merged upstream main `d3798608734a8c9028b4fcd1d377fbf440fd9adb` ([CTS PR #423](https://github.com/Simple-With-Us/congress-trading-shared/pull/423)).  The only local difference from that upstream file is the Always Tagged commit-prefix clarification below.  The immutable `v2.9.0` release, imported source/package paths, approved drift and Deno import-map resolution remain unchanged.
- Docs refresh (2026-11-21, AFC-786): `AGENTS.md` header guidance follows actual merged upstream main `d0208aa5a0f0bc09ffea72d2e478f6686b4381da` ([CTS PR #424](https://github.com/Simple-With-Us/congress-trading-shared/pull/424)), whose `AGENTS.md` blob is `b9b6c5b71868ef1edc3e0c07043cd0704881efc1`.  The only local difference remains the Always Tagged commit-prefix clarification below.  This documentation refresh leaves the immutable `v2.9.0` release, its source and package imports, the approved source drift and Deno import-map resolution unchanged.
- Local source modifications: exactly `APPROVED-DRIFT.patch`, retained from the previous vendor tree, plus the `AGENTS.md` docs refresh recorded above.  The drift patch was regenerated against v2.9.0 with identical +/- content (only hunk offsets and blob ids moved).  The reviewed patch extends `TxSourceSchema` with the ingestion sources `competitor_backfill`, `local_mac`, and `server_cpu`, preserves disclosure/enrichment fields on transaction reads, and includes their schema regression tests. The vendor pin check compares the actual source delta against that patch; the source is not byte-identical to upstream. Earlier drift (sub-$1,001 STOCK_ACT_BRACKETS tier, TxType B/S/E coercion, IsoDateTimeSchema, TradeEventRowSchema, AnalystRowSchema.asOfTimestamp) was upstreamed.  New in this bump (v2.7.1 → v2.8.1): the usage telemetry v2 `ai` block (`src/aiUsage.ts`, UM-1592; 2.8.0) and the `buildAiUsage` explicit-`undefined` tokens fix (2.8.1); the `zod` peer/dev range moves to `^4.6.2` (2.8.0).  New in this bump (v2.8.1 → v2.9.0): optional `schemaVersion` on `SharePayloadSchema` plus its helpers (ST-3853).  The `infisicalSettings` module stays vendored for source parity only — the Deno runtime uses `app/src/secrets/infisical.ts`.

Local documentation clarification (2026-11-13, AFC-786): the root and vendored Always Tagged bullets distinguish the seat/session/repository commit prefix from optional recipient routing and platform mentions.  This clarification adds no identity assignment or runtime behavior and leaves the source release, imported paths and approved drift unchanged.

Congress.Trade's Deno import map resolves the package to `src/index.ts`.
Upstream dropped the built `dist/` and root compatibility files before v2.8.1;
this bump removes them from the vendor tree accordingly.

## Pin plan (issue #1462)

`shared-package-pin-check.yml` verifies the vendored `src/` matches the
**claimed** tag in `package.json` (`v2.9.0` today).  It does not flag "behind
latest" — a vendor bump is a deliberate act, not an automatic chase.

Current truth vs the 2026-08-06 drift report (vendored v2.0.0 vs shared v2.5.1):

| Shared change | CT status |
|---|---|
| Filing-lag `60d+` boundary (#238) | Adopted.  `analytics/compute.ts` re-exports `LAG_BUCKETS` and day 60 lands in `60d+`. |
| Strict `CongressTradeEvent` / `createCongressEvent` (2.4.0) | Adopted on the money path (`delivery/sse.ts`, `delivery/webhook.ts`). |
| Dual-anchor member performance (#258) | Product impl stays local (`aggregateMemberDualPerformance`).  Shared schema is the wire shape; CT scoring (winsorize, size-weight, Top Performers formula) is app-specific. |
| Usage telemetry v2 + Retry-After + producer/provider enums | Adopted (`shared/thirdPartyTelemetry.ts`). |
| `normalizeCompanyName` (#222) | **Keep local** `app/src/shared/companyName.ts`.  Shared is a subset; CT also strips exchange parens, "Common Stock", and uses a stricter state-suffix list.  Switching would regress display names. |
| ISO-8601 UTC helpers (#247), Apache 2.0 (#254) | In the vendored tree. |
| Shared CI / Dependabot / effort-log churn | Not CT-relevant. |

Next bump: when shared tags past v2.9.0, copy `src/` + `package.json` +
`CHANGELOG.md` + `LICENSE`, refresh this file, and keep the pin-check as
"matches claimed tag".  Do not promote pin-check to "must equal latest".
