# RouterSync Operations Guide

Short operational runbook for enabling, monitoring, extending, and recovering automated combo syncing (`auto-safe`). All examples use placeholders (`<REPO>`, `<STATE_DIR>`, `<APPDATA>`, `<HOME>`) — never commit real local paths or keys.

## 1. Enable Step 1 (`9Router-Agent`, 7 days)

On Windows, registering or updating the `\RouterSync` scheduled task requires an **Administrator** terminal (elevated PowerShell or Command Prompt).

```bash
cd <REPO>
node packages/cli/dist/index.js auto enable --target router:9router/9Router-Agent --days 7
```

`auto enable` runs `schedule install --dry-run` first to detect missing privileges early, then calls `consent grant` (type `consent`) and `schedule install --interval-minutes 15 --mode auto-safe` (type `chay`). If `schedule install` fails, the newly granted consent is revoked automatically.

Direct equivalent commands (when running manually in an Administrator terminal):

```bash
node packages/cli/dist/index.js consent grant --target router:9router/9Router-Agent --level auto-safe --days 7
node packages/cli/dist/index.js schedule install --interval-minutes 15 --mode auto-safe
```

## 2. Check Status, Stop, Revoke, and Renew

- **One-screen status (read-only, 0 network, 0 LLM):**
  ```bash
  node packages/cli/dist/index.js auto status
  ```
- **Emergency or planned stop (revokes all consents and removes the scheduled task):**
  ```bash
  node packages/cli/dist/index.js auto stop
  ```
  Manual fallback:
  ```bash
  node packages/cli/dist/index.js consent revoke --all
  node packages/cli/dist/index.js schedule uninstall
  ```
- **Consent expiration and renewal:** Each consent grant is time-boxed (default 7 days). When consent expires, scheduled `tick` automatically falls back to read-only `propose` mode (no router writes) until the owner explicitly renews via `auto enable` or `consent grant`.

## 3. Staged Rollout Ladder

Expand automation one target at a time:

1. **Step 1 — `router:9router/9Router-Agent`:** Enable for 7 days at `auto-safe` (15-minute `tick`). Verify clean observation at T0, T0+20m, and T0+24h.
2. **Step 2 — `router:9router/9Router-Dev`:** Enable only after Step 1 achieves **>= 24 clean hours** (`0` `AUTO-ROLLBACK`, `0` new `DIRECT_WRITE_DETECTED`, `frozen=no`, `llmCalls=0`, `tokens=0`, `paidRequests=0`, valid backups, and no unexpected step drops).
3. **Step 3 — OmniRoute targets:** Keep `allowAutoSafeAdditions: false` (default) until live verification proves read-back and safe addition behavior on an active OmniRoute instance.

## 4. Reading the Inbox (`<STATE_DIR>/inbox.json`)

| Entry tag | Meaning | Expected action |
|---|---|---|
| `AUTO-SAFE-APPLIED` | `auto-safe` wrote a qualifying free-model addition or matured removal and passed read-back. | Spot-check combo hash and receipt in `<STATE_DIR>/apply-history.json`. |
| `AUTO-SAFE-SKIPPED` | A candidate or target was skipped (e.g., missing consent, cap reached, or unverified). Should stay deduped and not grow unbounded. | Review reason if a consented target stays skipped unexpectedly. |
| `AUTO-SAFE-BLOCKED` | A write was blocked by a safety guard (shrink cap, price gate, consent invalid, or freeze). | Inspect the guard reason before retrying. |
| `AUTO-ROLLBACK` | Read-back failed after a write and RouterSync restored the pre-write snapshot automatically. | Stop automation (`auto stop`), inspect logs and backups before re-enabling. |
| `DIRECT_WRITE_DETECTED` | The live router combo changed outside RouterSync between ticks. | Confirm whether an operator edited the router manually; stop automation if unexpected. |

## 5. Emergency Freeze and Unfreeze

RouterSync enters `frozen=yes` when an operator runs `freeze` or when a critical safety invariant trips (such as repeated rollback or write-gate mismatch). While frozen, all automated writes are blocked.

- Freeze manually:
  ```bash
  node packages/cli/dist/index.js freeze --reason manual
  ```
- Inspect status and unfreeze only after verifying root cause and DB integrity:
  ```bash
  node packages/cli/dist/index.js consent status
  node packages/cli/dist/index.js unfreeze
  ```

## 6. Recovery from Backups and `undo`

Every controlled write snapshots the router database before modifying rows and records a receipt in `<STATE_DIR>/apply-history.json` (`readBackVerified`, `rolledBack`).

- **Bounded undo (restores the step list from the newest sync backup):**
  ```bash
  node packages/cli/dist/index.js undo --apply
  ```
- **Manual SQLite restore:** Stop the router process, verify the chosen backup file in `<APPDATA>/9router/db/` with read-only `PRAGMA quick_check;`, copy it back over `data.sqlite`, and restart the router.

## 7. Project Definition of "Free"

- A model is **free** when **both public input and output prices equal `$0`** (`$0/$0`), even if its name or ID does not contain the word `free`.
- Models with **no public pricing data** are **not** treated as free (`PRICE_UNVERIFIED`).
- **Provider free-tier / trial quota (e.g., Gemini, Groq, Cohere, and similar providers):** Providers whose public catalog lists non-zero prices while offering free usage within rate limits when no billing card is attached are treated as **free within quota**. Confirming that the provider account has no billing attached is the owner's responsibility; RouterSync may display an informational warning only and must never automatically remove or exclude these steps by default.
- **Quota exhaustion (`HTTP 429`) is not unhealthiness:** Rate limits or `HTTP 429` responses reflect temporary quota exhaustion, not a broken or deprecated model, and must never trigger automatic removal.

## 8. Network Exposure Warning (`9Router` on `0.0.0.0:20128`)

By default, local 9Router installations may bind to `0.0.0.0:20128` (all network interfaces) instead of loopback (`127.0.0.1:20128`). On shared networks, this can expose the local router port beyond the host machine.

Read-only check on Windows (suggestion only — any binding or firewall change is the owner's decision):

```powershell
netstat -ano | findstr :20128
```

If `0.0.0.0:20128` appears, consider restricting access via host firewall rules or binding 9Router to `127.0.0.1` in its own settings.

## 9. Scoped Live Router Write for Windows Scheduled `auto-safe` Tick

By owner decision (see [`docs/adr/ADR-C175-SCOPED-LIVE-ROUTER-WRITE-FOR-SCHEDULED-TICK.md`](adr/ADR-C175-SCOPED-LIVE-ROUTER-WRITE-FOR-SCHEDULED-TICK.md)), `routersync schedule install --mode auto-safe` on **Windows** sets `ROUTERSYNC_ALLOW_LIVE_ROUTER_WRITE=1` strictly inside the child tick process environment (`Environment("PROCESS")`) of the generated `run-tick-headless.vbs` wrapper.

- **Scope:** Applies **only** to the Windows scheduled task wrapper when installed in `auto-safe` mode. It is never set for `--mode propose`, never set at the Windows user/machine level, and never sets `ROUTERSYNC_ALLOW_LIVE_HOME_WRITE` (harness configs remain locked).
- **Non-Windows platforms (`cron`, `launchd`, `systemd`):** Unchanged — no live-write flag is written by `schedule install`.
- **Remaining safety layers:** The environment variable alone never authorizes writes; active HMAC-signed `auto-safe` consent, pre-write backups, read-back verification, auto-rollback, the 3-model per-cycle cap, the 10% shrink cap, and `freeze` all remain enforced.
- **How to disable:** Run `routersync auto stop` (revokes consent and removes the scheduled task and wrapper), `routersync schedule uninstall`, or reinstall the task in read-only mode with `routersync schedule install --interval-minutes 15 --mode propose`.
