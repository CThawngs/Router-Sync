# C51/C52 Tier-0 Field Campaign — R2/R4 Evidence Report

## 1. Document control

- **Campaign:** C51 / C52, Tier-0 multi-day field observation for S9 and S10.
- **Execution mode:** read-only `observe`; 15-minute cadence; `tokens = 0`, `paidRequests = 0`, `llmCalls = 0`, `applies = 0`.
- **Evidence branch:** `evidence/f1`.
- **Disclosure policy:** aggregate metrics only. No raw catalogues, timelines, model or provider identities, personal names, personal paths, URLs, credentials, or other secrets.
- **Evidence package:** 9 files, within the 10-file limit; `[skip ci]`; no pull request.

## 2. Executive verdict

| Item | Verdict | Evidence |
| :--- | :--- | :--- |
| C52-R1 | PASS | Runtime registry packaging merged into `main` at `e242959`; PR CI and `main` CI both passed 18/18 jobs. |
| C52-R2 | PASS | Post-cutover build observed across approximately equal-length 3-tick pre/post windows (~31 min each: 31m12.3s vs 30m39.6s); collision-free `fullStep` `UNVERIFIABLE -> ABSENT` regressions = 0. |
| C52-R3 | PASS | Two host-only local test failures are documented in `docs/known-issues.md`, section 5; no threshold, timeout, or guard was weakened. |
| C52-R4 | PASS | Three verified capture records, six aggregate log files, this report, and the operational note; package and private-name gates pass. |
| Tier-1 promotion | NOT YET APPROVED | The clean-day counter is `0/3`; the first full clean day starts on 2026-11-29 in UTC+7. |

C52 is closed for the requested R2/R4 scope. Tier-1 promotion remains intentionally blocked until three consecutive full clean days are observed.

## 3. Release, CI, cutover, and daily aggregate progression

| Milestone | Result |
| :--- | :--- |
| `RS-FIELD-01..03` | PR #89 merged to `main` at `c8848b4`; PR CI and `main` CI 18/18 green. |
| `C52-R1` and `C52-R3` | PR #91 (`3c4e5ef`) squash-merged to `main` at `e242959` on 2026-11-28T15:14:37Z; PR CI 18/18 green. |
| `main` CI gate | Run `46158831295`: `success`, 18/18 jobs, head `e2429591123b1bd41697fffaba23bda856893b3b`, completed 2026-11-28T15:23:23Z, first attempt. |
| Observe-loop cutover | `dist` compiled to `e242959` at 2026-11-28T15:28:25Z; loop driver cut over to `runTickIfDue` at 2026-11-28T15:45:47Z (first post-cutover event at 2026-11-28T15:45:47.668Z). |
| Post-cutover invariants | All sampled post-cutover ticks: `mode = observe`, `tokens = 0`, `paidRequests = 0`, `llmCalls = 0`, `applies = 0`, exit 0. |

### 3.1 Durable scheduling repair

The original user-space observe loop was not durable because it had no operating-system scheduler and stopped when the owning agent session ended. There was no emergency-stop marker and no apply-history record, confirming a process-lifetime failure rather than a safety-triggered exit.

A Windows scheduled task named `RouterSync C51 Observe` now owns the 15-minute cadence. It starts at logon, repeats every 15 minutes, and uses `IgnoreNew` so an existing resident instance cannot overlap. After registration, the resident instance started at 2026-11-28T16:50:16Z and produced successful ticks at 16:50:26Z, 17:05:37Z, and 17:20:52Z, plus automatic wake-from-sleep ticks on 2026-11-28T22:04:19Z and 22:20:03Z. A launch-conflict result while the resident instance is already running is expected under `IgnoreNew`; it is not a failed tick.

The clean-day counter was reset to `0/3` at cutover. The first full clean day starts on 2026-11-29 in UTC+7.

### 3.2 Daily and milestone aggregate summary

| Window / Day | Event span (UTC) | Build | Ticks | Providers | Provider-scoped models (`fullStep`) | Anomalies (C / H / W / I) | Write / token invariants | Verification-Status Changes (providers) | Ticks actual / expected |
| :--- | :--- | :--- | ---: | ---: | ---: | :--- | :--- | :---: | :---: |
| Day 0 pre-fix baseline | 2026-11-28T10:03:23.648Z to 10:03:32.155Z | `0239c42` | 1 | 25 | 1720 | 37 (0 / 36 / 1 / 0) | `applies = 0`, `tokens = 0` |
| Pre-cutover R2 window | 2026-11-28T14:57:52.569Z to 15:29:04.904Z | `0239c42` (ticks 1–2) -> `e242959` (tick 3; legacy loop) | 3 | 25 | 2297 | 47 (0 / 39 / 7 / 1) | `applies = 0`, `tokens = 0` |
| Post-cutover R2 window | 2026-11-28T15:45:47.668Z to 16:16:27.282Z | `e242959` | 3 | 25 | 2312 | 57 (0 / 35 / 21 / 1) | `applies = 0`, `tokens = 0` |
| Post-cutover clean days (`0/3`) | Starts 2026-11-29 (UTC+7) | `e242959` | Ongoing | — | — | Pending full-day exports | `applies = 0`, `tokens = 0` |

## 4. C52-R2 — approximately equal-length 3-tick pre/post measurement

The comparison uses approximately equal-length windows (~31 minutes each: 31m12.3s pre-cutover event span vs 30m39.6s post-cutover event span) with three observed ticks on each side.

| Metric | Pre-cutover | Post-cutover | Delta |
| :--- | ---: | ---: | ---: |
| Window start to end (UTC) | 2026-11-28T14:57:52.569Z to 2026-11-28T15:29:04.904Z | 2026-11-28T15:45:47.668Z to 2026-11-28T16:16:27.282Z | ~31 min each (31m12.3s vs 30m39.6s) |
| Ticks | 3 | 3 | 0 |
| Providers | 25 | 25 | 0 |
| Provider-scoped catalogue models (`fullStep`) | 2297 | 2312 | +15 |
| Distinct bare model IDs (across providers) | 1532 | 1547 | +15 |
| Total anomalies | 47 | 57 | +10 |
| Critical / High / Warn / Info | 0 / 39 / 7 / 1 | 0 / 35 / 21 / 1 | 0 / -4 / +14 / 0 |

### 4.1 Anomaly-code distribution

| Anomaly code | Pre | Post | Delta |
| :--- | ---: | ---: | ---: |
| `MODEL_FLAPPING` | 1 | 15 | +14 |
| `PROVIDER_ERROR_OR_UNVERIFIABLE_HIGH` | 20 | 16 | -4 |
| `COMBO_SHRINK_CAP_BLOCKED` | 1 | 1 | 0 |
| `PROVIDER_ROUTER_LIST_MISMATCH` | 7 | 7 | 0 |
| `COMBO_MODEL_MISSING_FROM_CATALOGS` | 18 | 18 | 0 |

The +14 flap count was offset by -4 high provider-error events; no other anomaly code changed.

### 4.2 Transition regression gate (collision-free `fullStep` key)

Within the pre-cutover 3-tick window, pre ticks 1–2 (`14:57:52.569Z` and `15:13:23.226Z`) ran on `0239c42`, after which the checkout fast-forwarded directly to `e242959` (`15:26:47Z`) and completed `dist` compilation at `15:28:25.000Z` before pre tick 3 (`15:28:54.053Z`, the first `e242959` scan under the legacy loop prior to the `15:45:47Z` `runTickIfDue` driver cutover). At pre tick 3, four formerly `unknown-prefix` providers succeeded with live catalogue scans (`okCount = 1` in pre, `3/3` in post), resolving 620 previously `unverifiable` entries into their live upstream catalogue states (553 `present`, 67 `absent`), plus 1 `absent -> present -> present` entry, while all 906 remaining `unverifiable` entries stayed `UNVERIFIABLE -> UNVERIFIABLE` (zero `UNVERIFIABLE` entries falsely coerced to `ABSENT`).

The transition matrix below keys every catalogue entry by its collision-free provider-scoped identifier (`fullStep`, 2,297 pre-cutover entries vs 2,312 post-cutover entries), comparing pre tick 3 (`2026-11-28T15:28:54.053Z`) across the `15:45:47Z` driver cutover into the post-cutover 3-tick window (across which all 2,297 matched entries had zero internal state transitions).

| Transition (`fullStep`) | Count | Verdict |
| :--- | ---: | :--- |
| `PRESENT -> PRESENT` | 1274 | Stable |
| `UNVERIFIABLE -> UNVERIFIABLE` | 906 | Stable |
| `ABSENT -> ABSENT` | 117 | Stable |
| `UNVERIFIABLE -> ABSENT` | 0 | PASS — required regression count is zero |
| `PRESENT -> ABSENT` | 0 | PASS |
| `ABSENT -> PRESENT` | 0 | PASS |
| `UNVERIFIABLE -> PRESENT` | 0 | PASS |
| Post-only models (`fullStep`) | 15 | Present at post tick 3 after two initial absent ticks, absent from pre window (outside the 2,297 matched entries) |
| Pre-only models (`fullStep`) | 0 | No catalogue loss |

**R2 regression verdict: PASS.** Across all 2,297 matched provider-scoped models (`1,274 + 906 + 117 = 2,297`), `UNVERIFIABLE -> ABSENT` across cutover is 0, all 906 unresolved `unverifiable` models remained `UNVERIFIABLE`, and no pre-cutover model disappears from the post-cutover catalogue.

### 4.3 `MODEL_FLAPPING` classification

The post-cutover window contains 15 `MODEL_FLAPPING` events. When normalized by stripping the `model:` subject prefix, all 15 flap subjects match 1-for-1 (`15/15`) with the 15 post-only `fullStep` models: each shows the 3-tick sequence `absent -> absent -> present` (`presentCount = 1`, `absentCount = 2`, `transitions = 1`, `flapRecoveries = 1`, `inCombos = 0`) within a single provider group whose catalogue expanded by +15 entries, while all 2,297 matched pre/post `fullStep` models recorded 0 transitions in the post window.

Working classification: transient provider-availability / catalogue-expansion churn, not a catalogue-removal regression and not evidence of a RouterSync write. The aggregate net effect is +14 warn events and -4 high provider-error events, with all safety invariants unchanged.

## 5. C52-R3 — host-only test exceptions

Two local test failures are specific to the host environment and are recorded in `docs/known-issues.md`, section 5. The implementation did not disable tests, relax timeouts, lower coverage thresholds, or remove guards to conceal them.

## 6. C52-R4 — evidence package and verification

| Artifact class | Count | Content |
| :--- | ---: | :--- |
| `records.jsonl` | 1 | Three canonical capture records with timing, exit status, output hashes, byte counts, and masking counters. |
| Aggregate output logs | 6 | Three stdout files and three empty stderr files. |
| `REPORT.md` | 1 | This aggregate report. |
| `NOTE.md` | 1 | Concise operational handoff and verification note. |
| **Total** | **9** | Within the 10-file limit. |

### 6.1 Verification gates

| Gate | Result |
| :--- | :--- |
| Capture integrity | All three records have `exitCode = 0`, no timeout, no truncation, matching SHA-256 and byte counts, and zero masked home-path, username, private-name, or email hits. |
| `verify-records.mjs` | PASS — 3 valid records. |
| `verify-package.mjs` | PASS — standard output begins with `OK`; 3 records, no fake records, 7 files scanned, no personal identifiers, and the private-name floor is satisfied. |
| Private-name scan | PASS — `REPORT.md`: 0 matches; `NOTE.md`: 0 matches; evidence branch: 0 matches. |
| Raw-data review | PASS — no raw catalogue, timeline, model identity, provider identity, personal path, personal name, or secret is included. |
| Delivery policy | PASS — branch `evidence/f1`, commit message contains `[skip ci]`, and no pull request is opened. |

## 7. RACI closeout

| Item | Data-AI | CTO | Engineer | QA | Ops | Overall |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `RS-FIELD-01..03` | Classified | Approved | PR #89 completed | PR CI 18/18 | Merged to `main` at `c8848b4` | COMPLETE |
| `C52-R1` | Cross-checked | Approved | PR #91 completed | PR CI 18/18 | Merged to `main` at `e242959` | COMPLETE |
| `C52-R2` | Flap classification confirmed | Gate locked before cutover | No new fix required | Matched 3-tick window audit | CI gate, cutover, durable scheduler, and clean-day reset completed | COMPLETE |
| `C52-R3` | Recorded | Approved | PR #91 completed | PR CI 18/18 | Merged to `main` | COMPLETE |
| `C52-R4` | Aggregate review confirmed | Scope approved | Not applicable | Package and privacy audit passed | Packaged on branch `evidence/f1` (`[skip ci]`, no PR) | COMPLETE |

## 8. Limitations and next gate

1. R2 is an approximately equal-length 3-tick (~31 min per side) regression measurement, not a substitute for multi-day stability evidence.
2. Tier-1 promotion remains blocked at `0/3` clean days; three consecutive full clean days are required.
3. Two host-only test exceptions remain documented and visible.
4. The evidence branch contains aggregate evidence only and is not a deployment or write-authorisation signal.

---

## 9. C53-G1 & C53-G2 — Ground-Truth Accuracy Audit, `RS-FIELD-04` Escalation & Closure, and Offline Replay

### 9.1 C53-G1 — Item-Level Ground-Truth Accuracy Audit & `RS-FIELD-04`

All target items from the interim post-cutover window (`c52-r2-post`, cross-checked against the `16`-tick post-anchor snapshot) were independently verified using the tiered C53 protocol: **(a)** cached raw provider scan artifacts plus `5` unauthenticated read-only `GET` model-list probes (`0` chat completions), **(b)** official provider model documentation and deprecation changelogs bundled into `1/5` weekly research session (within `maxWeeklyResearchSessions = 5`), and **(c)** read-only router catalog inspection. Live state invariants held throughout: `tokens = 0`, `llmCalls = 0`, `paidRequests = 0`, and `0` writes/locks on `<STATE_DIR>`.

- **Mandatory C53-G1 Verdict (wording corrected in C54):** **`có báo vắng nhầm, chưa có model nào bị gỡ`** — The observe loop ran with `applies = 0`; no model was removed. Ground-truth verification detected `CON_SONG_BAO_DONG_GIA > 0` (`3` live combo-referenced models `M02, M03, M04` on provider `P09` wrongly tagged `ABSENT`, contaminating `16/18` combo anomalies `C01..C16`), triggering the hard-stop escalation ticket `RS-FIELD-04`. The ticket was fixed and merged to `main` in PR #92 (Wave 3) and is closed. The `e242959` window is retained only as the **pre-fix ("trước sửa") comparator**: that build carried the open `RS-FIELD-04` defect, so its `>= 24h` window is **not counted as a clean day**. Live observe was cut over to the post-fix build `c1a5489` at `2026-11-29T16:44:05.660Z` (`23:44:05 giờ Việt Nam (UTC+7)`) and the clean-day counter was reset to `0/3` from that moment; Tier-1 (`Bậc 1`) promotion remains **`BLOCKED`**.

#### 9.1.1 Ground-Truth Precision Summary

Per C53-SPEC, `precision = CHET_THAT / (CHET_THAT + CON_SONG_BAO_DONG_GIA)`; `KHONG_XAC_MINH_DUOC` is reported strictly separately and never merged into numerator or denominator (`0/0` reported as `N/A (0/0)`).

| Evaluation Group / Granularity | Scope Size | `CHET_THAT` | `CON_SONG_BAO_DONG_GIA` | `KHONG_XAC_MINH_DUOC` | Precision |
| :--- | ---: | ---: | ---: | ---: | :--- |
| **Group 1 — `COMBO_MODEL_MISSING_FROM_CATALOGS` (Strict Combo Safety)** | 18 | 2 | 16 | 0 | **11.11% (2/18)** |
| *Group 1 — Decomposed Missing-Step Occurrences* | *45* | *29* | *16* | *0* | *64.44% (29/45)* |
| *Group 1 — Unique Missing `fullStep` Models (`M01, M04, M08, M11, M13`)* | *5* | *4* | *1* | *0* | *80.00% (4/5)* |
| **Group 2 — `PROVIDER_ERROR_OR_UNVERIFIABLE_HIGH`** | 16 | 0 | 0 | 16 | **N/A (0/0)** |
| **Group 3 — `ABSENT` Models Inside Combos (`M01..M15`)** | 15 | 12 | 3 | 0 | **80.00% (12/15)** |
| **Overall — All Evaluated Items (Strict Combo Level)** | 49 | 14 | 19 | 16 | **42.42% (14/33)** |
| **Overall — Deduplicated (Group 3 Unique Models + Group 2 Providers)** | 31 | 12 | 3 | 16 | **80.00% (12/15)** |

- **C54 precision-unit clarification:** the headline accuracy figure is **unique-model (deduplicated) precision `80.00% (12/15)`** — the unit that matters, because a removal acts on a *model*, not on a combo. Combo-level `11.11% (2/18)` and step-level `64.44% (29/45)` are retained as the **affected-combo radius** (bán kính ảnh hưởng: `16/18` combos contaminated by one misclassified model on `P09`), not as the primary accuracy figure. `KHONG_XAC_MINH_DUOC` remains excluded from numerator and denominator.

- **Exact Group 1 vs Group 3 set relationship:** The `5` unique missing `fullStep` models surfaced by Group 1 (`M01, M04, M08, M11, M13`) are a strict subset of Group 3's `15` `ABSENT` combo-referenced models (`M01..M15`). Group 1 flags a step only when absent from **both** the raw provider catalog and the router catalog (`!inProv && !inRouter`), whereas Group 3 reflects provider-catalog absence (`!inProv`) across combo steps. The `10` models in `Group 3 \ Group 1` (`M02, M03, M05, M06, M07, M09, M10, M12, M14, M15`) comprise `8` genuinely retired models (`CHET_THAT`) plus `2` live models on `P09` (`M02, M03`, `CON_SONG_BAO_DONG_GIA`) that remained listed in a router static/custom catalog, suppressing `COMBO_MODEL_MISSING_FROM_CATALOGS` while surfacing `PROVIDER_ROUTER_LIST_MISMATCH`.
- **Group 1 safety breakdown:** `C17` and `C18` (`2/18`) contain only genuinely retired models (`M08, M11` -> `CHET_THAT`). All `16` remaining combos (`C01..C16`) mix genuinely retired steps (`M01` on `C01..C09`, `M13` on `C01..C16`) with live model `M04` (`P09`), causing all `16` combos to fail strict safety (`CON_SONG_BAO_DONG_GIA`).
- **QA independent random sample re-verification (`>= 30%` audit):** Seeded random sample (`seed = 20261129`) independently re-verified `7/18 (38.9%)` of Group 1, `6/16 (37.5%)` of Group 2, and `6/15 (40.0%)` of Group 3 — total `19/19 (100%)` label agreement with Data-AI.

#### 9.1.2 High-Severity Escalation Ticket — `RS-FIELD-04` & Wave 3 Closure (PR #92, PR #93)

Detection of `CON_SONG_BAO_DONG_GIA > 0` triggered the mandatory C53-SPEC hard stop (**`có báo vắng nhầm, chưa có model nào bị gỡ`**) and opened high-severity ticket **`RS-FIELD-04`**, which subsequently closed in code via full RACI in Wave 3:

| Field | Value |
| :--- | :--- |
| **Ticket ID & Severity** | `RS-FIELD-04` — **HIGH (Tier-1 Promotion Blocker)** |
| **G1 Verdict & Trigger** | **`có báo vắng nhầm, chưa có model nào bị gỡ`** — `3` live combo-referenced models on provider `P09` (`M02, M03, M04`) misclassified as `ABSENT` (`CON_SONG_BAO_DONG_GIA`), contaminating `16/18` Group 1 combo anomalies (`C01..C16`) as an **affected-combo radius of `16/18`**; no removal occurred because the loop ran in `observe` mode with `applies = 0`. |
| **Root Cause** | Provider `P09`'s model-list endpoint returns all `65` live model IDs with a leading `^models/` prefix, whereas combo steps store bare model IDs. Although `packages/cli/src/sync/step-exists.ts` strips `^models/`, live catalog-presence and field-report paths omitted `^models/` normalization: `packages/cli/src/commands/tick.ts`, `packages/cli/src/commands/field-report.ts`, and `packages/cli/src/commands/field-report-anomalies.ts`. |
| **PR #92 Closure (Code Fix)** | Branch `fix/c53-rs-field-04-models-prefix`, final PR HEAD `2220db0a24dad43813e643bebc155691dfacb716`: QA `PASS` (`108/108` test files, `1055/1055` tests, `4/4` adversarial mutations killed, `4/4` repo guards `0`), CTO `APPROVE`, PR CI `18/18 PASS`. Squash-merged to `main` at `2026-11-29T10:51:53Z` (`17:51:53 giờ Việt Nam (UTC+7)`), merge SHA `855fce0bb69b48d459fe14658a5ddc5d43107308`. `main` CI Run `46254391552`: **`completed / success`**, `attempt: 1`. |
| **Post-Fix Offline Replay** | `CON_SONG_BAO_DONG_GIA = 0`, `missingStepOccurrences: 45 -> 29`, `PRESENT: 1274 -> 1310`, `UNVERIFIABLE: 906 -> 906`, `ABSENT: 117 -> 81`, `inCombos: 15 -> 12` (`networkCalls = 0`, `routersyncWrites = 0`). |
| **PR #93 Closure (G2 Field Findings)** | Branch `docs/c53-g2-field-findings` (`FIELD-FINDINGS.md`), final PR HEAD `f2da0bc3992ad7dbf04c3be0698ada6e61c94225`: QA `PASS` + CTO `APPROVE`, PR CI Run `46254461721` `completed / success` (`attempt: 1`). Squash-merged to `main` at `2026-11-29T11:15:33Z` (`18:15:33 giờ Việt Nam (UTC+7)`), merge SHA `c1a548939c048ddaf32c631c21dd0fd43688a162`. `main` CI Run `46256347831`: **`completed / success`**, `attempt: 1`, `headSha: c1a548939c048ddaf32c631c21dd0fd43688a162` (verified at `2026-11-29T11:30:33Z` / `18:30:33 giờ Việt Nam (UTC+7)`). |
| **Gate Impact (superseded by C54 H1)** | Code fix merged and verified on `main`; the `e242959` window is retained only as the pre-fix ("trước sửa") comparator and is **not** a clean day. Live observe was cut over to `c1a5489` at `2026-11-29T16:44:05.660Z` (`23:44:05 giờ Việt Nam (UTC+7)`), counter reset to `0/3`; Tier-1 (`Bậc 1`) remains **`BLOCKED`**. |

- **C54 test-count reconciliation:** PR #92 QA counts are locally verified: `1055/1055` tests across `108/108` test files, `4/4` adversarial mutations killed, `4/4` repo guards `0`; PR #92 added one `1,376`-line test file. The earlier C51 figure of `1,261` tests was **not found** in the local evidence artifacts (`REPORT.md`, `NOTE.md`, `evidence/f1-staging`, or repo docs) during the C54 check. Most likely explanation is a different package scope and counting method (whole-suite count vs the CLI-package test-file run), but that remains an **unverified assumption**; there is no evidence of a dropped test or weakened assertion. Both figures are preserved verbatim rather than reconciled into a single number.

---

### 9.2 C53-G2 — Deterministic Offline Replay (`0239c42` vs `e242959`) & 16-Provider Cause Split

To isolate the exact per-item impact of `RS-FIELD-02` and `RS-FIELD-03` without network variance, Day 0 (`2026-11-28T10:03:23.648Z`) was replayed deterministically across clean isolated worktrees (`0239c42` vs `e242959`) from an external working directory with all network sockets blocked. Invariants verified: `networkCalls = 0`, `realSocketAttempts = 0`, `routersyncWrites = 0`, `liveRepoWrites = 0`, `tokens = 0`, `paidRequests = 0`, `llmCalls = 0`.

#### 9.2.1 Level A — Recorded Day-0 `field-report` Replay

Replaying `field-report` on an isolated state directory containing only the single Day-0 `tick.log` line produced **byte-identical structural results** across `0239c42` and `e242959`:

- `summary.json`, `anomalies.json`, `providers.json`, and `models.json`: **100% identical** (`0` diffs, `0` network calls).
- Counts on both builds: `37` anomalies (`20` `PROVIDER_ERROR_OR_UNVERIFIABLE_HIGH`, `1` `PROVIDER_ROUTER_LIST_MISMATCH`, `16` `COMBO_MODEL_MISSING_FROM_CATALOGS`; `0 C / 36 H / 1 W / 0 I`), `25` providers, `1,720` `fullStep` models.

#### 9.2.2 Level B — `2x2` Factorial Offline `tick` + `field-report` Replay

Replaying cached Day-0 inputs with stubbed offline `fetch` (`0` real sockets) reproduced Day 0 with **100% exact parity** on `B0` (`37` anomalies; `1,720 = 721 PRESENT + 994 UNVERIFIABLE + 5 ABSENT [3 in / 2 out]`) and cleanly decomposed `RS-FIELD-02` vs `RS-FIELD-03`:

| Run | Configuration | Total Anomalies | `PROVIDER_ERROR_OR_UNVERIFIABLE_HIGH` | `PROVIDER_ROUTER_LIST_MISMATCH` | `COMBO_MODEL_MISSING_FROM_CATALOGS` | Total `fullStep` Models | `PRESENT` | `UNVERIFIABLE` | `ABSENT` (In / Out Combos) |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :---: |
| **`B0`** | `0239c42` baseline (parity verified) | 37 | 20 | 1 | 16 | 1,720 | 721 | 994 | 5 (3 / 2) |
| **`B1`** | `RS-FIELD-02` only (bundled registry fix) | 39 | 16 | 5 | 18 | 2,197 | 1,274 | 851 | 72 (15 / 57) |
| **`B2`** | `RS-FIELD-03` only (`readDirectRouterModelsFor` fix) | 32 | 20 | 3 | 9 | 1,820 | 721 | 1,049 | 50 (3 / 47) |
| **`B3`** | `e242959` combined (`RS-FIELD-02` + `RS-FIELD-03`) | 41 | 16 | 7 | 18 | 2,297 | 1,274 | 906 | 117 (15 / 102) |

- **Isolated `RS-FIELD-03` impact (`P11, P22, P24`):** Cleared `M15` (`P22`) from `COMBO_MODEL_MISSING_FROM_CATALOGS` across `16/16` Day-0 combos (`C01..C16`), reducing combo anomalies in isolation by `-7` (`B0 = 16 -> B2 = 9`), adding `+2` `PROVIDER_ROUTER_LIST_MISMATCH` entries, and surfacing `100` out-of-combo router catalog entries (`55 UNVERIFIABLE`, `45 ABSENT`). By contrast, `M01` (`P01`, `9` combos `C01..C09`) showed **zero state change** across all four factorial runs (`B0 = 9`, `B1 = 9`, `B2 = 9`, `B3 = 9`).
- **Isolated `RS-FIELD-02` impact (`P05, P07, P09, P10, P12, P14, P21`):** Resolved bundled registry lookup from external `cwd`, unblocking `4` formerly `unknown-prefix` providers (`20 -> 16` `PROVIDER_ERROR_OR_UNVERIFIABLE_HIGH`, while updating error codes on `3` others). Converted `UNVERIFIABLE` models into live scans (`29` in-combo + `47` out-of-combo `UNVERIFIABLE -> PRESENT`; `477` new out-of-combo `PRESENT`; `12` in-combo + `55` out-of-combo `UNVERIFIABLE -> ABSENT`), adding `+4` `PROVIDER_ROUTER_LIST_MISMATCH` entries and unmasking `4` combo-missing models:
  - `M04` (`P09`, `16` combos `C01..C16`) — **`CON_SONG_BAO_DONG_GIA`** (exposed `RS-FIELD-04` `^models/` bug; subsequently fixed in PR #92);
  - `M13` (`P21`, `16` combos `C01..C16`), `M08` (`P21`, `2` combos `C17..C18`), `M11` (`P21`, `2` combos `C17..C18`) — all **`CHET_THAT`**, adding `+2` combo anomalies (`C17..C18`, net `16 -> 18`).

#### 9.2.3 Explicit Day-0 Label Correction for `M01` (No Silent Overwrite)

| Field | Value |
| :--- | :--- |
| **Old label** | Day-0 `COMBO_MODEL_MISSING_FROM_CATALOGS` occurrence of `M01` (`P01`, `9` combos `C01..C09`) grouped under `ROUTERSYNC_BUG (RS-FIELD-03)`. |
| **New label** | **`UPSTREAM_PROVIDER_OR_ROUTER`** (`CHET_THAT` — absent from `P01` upstream catalog; `RS-FIELD-03` fixed a real code edge case in `readDirectRouterModelsFor` that cleared `M15` across `16/16` combos, but did not explain `M01`). |
| **Verifying evidence** | C53-G2 Level B `2x2` deterministic offline replay (`M01` unchanged at `9/9` combos across `B0/B1/B2/B3`, `0` effect from `RS-FIELD-03`) corroborated by C53-G1 ground-truth audit (`M01 = CHET_THAT`). |

- **16-Provider `PROVIDER_ERROR_OR_UNVERIFIABLE_HIGH` Cause Split:** Complete 6-bucket root-cause breakdown for the `16` providers / `906` `UNVERIFIABLE` models / `321` combo-referenced models is presented in **Table 11.2.B** below, distinguishing upstream/local constraints from RouterSync registry data gaps (`4` true providers `P08, P13, P15, P16` / `37` total / `37` in combos; `5` raw `unknown-prefix` incl. locally declared `P25` / `41` total / `41` in combos).

#### 9.2.4 Post-Fix Offline Replay Verification for `RS-FIELD-04` (PR #92)

Replaying the post-cutover dataset offline against PR #92 (`2220db0a24dad43813e643bebc155691dfacb716`, merged to `main` at `855fce0bb69b48d459fe14658a5ddc5d43107308`) with `networkCalls = 0` and `routersyncWrites = 0` confirmed exact removal of the `P09` false-absence bug without disturbing any `UNVERIFIABLE` entry:

| Metric | Pre-Fix (`e242959`) | Post-Fix Offline Replay (PR #92 / `855fce0`) | Delta |
| :--- | ---: | ---: | ---: |
| `CON_SONG_BAO_DONG_GIA` | 3 models (`M02, M03, M04`; 16 combos) | **0** | **-3 models (-16 false combo steps)** |
| `missingStepOccurrences` | 45 | **29** | **-16** |
| `PRESENT` (`fullStep`) | 1,274 | **1,310** | **+36** |
| `UNVERIFIABLE` (`fullStep`) | 906 | **906** | **0** |
| `ABSENT` Total (`fullStep`) | 117 | **81** | **-36** |
| `ABSENT` Inside Combos (`inCombos`) | 15 | **12** | **-3** |

---

## 10. C53-G3 — Clean Baseline Policy, Historical Window Correction & Live Observe-Loop Status

### 10.1 Explicit Disclosure: Retiring C52-R2 Pre-Window as Before/After Evidence

Historical C52-R2 numbers in Section 4 remain published intact for audit traceability. Per C53-G3, the C52-R2 3-tick pre-cutover window is explicitly reclassified and retired from clean before/after comparison:

| Field | Value |
| :--- | :--- |
| **Old label** | C52-R2 3-tick pre-cutover window (`14:57:52.569Z`–`15:29:04.904Z`, `3` ticks, `2,297` `fullStep` models, `47` anomalies: `0 C / 39 H / 7 W / 1 I`) used as "Pre-cutover" comparator against the 3-tick post-cutover window. |
| **New label** | **Mixed-build transition window (retired as before/after comparator; preserved as cutover transition audit only).** |
| **Verifying evidence** | Within that 3-tick window, pre ticks 1–2 (`14:57:52.569Z`, `15:13:23.226Z`) ran on `0239c42`, whereas `dist` finished compiling to `e242959` at `15:28:25.000Z` before pre tick 3 (`15:28:54.053Z`). Pre tick 3 therefore executed `e242959` under the legacy loop, resolving four formerly `unknown-prefix` providers inside the pre-window itself (resolving `620` previously `unverifiable` entries into `553` `present` and `67` `absent`). It validates cutover transition stability across the `15:45:47Z` driver switch, not pure `0239c42` vs `e242959` impact. |

### 10.2 Canonical Clean Before / After Baseline Definition & Live Progress

All C53+ before/after comparisons use the following two uncontaminated baselines:

| Role | Window / Anchor (UTC) | Build | Ticks | Elapsed / Span | Status | Write / Cost Invariants |
| :--- | :--- | :--- | ---: | :--- | :--- | :--- |
| **Sole Clean "Before" Baseline** | Day 0 (`2026-11-28T10:03:23.648Z` to `10:03:32.155Z`) | `0239c42` | 1 | Single baseline tick (`8.5s`) | **Locked** | `mode = observe`, `tokens = 0`, `paidRequests = 0`, `llmCalls = 0`, `applies = 0` |
| **Retired Mixed Transition Window** *(reference only)* | C52-R2 Pre (`2026-11-28T14:57:52.569Z` to `15:29:04.904Z`) | `0239c42` (ticks 1–2) + `e242959` (tick 3) | 3 | `31m 12.3s` | **Retired as before/after comparator** | `mode = observe`, `tokens = 0`, `paidRequests = 0`, `llmCalls = 0`, `applies = 0` |
| **Interim Post-Cutover Snapshot** *(< 24h)* | C52-R2 Post (`2026-11-28T15:45:47.668Z` to `16:16:27.282Z`) | `e242959` | 3 | `30m 39.6s` | **Interim only** (not `>= 24h`) | `mode = observe`, `tokens = 0`, `paidRequests = 0`, `llmCalls = 0`, `applies = 0` |
| **Live `e242959` Progress (Wave 2B Audit)** | Anchor `15:45:47.668Z` -> `2026-11-29T05:29:33.269Z` *(audit `05:43:50Z`)* | `e242959` | 36 | `13.73h` tick span / `13.97h` wall-clock | **Superseded interim check** (`< 24h`) | `mode = observe`, `tokens = 0`, `paidRequests = 0`, `llmCalls = 0`, `applies = 0` |
| **Live `e242959` Progress (Wave 3C Snapshot)** | Anchor `15:45:47.668Z` -> `2026-11-29T11:06:25.856Z` (`18:06:25 giờ Việt Nam (UTC+7)`; *verified `11:15:44Z` / `18:15:44 giờ Việt Nam (UTC+7)`*) | `e242959` | **56** | **`19.34h`** tick span / **`19.50h`** wall-clock | **In Progress (`< 24h`)** — ~`4.50h` remaining until `2026-11-29T15:45:47.668Z` (`22:45:47 giờ Việt Nam (UTC+7)`) | `56/56`: `mode = observe`, `tokens = 0`, `paidRequests = 0`, `llmCalls = 0`, `applies = 0` (`apply-history.json` absent) |
| **Canonical Clean "After" Baseline (`>= 24h`)** | `2026-11-28T15:45:47.668Z` to `>= 2026-11-29T15:45:47.668Z` | `e242959` | `<PENDING_24H_TICKS>` | `>= 24.00h` (target closes `2026-11-29T15:45:47.668Z` / `22:45:47 giờ Việt Nam (UTC+7)`) | **Pending `>= 24h` completion** | `mode = observe`, `tokens = 0`, `paidRequests = 0`, `llmCalls = 0`, `applies = 0` |

- **Observe-loop continuity audit (verified read-only snapshot at `2026-11-29T11:15:44Z` / `18:15:44 giờ Việt Nam (UTC+7)`):**
  - Live checkout remains intentionally untouched at `main @ e2429591123b1bd41697fffaba23bda856893b3b` (`git status` clean) so the ongoing `>= 24h` `e242959` observation window is not split mid-window.
  - `56/56` post-cutover ticks (`2026-11-28T15:45:47.668Z` -> `2026-11-29T11:06:25.856Z` / `18:06:25 giờ Việt Nam (UTC+7)`) confirm `mode = observe`, `tokens = 0`, `paidRequests = 0`, `llmCalls = 0`, `applies = 0`, and `apply-history.json` absent.
  - Elapsed time is `19.34h` tick span / `19.50h` wall-clock (~`4.50h` remaining to `>= 24h` at `2026-11-29T15:45:47.668Z` / `22:45:47 giờ Việt Nam (UTC+7)`); therefore no `>= 24h` "after" verdict is claimed in this snapshot.
  - Clean-day counter remains **`0/3`** and Tier-1 (`Bậc 1`) promotion remains **`BLOCKED`**.
  - Operational audit notes retained from Wave 2B (`05:43:50Z` / `12:43:50 giờ Việt Nam (UTC+7)`): Windows scheduled task `RouterSync C51 Observe` runs on 15-minute cadence with `IgnoreNew` overlap guard; no automated `07:00 giờ Việt Nam (UTC+7)` daily export hook exists in the observe-loop runner (daily exports remain operator/milestone-driven); three early interval exceptions (`34.06 min` during scheduled-task cutover, `283.35 min` overnight host sleep + automatic wake recovery, and `18.49 min` slow child tick at `04:59:08.606Z` with clean persistence) were verified; weekly web research budget stands at `1/5` in ISO week `2026-W48`.

---

## 11. C53-G4 — Daily Coverage Table (Pure Counts Only, Zero Added Thresholds)

Per C53 G4, daily observation reports track pure catalogue coverage counts without introducing any new policy threshold, removal rule, or quarantine cut-off. Every row below uses collision-free provider-scoped catalogue entries (`fullStep`).

### 11.1 Overall Model Coverage & Combo Exposure by Window / Day

| Window / Day | Build | Ticks | Total `fullStep` Models | `PRESENT` | `UNVERIFIABLE` (Pure) | `ABSENT` Total | `ABSENT` Inside Combos | `ABSENT` Outside Combos | Transient / Flapping (`present > 0 & absent > 0`) | `MODEL_FLAPPING` Total | `MODEL_FLAPPING` Inside Combos | Verification-Status Changes (providers) | Ticks actual / expected |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :---: | :---: |
| **Day 0 Clean "Before"** (`bac0-ngay-0`, `2026-11-28T10:03Z`) | `0239c42` | 1 | 1,720 | 721 | 994 | 5 | 3 | 2 | 0 | 0 | 0 | n/a (pre-OP-01) | 1 / n/a |
| **Interim Post-Cutover** (`c52-r2-post`, `15:45Z`–`16:16Z`, `< 24h`) | `e242959` | 3 | 2,312 | 1,274 | 906 | 117 | 15 | 102 | 15 *(0 in combos)* | 15 | 0 | n/a (pre-OP-01) | 3 / n/a |
| **Latest QA-Verified Post Snapshot** *(`15:45Z`–`00:22Z`, `8.61h`, `< 24h`)*\*\* | `e242959` | 16 | 2,313 | 1,274 *(1,059 pure)* | 906 | 117 *(114 pure)* | 15 *(14 pure)* | 102 *(100 pure)* | 16 *(0 in combos)* | 16 | 0 | n/a (pre-OP-01) | 16 / n/a |
| **Post-Fix Offline Replay Preview** *(PR #92 `RS-FIELD-04`, `networkCalls = 0`)* | `855fce0` | Offline | 2,297 | 1,310 | 906 | 81 | 12 | 69 | 0 | 0 | 0 | n/a (offline) | Offline / n/a |
| **Retired `e242959` `>= 24h` window** *(pre-fix comparator; **not** a clean day)* *(closes `2026-11-29T15:45:47Z` / `22:45:47 giờ Việt Nam (UTC+7)`)* | `e242959` | `<TICKS>` | `<TOTAL>` | `<PRESENT>` | `<UNVERIFIABLE>` | `<ABSENT_TOTAL>` | `<ABSENT_IN_COMBO>` | `<ABSENT_OUT_COMBO>` | `<TRANSIENT>` | `<FLAP_TOTAL>` | `<FLAP_IN_COMBO>` | n/a (pre-OP-01) | `<ACTUAL>` / `<EXPECTED>` |
| **Clean Day 1** (`2026-11-30 giờ Việt Nam (UTC+7)` — first full day after `23:44:05` cutover) | `c1a5489` | `<TICKS>` | `<TOTAL>` | `<PRESENT>` | `<UNVERIFIABLE>` | `<ABSENT_TOTAL>` | `<ABSENT_IN_COMBO>` | `<ABSENT_OUT_COMBO>` | `<TRANSIENT>` | `<FLAP_TOTAL>` | `<FLAP_IN_COMBO>` | `<COUNT>` | `<ACTUAL>` / `<EXPECTED>` |
| **Clean Day 2** (`2026-12-01 giờ Việt Nam (UTC+7)`) | `c1a5489` | `<TICKS>` | `<TOTAL>` | `<PRESENT>` | `<UNVERIFIABLE>` | `<ABSENT_TOTAL>` | `<ABSENT_IN_COMBO>` | `<ABSENT_OUT_COMBO>` | `<TRANSIENT>` | `<FLAP_TOTAL>` | `<FLAP_IN_COMBO>` | `<COUNT>` | `<ACTUAL>` / `<EXPECTED>` |
| **Clean Day 3** (`2026-12-02 giờ Việt Nam (UTC+7)`) | `c1a5489` | `<TICKS>` | `<TOTAL>` | `<PRESENT>` | `<UNVERIFIABLE>` | `<ABSENT_TOTAL>` | `<ABSENT_IN_COMBO>` | `<ABSENT_OUT_COMBO>` | `<TRANSIENT>` | `<FLAP_TOTAL>` | `<FLAP_IN_COMBO>` | `<COUNT>` | `<ACTUAL>` / `<EXPECTED>` |

- *Row-sum & multi-tick reconciliation (verified):*
  - **Day 0:** `721 + 994 + 5 + 0 = 1,720`; `ABSENT` split `3 + 2 = 5`; combo-referenced models = `377` (`12 PRESENT`, `362 UNVERIFIABLE`, `3 ABSENT`, `0` flapping).
  - **Interim Post-Cutover (`c52-r2-post`):** `1,274 + 906 + 117 + 15 = 2,312`; `ABSENT` split `15 + 102 = 117`; combo-referenced models = `377` (`41 PRESENT`, `321 UNVERIFIABLE`, `15 ABSENT`, `0` flapping).
  - **\*\*Latest QA-Verified Post Snapshot (`16` ticks, `8.61h`):** Main columns report the definite-scan partition (`1,274 + 906 + 117 + 16 = 2,313`; combo-referenced `377 = 41 PRESENT + 321 UNVERIFIABLE + 15 ABSENT + 0 flapping`). On multi-tick windows, `1` `MIN_INTERVAL_SKIPPED` tick on provider `P22` added `1` transient unverifiable count to `218` models (`215` definite `PRESENT` + `3` definite `ABSENT`, including `M15` in combos); under strict all-ticks purity (`unverifiableCount = 0`), the row reconciles identically as `1,059 pure PRESENT + 906 pure UNVERIFIABLE + 114 pure ABSENT (14 in / 100 out) + 16 flapping + 218 mixed-with-skip = 2,313`.
  - **Post-Fix Offline Replay Preview (PR #92 / `855fce0`):** `1,310 + 906 + 81 + 0 = 2,297` (`+36 PRESENT`, `-36 ABSENT` including `-3` in combos `M02, M03, M04`, `0` change to `UNVERIFIABLE`, `CON_SONG_BAO_DONG_GIA = 0`).

### 11.2 `UNVERIFIABLE` Breakdown by Cause (Pure Counts Only)

#### A. By Recorded `field-report` Provider Error Code (`models.json` joined to `providers.json`)

| Cause Code | Day 0 (`0239c42`) Models / Providers | Interim Post (`e242959`, 3 ticks) Models / In-Combos / Providers | Latest QA-Verified Post Snapshot (`16` ticks) Models / In-Combos / Providers | Post `>= 24h` Models / Providers | Clean Day 1 Models / Providers |
| :--- | :---: | :---: | :---: | :---: | :---: |
| `key-encrypted` | 487 / 7 | 484 / 99 / 6 | 484 / 99 / 6 | `<M / P>` | `<M / P>` |
| `SHRINK-GUARD-BLOCKED` | 104 / 1 | 255 / 135 / 3 | 255 / 135 / 3 | `<M / P>` | `<M / P>` |
| `missing-param` | 88 / 1 | 126 / 46 / 2 | 126 / 46 / 2 | `<M / P>` | `<M / P>` |
| `unknown-prefix` | 315 / 11 | 41 / 41 / 5 | 41 / 41 / 5 | `<M / P>` | `<M / P>` |
| **Total `UNVERIFIABLE`** | **994 / 20** | **906 / 321 / 16** | **906 / 321 / 16** | **`<M / P>`** | **`<M / P>`** |

#### B. By C53-G2 Canonical Root-Cause Taxonomy (QA-Verified 16-Provider Split)

| C53 Canonical Root-Cause Bucket | Interim & Latest Post Providers (Total = 16) | Sanitized Provider IDs | `UNVERIFIABLE` Models Total (Total = 906) | `UNVERIFIABLE` Models Inside Combos (Total = 321) | Post `>= 24h` Providers / Models | Classification Ownership |
| :--- | :---: | :--- | ---: | ---: | :---: | :--- |
| `no list endpoint` | 2 | `P05, P06` | 126 | 46 | `<P / M>` | Upstream / provider capability (`missing-param`) |
| `auth error` | 0 | — | 0 | 0 | `<P / M>` | Local key / upstream auth |
| `429` | 0 | — | 0 | 0 | `<P / M>` | Upstream rate limit |
| `405` | 0 | — | 0 | 0 | `<P / M>` | Upstream HTTP method |
| `prefix missing from registry` | **4 true** *(5 raw)* | `P08, P13, P15, P16` *(+ `P25` raw)* | **37** *(41 raw)* | **37** *(41 raw)* | `<P / M>` | **RouterSync data gap** (document `<STATE_DIR>/providers.local.yaml` for custom prefixes; propose public aliases in `registry/providers.yaml`) |
| `other` | **10 true** *(9 raw)* | `P02, P04, P11, P12, P14, P17, P19, P20, P23, P25` *(excl. `P25` raw)* | **743** *(739 raw)* | **238** *(234 raw)* | `<P / M>` | Local encrypted keys (`6` providers: `484` / `99`), shrink-guard protection (`3` providers: `255` / `135`), plus `P25` local declaration without plaintext router row (`1` provider: `4` / `4`) |
| **Total** | **16** | **16 providers** | **906** | **321** | **`<P / M>`** | — |

- **`P25` true vs raw reconciliation:** Provider `P25` (`4` total / `4` in combos) emitted raw `errorCode = unknown-prefix` in `field-report` (yielding `5` raw `unknown-prefix` providers / `41` total / `41` in combos), but `P25` is already declared in `<STATE_DIR>/providers.local.yaml` and fell into that code path because one local router held no connection row while another held an encrypted row. Under true root cause, `prefix missing from registry` = `4` providers (`37` total / `37` in combos) and `other` = `10` providers (`743` total / `238` in combos); under raw `unknown-prefix` grouping, `prefix missing from registry` = `5` (`41` / `41`) and `other` = `9` (`739` / `234`). Both views reconcile identically to `16` providers / `906` total / `321` in combos.

---

## 12. C53 File Budget & RACI Governance Summary

- **File budget preserved (`9/10` files):** C53 sections were appended additively to `evidence/f1/REPORT.md` and `evidence/f1/NOTE.md`; `records.jsonl` and all `6` C52 `.out.txt`/`.err.txt` capture files remain byte-untouched (`SẠCH: 3 dòng`). Future `>= 24h` or Day 1–3+ capture records will open a new evidence package (`evidence/f2`) to stay strictly within the `<= 10` file ceiling.
- **Wave 3 RACI closure:**
  - **PR #92 (`RS-FIELD-04`):** QA `PASS` (`108/108` files, `1055/1055` tests, `4/4` mutations killed, `4/4` guards `0`), CTO `APPROVE`, PR CI `18/18 PASS`, squash-merged to `main` at `855fce0bb69b48d459fe14658a5ddc5d43107308` (`2026-11-29T10:51:53Z` / `17:51:53 giờ Việt Nam (UTC+7)`), `main` CI Run `46254391552` `completed / success` (`attempt: 1`).
  - **PR #93 (`FIELD-FINDINGS.md`):** QA `PASS`, CTO `APPROVE`, PR CI Run `46254461721` `completed / success` (`attempt: 1`), squash-merged to `main` at `c1a548939c048ddaf32c631c21dd0fd43688a162` (`2026-11-29T11:15:33Z` / `18:15:33 giờ Việt Nam (UTC+7)`), `main` CI Run `46256347831` `completed / success` (`attempt: 1`, verified at `2026-11-29T11:30:33Z` / `18:30:33 giờ Việt Nam (UTC+7)`).
- **Remaining gates:** Complete the `>= 24h` clean `e242959` baseline (closes `2026-11-29T15:45:47.668Z` / `22:45:47 giờ Việt Nam (UTC+7)`), keep read-only `observe` mode (`tokens = 0`, `applies = 0`), and maintain Tier-1 (`Bậc 1`) as **`BLOCKED`** until `3/3` consecutive full clean days are verified. *(Superseded by the C54 addendum in §13: the `e242959` window is a pre-fix comparator, not a clean day.)*

---

## 13. C54 addendum — post-fix cutover, precision units, coverage columns, clean-day reset

- **C54 H1 cutover (verified from the local lock and scheduler logs):** build `c1a548939c048ddaf32c631c21dd0fd43688a162` (`c1a5489`) took over at `2026-11-29T16:44:05.660Z` (`23:44:05 giờ Việt Nam (UTC+7)`); the lock records `buildCutoverAt` and driver `runTickIfDue` / `minIntervalMinutes = 15`. Last tick on the old `e242959` build: `2026-11-29T16:42:52.062Z`. The `e242959` window is archived as the **pre-fix ("trước sửa") comparator only** — it carried the open `RS-FIELD-04` defect, so it is **not** a clean day. Clean-day counter reset to `0/3` at cutover; the first full clean day is `2026-11-30 giờ Việt Nam (UTC+7)`.
- **Wording (C54 §1.1):** throughout this package the C53 verdict reads `có báo vắng nhầm, chưa có model nào bị gỡ` — the loop stayed in `observe` mode with `applies = 0`; `3` live combo-referenced models on `1` provider were wrongly tagged `ABSENT`. Earlier wording implying a removal is superseded; nothing was removed.
- **Precision unit (C54 §1.2):** primary figure is **unique-model precision `80.00% (12/15)`**; combo-level `11.11% (2/18)` is reported separately as the affected-combo radius (`16/18` combos). Step-level `64.44% (29/45)` is kept for traceability only.
- **Self-correction (C54 §1.4):** the earlier claim that a report was auto-exported at `07:00` is not repeated; this package records that no such export occurred.
- **Test count (C54 §1.5):** see §9.1.2 — `1055/1055` tests over `108/108` files are locally verified; the C51 figure `1,261` could not be located in local artifacts and is most likely a different package scope / counting method (unverified assumption, no evidence of dropped tests).
- **Coverage table (§11.1):** two columns added — verification-status changes (providers) and ticks actual/expected. The OP-01 gate lands on `feat/c54-h3-op01` (PR #94, `4d4de05`), so historical rows are marked `n/a (pre-OP-01)`; future rows carry `<COUNT>` and `<ACTUAL>/<EXPECTED>` placeholders, filled only after each day's read-only export. No threshold, removal rule, or policy changed.
- **C54 diagnosis (aggregate only):** `81` `ABSENT` models after the fix (`12` in combos / `69` outside). Near-match layers with at least one candidate: suffix `:free/-free/-latest/-preview` `32`, path prefix `1`, version suffix `1`; case / date / punctuation `0`. `34` models have at least one candidate; `3` hand-checked cases proved to be two different models and `31` still lack independent identity evidence → no `RS-FIELD-05` opened. `906` `UNVERIFIABLE` models remain (`321` in combos); policy `UNVERIFIABLE != ABSENT` unchanged.
- **Gate status:** Tier-1 (`Bậc 1`) remains `BLOCKED` — `0/3` clean days, H2 identity evidence incomplete, H3 PR #94 pending review/merge, H5 corrections recorded here, and the first post-cutover tick still to be verified. This package is read-only aggregate material, not a write-authorisation signal.

---

## 14. C55 addendum — J1 verdicts, J2 cross-frame gate, J3 observation continuity

- **J1 (31 remaining H2 cases, aggregate only):** verdicts `KHAC_MODEL = 6`, `KHONG_XAC_MINH_DUOC = 25`, `CUNG_MODEL = 0`. By suffix layer: `:free/-free/-latest/-preview` `6 KHAC_MODEL + 24 KHONG_XAC_MINH_DUOC`; provider path prefix `1 KHONG_XAC_MINH_DUOC`. By combo membership: in-combo `3 KHONG_XAC_MINH_DUOC`; out-combo `6 KHAC_MODEL + 22 KHONG_XAC_MINH_DUOC`. Including the `3` cases already proven in C54, the full `34`-case set is `9 KHAC_MODEL / 25 KHONG_XAC_MINH_DUOC / 0 CUNG_MODEL`. **No `RS-FIELD-05` opened.** Sources: cached raw provider catalog plus `1` read-only GET of the official model-list catalog (`475` entries); a second official catalog endpoint returned HTTP `403` and was not retried. `KHONG_XAC_MINH_DUOC` remains "unknown, not clean". This cross-check was performed by the CEO because the Data-AI and QA threads could not start; it is explicitly **not an independent QA verification** and must be redone when the QA bot can run.
- **J2 (PR #94, branch `feat/c54-h3-op01`):** added cross-frame carry of provider verification status. `evaluateProviderVerificationChanges` now accepts `priorStatus` and returns `latestStatus`; `field-report` reads the previous sibling frame's `summary.json` and exports `latestStatus` in the current one, so an `UNVERIFIABLE -> verifiable` flip at a frame boundary or build cutover still fires OP-01. No ninth bundle file: `FIELD_REPORT_BUNDLE_FILES` still emits exactly `8` files. Local verification: OP-01 test file `5/5`, C53 RS-FIELD-04 test file `5/5`, C49-T1/T2 field-report test file `6/6`, lint guards clean, `tsc --noEmit` clean. New commit `f33d822cf8a054a9778359718061fad4da27b71e`, pushed to the PR branch; PR #94 remains open. At report time PR checks showed `8 SUCCESS / 10 IN_PROGRESS`; no merge verdict recorded. CTO review, QA audit and Engineer reassignment all failed before any tool call because the bot threads were configured on an unsupported model (`gpt-6.2-sol` with a Codex/ChatGPT account). RACI approval is therefore **BLOCKED**, not granted; the CEO did not substitute a fake approval.
- **J3 (observation continuity):** the observe loop was not modified. Build `c1a5489` continues with `runTickIfDue`, 15-minute minimum interval. First tick inside `2026-11-30 giờ Việt Nam (UTC+7)`: `2026-11-29T17:13:01.801Z` (`00:13 giờ Việt Nam (UTC+7)`), `1` actual tick versus `~2` expected from `00:00` to `00:25` — the loop is stale-status driven with a 15-minute minimum, so the cadence is not a fixed wall-clock schedule. Invariants: `mode = observe`, `tokens = 0`, `applies = 0`, `apply-history.json` absent. Clean-day counter unchanged at `0/3`; first full clean day is `2026-11-30 giờ Việt Nam (UTC+7)`.
- **Gate status:** **not eligible for Tier-1** — `0/3` clean days, `25` J1 cases still `KHONG_XAC_MINH_DUOC`, no independent QA replay, CTO/QA RACI blocked by bot model configuration, and PR #94 not merged. Notion sync: not performed.

---

## 15. C56 addendum — in-combo label conflict, frame-selection fix, bot-model gate

- **K1 (3 in-combo cases, handled first):** the cases map to G1 sanitized labels `M05`, `M11`, `M14`. Official-source check used `1` model-list GET (`475` entries) plus public provider documentation pages; one documentation page returned HTTP `404` and one previously attempted official catalog endpoint returned `403`, and neither was rerouted. No source states that the paired names are the same model or an alias (alias target `null` on the pages that loaded). Verdict for all `3`: `KHONG_XAC_MINH_DUOC`; `0 CUNG_MODEL` → **no `RS-FIELD-05`**. Label correction, additive with the old value preserved: G1 `CHET_THAT -> CHUA_XAC_MINH` for `M05`, `M11`, `M14`; these cases join the Tier-1 blocking list until independent evidence exists. The `2` other in-combo near-match cases already proven `KHAC_MODEL` in C54 keep their `CHET_THAT` label, because a different near-match does not falsify the absent model's own dead status. The remaining `22` out-of-combo cases stay queued. This cross-check was done by the CEO, not by independent QA — see K3.
- **K2 (PR #94, commit `ab6e0d6`):** `readPriorVerificationStatus` now orders sibling frames by the `generatedAt` timestamp inside `summary.json` instead of folder name; malformed, missing or timestamp-less summaries are skipped; no ninth bundle file is written. Tests cover `ngay-9` / `ngay-10` / `ngay-11` plus a differently named frame, a boundary flip, the name-sorting mutation (turns the test red), and a malformed prior frame. Local verification: OP-01 test file `6/6`, C49-T1/T2 field-report test file `6/6`, lint guards clean, `tsc --noEmit` clean. Pushed to `feat/c54-h3-op01`; PR #94 remains open; CTO/QA RACI still blocked by K3.
- **K3 (bot-model gate):** no owner configuration change was observed in this run. The four roles (Data-AI, Engineer, QA, CTO) still could not be reached; the recorded root cause is an invalid thread model on the Codex/ChatGPT account — `gpt-5.6-sol` in the C54 QA attempt and `gpt-6.2-sol` in the C55 attempts. No key or credential is recorded here. Until the owner changes each bot's model and the team confirms a small read-only call, the labels "CEO cross-check, not independent QA" and "RACI approval blocked" remain in force; no approval is claimed.
- **Gate status:** **not eligible for Tier-1** — `0/3` clean days, `3` in-combo cases downgraded to unverified and now blocking, `22` out-of-combo cases unresolved, no independent QA replay, CTO/QA blocked, PR #94 not merged. Notion sync: not performed.

---

## 16. C56 final addendum — independent QA replay, CTO approval, model failover

- **K1 independent QA replay (verified):** the three in-combo near-match cases `M05`, `M11`, `M14` were re-checked by the QA bot on a healthy model, read-only, `tokens = 0`, `paidRequests = 0`. Verdicts `KHAC_MODEL = 3`, `CUNG_MODEL = 0`, `KHONG_XAC_MINH_DUOC = 0`. Sources: cached raw catalog plus `3` read-only public GETs (one official model list, one official variant-specification page, one aggregator list that returned a non-JSON shell and was not retried). No source states the paired names are the same model or an alias. **RS-FIELD-05 NOT triggered.** The G1 `CHET_THAT` label for these three cases is therefore CONFIRMED; the CEO-only interim label `CHUA_XAC_MINH` in §15 is superseded, with both statements preserved verbatim. The `2` other in-combo cases proven in C54 retain `CHET_THAT`. The `22` out-of-combo cases remain queued.
- **K2 CTO review (verified):** CTO returned `APPROVE` on PR #94 at `2026-11-30 00:55 giờ Việt Nam (UTC+7)`, read-only, with no merge, push or live write. Fresh verification at HEAD `ab6e0d6` in a clean worktree: OP-01 test file `6/6`, C49-T1/T2 field-report test file `6/6`, lint exit `0` (`761` files scanned, `0` personal paths), `tsc --noEmit` exit `0`; PR checks `18/18` pass, PR `OPEN` / `MERGEABLE`. The 8-file bundle ceiling, thresholds and removal policy are unchanged.
- **K3 model failover (verified from live telemetry):** two self-thread retries on the first model family failed at provider quota (reset `2026-12-18`) and are not counted as QA or CTO approvals. The four C56 roles were first moved to a light model on the default account; QA and CTO completed their assignments there just before that account's weekly pool reached `100%` (reset `2026-12-06`), while Data-AI's longer run was stopped by the same limit. `usage_limits` and `list_models` were read before any change: default account `100%` weekly, first backup pools `100%`, one secondary workspace `39.9%` weekly. QA and Data-AI were moved to that healthy secondary workspace on the same model, and read-back confirmed the change; Engineer and CTO were left untouched. New model used by each active role: QA `gemini-4-hydrogen`, Data-AI `gemini-4-hydrogen`. No key or credential is recorded here.
- **RACI state:** Engineer implementation `DONE` (commit `ab6e0d6`); independent QA K1 replay `DONE`; CTO `APPROVE` `DONE`; independent QA audit of PR #94 `PENDING` (re-dispatched on the healthy model); Data-AI out-of-combo check `PENDING` (re-dispatched); Ops merge `NOT DONE`. No approval is claimed where its evidence is absent.
- **Observation continuity:** the observe loop was not modified. Latest verified tick `2026-11-29T17:58:31.943Z` (`00:58 giờ Việt Nam (UTC+7)`); `4` actual ticks inside `2026-11-30 giờ Việt Nam (UTC+7)` so far, matching the stale-status 15-minute minimum cadence. `mode = observe`, `tokens = 0`, `paidRequests = 0`, `llmCalls = 0`, `applies = 0`. Clean-day counter unchanged at `0/3`; first full clean day is `2026-11-30 giờ Việt Nam (UTC+7)`.
- **Gate status:** **not eligible for Tier-1** — `0/3` clean days, `22` out-of-combo cases unresolved, QA audit of PR #94 and Ops merge outstanding, PR #94 not merged. Notion sync: not performed.

---

## 17. C56 RACI closure and second model failover

- **QA audit of PR #94 (verified):** independent QA returned `PASS` (`0 P0 / 0 P1 / 0 P2`) at `2026-11-30 01:10 giờ Việt Nam (UTC+7)`, read-only and offline, with zero repository, router, state or evidence edits. Fresh checks: OP-01 test file `6/6` exit `0`, field-report test file `6/6` exit `0`, lint exit `0` (`761` files, `0` secrets, `0` personal paths), `tsc --noEmit` exit `0`. Red-first: reverting to folder-name sort turned the OP-01 test red (`1 failed / 5 passed`); dropping `priorStatus` removed the flag (`3 failed / 3 passed`). The 8-file bundle ceiling is intact.
- **RACI state:** Engineer `DONE`, independent QA audit `PASS`, CTO `APPROVE` — the four RACI evidences required before merge are present; PR checks `18/18` pass and the PR is `MERGEABLE`. Ops merge was dispatched and had not executed at the time of this addendum. The live observe build is deliberately left unchanged until the current calendar day ends, per C55 J3.
- **Second model failover (verified from live telemetry):** the first healthy workspace reached `100%` weekly during the longer Data-AI run (`102` tool calls, `98` ok) and stopped it before a report could be produced. Before any change, `usage_limits` and `list_models` were read: Codex/ChatGPT `100%` (reset `2026-12-18`), default Gemini `99.3%` weekly, both remaining Pro workspaces `100%` weekly, and only the free account's shared Claude pool still had headroom (`69.9%`). Data-AI was moved to that distinct healthy account on `claude-sonnet-4-6`, and read-back confirmed the change. QA remains on the first failover workspace. No key or credential is recorded here.
- **Gate status:** **not eligible for Tier-1** — `0/3` clean days, `22` out-of-combo cases unresolved, PR #94 not yet merged at the time of this addendum. Notion sync: not performed.

---

## 18. C56 final closure — PR #94 merged, failover exhausted

- **PR #94 merged (verified):** squash-merged into `main` at `c65da0310525b1ccec2fe35cddda2f4777e682ca`, merged `2026-11-29T18:20:24Z` (`01:20:24 giờ Việt Nam (UTC+7)`); PR state `MERGED`, head before merge `ab6e0d6`; pre-merge checks `18/18` on run `46290885070`. The first post-merge `main` CI run is `46294664961`, still `in_progress` at the time of this addendum, so its final conclusion is **not yet verified**; a watch remains active. The live observe build was deliberately left unchanged; cutover to the merged build is deferred until the current calendar day ends (C55 J3).
- **Data-AI 22 out-of-combo cases — BLOCKED, not silently relabelled:** three distinct failover accounts were tried in sequence; each reached its weekly limit before the case list could be reported. Read-only quota telemetry shows every metered account at `>= 93%` or `100%`, with the earliest reset on `2026-12-01` and the Claude/Codex pools resetting on `2026-12-03` and `2026-12-18` (giờ Việt Nam, UTC+7); the remaining providers publish no quota telemetry and were not verified healthy. Per the one-pass-per-incident failover rule, no fourth blind switch was made. The only standing verdict for these `22` cases is the conservative CEO cross-check from C55 (`KHONG_XAC_MINH_DUOC`, `0 CUNG_MODEL`), which is explicitly **not** an independent confirmation. No `RS-FIELD-05` is opened.
- **Observation continuity:** `5` actual ticks inside `2026-11-30 giờ Việt Nam (UTC+7)` (`17:13`, `17:28`, `17:43`, `17:58`, `18:13` UTC), last tick `2026-11-29T18:13:49.562Z`; `mode = observe`, `tokens = 0`, `paidRequests = 0`, `llmCalls = 0`, `applies = 0`. Clean-day counter stays `0/3`; first full clean day is `2026-11-30 giờ Việt Nam (UTC+7)`.
- **Gate status:** **not eligible for Tier-1** — `0/3` clean days, `22` out-of-combo cases without independent confirmation, first `main` CI conclusion pending, and the observe build not yet cut over to `c65da03`. Notion sync: not performed.

---

## 20. C57 — cutover-safety diff, first main CI green, quota-safe hold

- **Cutover-safety diff (verified):** `git diff --name-only c1a5489..c65da03` returns exactly four paths: the field-test ladder runbook, `field-report.ts`, `provider-verification-status.ts`, and the OP-01 test file. There is no change in `tick.ts`, no `sync/` file other than `provider-verification-status.ts`, and no `core/` file. Therefore moving the observe loop to `c65da03` does **not** reset the clean-day counter, which continues from `0/3` set at the `c1a5489` cutover (`2026-11-29T16:44:05.660Z`). The live observe build is unchanged in this addendum. When cutover occurs, record its exact time and sha; if it flips any provider's verification status, cross-check that provider's `ABSENT` models before counting the day clean.
- **First post-merge `main` CI (verified):** run `46294664961` on merge commit `c65da03` completed with conclusion `success` (created `2026-11-29T18:20:26Z`, updated `18:29:31Z`). Together with the merge, the sha on `main` and the verifier `SẠCH: 3 dòng`, all four RACI evidences for CI closure are present. This is recorded from direct read-only inspection.
- **Quota-safe hold:** every metered bot account stays exhausted until `2026-12-01` or later (Codex until `2026-12-18`); no fourth model switch was attempted and no new bot work was dispatched. The observe loop is driven by the operating-system scheduler with `tokens = 0` and needs no bot. Daily `field-report` export is deferred until quota returns; `tick.log` in the state directory is the durable source and no data is lost by deferring the export.
- **Observation continuity:** `6` actual ticks inside `2026-11-30 giờ Việt Nam (UTC+7)` (`17:13`, `17:28`, `17:43`, `17:58`, `18:13`, `18:29` UTC), last `2026-11-29T18:29:03.558Z`, matching the stale-status 15-minute minimum cadence (~`6` expected). Latest tick: `mode = observe`, `tokens = 0`, `paidRequests = 0`, `llmCalls = 0`; `apply-history.json` absent, so `applies = 0`. Clean-day counter stays `0/3`; first full clean day is `2026-11-30 giờ Việt Nam (UTC+7)`.
- **Gate status:** **not eligible for Tier-1** — `0/3` clean days, `22` out-of-combo cases without independent confirmation, and the observe build not yet cut over to `c65da03`. Notion sync (Task #77): not performed.

---

## 21. C57 fresh re-verification — observe cadence advanced, gate unchanged

- **Re-check at 2026-11-30 02:29 giờ Việt Nam (UTC+7):** first post-merge `main` CI run `46294664961` reconfirmed `completed / success` on head `c65da03`; `git diff --name-only c1a5489..c65da03` still returns exactly the four expected paths (runbook, `field-report.ts`, `provider-verification-status.ts`, OP-01 test), with no `tick.ts`, no other `sync/` file and no `core/` file. Cutover to `c65da03` therefore still does not reset the day counter.
- **Observation continuity:** `10` actual ticks inside `2026-11-30 giờ Việt Nam (UTC+7)` (UTC `17:13`, `17:28`, `17:43`, `17:58`, `18:13`, `18:29`, `18:44`, `18:59`, `19:14`, `19:29`), last tick `2026-11-29T19:29:35.713Z`, matching the 15-minute stale-status cadence (~`10` expected). Latest tick: `tokens = 0`, `paidRequests = 0`, `llmCalls = 0`; `apply-history.json` absent, so `applies = 0`. Live observe build unchanged on `c1a5489`; live checkout `main` stays `e242959` with a clean worktree.
- **Quota-safe hold:** no fourth model switch and no new bot work dispatched. The `22` out-of-combo cases keep the conservative `KHONG_XAC_MINH_DUOC` label (`0 CUNG_MODEL`), which is explicitly not an independent confirmation. Notion Task #77: not synced. Evidence bundle remains `9` files; verifier `SẠCH: 3 dòng`.
- **Gate status:** **not eligible for Tier-1** — `0/3` clean days, `22` cases without independent confirmation, observe build not yet cut over to `c65da03`.


---

## 22. C58 — model tier counts, inactive-in-combo path, M5 screenshot cross-check

- **M1 (verified, read-only copy):** aggregate model-tier counts on the primary router: Tier A 432 (56 in-combo / 376 out), Tier B 32 (0 in-combo / 32 out), Tier C 1,682, UNKNOWN 175 (all in-combo). Distinct total 2,321. Combo steps 2,078 = A 499 / B 0 / UNKNOWN 1,579. ABSENT-and-disabled 23, PRESENT-and-disabled 0. Temporary `modelLock_*` entries 371 kept separate from disabled. No combo step currently references a disabled model. Version mismatch (installed 0.5.123 vs snapshot 0.5.119) drives the UNKNOWN share and is recorded; alias expansion gave 434 entries vs 432 distinct. Read against a byte-for-byte copy with `mode=ro`, `integrity_check=ok`; the live DB size and mtime were unchanged. Commit `2b97f51`, `evidence/f1`, 10/10 files, `[skip ci]`, no PR, no main change; aggregate-only guards clean.
- **M3 (independent QA, PASS on its own scratch clone of `c65da03`):** a real code path exists that can write a router-disabled (Tier B) model into `combo.models` as a plain addition without `ENABLE_MODEL`. Chain: upstream model-list ids are taken unfiltered; a `model_added` event is emitted; the reduce step copies it into `providers[p].added`; `computePlan` pushes it into `plan.adds` with no tier check; apply writes it into `combo.models`. The correct tier-aware path in `tick.ts` is bypassed. Synthetic fixture names only; 0 real provider/model/combo names, 0 secrets. Independent structural re-read of the same files confirmed no `resolveModelTier`/`disabledModels` reference anywhere on that path. Per the C58 stop rule, **RS-FIELD-06 (P0) is opened here and blocks Tier-1 until fixed**. M2 (add `COMBO_STEP_INACTIVE` read-only flag) is **NOT STARTED** - the Engineer run failed before any tool call with a server-unavailable error; QA did not perform M2. No fix, policy or threshold change is made in this ticket.
- **M4 (proposal only, no policy change):** because 0 combo steps currently reference a disabled model, the immediate exposure is latent rather than active; the 1,579 UNKNOWN steps from the version mismatch are the larger routing risk. Recommendation: keep report-only + `propose` mode for any inactive-model step, never auto-safe removal after a grace period - a temporarily disabled model must not be read as dead. Owner decides.
- **M5 (verified against owner screenshot and the read-only DB copy):** the provider page shows 16 available models and 8 disabled models with 4 active OAuth connections. The `disabledModels` row for that provider holds exactly 8 ids, matching the screenshot count 8=8 (0 mismatch). Second router remains observation-only; no cross-provider merge.
- **Gate status:** **not eligible for Tier-1** - RS-FIELD-06 open (P0), 0/3 clean days, 22 out-of-combo H2 cases still without independent confirmation, observe build not cut over to `c65da03`. Notion Task #77: not synced.

---

## 23. C60 — live-write forensics (N1), Router Sync re-measurement (N2), PR #95 audit (N3), RS-FIELD-06 remediation (N4), B3/B4 gates (N5), product gaps (N6)

### 23.1 N1 — forensics of the 2026-11-30 live combo write (read-only)

- **Authorization (verified, owner-directed):** an owner instruction in the same thread on 2026-11-30 asked to proceed with the combo update and to report back when finished. No literal confirmation-word line was found in the thread. The write bypassed the CLI guardrails (no `apply`, no consent grant, no `maintain apply`, no `rollback`): it was executed by direct database editing while the router apps were running. Owner-directed is therefore established; process compliance is not.
- **Before to after (measured from the live databases, read-only):**

| Item | Primary router (2 managed combos) | Secondary router (5 combos incl. 3 fixtures) |
| :--- | :--- | :--- |
| Combos before to after | 9 to 2 (7 deleted) | 10 to 5 (5 deleted; 3 fixtures kept untouched) |
| Steps in surviving combos | 231 to 231 (unchanged) | 251 to 251 (unchanged) |
| Combo strategy | round-robin to fallback | absent to fallback |
| Combo mapping rows | not applicable | 14 to 4 |
| `integrity_check` after write | ok | ok |

- **Write timeline (measured, UTC):** cleanup plus strategy write `05:01:09.675Z`; agent-combo rewrite `05:01:38.845Z`; dev-combo reorder write `05:15:51.8Z`; final dev-combo rewrite `05:16:35.4Z`. No row in either database carries a `05:04Z` timestamp, so the `12:04` label used in the brief does not match any recorded write; the whole write window is `12:01:09` to `12:16:35` in UTC+7.
- **Backup forensics (critical finding):** all 4 backup artifacts open and report `integrity_check=ok`, but none is a pre-write snapshot. The two "pre-write" labelled files were created at `05:01:09.758Z` and `05:01:09.770Z`, about 80 ms **after** the cleanup write, and the two "pre-reorder" copies at `05:16:19.52Z`, about 28 s **after** the reorder write. All four reproduce the post-write state exactly (primary router 2 combos / 462 steps; secondary router 5 combos / 508 steps / 4 mapping rows), and the 0-byte WAL sidecars carry no earlier data. Consequence: the pre-cleanup topology (9 to 2 combos, 10 to 5 combos, 14 to 4 mapping rows) is **not recoverable** from this backup set. Root cause: the snapshot file was produced after the write it was meant to protect, while its file-name label was stamped earlier in the same run. Rollback to the pre-write combo state is therefore **not available** from these artifacts (the older router-native backups predate this window and do not cover it). No rollback was attempted and none is self-executed: this is reported for owner decision only.
- **Cost exposure (name heuristic only, not price-verified):** 124 of 462 primary-router steps and 206 of 508 secondary-router steps carry a "free" marker in their label; 338 and 502 respectively remain unclassified. No pricing page was checked and no upstream paid-key inventory was verified, so these numbers are **not** a paid/free verdict.

### 23.2 N2 — Router Sync re-measurement on sha `2f554a2` (read-only)

- Build and measurement isolation: sha `2f554a2`, `pnpm build` exit 0, isolated worktree and state directory, live databases untouched, no chat-completion calls (model-list GET only).
- `status`: 2 routers, health ok, read-back `full` plus api-verified (secondary router) and `existence-only` (primary router), apply state verified, `validated=false`, 23 sync targets all `level=off`, `consentGranted=false`; combo inventory 5 (251, 251, 2, 2, 2) and 2 (231, 231) — unchanged from C59.

| Measurement | Primary router | Secondary router | All routers |
| :--- | ---: | ---: | ---: |
| `combos stale` rows | 241 | 261 | 502 |
| PRESENT | 94 | 2 | 96 |
| PRESENT-NORMALIZED | 0 | 118 | 118 |
| DISABLED | 0 | 0 | 0 |
| ABSENT | 24 | 126 | 150 |
| UNVERIFIABLE | 123 | 15 | 138 |

- `dead-models`: ABSENT-UNCONFIRMED 0, SUGGEST 0.
- `plan`: secondary router 508 steps and 507 keep, 1 planned deletion (the fixture combo that is absent from the rule set, reason "no longer defined in rules"), 2 BLOCKED HOLD (free-only rule, unknown pricing evidence), 1 SKIPPED (below `minSteps`); primary router 462 and 462 keep, 0 planned deletions, 3 SKIPPED. The planned deletion targets the same fixture combo that must never be deleted; it is reported only and was not executed.
- **False-ABSENT finding (new; stop condition hit):** the 24 primary-router ABSENT rows are not all real. Re-running the shipped classifier (`classifyComboStep`) against the shipped state reader on the same sha reproduces the reference counts exactly (241 rows; 94 / 0 / 0 / 24 / 123), and 18 of the 24 ABSENT rows carry a duplicated provider namespace inside the combo step. Stripping that duplicated namespace resolves **16** of them to models that are present in the router's own available-model set, so the effective ABSENT count is **8**, not 24. The existing normalisation only strips a `models/` prefix, and the last-segment rule is applied to the secondary router only — that same rule resolves exactly those 16 rows. Root cause is therefore a normalisation gap in the combo-step classifier, not upstream deprecation. **The false ABSENT classification is still present on the current build**, so the C60 stop condition is met: the classification path must be fixed before any deletion argument can use these rows. Candidate follow-up: `RS-FIELD-07` (not yet opened).

### 23.3 N3 — independent audit of the merged pilot-hardening PR (read-only)

- Scope: the merged pilot-hardening PR that closed the C48/S9 provenance, settlement and receipt-ledger blockers — 5 commits, 23 files, +3745/-136, base `c65da03`, merged into `main` as `2f554a2`. The pull request carries **no recorded reviewer approval** (`reviews` list empty), so the merge did not pass a GitHub-side independent approval gate; any other sign-off has to come from the independent-audit thread.
- **Q1 — tick behaviour.** The tick no longer re-derives removal proof at write time. Provenance fields (`sourceUrl`, `sourceRecordId`, `sourceLineageId`, `sourceShutdownDate`, `sourceDomainVerified`, `sourceSyntheticNotice`) are attached to the official-notice detection record and carried into the plan action, and each tick now writes an immutable per-plan artifact `archive/<planHash>.json` next to the overwritten `tick-plan.json`. Removal evidence is derived from the hashed plan action, and the plan-hash payload itself now includes the detection episode, the evidence id, the research-ledger source identity and the publication-to-plan chronology. Net effect: a receipt can no longer be bound to a newer ledger record than the plan it executed from, and swapping the removal proof changes the plan hash. The tick does not silently skip or defer a tick because of the new checks — it fails closed on the proof instead of settling it.
- **Q2 — apply-history ledger.** `packages/core/src/consent/apply-history.ts` grew by 260 lines and does change live-path behaviour, but only on the consent/apply/rollback/pilot-report path. New exported surface: `OrderedApplyHistoryReceipt`, `compareOrderedApplyHistoryReceipts`, `selectLatestApplyHistoryReceipts`, `applyHistoryReceiptIndicatesFailure`, `applyHistoryReceiptIsProposalOnly`, `applyHistoryReceiptIsRemovalLineage`, `ApplyHistoryTargetFailure`, `selectFailedApplyHistoryTargets`. Semantics: receipts are ordered by `(appliedAtMs, ledgerIndex)`; the latest receipt per logical target is selected before its rollback state is interpreted; a proposal-only receipt (a `propose` apply that removed nothing) can neither mask nor supersede a removal failure, not even after being marked `rolledBack`; a failed target stays failed until a later receipt **in the removal lineage** succeeds, and each logical target is counted at most once so one broken target cannot inflate the failure count; rolling back to an earlier snapshot/backup ref invalidates every receipt recorded from that ref onward in the append-only ledger. Coverage is real, not nominal: new 599-line `packages/core/test/c48-apply-history-integrity.test.ts`, plus 165-line `research-ledger.test.ts` and 1072-line `c48-provenance-hardening.test.ts`.
- **Q3 — impact on the four measurement commands: none.** None of `status.ts`, `combos-stale.ts`, `dead-models.ts`, `maintain.ts` or `maintain/plan.ts` imports the apply-history ledger, and the PR touched none of those files. The changed ledger is consumed by `apply.ts`, `apps.ts`, `field-report.ts`, `live-check.ts`, `pilot-report.ts` and `tick.ts`. Consequence: `status --json`, `combos stale`, `dead-models` and `plan --json` keep their pre-PR behaviour, so every N2 number in this report is unaffected by the PR. Caveat worth keeping in view: `apps.ts` — the pilot episode-settlement path — did change, so pilot and settlement verdicts are stricter than before.
- **Main CI run 1:** green. Run `46336156265` on `2f554a2` (push to `main`) concluded `success` with all 18 jobs `success`, including the `verify` matrix (ubuntu / macos / windows, node 22 and 24), `security audit`, `slow tests`, `ui` and the footprint jobs. No code-caused red.
- **Verifier:** clean. The CI `verify` jobs pass on every OS/node combination, and the live control-plane verifier snapshot reports `modelsVerified=794` with an empty `absentStableCandidates` list at the latest observe tick.
- **Independent-approval verdict (sign-off received):** the independent audit thread confirms the literal state on the platform: 0 reviews, 0 review comments, 0 issue comments, 0 requested reviewers, and the branch protection rule requires 0 approvals. Verdict: **`merge chưa qua duyệt độc lập`** — the merge did not pass an independent approval gate even though the platform permits it.
- **Additional findings from the independent sign-off (measured, read-only):**
  - a **silent-skip hole**: the auto-safe eligibility check failures are swallowed by an empty catch-and-continue in the tick, so an ineligible target can be skipped with no receipt, no inbox entry and no webhook. The receipt ledger therefore cannot prove that every candidate was either applied or refused.
  - `appendApplyReceipt` now raises a consent-validation error when the existing ledger is invalid, so a corrupted ledger stops the write instead of being extended.
  - `status --json` is the **only** read command that reads the apply-history ledger; a malformed ledger yields an empty valid-receipt list and disables the auto-safe verdict, so a broken ledger surfaces as "no valid receipts" rather than as an explicit error.
  - the local suite reported 3 failures that reproduce identically at the base commit, so they are pre-existing / environmental (one live-database hash condition, one process-spawn timeout, one host-only documentation test) and not caused by the audited PR.

### 23.4 N4 — P0 remediation RS-FIELD-06 (router-disabled models could be added to combos)

- **Defect (P0, confirmed):** the `maintain` path took the tracker candidate list (`model_added` → `providers[p].added` → `computePlan` → `plan.adds` → apply) and added the candidates to `combo.models` unfiltered. The tier / disabled-model gate existed only in the `tick` path, so a model the router had disabled (Tier B) could be planned and then written into a combo. The bypass did not need any consent gap — it was a missing filter on the write path.
- **First fix (commit `70855d4`, PR #97):** a shared tier module, a planner gate that emits a blocked reason instead of an add, and a fail-closed apply guard. CI attempt 1 on that commit was red, but the red was a runner timeout in two unrelated workflow-rehearsal tests (test timeouts of 20 s; neither test imports the maintain, plan, sync or model-tier modules); attempt 2 of the same run was fully green (18/18 jobs).
- **Independent review verdict on the first fix: REQUEST_CHANGES.** Three blocking findings, all reproduced independently:
  - **B1 — alias breadth.** The fix used a local disabled-model reader with a narrower provider-alias expansion than the authoritative core reader, so the same provider was addressable under two spellings and only one of them matched. Measured on live tracker data: of 1081 candidate model ids, 11 are router-disabled according to the authoritative reader, the narrow helper caught 10 and missed 1 — the candidate whose provider id differs from the router's UI alias for the same provider. Under the narrow helper that candidate was classified as a plain add.
  - **B2 — fail-open on indeterminate router state.** The narrow reader swallowed read errors and skipped a missing database, so an unreadable database degraded into "nothing is disabled" and the gate disappeared while the planner still produced adds.
  - **B3 — the secondary router was a no-op.** The gate was only loaded for one adapter, even though the secondary router is a supported maintain target and the core reader already derives that router's own disabled state (hidden / tombstoned custom models plus the radar model-state table).
- **Follow-up fix (commit `991a779`, same PR, branch only — no direct push to `main`):**
  - the maintain path now uses the authoritative core reader through one shared helper, so provider aliases expand in both directions and the secondary router's own disabled state is honoured;
  - the helper **fails closed**: an unsupported adapter, an unresolved / missing / unreadable database, a missing disabled-model evidence table (`kv` for the primary router, `key_value` for the secondary router), an unparsable disabled-model row, or any core diagnostic failure makes the router state indeterminate, and both the planner and the apply path then refuse with `MAINTAIN-REFUSED reason=router-state-indeterminate` instead of assuming an empty disabled set;
  - plan time and apply time use the same helper and the same verdict; apply re-reads the router state **after** the plan-hash comparison, so a model disabled in between still blocks the write, and a refused apply performs zero writes;
  - blocked reasons are lowercase (`model-disabled-needs-enable`, `model-tier-unknown-needs-configure`); the apply refusal keeps `reason=model-disabled` and adds `reason=model-tier-unknown`;
  - the historic `tick` reader is untouched and `tick` only re-exports it, so tick tier decisions do not move with this fix (verified by extracting both moved functions from the base commit and from the new module and comparing them: the reader is byte-equivalent after constant folding, and the tier resolver differs only in the return-type alias, which expands to the same four literal values);
  - the core package exports the provider-alias helpers so the CLI reuses the shipped registry instead of a local copy.
- **Verification (measured):**
  - new regression file: 11 of 11 pass (alias breadth, evidence-table refusal, secondary-router hidden model, plan/apply parity, apply refusal with zero write, indeterminate-state refusal, `models/` prefix normalisation, unresolvable id, plan-time read, secondary-router combo untouched);
  - 5 related suites: 77 of 77 pass (maintain read-back, maintain grant lifecycle, maintain plan, propose-gate, tick tiers);
  - typecheck of both packages: exit 0; package build: exit 0; lint and changed-file typecheck: clean;
  - **live read-only re-verification** (live databases, state directory copied to a temp dir so the live state directory was not touched): both routers load with an unambiguous state and **no** `router-state-indeterminate` refusal; the candidate that bypassed the narrow helper is now classified as "needs enable" instead of a plain add; a candidate that is not disabled is still a plain add, so the gate does not over-block; the secondary router's gate is active and its own disabled entries are seen;
  - **plan parity**: the sync plan on the fixed build reproduces the N2 tallies exactly — secondary router 508 steps and 507 keep with the same single planned deletion, the same 2 BLOCKED HOLD combos and the same 1 skipped candidate set; primary router 462 and 462 keep, 0 planned deletions, 3 skipped candidate sets. The fix therefore changes no plan outcome.
- **CI on the follow-up commit — one real regression, then green.** The first run of the follow-up commit (`46611675569`) was red on 9 of the 10 `verify` matrix jobs, all from the **same** failing test: `roundC3s` S0d. Root cause: that test builds a synthetic primary-router database containing only `combos` + `settings`, and the new fail-closed gate requires the disabled-model evidence table `kv`, so the maintain plan refused (`router-state-indeterminate`), no `PLAN-HASH` line was printed and the asserted plan hash was empty. The fix (commit `90b509f`) adds `CREATE TABLE kv (scope TEXT, key TEXT, value TEXT);` to that synthetic fixture only — no assertion was weakened, no production code changed, no guard was relaxed; the same fixture pattern already exists in the maintain read-back and maintain grant-lifecycle suites. **Final CI run `46622526234` on head `90b509f`: every job green except one.** The `verify` matrix is 10 of 10 green (ubuntu-latest, ubuntu-24.04-arm, macos-latest, windows-latest, windows-11-arm × node 22 and 24), and all 8 required contexts on `main` are green (`ui` and `slow tests` included). The full suite in that run is 223 test files / 1791 tests green, and the three suites that fail intermittently on this machine (`c48-h1-h2-latency-settle` 38 tests, `c49-t5-rehearsal-and-secrets` 2 tests, the OmniRoute serving-path read-back 7 tests) all pass on the same head in CI.
- **The single red job is `security audit`, and it is not caused by this PR.** Its log shows one critical advisory: `cross-spawn` vulnerable `>=7.0.0 <7.1.0`, patched `>=7.1.0`, path `@modelcontextprotocol/sdk>cross-spawn`, advisory GHSA-ghv9-86vm-4v8m, published 2026-12-01T02:58:48Z. The PR changes no dependency file (the dependency diff against the base commit is empty) and the lockfile pins `cross-spawn@7.0.6` through the SDK's `^7.0.5` range, so `main` is equally affected — the last green `main` run simply predates the advisory publication. `security audit` is **not** one of the 8 required contexts on `main` (6 `verify` matrix entries + `ui` + `slow tests`), and the repository only allows a dependency bump through a Dependabot group or a task that names it; the open Dependabot group PR does not move `cross-spawn` off 7.0.6, so this stays an **open upstream security follow-up**, recorded here rather than patched inside this P0 PR.
- **Second independent review verdict:** **APPROVE** — the second independent review of the follow-up head (`90b509f`) found all three blocking findings closed and no new defect: B1 alias breadth now uses one shared bidirectional expansion helper exported by the core reader and mirrored in the CLI lookup, so a candidate whose provider id differs from the router's own alias for the same provider is no longer classified as a plain add (live-measured: the two alias spellings of that candidate are both classified as needing enable, while a control candidate is still a plain add, so the gate does not over-block); B2 the router state now fails closed on every indeterminate case (unsupported adapter, unresolved path, missing database, unreadable database, missing evidence table, unparsable disabled row, core diagnostic failure) and both the plan step and the apply step refuse before any write; B3 the secondary router goes through the same reader and its own disabled entries are seen (live-measured on its database: 4 disabled entries, the hidden candidates classified as needing enable). The legacy `tick` reader is unchanged, the plan/add/remove sets and the plan hash payload are unchanged, and there is no dependency or lockfile change. The separate CTO + Ops sign-off returned the same verdict (CTO APPROVE, Ops READY) with the three blocking findings marked approved-fixed, both `tsc --noEmit` runs at exit 0, and the previously red local read-back suite re-run green 8 of 8 with a longer timeout — the earlier local failures were machine starvation, not logic. Remaining items are recorded as non-blocking follow-ups: the MCP apply path and `maintain create` still have no disabled-model gate, the programmatic plan-override seam is reachable only from in-process callers, the apply refusal vocabulary differs from the plan blocked-reason vocabulary, and a narrow plan-to-apply re-read window remains (mitigated by the snapshot and rollback that already exist).
- **Merge:** **merged** — PR #97 was squash-merged into `main` as `8307cd6c3fc395193cd594abd639bc378bb3bd0a` (2026-12-01T13:37:14Z), base `2f554a2`, 8 required contexts green. In the one permitted observe-loop cutover for both routers, the loop was switched to exactly that sha: the driver and the CLI were rebuilt together in the driver worktree at the merged commit, the loop source pinned the new build sha and the cutover timestamp `2026-12-01T14:05:13.479Z` (21:05 UTC+7 on 01/12), the scheduled task was stopped and restarted so the module-level constants were re-read, and the new lock records the new sha with a new process id. The first tick after the cutover ran in observe mode with paid requests, tokens and LLM calls all at zero; the apply-history ledger is still absent and no stop artifact exists. The clean-day counter therefore restarts from the next complete day: 02/12, 03/12, 04/12 (UTC+7), earliest Tier-1 after the end of 04/12.
- **Local suite on the follow-up commit:** the targeted local run showed the `roundC3s` regression described above plus three environment-sensitive suites; after the fixture fix `roundC3s` is 9 of 9 green and a combined run of the 6 maintain/tier suites is 82 of 82 green. The three remaining local failures are timeouts under local load (two rehearsal suites) and a localhost HTTP read-back assertion in the OmniRoute adapter suite; they do not import any module changed by this PR except through the shared tick module, whose two moved functions are behaviour-identical, and the same three suites pass in CI on the same head. They are therefore environmental, not PR-caused.
- **Caveats and open follow-ups (not blockers):** the apply path keeps a programmatic plan-override seam that is reachable only from in-process callers (no CLI flag exposes it), and the disabled-add guard still runs for it; the first fix's upper-case reason strings had no production consumer, so the rename to lowercase is cosmetic and non-breaking; the tier gate now runs **before** the free-only check, so a model that is both router-disabled and non-free is reported with the disabled reason instead of "not free" — the blocked-reason precedence changed while the add and remove sets did not; other write surfaces still lack the gate (the MCP apply path and `maintain create` with an explicit model list) and are recorded as follow-ups, not as part of this P0.

### 23.5 N5 — B3/B4 gates

- **B4 (context window at least 128k): scope-dependent.** Primary-router-only scope: 0 known, 0 below the threshold, 231 unknown. Wider cached-universe scope (408 chat models): 115 OK (28.2%), 14 below 128k (3.4%), 279 unknown (68.4%). Sources: router model-catalogue cache, live model-list `context_length`, catalogue snapshot, RouterSync L2 cache. Verdict: **PARTIALLY VERIFIED** — no context guarantee can be derived while 68.4% of the universe is unknown.
- **B3 (free-price evidence):** only one provider exposes a reachable public model-list endpoint; its 16 combo models resolve to 9 free-by-pricing-page, 7 unknown, 0 paid. Budget used: 1 of 5 in the primary scope, 3 of 5 in the wider scope. The other providers need an Authorization header and have no model-list API, so they return NO_MODEL_LIST_API. Verdict: **PARTIAL / UNKNOWN outside the reachable slice**. The free/paid counts in N1 are name heuristics and must not be read as price-verified.

### 23.6 N6 — product gaps and rule drift

- **RS-GAP-01 (design only; implement after the P0 fix):** a `combos adopt` flow that (1) takes a snapshot and records a `snapshotId` before any write, (2) requires the owner to type the confirmation word in their own terminal — the agent never types it, (3) marks the adopted combo in the RouterSync ledger, (4) has I5 block delete and edit of adopted combos in the plan, (5) emits a post-adopt plan/apply that carries the snapshot, a rollback path to that `snapshotId`, and a one-time ceiling with a record, (6) supports guard and full modes.
- **Rule drift 1 — the planner would delete a managed fixture combo:** the planner drops a combo that is absent from the rule set ("no longer defined in rules"). A managed combo must never be deleted for that reason; it has to be added to the rule set or exclusion list, or explicitly marked adopted. The affected fixture combo was left untouched in this cycle.
- **Rule drift 2 — the free-only rule blocks on unknown pricing:** 2 combos are held because the catalogue carries no price evidence while the free-only rule rejects unknown or metered entries. Either verify the price read-only or turn the free-only rule off — owner decision, no threshold change in this cycle.
- **Rule drift 3 — a skipped candidate set:** one candidate set is skipped because it has 0 candidates above `minSteps`. This is an owner decision; models must not be forced in.
- **`validated=false` on both routers:** read-back is `api-verified` on the secondary router and `existence-only` on the primary router (a database-only read is not a success). `validated=true` requires a real apply cycle that stores backup evidence in the apply-history ledger for both routers.

### 23.7 Gate status after C60

- **Not eligible for Tier-1 (Bậc 1):** RS-FIELD-06 (P0) is now merged into `main` as `8307cd6` and independently verified (two independent APPROVE verdicts), and the observe loop has been cut over to exactly that build in the one permitted cutover. What still blocks promotion: the false-ABSENT normalisation gap is still present on the current build, 22 out-of-combo cases still have no independent confirmation, and the clean-day counter is 0/3. The cutover happened on 01/12, so the counter restarts from the next complete day: clean days 02/12, 03/12, 04/12 (UTC+7), earliest Tier-1 after the end of 04/12.
- Notion sync: see the C60 addendum in `NOTE.md`.
