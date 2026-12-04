# OpenClaw Adapter & Configuration Specification

This document records the verified official OpenClaw configuration specification (`~/.openclaw/openclaw.json`) and how RouterSync integrates with OpenClaw via MCP, router proxy endpoints, and zero-token OS scheduling.

---

## 1. Configuration File & Format (`openclaw.json`)
- **Evidence Tier:** `Tier B` (Verified against official OpenClaw documentation `openclaw.ai/docs`)
- **Config File Path:** `~/.openclaw/openclaw.json` (inspect active file via `openclaw config file`, validate via `openclaw config validate`).
- **Format:** **JSON5 / JSONC** (`//` comments and trailing commas supported).
- **Direction A Mode:** `report-only` (OpenClaw configures custom proxy endpoints under `models.providers` and ordered model failover chains under `agents.defaults.model`, rather than an inline per-provider catalog array).

---

## 2. MCP Server Integration (`mcp.servers`)
OpenClaw declares outbound MCP servers inside `~/.openclaw/openclaw.json` under `mcp.servers.<name>`:

```json
{
  "mcp": {
    "servers": {
      "routersync": {
        "command": "node",
        "args": ["/absolute/path/to/Router-Sync/packages/mcp-server/dist/index.js"]
      }
    }
  }
}
```

- **Native OpenClaw CLI:**
  ```bash
  openclaw mcp add routersync -- node "/absolute/path/to/Router-Sync/packages/mcp-server/dist/index.js"
  openclaw mcp status
  ```
- **RouterSync CLI (lossless JSONC/JSON5 merge with `.bak` backup + read-back):**
  ```bash
  pnpm routersync mcp install --client openclaw --print
  pnpm routersync mcp install --client openclaw --dry-run
  ```

---

## 3. Connecting OpenClaw to 9Router / OmniRoute Combos
Point OpenClaw's `models.providers` at your local 9Router (`http://127.0.0.1:20128/v1`) or OmniRoute (`http://127.0.0.1:30128/v1`) proxy and bind `agents.defaults.model` to your managed RouterSync combos:

```json
{
  "models": {
    "providers": {
      "9router": {
        "baseUrl": "http://127.0.0.1:20128/v1",
        "apiKey": "${NINEROUTER_API_KEY}"
      },
      "omniroute": {
        "baseUrl": "http://127.0.0.1:30128/v1",
        "apiKey": "${OMNIROUTE_API_KEY}"
      }
    }
  },
  "agents": {
    "defaults": {
      "model": {
        "primary": "9router/9Router-Dev",
        "fallbacks": [
          "9router/9Router-Agent",
          "omniroute/OmniRoute-Coding"
        ]
      }
    }
  }
}
```

---

## 4. Zero-Token Scheduling
OpenClaw's built-in `agents.defaults.heartbeat` wakes an LLM agent turn in the Gateway (which consumes tokens). For zero-token model tracking, pair OpenClaw with an OS scheduler (`pnpm routersync schedule install --dry-run`) and call the `tick_if_due` MCP tool on demand.
