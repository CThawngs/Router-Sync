[English](#english) | [Tiếng Việt](#tieng-viet)

---

# RouterSync

[![CI](https://github.com/CThawngs/Router-Sync/actions/workflows/ci.yml/badge.svg)](https://github.com/CThawngs/Router-Sync/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node: >=22.12](https://img.shields.io/badge/Node-%3E%3D22.12-3fa66f.svg)](https://nodejs.org)
[![Version: 1.3.0](https://img.shields.io/badge/Version-1.3.0-brightgreen.svg)](CHANGELOG.md)

> Keeps model lists and combos in sync across LLM routers, agent harnesses and
> providers. Local-first, human-approved, zero inference tokens.

> [!NOTE]
> **`1.3.0`.** Every routine discovery, verification, planning, ranking, syncing,
> scheduled `tick`, `daemon`, `doctor`, `status`, `field-report`, `live-check`, and all 31 MCP tools
> spend **0 inference tokens** (enforced by `@routersync/core` outbound guard; only explicit opt-in
> `routersync combos probe --yes-spend-tokens` or `routersync router watch --combo <name>` sends live probes).
> Direct CLI write commands require an interactive TTY (`isTTY`) and manual entry of `chạy`, while
> policy-scoped automation (`tick --mode auto-safe` and MCP `apply_plan`) requires active standing consent
> or a single-use `planHash`-bound `ApprovalToken`, enforcing `backup -> atomic write -> read-back -> auto-rollback`
> plus an instant `freeze` kill-switch.

> [!NOTE]
> **Stable for the verified scope — v1.3.0.** Install by cloning from Git; there is no npm package. Back up your router config before any write.
> - **Run on real systems:** 9Router 0.6.x on Windows; proposal mode, adding free models (`auto-safe`) and removing unsupported models with evidence; no LLM calls, no tokens.
> - **Not yet verified on real systems:** OmniRoute, LiteLLM, writing to harnesses (Claude Code, Codex, Hermes Agent, OpenClaw, DeepSeek Harness, OpenCode and other BYOK agents), macOS and Linux (CI only).
> - **Defaults:** proposal-only mode. `auto-safe` is opt-in and needs a consent you type yourself; harness writes are off by default. Start in proposal mode.
> - **What counts as free:** input and output price must both be `$0`; no public price means not free. Providers that grant a free quota until a card is attached (Gemini, Groq, Cohere) only get a warning: check your billing card yourself (see `docs/PROJECT_PURPOSE.md`).

> [!NOTE]
> **Ổn định trong phạm vi đã kiểm chứng — v1.3.0.** Cài bằng cách clone từ Git; chưa có gói npm. Hãy sao lưu cấu hình router trước khi ghi.
> - **Đã chạy thật:** 9Router 0.6.x trên Windows; chế độ đề xuất, thêm model miễn phí (`auto-safe`) và gỡ model không còn hỗ trợ có bằng chứng; không dùng LLM, không tốn token.
> - **Chưa kiểm chứng trên hệ thống thật:** OmniRoute, LiteLLM, ghi vào harness (Claude Code, Codex, Hermes Agent, OpenClaw, DeepSeek Harness, OpenCode và các agent BYOK khác), macOS và Linux (chỉ có CI).
> - **Mặc định:** chế độ chỉ đề xuất. `auto-safe` là tùy chọn tự bật, cần consent do chính bạn gõ; ghi vào harness tắt mặc định. Nên bắt đầu ở chế độ đề xuất.
> - **Định nghĩa miễn phí:** giá vào và giá ra đều bằng `$0` mới tính là miễn phí; không có giá công khai thì không tính. Nhà cung cấp cho hạn mức miễn phí khi chưa gắn thẻ (Gemini, Groq, Cohere) chỉ bị cảnh báo: bạn tự kiểm tra thẻ thanh toán (xem `docs/PROJECT_PURPOSE.md`).

---

<a id="english"></a>

## English

### Overview

RouterSync is a local command-line tool and MCP server that keeps the model
lists of LLM routers (9Router, OmniRoute, LiteLLM) in sync with the combo definitions
you want, and with the agent harnesses that consume them (Claude Code, Codex,
Antigravity, Cursor, DeepSeek Harness, Hermes Agent, OpenCode, OpenMausBot,
OpenClaw, or any MCP client).

It reads a router database in read-only mode, asks each provider for its
public model list with a plain `GET /models`, compares the result with the
current combo, and produces a plan. Direct CLI writes require an interactive
terminal (`stdin`/`stdout` `isTTY`) and manual entry of the confirmation word
`chạy` (`--yes` is rejected), while policy-scoped writes (`tick --mode auto-safe`
and MCP `apply_plan`) require active standing consent or a single-use
`planHash`-bound `ApprovalToken` when `freeze` is inactive (within the
same-OS-user trust boundary documented below).

### Purpose

**Goal.** Stop hand-editing combo step lists in several routers at once, and
make every change reviewable before it happens.

**Benefits.**

- One declarative file (`config.yaml`) describes the routers and the combos (a legacy `routersync.yaml` in the working directory is also accepted by the loader). Each router entry in `config.yaml` must use a distinct adapter (e.g. one `9router` and one `omniroute`); multiple routers sharing the same adapter are rejected with a clear error. Optional `routers[].allowAutoSafeAdditions` defaults to `false`; set `allowAutoSafeAdditions: true` on the `omniroute` router entry in `config.yaml` when you want `tick --mode auto-safe` to automatically insert qualifying free models into OmniRoute combos.
- A plan shows exactly which steps are added, moved or dropped before anything
  is written.
- Every write is preceded by a snapshot and followed by a read-back.
- Model discovery costs zero inference tokens: only model listings are fetched.

### Main Features

- **Read-only scan** - reads the router database and the provider model lists.
- **Deterministic plan** - the same inputs always produce the same plan hash.
- **Ranking preview** - shows the new combo order without touching the router.
- **Verification** - labels every model across three layers (provider list,
  external catalogue, upstream notice).
- **Zero-token tracking** - `tick` watches the catalogues and writes to the
  inbox; it never calls a paid endpoint.
- **MCP server** - 31 tools (28 read-only, including `optimize_combo_for_intent` and `daily_digest_report`; plus `tick_if_due`, official-domain `submit_research`, and `planHash`-gated `apply_plan`).
- **Daemon and web UI** - a local read-only dashboard.

#### How it works

```text
  scan  ->  compare  ->  plan  ->  confirm  ->  backup  ->  narrow write  ->  read-back  ->  undo
   |          |           |          |            |             |                |           |
 GET /models  |      dry-run diff   type the    snapshot      only the        re-read    restore the
 with your    |      + plan hash    word on     the router   steps in        the router   previous
 own key      |                    a TTY       database     the plan        database    step list
```

#### Safety model

Only claims that the test suite proves are listed here.

| Rule | What it means |
|---|---|
| Read-only by default | `scan`, `plan`, `rank`, `verify`, `tick`, `daemon` never write to a router. |
| Human confirmation | `sync --apply`, `undo --apply`, `rank --apply` and `rollback --write` refuse to run when stdin is not a TTY, and then require the confirmation word typed by hand. |
| Backup before a write | A write snapshots the router rows it is about to change before the transaction. |
| Read-back after a write | After a write the router is read again through the same path it serves from. |
| Bounded undo | `undo` restores the step list of the newest sync backup; it does not invent a rollback of an unrelated change. |
| Zero inference tokens | 100% of routine scanning, `verify`, `plan`, `rank`, `sync`, scheduled `tick`, `daemon`, and all 31 MCP tools call `GET /models` and public catalogues only (`0` tokens, enforced by `@routersync/core` outbound guard). Only manual opt-in diagnostics (`routersync combos probe --yes-spend-tokens` with `max_tokens: 8`, or `routersync router watch --combo <name>`) send live probes. |
| Secrets stay local | API keys are read into memory, never printed, never written to a plan or a log (see [`SECURITY.md`](SECURITY.md) and [`PRIVACY.md`](PRIVACY.md)). |

> **Honest Threat Model Boundary (Same-OS-User Scope).** RouterSync's unified write gate (`WriteAuditContext` + single-use HMAC `ApprovalToken` + two-phase `apply-history.json` receipts) **blocks** accidental writes, inherited `ROUTERSYNC_ALLOW_LIVE_*` environment flags, direct `adapter.apply()` / `applyPlan()` bypasses, token replay, and cross-`planHash`/`target` reuse. It **does not block** a deliberate process running under the **same OS user** that reads `<STATE_DIR>/consent-signing.key` from disk to self-sign a token, mutates user-owned SQLite/config files directly, or spawns a pseudo-terminal (`PTY` / Windows `ConPTY` where `isTTY === true`) to feed confirmation input. Hardware/OS-level mitigations (OS keystore with user-presence gate, separate OS account ACLs for agents, and out-of-band native OS / WebAuthn confirmation) are documented as future design in [`docs/adr/ADR-C73-UNIFIED-WRITE-GATE.md`](docs/adr/ADR-C73-UNIFIED-WRITE-GATE.md) and are **not implemented yet**.

**Practical Operational Limitations** (full details in [`docs/known-issues.md`](docs/known-issues.md)):
- **Encrypted OmniRoute keys & OAuth providers:** Standalone `--router omniroute` cannot decrypt internal OmniRoute secrets (`SYNC-NOOP`); combined runs borrow matching cleartext keys from 9Router in RAM (`BORROWED-KEY`), while OAuth/custom-parameter providers stay `UNVERIFIABLE` (`0` false removals).
- **Unpriced catalog models (`PRICE_UNVERIFIED`):** Entries without public price rows (outside explicit `:free` variants) are retained fail-safe during `rank`.
- **`10%` per-round shrink cap:** Automated `rank` / `tick` pruning removes at most `10%` of steps per round (`30%` provider shrink guard on volatile upstream lists).
- **Background `tick` & SQLite backups:** Scheduled `tick` spends `0` tokens (`~20s–2m` wall time on low-RAM hosts, `15m` minimum interval gate, `5 x 5 MiB` log rotation), and pre-write full SQLite backups preserve all verified copies on disk by default (`0` automatic deletions unless explicit pruning is opted in by the project owner via `pruneBackups: true`, with read-only `planRouterBackupPrune` preview and `apply-history.json` pinning).

#### Install & Read-Only Quickstart
See [supported environments and scheduling](docs/ENVIRONMENTS.md) for platform-specific setup.

Using an AI Agent: clone this repository, paste the link to your agent, and ask it to read [`.agent/SETUP.md`](.agent/SETUP.md).

Requirements on every platform: **Node.js >= 22.12.0** and **pnpm >= 10.0.0**
(see [`docs/SETUP.md`](docs/SETUP.md) for the full step-by-step onboarding guide).
The SQLite driver (`better-sqlite3`) ships a prebuilt binary for macOS
(Intel and Apple Silicon), Linux (x64 and arm64) and Windows inside the npm
package, so **no C++ compiler and no manual build step is needed**. The
repository pins the package manager in `packageManager` and the Node version
in `.nvmrc`, so `corepack enable pnpm` picks the right one.

> **Note about the SQLite driver.** `pnpm install` prints an "Ignored build
> scripts: better-sqlite3" warning on purpose: the package ships the compiled
> binary for every supported platform, and building it from source would
> require a C++ toolchain. The warning is harmless.

**Windows (PowerShell)**

```powershell
node --version          # must be >= v22.12.0
corepack enable pnpm    # or: npm install -g pnpm@10
git clone https://github.com/CThawngs/Router-Sync.git
cd Router-Sync
pnpm install --frozen-lockfile
pnpm build
New-Item -ItemType Directory -Force "$env:APPDATA\routersync" | Out-Null
Copy-Item ranking.example.yaml "$env:APPDATA\routersync\ranking.yaml"
pnpm routersync init                              # create default config.yaml configuration
pnpm routersync doctor                            # Step 2: diagnose environment & routers
pnpm routersync combos stale --router 9router     # Step 3: inspect stale steps (9Router)
pnpm routersync combos stale --router omniroute   # Step 3: inspect stale steps (OmniRoute)
pnpm routersync scan                              # Step 4: read-only trial (0 tokens, 0 writes)
```

**macOS / Linux (Terminal)**

```bash
node --version          # must be >= v22.12.0
corepack enable pnpm    # or: npm install -g pnpm@10
git clone https://github.com/CThawngs/Router-Sync.git
cd Router-Sync
pnpm install --frozen-lockfile
pnpm build
mkdir -p ~/.config/routersync && cp ranking.example.yaml ~/.config/routersync/ranking.yaml
pnpm routersync init                              # create default config.yaml configuration
pnpm routersync doctor                            # Step 2: diagnose environment & routers
pnpm routersync combos stale --router 9router     # Step 3: inspect stale steps (9Router)
pnpm routersync combos stale --router omniroute   # Step 3: inspect stale steps (OmniRoute)
pnpm routersync scan                              # Step 4: read-only trial (0 tokens, 0 writes)
```

> **Running commands via `pnpm routersync`:** You can invoke any command using
> `pnpm routersync <command>` (for example `pnpm routersync doctor`) or via
> `node packages/cli/dist/index.js <command>`.
> *Note:* Running `pnpm doctor` triggers pnpm's own built-in environment
> diagnosis tool (which outputs nothing for RouterSync); always use
> `pnpm routersync doctor`.

**Example output:** The output depends on which router instances are currently running. For example, when OmniRoute is stopped and 9Router is running locally without a client key configured:

```text
[routersync] Scanned 2 router(s) from <config-path>:
  ✗ [omni] (omniroute) - Status: down (...) | Read-Back: db-only (degraded) | Combos: 0 | Models: 0
      Read-Back Info: Router API unreachable (fetch failed) - serving path unconfirmed, degraded to db-only
      Detail: fetch failed
  ✓ [nine] (9router) - Status: ok (...) | Read-Back: db-only (degraded) | Combos: 0 | Models: 0
      Read-Back Info: No client key configured. 9Router API requires browser session or NINEROUTER_CLIENT_KEY for /v1/models.
```

**Default router database locations:**

| Router | Platform / Environment | Default Database Path | Override Environment Variable |
|---|---|---|---|
| 9Router | Windows | `%APPDATA%\9router\db\data.sqlite` | `ROUTERSYNC_9ROUTER_DB` (or `${DATA_DIR}/db/data.sqlite` if `DATA_DIR` is set) |
| 9Router | macOS / Linux | `~/.9router/db/data.sqlite` | `ROUTERSYNC_9ROUTER_DB` (or `${DATA_DIR}/db/data.sqlite` if `DATA_DIR` is set) |
| OmniRoute | All platforms | `~/.omniroute/storage.sqlite` | `ROUTERSYNC_OMNIROUTE_DB` |

*Note: 9Router database resolution on macOS/Linux is documented from installation references and source code inspection, but has not yet been run on physical macOS/Linux hardware by the author.*

#### Set up with an AI agent

If you are handing this repo to an AI agent (Claude Code, Codex, Antigravity,
Cursor, DeepSeek Harness, Hermes, OpenCode, OpenMausBot, OpenClaw, Gemini CLI),
paste this single instruction:

> "Clone `<repo URL>`, read `AGENTS.md` and `SKILL.md`, set up RouterSync, and ask me before
> any decision."

The agent will run `pnpm routersync doctor --json`, follow `nextSteps`, and propose
read-only actions by default. Direct CLI write commands (`sync --apply`, `undo --apply`,
`rank --apply`, `rollback --write`, `apply --write`, `apps apply --write`) require an interactive `TTY`
and manual entry of `chạy`. By policy (`AGENTS.md` / `SKILL.md`), compliant agents never type
`chạy` for you; note that this is an instruction/policy boundary within the same OS user account
(`isTTY` blocks non-interactive pipes/CI, not a same-OS-user process deliberately spawning `PTY`/`ConPTY`
or reading `<STATE_DIR>/consent-signing.key`).

*Note: `routersync <command>` in this document is run via `pnpm routersync <command>`.*

#### CLI

| Command | What it does | Writes to a router? |
|---|---|---|
| `routersync init` | Write a starter `config.yaml`. | No |
| `routersync scan` | Read the router databases and the provider lists. | No |
| `routersync plan` | Compute the plan and print the diff. | No |
| `routersync status` | Show router health and read-back level. | No |
| `routersync doctor` | Diagnose the configuration. | No |
| `routersync verify` | Label every model across L1/L2/L3. | No |
| `routersync combos stale` | Inspect stale combo steps on `9router` or `omniroute`. | No |
| `routersync combos probe` | Dry-run combo probe preview (`0` tokens unless `--yes-spend-tokens` is explicitly passed). | No |
| `routersync router watch` | Sample router `/v1/models` latency & RSS (`0` tokens unless `--combo <name>` is passed). | No |
| `routersync apps inspect` | Inspect provider/model lists across supported AI agent apps. | No |
| `routersync apps drift` | Detect drift between agent app configs and router models. | No |
| `routersync live-check` | Verify live pilot prerequisites without writing. | No |
| `routersync field-report` | Export scrubbed read-only field diagnostics bundle. | No |
| `routersync consent` | Inspect or manage per-target standing consent (`propose` / `auto-safe` / `off`). | Policy state only |
| `routersync freeze` | Activate or clear the emergency write kill-switch. | Policy state only |
| `routersync add-plan --file <path> --expected-plan-hash <sha256>` | Preview a hash-locked 9Router model-registration and combo-insertion plan; `--apply` adds a write step that needs an interactive TTY and typing `chay`. | No (unless `--apply` + TTY + the word) |
| `routersync apply-plan` | Apply a reviewed, `planHash`-bound plan through the gated write pipeline (fails closed without TTY authorization, standing consent or `ApprovalToken`). | Only with `--apply` + TTY + the word |
| `routersync schedule install --interval-minutes 15 --mode auto-safe` | Install the OS scheduler job running `tick`; `--mode auto-safe` is accepted only after `routersync consent grant --level auto-safe` on a real TTY. | Scheduler entry only |
| `routersync tick` | One zero-token catalogue and inbox pass (`5 x 5 MiB` log rotation). | No (unless `auto-safe` consented) |
| `routersync rank` | Preview the new combo order. | No (unless `--apply`) |
| `routersync sync` | Plan and, with `--apply`, write. | Only with `--apply` + TTY + the word |
| `routersync undo` | Restore the step list of the newest sync backup. | Only with `--apply` + TTY + the word |
| `routersync rollback [id]` | Restore a persisted snapshot. | Only with `--write` + TTY + the word |
| `routersync daemon` | Run the local read-only daemon. | No |
| `routersync inbox list\|ack\|snooze` | Work with the notification inbox. | No |
| `routersync mcp install` | Print the MCP client configuration. | No |

#### MCP client configuration

RouterSync ships an MCP server with 31 tools (28 read-only diagnostic/schedule/intent tools, including `optimize_combo_for_intent` and `daily_digest_report`, plus `tick_if_due`, domain-verified `submit_research` and `planHash`-bound `apply_plan`). Paste this into an MCP
client (the path is the one you installed from):

```json
{
  "mcpServers": {
    "routersync": {
      "command": "node",
      "args": ["/absolute/path/to/routersync/packages/mcp-server/dist/index.js"],
      "env": {
        "ROUTERSYNC_STATE_DIR": "/absolute/path/to/state"
      }
    }
  }
}
```

#### Scheduling `tick`

`tick` reads model lists only, so a scheduled run costs **0 tokens**. Ready to
use samples live in [`examples/schedule/`](examples/schedule/):

| Platform | File |
|---|---|
| Windows Task Scheduler | `examples/schedule/windows-task-scheduler.xml` |
| macOS launchd | `examples/schedule/macos-launchd.plist` |
| Linux systemd timer | `examples/schedule/linux-systemd-timer.service` + `.timer` |
| Linux cron | `examples/schedule/linux-cron.txt` |

#### Troubleshooting

| Symptom | What to do |
|---|---|
| `Cannot open the router database at "..."` | The router database was not found. Copy the printed path into `config.yaml` under `routers[].db.path`, or set `ROUTERSYNC_9ROUTER_DB` / `ROUTERSYNC_OMNIROUTE_DB`. |
| `Configuration file not found at: ...` | Run `routersync init` or point `ROUTERSYNC_CONFIG` at your file. |
| `Write Execution Blocked ... stdin is not a TTY` | A write command needs a human. Run it in an interactive terminal. |
| `No ranking policy file at ...` | Copy `ranking.example.yaml` to the printed location. The tool still runs read-only, but every write path refuses while the file is missing. |
| `Failed to load better-sqlite3 native addon` | Rebuild the native module: `pnpm rebuild better-sqlite3`. |
| `SHRINK-GUARD-BLOCKED` in `status.json` or `PROVIDER` output | A provider model list shrank by more than the threshold (default 30%). The old catalog is preserved. Review the official provider model list to confirm genuine removals vs provider outage; if genuine, a human operator (not an agent) may reset the baseline by removing that provider's entry from `tick-catalog.json` or rerun with `--max-shrink-ratio`. |
| A provider shows `AUTH_ERROR` | The key in the router database is expired or invalid. RouterSync never prints the key. |

#### Documentation map

| Document | Content |
|---|---|
| [`docs/PROJECT_PURPOSE.md`](docs/PROJECT_PURPOSE.md) | Project purpose, zero-LLM loop, free-model definition, and quota policy |
| [`docs/USER-GUIDE.md`](docs/USER-GUIDE.md) | Complete bilingual guide for humans and all 10 AI coding agents |
| [`SKILL.md`](SKILL.md) | Universal AI Agent skill (`All AI Agent first`) and MCP quick reference |
| [`docs/SETUP.md`](docs/SETUP.md) | Prerequisites, New-User Read-Only Quickstart, and hook setup |
| [`docs/OPERATIONS.md`](docs/OPERATIONS.md) / [`docs/AGENT_RULES.md`](docs/AGENT_RULES.md) | Automated `auto-safe` operations runbook and strict AI agent rules |
| [`SECURITY.md`](SECURITY.md) | Security boundary, human-gated writes, and data-minimization contract |
| [`PRIVACY.md`](PRIVACY.md) | Local-first zero-telemetry design & data-handling facts (describes local design facts only; not legal advice, does not certify compliance) |
| [`TERMS.md`](TERMS.md) | MIT license context, user responsibility for third-party ToS, `routersync.com` non-affiliation, and "AS IS" disclaimers (operational facts only; not legal advice, does not certify compliance) |
| [`THIRD-PARTY-NOTICES.md`](THIRD-PARTY-NOTICES.md) | Permissive third-party open-source dependency notices |
| [`docs/low-resource.md`](docs/low-resource.md) | Low-resource mode, env vars, and tips |
| [`docs/WORKFLOW.md`](docs/WORKFLOW.md) / [`docs/WORKFLOW.vi.md`](docs/WORKFLOW.vi.md) | The daily workflow |
| [`docs/combos-probe.md`](docs/combos-probe.md) | Live combo probing, client-side `RequestBudget`, and usage reconciliation |
| [`docs/known-issues.md`](docs/known-issues.md) | Known issues and verified mitigations |
| [`docs/CI.md`](docs/CI.md) | CI handbook, `ci-watch` exit codes, and multi-surface audit tools |
| [`docs/ROADMAP.md`](docs/ROADMAP.md) | What is completed, planned, and deferred |
| [`docs/compat-matrix.md`](docs/compat-matrix.md) | Platform and feature matrix |
| [`docs/adapters/`](docs/adapters/) | Per-router and per-harness notes |
| [`docs/adr/`](docs/adr/) | Architecture decision records |
| [`docs/runbook/`](docs/runbook/) | Runbooks for the first apply |
| [`docs/security/`](docs/security/) | Daemon threat model |
| [`examples/schedule/`](examples/schedule/) | Ready-to-use schedule samples |
| [`docs/RELEASE-NOTES-v1.2.0.md`](docs/RELEASE-NOTES-v1.2.0.md) | `v1.2.0` release scope and known operational boundaries |
| [`CHANGELOG.md`](CHANGELOG.md) | Release notes |
| [`CONTRIBUTING.md`](CONTRIBUTING.md) | How to contribute |

### Conclusion

RouterSync is deliberately conservative: it reads, it plans, it asks, and only
then does it write - and it refuses to write at all when nobody is watching.
If you want to try it, run `routersync scan` first. It changes nothing.

### Disclaimer

RouterSync is not affiliated with, endorsed by or sponsored by 9Router,
OmniRoute, OpenAI, Google, Anthropic or any other provider. Product names and
logos belong to their respective owners and are used only to describe what
this tool talks to.

The software is provided "AS IS", without warranty of any kind, under the
[MIT licence](LICENSE). See [`PRIVACY.md`](PRIVACY.md), [`TERMS.md`](TERMS.md),
[`SECURITY.md`](SECURITY.md), and [`THIRD-PARTY-NOTICES.md`](THIRD-PARTY-NOTICES.md)
for full privacy, acceptable-use, security, and third-party license notices.

You are responsible for every write to your own router. RouterSync requires
human confirmation or explicit standing consent before it writes, and the
consequences of a write are yours.

Routine discovery, verification, planning, ranking, and `tick` call `GET /models`
with **your own API key** - the key already stored in your router database - and
read public catalogue pages (OpenRouter, models.dev, LiteLLM and provider
deprecation notices), spending **0 inference tokens** (chat/completion endpoints
are blocked by the outbound guard unless you explicitly run opt-in diagnostics
with `routersync combos probe --yes-spend-tokens` or `routersync router watch --combo`).

---

<a id="tieng-viet"></a>

## Tiếng Việt

### Tổng quan

RouterSync là công cụ dòng lệnh và máy chủ MCP chạy cục bộ, giữ danh sách
model của các router LLM (9Router, OmniRoute, LiteLLM) khớp với phần định nghĩa
combo bạn muốn dùng, và khớp với các agent harness tiêu thụ chúng
(Claude Code, Codex, Antigravity, Cursor, DeepSeek Harness, Hermes Agent,
OpenCode, OpenMausBot, OpenClaw, hoặc bất kỳ ứng dụng khách MCP nào).

Công cụ đọc database của router ở chế độ chỉ đọc, hỏi từng nhà cung cấp
danh sách model công khai bằng một lệnh `GET /models`, so sánh kết quả với
combo hiện tại, rồi lập kế hoạch. Các lệnh ghi CLI trực tiếp yêu cầu terminal
tương tác (`stdin`/`stdout` `isTTY`) và gõ tay từ xác nhận `chạy` (từ chối `--yes`),
còn thao tác ghi theo chính sách (`tick --mode auto-safe` và MCP `apply_plan`) yêu cầu
quyền đồng ý đứng đang hiệu lực hoặc `ApprovalToken` đơn dụng gắn `planHash` khi
`freeze` đang tắt (trong phạm vi ranh giới cùng người dùng hệ điều hành nêu dưới đây).

### Mục đích

**Mục tiêu.** Không phải sửa tay danh sách bước combo trong nhiều router,
và mọi thay đổi đều xem lại được trước khi xảy ra.

**Lợi ích.**

- Một tệp khai báo (`config.yaml`) mô tả router và combo (bộ nạp cấu hình vẫn nhận `routersync.yaml` ở thư mục làm việc nếu có). Mỗi router trong `config.yaml` phải dùng một adapter khác nhau (ví dụ một `9router` và một `omniroute`); cấu hình có nhiều router cùng adapter sẽ bị từ chối kèm lỗi rõ ràng. Cờ tùy chọn `routers[].allowAutoSafeAdditions` mặc định là `false`; đặt `allowAutoSafeAdditions: true` trên mục router `omniroute` trong `config.yaml` khi muốn cho phép `tick --mode auto-safe` tự động chèn các model miễn phí đủ chuẩn vào combo của OmniRoute.
- Kế hoạch cho biết chính xác bước nào được thêm, đổi vị trí hoặc bỏ.
- Mỗi lần ghi đều có bản sao lưu trước và đọc lại sau.
- Khám phá model không tốn token suy luận: chỉ lấy danh sách model.

### Tính năng chính

- **Quét chỉ đọc** - đọc database router và danh sách model của nhà cung cấp.
- **Kế hoạch xác định** - cùng đầu vào luôn cho cùng một mã băm kế hoạch.
- **Xem trước thứ hạng** - hiện thứ tự combo mới mà không đụng router.
- **Kiểm chứng** - gán nhãn cho mọi model qua ba tầng (danh sách nhà cung
  cấp, danh mục ngoài, thông báo ngừng hỗ trợ).
- **Theo dõi 0 token** - `tick` canh danh mục và ghi vào hộp thư báo.
- **Máy chủ MCP** - 31 công cụ (28 công cụ chỉ đọc, gồm `optimize_combo_for_intent` và `daily_digest_report`; cùng `tick_if_due`, nộp bằng chứng chính chủ `submit_research` và áp dụng gắn mã băm `apply_plan`).
- **Daemon và giao diện web** - bảng điều khiển cục bộ chỉ đọc.

#### Cách hoạt động

```text
  quét  ->  so sánh  ->   kế hoạch    ->   xác nhận   ->   sao lưu   ->   ghi hẹp   ->   đọc lại   ->   hoàn tác
   |          |              |                |              |              |              |              |
GET /models   |        chạy thử diff     gõ từ xác       chụp lại       chỉ ghi các     đọc lại       khôi phục
với khóa      |        + mã băm kế       nhận trên       database       bước trong      database      danh sách
của bạn       |        hoạch             terminal TTY    router         kế hoạch        router        bước cũ
```

#### Mô hình an toàn

Chỉ nêu những điều mà bộ kiểm thử chứng minh được.

| Quy tắc | Ý nghĩa |
|---|---|
| Mặc định chỉ đọc | `scan`, `plan`, `rank`, `verify`, `tick`, `daemon` không ghi vào router. |
| Cần người xác nhận | `sync --apply`, `undo --apply`, `rank --apply` và `rollback --write` từ chối chạy khi stdin không phải TTY, rồi yêu cầu gõ tay từ xác nhận. |
| Sao lưu trước khi ghi | Một lần ghi chụp lại những dòng router sắp thay đổi trước khi mở giao dịch. |
| Đọc lại sau khi ghi | Sau khi ghi, router được đọc lại qua đúng đường dẫn mà nó phục vụ. |
| Hoàn tác có giới hạn | `undo` khôi phục danh sách bước của bản sao lưu sync mới nhất. |
| 0 token suy luận | 100% tác vụ quét định kỳ, `verify`, `plan`, `rank`, `sync`, `tick`, `daemon` và cả 31 công cụ MCP chỉ gọi `GET /models` cùng danh mục công khai (`0` token, cưỡng chế bởi outbound guard của `@routersync/core`). Chỉ lệnh chẩn đoán chủ động khi người dùng truyền cờ tường minh (`routersync combos probe --yes-spend-tokens` với `max_tokens: 8` hoặc `routersync router watch --combo <name>`) mới gửi truy vấn thử. |
| Khóa ở lại máy bạn | Khóa API được đọc vào bộ nhớ, không in ra, không ghi vào kế hoạch hay nhật ký (xem [`SECURITY.md`](SECURITY.md) và [`PRIVACY.md`](PRIVACY.md)). |

> **Ranh giới mô hình đe dọa trung thực (cùng người dùng hệ điều hành).** Cổng ghi hợp nhất của RouterSync (`WriteAuditContext` + `ApprovalToken` HMAC đơn dụng + biên nhận 2 pha `apply-history.json`) **chặn được** ghi vô tình, kế thừa biến môi trường `ROUTERSYNC_ALLOW_LIVE_*`, gọi vòng qua `adapter.apply()` / `applyPlan()`, phát lại token hoặc dùng chéo `planHash`/`target`. Cổng này **không chặn được** tiến trình cố ý chạy dưới **cùng tài khoản hệ điều hành (same OS user)** có quyền đọc `<STATE_DIR>/consent-signing.key` để tự ký HMAC token, ghi thẳng tệp SQLite/cấu hình của người dùng, hoặc mở thiết bị đầu cuối giả lập (`PTY` / `ConPTY` khiến `isTTY === true`) để tự truyền chuỗi xác nhận. Các biện pháp giảm thiểu cấp hệ điều hành (kho khóa OS có xác thực hiện diện người dùng, tách tài khoản OS riêng kèm ACL cho tác tử, và xác nhận ngoài băng tần qua hộp thoại gốc OS / WebAuthn) mới ở mức **thiết kế định hướng, chưa triển khai mã nguồn** (xem [`docs/adr/ADR-C73-UNIFIED-WRITE-GATE.md`](docs/adr/ADR-C73-UNIFIED-WRITE-GATE.md)).

**Giới hạn vận hành thực tế** (chi tiết đầy đủ tại [`docs/known-issues.md`](docs/known-issues.md)):
- **Khóa mã hóa OmniRoute & nhà cung cấp OAuth:** Chạy lẻ `--router omniroute` không tự giải mã bí mật nội bộ của OmniRoute (`SYNC-NOOP`); chạy kết hợp sẽ mượn khóa rõ tương ứng từ 9Router trên RAM (`BORROWED-KEY`), còn các nhà cung cấp OAuth/tham số riêng giữ nhãn `UNVERIFIABLE` (`0` gỡ nhầm).
- **Model thiếu bảng giá (`PRICE_UNVERIFIED`):** Các mục chưa có dòng giá công khai (ngoài hậu tố `:free` tường minh) được giữ lại an toàn trong `rank`.
- **Trần thu hẹp `10%` mỗi vòng:** `rank` / `tick` tự động chỉ tỉa tối đa `10%` số bước mỗi chu kỳ (kèm chốt chặn sụt giảm `30%` cho danh sách nhà cung cấp biến động).
- **`tick` chạy nền & sao lưu SQLite:** `tick` tốn `0` token (`~20s–2m` trên máy ít RAM, cổng giãn cách tối thiểu `15` phút, xoay vòng `5 x 5 MiB` tệp log), và sao lưu SQLite trước khi ghi mặc định giữ nguyên toàn bộ các bản sao lưu trên đĩa (`0` xóa tự động cho tới khi chủ dự án bật cắt tỉa tường minh qua `pruneBackups: true`, kèm `planRouterBackupPrune` xem trước chỉ đọc và ghim `apply-history.json`).

#### Cài đặt & Dùng thử chỉ đọc (Quickstart)

Dùng AI Agent: clone repo, dán link cho agent và bảo nó đọc [`.agent/SETUP.md`](.agent/SETUP.md).

Yêu cầu giống nhau trên mọi nền tảng: **Node.js >= 22.12.0** và **pnpm >= 10.0.0**
(xem hướng dẫn từng bước đầy đủ trong [`docs/SETUP.md`](docs/SETUP.md)).
Thư viện SQLite (`better-sqlite3`) đi kèm bản dựng sẵn cho macOS (Intel và
Apple Silicon), Linux (x64 và arm64) và Windows ngay trong gói npm, nên
**không cần trình biên dịch C++ và không cần bước build thủ công**. Kho đã
ghim phiên bản trình quản lý gói trong `packageManager` và phiên bản Node
trong `.nvmrc`, nên `corepack enable pnpm` sẽ chọn đúng phiên bản.

> **Ghi chú về thư viện SQLite.** `pnpm install` in ra cảnh báo "Ignored
> build scripts: better-sqlite3" một cách có chủ đích: gói này đã kèm sẵn
> nhị phân biên dịch cho mọi nền tảng được hỗ trợ, và việc dựng lại từ mã
> nguồn sẽ đòi hỏi trình biên dịch C++. Cảnh báo này vô hại.

**Windows (PowerShell)**

```powershell
node --version          # phải là >= v22.12.0
corepack enable pnpm    # hoặc: npm install -g pnpm@10
git clone https://github.com/CThawngs/Router-Sync.git
cd Router-Sync
pnpm install --frozen-lockfile
pnpm build
New-Item -ItemType Directory -Force "$env:APPDATA\routersync" | Out-Null
Copy-Item ranking.example.yaml "$env:APPDATA\routersync\ranking.yaml"
pnpm routersync init                              # tạo tệp cấu hình config.yaml mặc định
pnpm routersync doctor                            # Bước 2: chẩn đoán môi trường & router
pnpm routersync combos stale --router 9router     # Bước 3: kiểm tra bước combo cũ (9Router)
pnpm routersync combos stale --router omniroute   # Bước 3: kiểm tra bước combo cũ (OmniRoute)
pnpm routersync scan                              # Bước 4: dùng thử chỉ đọc (0 token, 0 ghi)
```

**macOS / Linux (Terminal)**

```bash
node --version          # phải là >= v22.12.0
corepack enable pnpm    # hoặc: npm install -g pnpm@10
git clone https://github.com/CThawngs/Router-Sync.git
cd Router-Sync
pnpm install --frozen-lockfile
pnpm build
mkdir -p ~/.config/routersync && cp ranking.example.yaml ~/.config/routersync/ranking.yaml
pnpm routersync init                              # tạo tệp cấu hình config.yaml mặc định
pnpm routersync doctor                            # Bước 2: chẩn đoán môi trường & router
pnpm routersync combos stale --router 9router     # Bước 3: kiểm tra bước combo cũ (9Router)
pnpm routersync combos stale --router omniroute   # Bước 3: kiểm tra bước combo cũ (OmniRoute)
pnpm routersync scan                              # Bước 4: dùng thử chỉ đọc (0 token, 0 ghi)
```

> **Chạy lệnh qua `pnpm routersync`:** Bạn có thể gọi bất kỳ lệnh nào bằng
> `pnpm routersync <lệnh>` (ví dụ: `pnpm routersync doctor`) hoặc thông qua
> `node packages/cli/dist/index.js <lệnh>`.
> *Lưu ý:* Chạy `pnpm doctor` sẽ kích hoạt công cụ chẩn đoán môi trường nội
> bộ của pnpm (không xuất ra thông tin của RouterSync); hãy luôn dùng
> `pnpm routersync doctor`.

**Ví dụ đầu ra:** Kết quả hiển thị phụ thuộc vào router nào đang chạy trên máy của bạn. Ví dụ, khi OmniRoute đang tắt và 9Router đang chạy cục bộ nhưng chưa cấu hình khóa client:

```text
[routersync] Scanned 2 router(s) from <đường-dẫn-cấu-hình>:
  ✗ [omni] (omniroute) - Status: down (...) | Read-Back: db-only (degraded) | Combos: 0 | Models: 0
      Read-Back Info: Router API unreachable (fetch failed) - serving path unconfirmed, degraded to db-only
      Detail: fetch failed
  ✓ [nine] (9router) - Status: ok (...) | Read-Back: db-only (degraded) | Combos: 0 | Models: 0
      Read-Back Info: No client key configured. 9Router API requires browser session or NINEROUTER_CLIENT_KEY for /v1/models.
```

**Bảng đường dẫn cơ sở dữ liệu router mặc định:**

| Router | Hệ điều hành / Môi trường | Đường dẫn database mặc định | Biến môi trường ghi đè |
|---|---|---|---|
| 9Router | Windows | `%APPDATA%\9router\db\data.sqlite` | `ROUTERSYNC_9ROUTER_DB` (hoặc `${DATA_DIR}/db/data.sqlite` nếu có `DATA_DIR`) |
| 9Router | macOS / Linux | `~/.9router/db/data.sqlite` | `ROUTERSYNC_9ROUTER_DB` (hoặc `${DATA_DIR}/db/data.sqlite` nếu có `DATA_DIR`) |
| OmniRoute | Mọi nền tảng | `~/.omniroute/storage.sqlite` | `ROUTERSYNC_OMNIROUTE_DB` |

*Ghi chú: Đường dẫn 9Router trên macOS/Linux được xác định theo tài liệu và mã nguồn, chưa được tác giả chạy trên macOS/Linux thật.*

#### Cài đặt bằng AI Agent

Nếu bạn giao kho này cho một AI Agent (Claude Code, Codex, Antigravity, Cursor,
DeepSeek Harness, Hermes, OpenCode, OpenMausBot, OpenClaw, Gemini CLI), hãy gửi
câu lệnh duy nhất này:

> "Clone `<repo URL>`, đọc `AGENTS.md` và `SKILL.md`, cài đặt RouterSync, và hỏi tôi trước
> mọi quyết định."

Agent sẽ chạy `pnpm routersync doctor --json`, làm theo `nextSteps`, và mặc định đề xuất
các hành động chỉ đọc. Các lệnh ghi CLI trực tiếp (`sync --apply`, `undo --apply`,
`rank --apply`, `rollback --write`, `apply --write`, `apps apply --write`) yêu cầu terminal `TTY` tương tác
và gõ tay từ `chạy`. Theo quy tắc (`AGENTS.md` / `SKILL.md`), agent tuân thủ sẽ không bao giờ gõ `chạy`
thay bạn; lưu ý đây là quy tắc chính sách bên trong cùng tài khoản hệ điều hành (`isTTY` chặn đường ống
không tương tác/CI, không chặn được tiến trình cùng người dùng OS cố tình mở `PTY`/`ConPTY` hoặc đọc `<STATE_DIR>/consent-signing.key`).

*Ghi chú: `routersync <lệnh>` trong tài liệu này chạy bằng `pnpm routersync <lệnh>`.*

#### Bảng lệnh CLI

| Lệnh | Việc nó làm | Ghi vào router? |
|---|---|---|
| `routersync init` | Viết tệp `config.yaml` mẫu. | Không |
| `routersync scan` | Đọc database router và danh sách của nhà cung cấp. | Không |
| `routersync plan` | Lập kế hoạch và in ra khác biệt. | Không |
| `routersync status` | Hiện tình trạng router và mức đọc lại. | Không |
| `routersync doctor` | Chẩn đoán cấu hình. | Không |
| `routersync verify` | Gán nhãn mọi model qua L1/L2/L3. | Không |
| `routersync combos stale` | Kiểm tra bước combo cũ trên `9router` hoặc `omniroute`. | Không |
| `routersync combos probe` | Xem trước thăm dò combo chạy thử (`0` token trừ khi truyền rõ `--yes-spend-tokens`). | Không |
| `routersync router watch` | Lấy mẫu độ trễ `/v1/models` và RSS của router (`0` token trừ khi truyền `--combo <name>`). | Không |
| `routersync apps inspect` | Kiểm tra danh sách provider/model của các ứng dụng AI Agent. | Không |
| `routersync apps drift` | Kiểm tra độ lệch giữa cấu hình ứng dụng agent và model trong router. | Không |
| `routersync live-check` | Kiểm tra điều kiện sẵn sàng chạy thật (không ghi). | Không |
| `routersync field-report` | Xuất gói chẩn đoán thực địa chỉ đọc đã khử nhạy cảm. | Không |
| `routersync consent` | Xem hoặc quản lý quyền đồng ý đứng theo mục tiêu (`propose` / `auto-safe` / `off`). | Chỉ tệp chính sách |
| `routersync freeze` | Bật hoặc gỡ khóa khẩn cấp chặn mọi thao tác ghi. | Chỉ tệp chính sách |
| `routersync add-plan --file <đường dẫn> --expected-plan-hash <sha256>` | Xem trước kế hoạch đăng ký model và chèn combo cho 9Router, khóa bằng mã băm; thêm `--apply` để ghi, cần TTY tương tác và gõ `chay`. | Không (trừ khi `--apply` + TTY + từ xác nhận) |
| `routersync apply-plan` | Áp dụng kế hoạch đã duyệt, gắn `planHash`, qua luồng ghi có cổng (đóng an toàn nếu thiếu xác nhận TTY, quyền đồng ý đứng hoặc `ApprovalToken`). | Chỉ với `--apply` + TTY + từ xác nhận |
| `routersync schedule install --interval-minutes 15 --mode auto-safe` | Cài tác vụ lịch của hệ điều hành chạy `tick`; `--mode auto-safe` chỉ dùng được sau khi chạy `routersync consent grant --level auto-safe` trên TTY thật. | Chỉ mục lịch |
| `routersync tick` | Một vòng danh mục và hộp thư báo, 0 token (xoay vòng `5 x 5 MiB` tệp log). | Không (trừ mục tiêu bật `auto-safe`) |
| `routersync rank` | Xem trước thứ tự combo mới. | Không (trừ khi `--apply`) |
| `routersync sync` | Lập kế hoạch và, kèm `--apply`, ghi. | Chỉ khi `--apply` + TTY + từ xác nhận |
| `routersync undo` | Khôi phục danh sách bước của bản sao lưu sync mới nhất. | Chỉ khi `--apply` + TTY + từ xác nhận |
| `routersync rollback [id]` | Khôi phục một ảnh chụp đã lưu. | Chỉ khi `--write` + TTY + từ xác nhận |
| `routersync daemon` | Chạy daemon cục bộ chỉ đọc. | Không |
| `routersync inbox list\|ack\|snooze` | Xử lý hộp thư báo. | Không |
| `routersync mcp install` | In cấu hình máy chủ MCP cho ứng dụng khách. | Không |

#### Cấu hình máy chủ MCP cho ứng dụng khách

RouterSync cung cấp máy chủ MCP với 31 công cụ (28 công cụ chẩn đoán/lịch chạy/ý định chỉ đọc, gồm `optimize_combo_for_intent` và `daily_digest_report`, cùng `tick_if_due`, `submit_research` kiểm miền chính chủ và `apply_plan` gắn `planHash`). Dán đoạn này vào ứng dụng
khách MCP (đường dẫn là nơi bạn cài đặt):

```json
{
  "mcpServers": {
    "routersync": {
      "command": "node",
      "args": ["/absolute/path/to/routersync/packages/mcp-server/dist/index.js"],
      "env": {
        "ROUTERSYNC_STATE_DIR": "/absolute/path/to/state"
      }
    }
  }
}
```

#### Lịch chạy `tick`

`tick` chỉ đọc danh sách model, nên một lần chạy theo lịch tốn **0 token**.
Các mẫu dùng ngay nằm ở [`examples/schedule/`](examples/schedule/):

| Nền tảng | Tệp |
|---|---|
| Windows Task Scheduler | `examples/schedule/windows-task-scheduler.xml` |
| macOS launchd | `examples/schedule/macos-launchd.plist` |
| Linux systemd timer | `examples/schedule/linux-systemd-timer.service` + `.timer` |
| Linux cron | `examples/schedule/linux-cron.txt` |

#### Xử lý sự cố

| Triệu chứng | Cách xử lý |
|---|---|
| `Cannot open the router database at "..."` | Không tìm thấy database router. Dán đường dẫn được in ra vào `config.yaml` ở mục `routers[].db.path`, hoặc đặt `ROUTERSYNC_9ROUTER_DB` / `ROUTERSYNC_OMNIROUTE_DB`. |
| `Configuration file not found at: ...` | Chạy `routersync init` hoặc trỏ `ROUTERSYNC_CONFIG` vào tệp của bạn. |
| `Write Execution Blocked ... stdin is not a TTY` | Lệnh ghi cần có người. Hãy chạy trong terminal tương tác. |
| `No ranking policy file at ...` | Chép `ranking.example.yaml` tới vị trí được in ra. Công cụ vẫn chạy chỉ đọc, nhưng mọi đường ghi đều từ chối khi thiếu tệp này. |
| `Failed to load better-sqlite3 native addon` | Dựng lại module native: `pnpm rebuild better-sqlite3`. |
| `SHRINK-GUARD-BLOCKED` trong `status.json` hoặc dòng `PROVIDER` | Danh sách model của nhà cung cấp sụt giảm quá ngưỡng (mặc định 30%). Catalog cũ được giữ nguyên. Hãy đối chiếu danh sách chính thức của nhà cung cấp để phân biệt gỡ bỏ thật hay sự cố; nếu đúng là gỡ bỏ, người vận hành (không phải agent) có thể đặt lại baseline bằng cách xóa mục của nhà cung cấp đó trong `tick-catalog.json` hoặc chạy lại với `--max-shrink-ratio`. |
| Nhà cung cấp hiện `AUTH_ERROR` | Khóa trong database router đã hết hạn hoặc không hợp lệ. RouterSync không bao giờ in khóa. |

#### Bản đồ tài liệu

| Tài liệu | Nội dung |
|---|---|
| [`docs/PROJECT_PURPOSE.md`](docs/PROJECT_PURPOSE.md) | Mục đích dự án, vòng lặp 0-LLM, định nghĩa miễn phí và chính sách hạn mức |
| [`docs/USER-GUIDE.md`](docs/USER-GUIDE.md) | Cẩm nang toàn diện song ngữ cho con người và cả 10 AI Coding Agent |
| [`SKILL.md`](SKILL.md) | Bộ kỹ năng chuẩn chung (`SKILL.md`) cho mọi AI Agent và bảng tra cứu MCP |
| [`docs/SETUP.md`](docs/SETUP.md) | Điều kiện tiên quyết, Quickstart chỉ đọc cho người mới và cài đặt hook |
| [`SECURITY.md`](SECURITY.md) | Ranh giới bảo mật, cổng ghi cần người xác nhận và nguyên tắc không lưu khóa |
| [`PRIVACY.md`](PRIVACY.md) | Thông báo xử lý dữ liệu 0-telemetry (mô tả sự kiện thiết kế cục bộ, không phải tư vấn pháp lý, không chứng nhận tuân thủ) |
| [`TERMS.md`](TERMS.md) | Bối cảnh giấy phép MIT, trách nhiệm ToS bên thứ ba, không liên kết `routersync.com` và miễn trừ "NGUYÊN TRẠNG" (mô tả sự kiện thiết kế cục bộ, không phải tư vấn pháp lý, không chứng nhận tuân thủ) |
| [`THIRD-PARTY-NOTICES.md`](THIRD-PARTY-NOTICES.md) | Thông báo bản quyền các thư viện mã nguồn mở bên thứ ba |
| [`docs/low-resource.md`](docs/low-resource.md) | Chế độ tiết kiệm tài nguyên, biến môi trường và mẹo chạy |
| [`docs/WORKFLOW.md`](docs/WORKFLOW.md) / [`docs/WORKFLOW.vi.md`](docs/WORKFLOW.vi.md) | Quy trình dùng hằng ngày |
| [`docs/combos-probe.md`](docs/combos-probe.md) | Thăm dò combo thực tế, `RequestBudget` phía client và đối chiếu usage |
| [`docs/known-issues.md`](docs/known-issues.md) | Các vấn đề đã ghi nhận và biện pháp khắc phục |
| [`docs/CI.md`](docs/CI.md) | Sổ tay CI, mã thoát `ci-watch` và công cụ kiểm toán đa bề mặt |
| [`docs/ROADMAP.md`](docs/ROADMAP.md) | Các hạng mục đã hoàn thành, đang làm và hoãn sau v1 |
| [`docs/compat-matrix.md`](docs/compat-matrix.md) | Ma trận nền tảng và tính năng |
| [`docs/adapters/`](docs/adapters/) | Ghi chú theo từng router và harness |
| [`docs/adr/`](docs/adr/) | Biên bản quyết định kiến trúc |
| [`docs/runbook/`](docs/runbook/) | Runbook cho lần ghi đầu tiên |
| [`docs/security/`](docs/security/) | Mô hình đe doạ của daemon |
| [`examples/schedule/`](examples/schedule/) | Mẫu lịch chạy dùng ngay |
| [`docs/RELEASE-NOTES-v1.2.0.md`](docs/RELEASE-NOTES-v1.2.0.md) | Phạm vi phát hành `v1.2.0` và các giới hạn vận hành đã biết |
| [`CHANGELOG.md`](CHANGELOG.md) | Ghi chú phát hành |
| [`CONTRIBUTING.md`](CONTRIBUTING.md) | Cách đóng góp |

### Kết luận

RouterSync cố ý thận trọng: nó đọc, nó lập kế hoạch, nó hỏi, và chỉ sau đó
mới ghi - và nó không ghi gì khi không ai đang nhìn. Nếu bạn muốn thử, hãy
chạy `routersync scan` trước. Lệnh đó không thay đổi gì cả.

### Tuyên bố miễn trừ

RouterSync không liên kết với, không được 9Router, OmniRoute, OpenAI, Google,
Anthropic hay bất kỳ nhà cung cấp nào bảo trợ hay chấp thuận. Tên và logo sản
phẩm thuộc về chủ sở hữu tương ứng và chỉ được dùng để mô tả những gì công
cụ này kết nối tới.

Phần mềm được cung cấp "NGUYÊN TRẠNG", không kèm bảo đảm dưới bất kỳ hình
thức nào, theo giấy phép [MIT](LICENSE). Xem đầy đủ chính sách quyền riêng tư,
điều khoản sử dụng, bảo mật và bản quyền bên thứ ba tại [`PRIVACY.md`](PRIVACY.md),
[`TERMS.md`](TERMS.md), [`SECURITY.md`](SECURITY.md) và [`THIRD-PARTY-NOTICES.md`](THIRD-PARTY-NOTICES.md).

Bạn chịu trách nhiệm về mọi lần ghi vào router của chính bạn. RouterSync yêu cầu
người dùng xác nhận hoặc cấp quyền đồng ý đứng tường minh trước khi ghi, và hậu quả
của một lần ghi thuộc về bạn.

Các tác vụ khám phá, kiểm chứng, lập kế hoạch, xếp hạng và `tick` định kỳ gọi
`GET /models` bằng **khóa API của chính bạn** - khóa vốn đã nằm trong database
router của bạn - và đọc các trang danh mục công khai (OpenRouter, models.dev,
LiteLLM và trang thông báo ngừng hỗ trợ của nhà cung cấp), tiêu tốn **0 token suy luận**
(outbound guard chặn mọi endpoint chat/completion trừ khi bạn chủ động chạy chẩn đoán
tường minh với `routersync combos probe --yes-spend-tokens` hoặc `routersync router watch --combo`).
