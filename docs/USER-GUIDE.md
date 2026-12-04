[Tiếng Việt](#huong-dan-tieng-viet) | [English](#english-guide)

---

<a id="huong-dan-tieng-viet"></a>

# Cẩm Nang Toàn Diện RouterSync v1.0.0 (Cho Con Người & Mọi AI Agent)

Tài liệu này hướng dẫn từ A–Z cách cài đặt, vận hành giao diện Web, dùng dòng lệnh CLI, tự động hóa dọn model ngừng hỗ trợ **0 token**, và tích hợp RouterSync với toàn bộ **LLM Router** (`9Router`, `OmniRoute`, `LiteLLM`) cùng các **AI Coding Agent** (`Claude Code`, `Codex`, `Antigravity`, `Cursor`, `DeepSeek Harness`, `Hermes`, `OpenCode`, `OpenMausBot`, `OpenClaw`, `Grok Build`).

---

## Phần 1 — Dành Cho Con Người (Human Operators)

### 1.1. Cài đặt nhanh trong 3 phút (0 rủi ro, 100% chỉ đọc)

Yêu cầu: **Node.js >= 22.12.0** và **pnpm >= 10.0.0**.

**Trên Windows (PowerShell):**
```powershell
git clone https://github.com/CThawngs/Router-Sync.git
cd Router-Sync
corepack enable pnpm
pnpm install --frozen-lockfile
pnpm build
New-Item -ItemType Directory -Force "$env:APPDATA\routersync" | Out-Null
Copy-Item ranking.example.yaml "$env:APPDATA\routersync\ranking.yaml"
pnpm routersync init
pnpm routersync doctor
```

**Trên macOS / Linux:**
```bash
git clone https://github.com/CThawngs/Router-Sync.git
cd Router-Sync
corepack enable pnpm
pnpm install --frozen-lockfile
pnpm build
mkdir -p ~/.config/routersync && cp ranking.example.yaml ~/.config/routersync/ranking.yaml
pnpm routersync init
pnpm routersync doctor
```

### 1.2. Quy trình kiểm tra, xếp hạng và dọn model chết hằng ngày

1. **Quét danh sách model thật từ router & nhà cung cấp (0 token):**
   ```bash
   pnpm routersync scan
   pnpm routersync verify
   ```
2. **Phát hiện model đã ngừng hỗ trợ / lỗi thời trong các combo:**
   ```bash
   pnpm routersync combos stale --router 9router
   pnpm routersync combos stale --router omniroute
   ```
3. **Kiểm tra lệch cấu hình model trên các ứng dụng AI Agent cục bộ:**
   ```bash
   pnpm routersync apps inspect
   pnpm routersync apps drift
   ```
4. **Xem trước thứ tự xếp hạng mới và bản kế hoạch đồng bộ (Dry-Run):**
   ```bash
   pnpm routersync rank
   pnpm routersync plan
   ```
5. **Áp dụng thật (chỉ khi bạn đã xem diff và tự gõ từ xác nhận trên terminal tương tác):**
   ```bash
   pnpm routersync rank --apply
   pnpm routersync sync --apply
   ```
   - Mọi thao tác ghi đều tự động chạy chu trình: **Sao lưu ảnh chụp (`.bak`/snapshot) → Ghi nguyên tử (Atomic Write) → Đọc lại đường phục vụ (Read-Back) → Tự động hoàn tác nếu lệch**.
   - Cần quay lại ngay lập tức: chạy `pnpm routersync undo --apply` hoặc `pnpm routersync rollback --write`.
   - Cần khóa khẩn cấp mọi lệnh ghi: chạy `pnpm routersync freeze`.

### 1.3. Mở bảng điều khiển giao diện Web (Local Read-Only Dashboard)

RouterSync đi kèm giao diện Web chuẩn responsive (máy tính, tablet, điện thoại 320px+), hỗ trợ Sáng/Tối và Song ngữ Việt–Anh, chỉ lắng nghe trên `127.0.0.1` với CSP khóa chặt:

```bash
# Cửa sổ 1: Chạy daemon chỉ đọc cục bộ (127.0.0.1:3128)
pnpm routersync daemon

# Cửa sổ 2: Mở giao diện Web (http://127.0.0.1:3100)
pnpm ui:dev
```

### 1.4. Đặt lịch chạy ngầm tự động `tick` (0 Token, Xoay vòng Log 5 MiB)

`pnpm routersync tick` chỉ gọi `GET /models` và đối chiếu danh mục công khai nên tốn **0 token suy luận**, tự động giới hạn tệp `tick.log` ở mức **5 MiB** để không bao giờ làm đầy ổ cứng:

```bash
# Xem trước cấu hình lịch chạy cho hệ điều hành hiện tại
pnpm routersync schedule install --dry-run --json
```
Hoặc dùng các mẫu có sẵn trong [`examples/schedule/`](../examples/schedule/).

---

## Phần 2 — Dành Cho Các AI Agent & Coding Agent

### 2.1. Câu lệnh giao việc 1 dòng cho bất kỳ AI Agent nào

Dán nguyên văn câu sau vào **Claude Code, Codex, Antigravity, Cursor, DeepSeek Harness, Hermes, OpenCode, OpenMausBot hoặc OpenClaw**:

> *"Đọc tệp `AGENTS.md` và `SKILL.md` trong kho Router-Sync, chạy `pnpm routersync doctor --json` và `pnpm routersync scan`, kiểm tra model lỗi thời trên các router/app của tôi rồi báo cáo bảng đề xuất. Hỏi tôi trước mọi quyết định và không tự ý ghi."*

### 2.2. Bảng tích hợp chi tiết cho từng AI Agent / Coding Agent

Tất cả các agent đều dùng được máy chủ MCP 29 công cụ của RouterSync (`packages/mcp-server/dist/index.js`) và bộ kỹ năng chuẩn [`SKILL.md`](../SKILL.md):

| AI Agent / Harness | Tệp cấu hình MCP & Model | Lệnh cài nhanh / Xem đoạn cấu hình | Cơ chế đồng bộ Model |
|---|---|---|---|
| **Claude Code** | `~/.claude.json` (MCP)<br>`CLAUDE.md` (luật kho) | `pnpm routersync mcp install --client claude-code --print`<br>Hoặc: `claude mcp add --scope user routersync -- node "<REPO_ROOT>/packages/mcp-server/dist/index.js"` | `report-only` (Dùng qua MCP hoặc trỏ `ANTHROPIC_BASE_URL` vào proxy nếu dùng model tương thích Claude) |
| **OpenAI Codex** | `~/.codex/config.toml` (`[mcp_servers.routersync]`)<br>`AGENTS.md` | `pnpm routersync mcp install --client codex --print`<br>Hoặc: `codex mcp add routersync -- node "<REPO_ROOT>/packages/mcp-server/dist/index.js"` | `report-only` (Giữ các khóa cấp cao nhất nằm trên header `[table]` đầu tiên trong `config.toml`) |
| **Google Antigravity / Gemini CLI** | `~/.gemini/config/mcp_config.json`<br>`GEMINI.md` | `pnpm routersync mcp install --client antigravity --print` | `report-only` + Hỗ trợ Sidecar `builtin: "schedule"` chạy `tick` 0 token |
| **Cursor IDE & Cursor CLI** | `~/.cursor/mcp.json`<br>`.cursor/rules/routersync.mdc` | `pnpm routersync mcp install --client cursor --print` | `report-only` (Không sửa trực tiếp `state.vscdb` của Electron) |
| **DeepSeek Harness (`dsh`)** | `~/.dsh/profiles/desktop/cordis.patch.yml` | `pnpm routersync mcp install --client dsh --print` | **`write-adapter`** (Đồng bộ không mất chú thích vào `llm-pi-ai.config.providers.<id>.models[]`) |
| **Hermes Agent** | `%LOCALAPPDATA%/hermes/config.yaml` (Win)<br>`~/.hermes/config.yaml` (POSIX) | `pnpm routersync mcp install --client hermes --print`<br>Hoặc: `hermes mcp add routersync -- node "<REPO_ROOT>/packages/mcp-server/dist/index.js"` | **`write-adapter`** (Bảo toàn `#` comment YAML + hỗ trợ cron `no_agent: true` 0 token) |
| **OpenCode** | `~/.config/opencode/opencode.json` | `pnpm routersync mcp install --client opencode --print` | **`write-adapter`** (Cập nhật `provider.<id>.models` chuẩn JSONC, giữ nguyên key/baseURL/slot mặc định) |
| **OpenMausBot** | `~/.openmausbot/config.json` | `pnpm routersync mcp install --client openmausbot --print` | **`write-adapter`** (Chỉ quản lý `config.json`; tuyệt đối không chạm `bots.json` hay `routines.json`) |
| **OpenClaw** | `~/.openclaw/openclaw.json` (JSON5/JSONC) | `pnpm routersync mcp install --client openclaw --print`<br>Hoặc: `openclaw mcp add routersync -- node "<REPO_ROOT>/packages/mcp-server/dist/index.js"` | `report-only` + Trỏ `models.providers` vào `9Router` (`:20128/v1`) / `OmniRoute` (`:30128/v1`) & `agents.defaults.model.fallbacks` |
| **xAI Grok Bot / Grok Build** | `~/.grok/config.toml` (`grok` CLI cục bộ) | `pnpm routersync mcp install --client grok-bot --print` | `report-only` (Grok Bot Cloud chỉ nhận HTTPS MCP công khai; `grok` CLI dùng stdio TOML) |

### 2.3. Kết nối các AI Agent qua Proxy 9Router & OmniRoute

Để toàn bộ AI Agent tự động hưởng lợi từ danh sách combo đã được RouterSync lọc sạch model chết và xếp hạng thông minh:
- **9Router Proxy:** `http://127.0.0.1:20128/v1` (ví dụ combo `9router/9Router-Dev`, `9router/9Router-Agent`).
- **OmniRoute Proxy:** `http://127.0.0.1:30128/v1` (chiến lược `priority`, `weighted`, `round-robin`).
- **LiteLLM Proxy:** Dùng `pnpm routersync litellm inspect --config <path>` và `pnpm routersync litellm plan --config <path>` để cập nhật `model_list` & `router_settings.fallbacks` mà không làm mất chú thích YAML hay biến môi trường `os.environ/...`.

---

<a id="english-guide"></a>

# RouterSync v1.0.0 Master Guide (For Humans & All AI Coding Agents)

This guide covers end-to-end installation, the responsive local Web UI, daily CLI operations, zero-token scheduled model pruning, and integration across **LLM Routers** (`9Router`, `OmniRoute`, `LiteLLM`) and **AI Coding Agents** (`Claude Code`, `Codex`, `Antigravity`, `Cursor`, `DeepSeek Harness`, `Hermes`, `OpenCode`, `OpenMausBot`, `OpenClaw`, `Grok Build`).

---

## Part 1 — For Human Operators

### 1.1. 3-Minute Read-Only Setup

Prerequisites: **Node.js >= 22.12.0** and **pnpm >= 10.0.0**.

```bash
git clone https://github.com/CThawngs/Router-Sync.git
cd Router-Sync
corepack enable pnpm
pnpm install --frozen-lockfile
pnpm build
pnpm routersync init
pnpm routersync doctor
```

Copy `ranking.example.yaml` to `%APPDATA%\routersync\ranking.yaml` (Windows) or `~/.config/routersync/ranking.yaml` (macOS/Linux) when you are ready to customize ranking weights.

### 1.2. Daily Model Verification, Ranking & Pruning Loop

1. **Scan live routers & verify upstream catalogs/deprecations (0 tokens):**
   ```bash
   pnpm routersync scan
   pnpm routersync verify
   ```
2. **Check stale or retired combo steps:**
   ```bash
   pnpm routersync combos stale --router 9router
   pnpm routersync combos stale --router omniroute
   ```
3. **Inspect local AI agent configurations & model drift:**
   ```bash
   pnpm routersync apps inspect
   pnpm routersync apps drift
   ```
4. **Preview ranking & sync diff (dry-run):**
   ```bash
   pnpm routersync rank
   pnpm routersync plan
   ```
5. **Interactive human-approved write (backup -> atomic write -> read-back -> auto-rollback):**
   ```bash
   pnpm routersync rank --apply
   pnpm routersync sync --apply
   ```
   - Undo at any time with `pnpm routersync undo --apply` or `pnpm routersync rollback --write`.
   - Engage the instant write kill-switch at any time with `pnpm routersync freeze`.

### 1.3. Local Responsive Web Dashboard

```bash
pnpm routersync daemon   # Starts loopback read-only API on 127.0.0.1:3128
pnpm ui:dev              # Launches responsive bilingual dashboard on 127.0.0.1:3100
```

---

## Part 2 — For AI Agents & Coding Harnesses

### 2.1. One-Line Prompt for Any AI Agent

Paste into **Claude Code, Codex, Antigravity, Cursor, DeepSeek Harness, Hermes, OpenCode, OpenMausBot, or OpenClaw**:

> *"Read `AGENTS.md` and `SKILL.md` in this Router-Sync repository, run `pnpm routersync doctor --json` and `pnpm routersync scan`, inspect stale models across my routers and agent apps, and show me the plan before any decision."*

### 2.2. Per-Agent MCP & Model-Sync Reference

Run `pnpm routersync mcp install --client <id> --print` (or `--dry-run`) for any supported agent:
- `claude-code` -> [`docs/ai/harnesses/claude-code.md`](ai/harnesses/claude-code.md) (`~/.claude.json`, `CLAUDE.md`)
- `codex` -> [`docs/ai/harnesses/codex.md`](ai/harnesses/codex.md) (`~/.codex/config.toml`, `AGENTS.md`)
- `antigravity` -> [`docs/ai/harnesses/antigravity.md`](ai/harnesses/antigravity.md) (`~/.gemini/config/mcp_config.json`, `GEMINI.md`)
- `cursor` -> [`docs/ai/harnesses/cursor.md`](ai/harnesses/cursor.md) (`~/.cursor/mcp.json`, `.cursor/rules/routersync.mdc`)
- `dsh` -> [`docs/ai/harnesses/dsh.md`](ai/harnesses/dsh.md) (`~/.dsh/profiles/desktop/cordis.patch.yml`, lossless `write-adapter`)
- `hermes` -> [`docs/ai/harnesses/hermes.md`](ai/harnesses/hermes.md) (`~/.hermes/config.yaml`, lossless `write-adapter` + 0-token cron)
- `opencode` -> [`docs/ai/harnesses/opencode.md`](ai/harnesses/opencode.md) (`~/.config/opencode/opencode.json`, lossless `write-adapter`)
- `openmausbot` -> [`docs/ai/harnesses/openmausbot.md`](ai/harnesses/openmausbot.md) (`~/.openmausbot/config.json` only; `bots.json` & `routines.json` strictly untouched)
- `openclaw` -> [`docs/ai/harnesses/openclaw.md`](ai/harnesses/openclaw.md) (`~/.openclaw/openclaw.json` JSON5 `mcp.servers.routersync` + `models.providers` proxy failover)
- `grok-bot` -> [`docs/ai/harnesses/grok-bot.md`](ai/harnesses/grok-bot.md) (`~/.grok/config.toml` for local Grok Build CLI)
