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

| Window / Day | Event span (UTC) | Build | Ticks | Providers | Provider-scoped models (`fullStep`) | Anomalies (C / H / W / I) | Write / token invariants |
| :--- | :--- | :--- | ---: | ---: | ---: | :--- | :--- |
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

Within the pre-cutover 3-tick window, pre ticks 1–2 (`14:57:52.569Z` and `15:13:23.226Z`) ran on `0239c42`, after which the checkout fast-forwarded directly to `e242959` (`15:26:47Z`) and completed `dist` compilation at `15:28:25.000Z` before pre tick 3 (`15:28:54.053Z`, the first `e242959` scan under the legacy loop prior to the `15:45:47Z` `runTickIfDue` driver cutover). At pre tick 3, three formerly `unknown-prefix` providers succeeded with live catalogue scans (`okCount = 1` in pre, `3/3` in post), resolving 620 previously `unverifiable` entries into their live upstream catalogue states (553 `present`, 67 `absent`), plus 1 `absent -> present -> present` entry, while all 906 remaining `unverifiable` entries stayed `UNVERIFIABLE -> UNVERIFIABLE` (zero `UNVERIFIABLE` entries falsely coerced to `ABSENT`).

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
