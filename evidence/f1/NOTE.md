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

Transition matrix (collision-free `fullStep`, comparing pre tick 3 at 15:28:54.053Z — the first scan after `e242959` `dist` build completion at 15:28:25Z under the legacy loop following `0239c42` on pre ticks 1–2, prior to the 15:45:47Z `runTickIfDue` driver cutover — to the post-cutover 3-tick window): `PRESENT -> PRESENT` 1274; `UNVERIFIABLE -> UNVERIFIABLE` 906; `ABSENT -> ABSENT` 117; all four regression/cross transitions = 0; pre-only models = 0; post-only models = 15 (between `0239c42` pre tick 2 and `e242959` pre tick 3, three formerly `unknown-prefix` providers succeeded with live scans, resolving 620 `unverifiable` entries into 553 live `present` and 67 live `absent`, while all 906 remaining `unverifiable` entries stayed `unverifiable`).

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
