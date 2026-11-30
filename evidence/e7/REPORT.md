# C48 Evidence Package Report

## Status
`READY_FOR_OWNER_LIVE_PILOT` (owner-only). The 4 independent-QA blockers for C48/S9 are closed, the independent mutation sweep is `26/26 killed`, PR #95 was squash-merged into `main`, the post-merge `main` CI run is green at attempt 1 on all five operating systems, and this `evidence/e7` package is captured from the merged `main`. No live router DB/API, no live harness config, no provider key, and no real owner state directory was touched.

## Scope — the 4 blockers closed
1. **Provenance fail-closed end-to-end** — official detection must bind to a research-ledger record, the episode to a plan artifact, and a receipt to the exact plan/action that produced it. Chronology (`sourcePublishedAt <= firstPlanCreatedAt`) is mandatory.
2. **Settlement binding** — a removal is settled only when its receipt resolves to the same logical target inside the settlement window and scope. Missing proof is `INCOMPLETE`; contradictory proof is `FAIL`.
3. **Receipt ledger validity/ordering** — a malformed research ledger invalidates the whole file (no partial filtering), receipt ordering is `(appliedAtMs, ledgerIndex)`, a duplicate `receiptId` is invalid, and rollback selection/supersession pivots on the ledger append order.
4. **Isolated-fixture mode containment** — `isolated-fixture` is valid only under `os.tmpdir()`; live mode fails closed on synthetic evidence, while an isolated synthetic fixture still contributes measured latency.

Public field names `detectionLatencyMs` and `removalSettleMs` are unchanged, and the 5 H2 cases keep their exact expected outcomes.

## Architecture delivered
- **Pure verifier**: `packages/cli/src/commands/pilot-report-provenance.ts` — `verifyRemovalProvenance` resolves detection → research ledger → episode → plan → receipt and reports `missingProofs` separately from `conflicts`, so absence maps to `INCOMPLETE` and contradiction maps to `FAIL`.
- **Provenance fields** on detection/action/receipt: `sourceUrl`, `sourceRecordId`, `sourceLineageId` (plus `sourceShutdownDate`, `sourceDomainVerified`, `sourceSyntheticNotice`). `sourceRecordId` carries lineage because `recordId` changes on resubmission; `sourceLineageId` is stable over canonical provider + model + normalized URL. Legacy records use a derive fallback — no migration.
- **Canonical plan hash binds provenance** (SHA-256, 16 hex). The immutable plan artifact is written once at `plans/archive/<planHash>.json`.
- **Receipt ledger** (`packages/core/src/consent/apply-history.ts`): strict receipt validation, tuple ordering `(appliedAtMs, ledgerIndex)`, first exact-ref receipt as rollback pivot, per-receipt `verifiedReceiptsCount`/`rolledBackReceiptsCount`, and `failedReceiptsCount` counted at most once per logical target. Removal dedupe keys on logical target + provider + model + evidence lineage and retains evidence receipts that were rolled back; proposal-only receipts never enter removal lineage.
- **Research ledger** (`packages/core/src/research/ledger.ts`): strict whole-file reader — a malformed ledger invalidates the entire file, no partial filtering. Appending to a malformed ledger fails closed and leaves the original bytes untouched.
- **Mode containment** (`packages/cli/src/commands/tick.ts`, `pilot-report.ts`): `isolated-fixture` is accepted only inside `os.tmpdir()`; live mode fails closed on synthetic evidence. Synthetic isolated fixtures still contribute measured latency.
- **MCP path**: the canonical plan hash is preserved at runtime; a receipt gap in the MCP path surfaces as `S9_RECEIPT_SETTLEMENT_EVIDENCE_MISSING` → `INCOMPLETE`, never as a false `PASS`.

## The 5 H2 cases (exact expectations kept)
| Case | Scenario | Expected outcome |
| --- | --- | --- |
| 1 | Absence-only, tick 3 after 48 h | `PASS` — detection ≤ 60,000 ms, settlement ≈ 172,800,000 ms, 1 removed, 0 false removals, rollback byte-exact verified |
| 2 | Early removal evidence injected in synthetic data | `FAIL` (removal settle `FAIL`) — genuine guard kept |
| 3 | Synthetic official notice | isolated rehearsal `PASS`, live sign-off `FAIL` with `SYNTHETIC_OFFICIAL_NOTICE` |
| 4 | Steady 0 samples | `INCOMPLETE` / vacuous |
| 5 | Forced scan time > 60,000 ms | `FAIL` on criterion 3 (`detectionLatencyMs.passed = false`), removal settle still `PASS` |

## Independent QA mutation sweep
- Disposable scratch clone; `26` mutants (`21` code + `5` contract), `22/26` killed in round 1.
- The `4` survivors were **test-coverage gaps**, not production defects. Each guard was separately probed and still fired.
- All `4` are now closed by regression tests (commit `cd910f6`), and each was re-proven **KILLED** by mutating production code and reverting: M01 plan-vs-source-publication chronology, M02 non-reproducible research-ledger lineage, M03 receipt without research-ledger lineage, M06 schema-valid ledger with non-reproducible lineage.
- Final sweep: **`26/26` killed**. No production code was changed to satisfy a mutant.

## Captured verification records
`capture-evidence.mjs` created these real records on merged `main` `2f554a22f405ddeaaff07e777627ecac19d875dd` after `pnpm install --frozen-lockfile` and `pnpm --filter @routersync/cli... build`, masking output before SHA-256 hashing:

| Record | Command scope | Result | Duration |
| --- | --- | --- | ---: |
| `c48-h1-h4-provenance-settlement` | `c48-h1-h2-latency-settle.test.ts`, `c48-provenance-hardening.test.ts`, `c48-apply-history-integrity.test.ts`, `research-ledger.test.ts` | Exit `0`, `4` files, `78/78` tests | `68.9 s` |
| `c48-mcp-ledger-pilot-report-verify` | `c46-f5-mcp-negative-gates.test.ts`, `mcp.test.ts`, `c46-f6-pilot-report.test.ts`, `verify.test.ts` | Exit `0`, `4` files, `84/84` tests | `21.9 s` |

Each record loaded `12` effective private-name/path patterns (`guard=4`, `effective=12`). Package contains `7` files total (`<= 10`); captured test totals are `8` files / `162` tests, all green.

## GitHub CI and merge history
- **Base `origin/main` before merge**: `c65da03` (`feat(cli): gate absent findings after verification changes (#94)`).
- **PR #95**: https://github.com/CThawngs/Router-Sync/pull/95 (`fix(c48-s9-hardening`).
  - CI round 1 [`46329790579`](https://github.com/CThawngs/Router-Sync/actions/runs/46329790579): **code red** on `verify (windows-latest, node 22)` — the harness' 180 s `spawnSync` cap killed `npm install` of the packed tarballs (`status=null`, empty output). Root cause fixed, not rerun.
  - CI round 2 [`46333096952`](https://github.com/CThawngs/Router-Sync/actions/runs/46333096952): attempt `1`, all jobs green.
  - `origin/main` merged into the branch (commit `b6a2fb6`, no conflict markers, no history rewrite) so the PR was no longer behind `main`.
  - CI round 3 [`46335201731`](https://github.com/CThawngs/Router-Sync/actions/runs/46335201731) on head `b6a2fb6`: attempt `1`, **all jobs green** across all five operating systems (ARM legs included), zero reruns.
- **Squash-merged into `main`** as `2f554a22f405ddeaaff07e777627ecac19d875dd` (feature branch deleted upstream).
- **Post-merge `main` CI**: run [`46336156265`](https://github.com/CThawngs/Router-Sync/actions/runs/46336156265) on `2f554a22f405ddeaaff07e777627ecac19d875dd`: attempt `1`, **`18/18` jobs `SUCCESS`** (zero reruns) — `verify` on ubuntu/macos/windows × node 22/24, `ubuntu-24.04-arm`, `windows-11-arm`, `footprint` × 3, `weak-linux` × 2, `ui`, `security audit`, `slow tests`.

## Local verification gates (pre-push, no bypass)
- `pnpm prepush` — GREEN: `162` test files / `1,325` tests pass + `1` skipped, plus lint, `typecheck:changed`, workflow validation.
- `pnpm test:changed` — `23/23` PASS; focused C48 regression set after the merge — `14` files / `188` tests PASS.
- `pnpm build` — PASS; `pnpm e2e` (local, after the harness fix) — `13/13` PASS.
- `node tools/agent/preflight.mjs` → `FULL` (≈ 2.3 GiB available RAM), so no heavy-test bypass (`RS_FORCE_HEAVY=1` / `CI=true`) was used.

## Limits and residual risk
- No live router DB/API write, no live harness config edit, no `npm publish`, no tag, no force-push, and no PR/merge for this `evidence/e7` branch. The owner-only live pilot (L4) remains outside the merge and is executed by the owner per `docs/runbook/OWNER-CHECKLIST.md`.
- Provider fetch-timeout semantics differ between production (8/12 s) and the fixture rehearsal (65 s); this residual is recorded in `docs/adr/ADR-S9-LATENCY-01.md` and needs owner confirmation before live-pilot sign-off.
- Notion AI OS sync (task `4243c98e-e323-814c-9fae-dd97cebb88f5` and the `System Logs` row) could not be written from this session because the Notion MCP server was not exposed to the agent runtime. Nothing was faked or back-filled locally.
- PR #90 (C51, `fix/c51-p2-lock-nonce-and-catalog`) is a human-authored PR with a different scope; it was left untouched.
- Pre-existing local-only failure `test/agent/security-audit.node.test.mjs` under Git Bash (GNU `tar` preferred over `bsdtar`) is an environment issue, reproducible on `origin/main` without this diff; no code was changed for it.
