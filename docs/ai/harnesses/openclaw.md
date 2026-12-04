# OpenClaw — RouterSync Integration & Skill Guide

**Harness ID:** `openclaw`
**Display Name:** OpenClaw Autonomous Coding Agent
**Direction A Mode:** `report-only`
**MCP Support:** `supported: true` (`json5/jsonc` — `mcp.servers` in `~/.openclaw/openclaw.json`)
**Scheduler Support:** `gateway-heartbeat` (`zeroTokenScriptCapable: false` — use `os-scheduler-and-tick-if-due`)

---

## 1. MCP Server Registration

OpenClaw stores MCP servers inside `~/.openclaw/openclaw.json` under `mcp.servers`:

- **Native CLI install:**
  ```bash
  openclaw mcp add routersync -- node "/absolute/path/to/Router-Sync/packages/mcp-server/dist/index.js"
  openclaw mcp doctor
  ```
- **Lossless JSONC/JSON5 preview & merge:**
  ```bash
  pnpm routersync mcp install --client openclaw --print
  pnpm routersync mcp install --client openclaw --dry-run
  ```
- **Reload:** Run `openclaw mcp probe routersync` or reload via the OpenClaw Control UI (`/settings/mcp`).

---

## 2. Direction A Model Sync & Router Proxy Wiring (`report-only`)

OpenClaw uses `directionAMode: report-only` for inline catalog sync and consumes RouterSync-managed combos directly through `models.providers` and `agents.defaults.model`:
- Configure `models.providers.9router` (`http://127.0.0.1:20128/v1`) or `models.providers.omniroute` (`http://127.0.0.1:30128/v1`) using `${ENV_VAR}` references (never commit plaintext keys).
- Set `agents.defaults.model.primary` and `agents.defaults.model.fallbacks` to your ranked combos (e.g. `9router/9Router-Dev`, `9router/9Router-Agent`).

---

## 3. Adaptive User Interview Protocol (`<= 12` Questions)

When assisting a user with RouterSync inside OpenClaw:
1. Call `profile_interview` (`{}`) via MCP to inspect unanswered onboarding questions.
2. Ask **`<= 12` questions** in plain language (`8` core questions; up to `4` optional power-user questions).
3. Never request plaintext API keys or gateway tokens.
4. **Explicit `assumptions[]` & Zero Fabrication:**
   - Vague preference answers (`"idk"`, `"not sure"`) apply conservative defaults (`budget: "free-only"`, `automationLevel: "propose"`, `scanCycle: "daily"`) and record each assumption in `assumptions[]`.
   - Never fabricate factual inventory (`harnesses`, `routers`, `keyedProviders`, `favorites`, `allowList`).

---

## 4. Router Strategy & Combo Selection Workflow

1. Call `list_strategies` to inspect **9Router** (`fallback`, `round-robin`), **OmniRoute** (`priority`, `weighted`, `round-robin`), and **LiteLLM** (`fallbacks`, `simple-shuffle`, `least-busy`) capabilities.
2. Build combos with `2..12` chat steps (`2..15` for `free-only`), `0%` `DEAD`/`HANG` models, `0` non-chat specialist models, and cross-provider round-robin interleaving.
3. Because OpenClaw Gateway heartbeats invoke LLM turns, run background catalogue checks with 0 tokens via OS scheduler (`pnpm routersync schedule install --dry-run`) or MCP `tick_if_due`.

---

## 5. Standing Consent & Emergency Freeze Safety

- Default mode is **`propose`**.
- Enabling **`auto-safe`** requires **at least 1 completed `propose` apply with verified read-back**.
- Run `pnpm routersync freeze` at any time to immediately block all controlled writes.
