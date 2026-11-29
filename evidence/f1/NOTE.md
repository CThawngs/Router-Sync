# C51/C52 — R2/R4 Operational Handoff

## Outcome

C52-R2 and C52-R4 are complete for the requested Tier-0 scope.

- R2: PASS. Approximately equal-length pre/post windows (~31 min each: 31m12.3s vs 30m39.6s, three ticks per side); collision-free `fullStep` `UNVERIFIABLE -> ABSENT` regressions = 0.
- R4: PASS. Nine aggregate-only files; capture, package, record, and private-name gates pass.
- Tier-1 promotion: NOT YET APPROVED. Clean-day counter is `0/3`; the first full clean day starts on 2026-11-29 in UTC+7.

## Release and cutover

- `main` build after PR #91: `e2429591123b1bd41697fffaba23bda856893b3b`.
- `main` CI run `46158831295`: `success`, 18/18 jobs, completed 2026-11-28T15:23:23Z.
- Observe-loop cutover: `dist` compiled to `e242959` at 2026-11-28T15:28:25Z; loop driver cut over to `runTickIfDue` at 2026-11-28T15:45:47Z.
- Post-cutover invariants: `mode = observe`, `tokens = 0`, `paidRequests = 0`, `llmCalls = 0`, `applies = 0`.

## R2 measurement

| Metric | Pre | Post | Delta |
| :--- | ---: | ---: | ---: |
| Window (UTC) | 14:57:52.569Z–15:29:04.904Z | 15:45:47.668Z–16:16:27.282Z | ~31 min each (31m12.3s vs 30m39.6s) |
| Ticks | 3 | 3 | 0 |
| Provider-scoped catalogue models (`fullStep`) | 2297 | 2312 | +15 |
| Distinct bare model IDs (across providers) | 1532 | 1547 | +15 |
| Anomalies | 47 | 57 | +10 |
| Critical / High / Warn / Info | 0 / 39 / 7 / 1 | 0 / 35 / 21 / 1 | 0 / -4 / +14 / 0 |

Transition matrix (collision-free `fullStep`, comparing pre tick 3 at 15:28:54.053Z — the first scan after `e242959` `dist` build completion at 15:28:25Z under the legacy loop following `0239c42` on pre ticks 1–2, prior to the 15:45:47Z `runTickIfDue` driver cutover — to the post-cutover 3-tick window): `PRESENT -> PRESENT` 1274; `UNVERIFIABLE -> UNVERIFIABLE` 906; `ABSENT -> ABSENT` 117; all four regression/cross transitions = 0; pre-only models = 0; post-only models = 15 (between `0239c42` pre tick 2 and `e242959` pre tick 3, four formerly `unknown-prefix` providers succeeded with live scans, resolving 620 `unverifiable` entries into 553 live `present` and 67 live `absent`, while all 906 remaining `unverifiable` entries stayed `unverifiable`).

The post-cutover `MODEL_FLAPPING` count is 15 versus 1 pre-cutover. When normalized without the `model:` subject prefix, all 15 flap subjects match 1-for-1 (`15/15`) with the 15 post-only `fullStep` models: each shows `absent -> absent -> present`, recovered at post tick 3, `inCombos = 0`, `transitions = 1`, maximum absent count = 2, within one provider group that expanded by +15 models, while all 2,297 matched pre/post `fullStep` models had 0 transitions in the post window. Classification: transient provider-availability / catalogue-expansion churn, not a catalogue-loss regression.

## Durable operation

The original user-space loop could stop with its owning session. The operating-system scheduled task `RouterSync C51 Observe` now supplies the 15-minute cadence, starts at logon, and uses `IgnoreNew` to prevent overlap. Successful post-registration ticks were observed at 2026-11-28T16:50:26Z, 17:05:37Z, and 17:20:52Z, followed by automatic wake-from-sleep ticks at 22:04:19Z and 22:20:03Z.

The clean-day counter was reset to `0/3` at cutover.

## Evidence controls

- Branch: `evidence/f1`.
- Delivery: `[skip ci]`, no pull request.
- Package size: 9 files, limit 10.
- Capture records: 3; every record has exit 0, matching hashes and byte counts, and zero masking hits for home paths, usernames, private names, or emails.
- `verify-records.mjs`: PASS, 3 valid records.
- `verify-package.mjs`: PASS, standard `OK` output, no fake records, no personal identifiers.
- `scan-private-names.mjs`: 0 matches for `REPORT.md`, `NOTE.md`, and the evidence branch.
- Content: aggregate metrics only; no raw catalogue, timeline, model identity, provider identity, personal name, personal path, URL, or secret.

## Remaining gate

Keep the read-only cadence running. Tier-1 promotion requires three consecutive full clean days while `tokens = 0` and `applies = 0`; no write action is authorised by this evidence package.

## C53 addendum — ground-truth audit, `RS-FIELD-04` closure, offline replay, clean baseline, and daily coverage

- **G1 ground-truth audit & mandatory verdict (`có báo vắng nhầm, chưa có model nào bị gỡ`):**
  - QA independent random sample (`>= 30%`, `seed = 20261129`) verified `19/19 = 100%` agreement with Data-AI.
  - Group 1 (`COMBO_MODEL_MISSING_FROM_CATALOGS`, strict combo safety): `2` `CHET_THAT`, `16` `CON_SONG_BAO_DONG_GIA`, `0` `KHONG_XAC_MINH_DUOC` -> precision `11.11% (2/18)` (step-level `64.44% [29/45]`; unique models `80.00% [4/5]`).
  - Group 2 (`PROVIDER_ERROR_OR_UNVERIFIABLE_HIGH`): `0 / 0 / 16` -> `N/A (0/0)` (`KHONG_XAC_MINH_DUOC` reported separately).
  - Group 3 (`ABSENT` inside combos, `15` unique models): `12` `CHET_THAT`, `3` `CON_SONG_BAO_DONG_GIA`, `0` `KHONG_XAC_MINH_DUOC` -> `80.00% (12/15)`; overall deduplicated (`31` items): `80.00% (12/15)`.
  - **Escalation & Wave 3 Closure of `RS-FIELD-04` (HIGH):** Provider `P09` returned live model IDs prefixed with `^models/`, causing `3` live combo-referenced models (`M02, M03, M04`) to register as `ABSENT` and contaminating `16/18` combo anomalies (`C01..C16`) -> verdict **`có báo vắng nhầm, chưa có model nào bị gỡ`**.
  - **PR #92 (`fix/c53-rs-field-04-models-prefix`):** Final PR HEAD `2220db0a24dad43813e643bebc155691dfacb716` passed QA (`108/108` test files, `1055/1055` tests, `4/4` adversarial mutations killed, `4/4` repo guards `0`), CTO `APPROVE`, PR CI `18/18 PASS`. Post-fix offline replay verified `CON_SONG_BAO_DONG_GIA = 0`, `missingStepOccurrences: 45 -> 29`, `PRESENT: 1274 -> 1310`, `UNVERIFIABLE: 906 -> 906`, `ABSENT: 117 -> 81`, `inCombos: 15 -> 12` (`networkCalls = 0`, `routersyncWrites = 0`). Squash-merged to `main` at `2026-11-29T10:51:53Z` (`17:51:53 giờ Việt Nam (UTC+7)`), merge SHA `855fce0bb69b48d459fe14658a5ddc5d43107308`; `main` CI Run `46254391552`: `completed / success` (`attempt: 1`).
  - **PR #93 (`docs/c53-g2-field-findings`, `FIELD-FINDINGS.md`):** QA `PASS` + CTO `APPROVE`, HEAD `f2da0bc3992ad7dbf04c3be0698ada6e61c94225`, PR CI Run `46254461721` `completed / success` (`attempt: 1`). Squash-merged to `main` at `2026-11-29T11:15:33Z` (`18:15:33 giờ Việt Nam (UTC+7)`), merge SHA `c1a548939c048ddaf32c631c21dd0fd43688a162`; `main` CI Run `46256347831`: `completed / success` (`attempt: 1`, verified at `2026-11-29T11:30:33Z` / `18:30:33 giờ Việt Nam (UTC+7)`).
- **G2 offline replay (`0` network calls, `0` state writes) & 16-provider cause split:**
  - Level A (`field-report` on Day-0 tick): identical across `0239c42` and `e242959` (`37` anomalies, `1,720` models).
  - Level B (`2x2` factorial: `B0=37`, `B1=39`, `B2=32`, `B3=41`): `RS-FIELD-03` cleared `M15` across `16/16` Day-0 combos (`-7` combo anomalies in isolation) while `M01` (`9` combos) had `0` change and is formally reclassified `ROUTERSYNC_BUG (RS-FIELD-03) -> UPSTREAM_PROVIDER_OR_ROUTER`; `RS-FIELD-02` unblocked `4` providers (`20 -> 16`) and unmasked `M04` (`RS-FIELD-04`) plus `M08/M11/M13` (`CHET_THAT`).
  - 16-provider `UNVERIFIABLE` split (`906` models / `321` in combos): `no list endpoint = 2 (126/46)`, `auth error = 0`, `429 = 0`, `405 = 0`, `prefix missing from registry = 4 true (37/37) [5 raw (41/41)]` (RouterSync data gap), `other = 10 true (743/238) [9 raw (739/234)]`.
- **G3 clean baseline, live observe-loop status & G4 daily coverage:**
  - Mixed C52-R2 pre-window is formally retired as a before/after comparator; canonical baselines are Day 0 (`0239c42`, `1` tick) vs `>= 24h` on `e242959` (closes `2026-11-29T15:45:47.668Z` / `22:45:47 giờ Việt Nam (UTC+7)`).
  - Verified read-only snapshot at `2026-11-29T11:15:44Z` (`18:15:44 giờ Việt Nam (UTC+7)`): live checkout untouched at `main @ e2429591123b1bd41697fffaba23bda856893b3b` (`git status` clean); `56` post-cutover ticks (`15:45:47.668Z` -> `11:06:25.856Z` / `18:06:25 giờ Việt Nam (UTC+7)`), `19.34h` tick span / `19.50h` wall-clock (~`4.50h` remaining to `>= 24h`); `56/56` ticks hold `mode = observe`, `tokens = 0`, `paidRequests = 0`, `llmCalls = 0`, `applies = 0` (`apply-history.json` absent).
  - Clean-day counter remains `0/3`; Tier-1 (`Bậc 1`) promotion remains **`BLOCKED`**.
  - Pure daily coverage counts added to `REPORT.md` Section 11 with zero added policy thresholds; `9/10` files in `evidence/f1/` preserved (`records.jsonl` and all `6` capture logs untouched).

## C54 addendum — cutover, wording, precision unit, clean-day reset

- Live observe was cut over to `c1a5489` at `2026-11-29T16:44:05.660Z` (`23:44:05 giờ Việt Nam (UTC+7)`); the `e242959` window is the pre-fix ("trước sửa") comparator and **not** a clean day. Counter reset to `0/3` from cutover; first full clean day is `2026-11-30 giờ Việt Nam (UTC+7)`. Last old-build tick: `2026-11-29T16:42:52.062Z`.
- Verdict wording corrected to `có báo vắng nhầm, chưa có model nào bị gỡ` — `observe` mode, `applies = 0`, no model removed.
- Primary precision figure is unique-model `80.00% (12/15)`; combo-level `11.11% (2/18)` is the affected-combo radius (`16/18` combos), reported separately.
- Daily coverage table gained two columns: verification-status changes (providers) and ticks actual/expected. Historical rows are `n/a (pre-OP-01)`; the gate PR #94 (`4d4de05`) is pending review/merge.
- H2 near-match scan: `34` candidate models, `3` hand-checked as two different models, `31` without independent identity evidence → no `RS-FIELD-05`. `UNVERIFIABLE != ABSENT` unchanged. Tier-1 remains `BLOCKED`.

## C55 addendum — J1 closeout, J2 carry, J3 continuity

- J1: the `31` remaining cases resolved to `6 KHAC_MODEL / 25 KHONG_XAC_MINH_DUOC / 0 CUNG_MODEL` (full set `9 / 25 / 0`); no `RS-FIELD-05`. Cross-check done by CEO, **not** independent QA — Data-AI and QA threads failed on an unsupported model (`gpt-6.2-sol` on Codex/ChatGPT) before any tool call. Only one official catalog GET succeeded (`475` entries); a second endpoint returned `403`.
- J2: PR #94 advanced to `f33d822` with cross-frame verification carry (prior status from the previous sibling `summary.json`, `latestStatus` exported, 8-file ceiling intact). Local tests `5/5 + 5/5 + 6/6`, lint/typecheck clean. CTO/QA/Engineer RACI blocked by the same model issue; PR **not merged**, no fake approval recorded.
- J3: observe loop untouched; first `30/11` tick at `00:13 giờ Việt Nam (UTC+7)`, `1` actual vs `~2` expected, `tokens = 0`, `applies = 0`. Clean-day counter `0/3`. Tier-1 **not eligible**. Notion: not synced.

## C56 addendum — in-combo priority, frame selection, model gate

- K1: the `3` in-combo cases (`M05`, `M11`, `M14`) remain `KHONG_XAC_MINH_DUOC`; `0 CUNG_MODEL`, no `RS-FIELD-05`. Their G1 label changed `CHET_THAT -> CHUA_XAC_MINH` and they now block Tier-1. The `2` previously proven in-combo cases keep `CHET_THAT`; `22` out-of-combo cases queued. CEO cross-check only, not independent QA.
- K2: PR #94 advanced to `ab6e0d6` — prior frame selected by `generatedAt`, not folder name; malformed frames skipped; 8-file ceiling intact. Tests `6/6 + 6/6`, lint/typecheck clean. CTO/QA still blocked, PR not merged.
- K3: no owner model-config change observed; the four roles remain unreachable (invalid thread models `gpt-5.6-sol` / `gpt-6.2-sol` on Codex/ChatGPT, no keys recorded). No RACI approval claimed. `0/3` clean days, Tier-1 **not eligible**. Notion: not synced.
