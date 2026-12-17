# Agent Rules for Working on RouterSync

> **Read [`docs/PROJECT_PURPOSE.md`](PROJECT_PURPOSE.md) first** so every change stays aligned with the project's purpose, zero-LLM routine loop, and free-model policy.

Plain, strict rules for any AI coding or operations agent working on this repository. Follow these literally.

## 1. Hard Write Boundaries

- **Never write to a live router, harness, or user config** (`<APPDATA>/9router`, `<HOME>/.omniroute`, `<STATE_DIR>`, or harness configs) without explicit confirmation from the project owner.
- **Never run `consent grant` or `schedule install`** unless the owner's current message contains an explicit written authorization naming the exact commands, target, level, and duration.
- **Never bypass TTY or confirmation gates** (`consent`, `chay`). Do not set bypass env vars, patch `dist`, or hand-edit `standing-consent.json`.
- **Never modify `<REPO>` or rebuild `<REPO>/packages/cli/dist`** while a scheduled live `tick` is running unless explicitly authorized. Do all PR work in a separate git worktree or isolated clone.

## 2. Pull Request and Merge Rules

- **Never merge a PR on your own.** Only merge when the owner gives an explicit merge instruction naming the exact PR number and conditions. Never use `--admin`.
- **Do not combine unrelated PRs.** Keep each PR scoped to its own branch, worktree, and non-overlapping file set.
- **Required PR workflow for code changes:**
  1. **Red-First commit:** Add failing tests first and record the red commit SHA and failing exit code.
  2. **Green commit:** Implement the fix/feature with zero edits to the test file in the green commit; record targeted test pass, `pnpm lint` (exit 0), and `pnpm typecheck:changed` (exit 0).
  3. **Independent QA mutation audit:** Kill every targeted mutant (`0` surviving) on the exact PR `HEAD` SHA and post a zero-leak audit comment on the PR citing that SHA.
  4. **CTO 5-axis review:** Post a zero-leak review comment on the exact PR `HEAD` SHA.
  5. **CI green:** All `18/18` CI check-runs must finish `completed` + `success` on that exact SHA.
- **Low-RAM rule (do not hang the host):** Check free RAM before heavy steps, run at most one Node task at a time, pass `RS_TEST_WORKERS=1`, run at most 3 vitest files per command, and never run the full test suite locally (let CI run the full matrix).

## 3. Handling CI Infrastructure Failures (macOS Queue / Runner Issues)

- When a CI job fails or stalls solely due to GitHub Actions infrastructure (such as `macos-latest` waiting in queue without receiving a runner, runner shutdown, or cache outage):
  1. Wait and inspect with `node tools/agent/ci-watch.mjs --sha <sha>`.
  2. Rerun failed jobs **at most once per HEAD SHA** (`gh run rerun <run-id> --failed`).
  3. **Never** use `--admin` to bypass an incomplete or red CI check.
  4. If the same job fails again or shows a code error, stop and fix the root cause.

## 4. Zero-Leak & Path Masking Rule

- **Never print or commit** real user paths, usernames, email addresses, API keys, tokens, or bcrypt hashes — in code, tests, docs, PR descriptions, review comments, issues, or chat reports.
- Always replace local paths with placeholders: `<HOME>`, `<REPO>`, `<STATE_DIR>`, `<APPDATA>`.
- Run `pnpm lint` (which enforces `no-secrets`, `no-personal-paths`, and `no-evidence-in-main`) before every push.

## 5. Three-Label Report Format and Common Mistakes

Every operational or milestone report must follow this exact structure:

```text
ĐÃ LÀM
1. <Một khẳng định kèm bằng chứng kiểm được: SHA, số PR, lệnh, mã thoát hoặc số đo.>
2. <Mục tiếp theo...>

CHƯA LÀM
1. <Việc chưa thực hiện hoặc đang chờ phê duyệt.>

KHÔNG LÀM ĐƯỢC
1. <Mục bị chặn kèm nguyên văn lỗi (đã che đường dẫn thật), hoặc ghi rõ không có mục nào bị chặn.>
```

Common formatting mistakes to avoid:
- Repeating the label (`ĐÃ LÀM:`) at the start of each numbered line instead of grouping under one uppercase header per label.
- Using markdown headings (`#`, `##`), bold (`**`), tables, emojis, overall status lines, or wrapping the whole report in a code fence.
- Exceeding 25 lines or writing unverified absolute claims such as "100% done" or "VERIFIED" instead of concrete evidence.
- Sending the report to a different conversation thread than the one where the task was assigned.
- Leaking real filesystem paths or usernames instead of `<HOME>`, `<REPO>`, `<STATE_DIR>`, `<APPDATA>`.
