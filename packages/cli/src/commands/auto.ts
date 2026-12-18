/**
 * packages/cli/src/commands/auto.ts
 *
 * Implements `routersync auto <status|enable|stop>` (C171 section 2).
 *
 *  - `auto status`: strictly read-only summary (0 writes, 0 network, 0 LLM).
 *  - `auto enable`: runs the EXISTING `consent grant` and `schedule install` handlers in order.
 *    Both confirmation prompts (`consent` and `chay`) and their TTY gates stay inside those
 *    handlers. This file has no flag, option or environment variable that skips a prompt.
 *  - `auto stop`: revokes all consents and uninstalls the schedule; one step failing never
 *    prevents the other from running.
 *
 * Every handler is injectable through `AutoDeps` so tests never touch real operating-system state.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  MAX_CONSENT_TTL_DAYS,
  STANDING_CONSENT_FILENAME,
  atomicWriteFileSync,
  buildDailyDigestReport,
  canonicalJsonStringify,
  parseTargetScope,
  readApplyHistory,
  readConsentSigningKeyIfPresent,
  readFreezeState,
  readStandingConsent,
  resolveControlStateDir,
  verifyHmacSha256Hex,
} from '@routersync/core';
import type { ConsentGrantOptions, ConsentRevokeOptions } from './consent.js';
import type { RunScheduleCommandOptions } from './schedule.js';
import { inspectSqliteBackupUsage, resolveBackupsDirForState } from '../sync/sqlite-backup.js';

export const AUTO_DEFAULT_TARGET = 'router:9router/9Router-Agent';
export const AUTO_DEFAULT_DAYS = 7;
export const AUTO_INTERVAL_MINUTES = '15';
export const AUTO_SCHEDULE_MODE = 'auto-safe';

// C175: kept as plain strings (not imported from schedule.ts) so `auto status` never loads the scheduler module.
const LIVE_ROUTER_WRITE_ENV_NAME = 'ROUTERSYNC_ALLOW_LIVE_ROUTER_WRITE';
const WINDOWS_WRAPPER_FILE_NAME = 'run-tick-headless.vbs';

const INBOX_CATEGORIES = [
  'AUTO-SAFE-APPLIED',
  'AUTO-SAFE-SKIPPED',
  'AUTO-ROLLBACK',
  'DIRECT_WRITE_DETECTED',
  'AUTO-SAFE-BLOCKED',
  'AUTO-SAFE-NOT-RUN',
] as const;

const MAX_NOT_RUN_REASONS_SHOWN = 3;

export interface ScheduleSnapshot {
  installed: boolean;
  os: string;
  taskName: string;
  detail: string;
  mode?: string | undefined;
  intervalMinutes?: number | undefined;
  lastRun?: string | undefined;
  lastExitCode?: number | undefined;
}

export interface ComboStepInfo {
  name: string;
  /** Price label such as `PAID`, `FREE-BY-PRICE` (only when existing read-only data exposes it). */
  label?: string | undefined;
  /** Layer-2 list price (only when existing read-only data exposes it). */
  l2Price?: number | undefined;
}

export interface AutoScheduleRequest {
  action: 'install' | 'uninstall';
  dryRun?: boolean | undefined;
  intervalMinutes?: string | undefined;
  mode?: string | undefined;
  stateDir?: string | undefined;
}

export interface AutoDeps {
  stateDir?: string | undefined;
  backupsDir?: string | undefined;
  platform?: NodeJS.Platform | undefined;
  out?: ((line: string) => void) | undefined;
  err?: ((line: string) => void) | undefined;
  /** `true` = elevated, `false` = not elevated, `null` = cannot be determined on this platform. */
  isAdministrator?: (() => boolean | null) | undefined;
  consentGrant?: ((options: ConsentGrantOptions) => Promise<void>) | undefined;
  consentRevoke?: ((options: ConsentRevokeOptions) => Promise<void>) | undefined;
  /** Runs the existing schedule handler. Resolves `true` when it finished without error. */
  runSchedule?: ((request: AutoScheduleRequest) => Promise<boolean>) | undefined;
  scheduleQuery?: (() => ScheduleSnapshot | Promise<ScheduleSnapshot>) | undefined;
  readComboSteps?: ((target: string) => Promise<ComboStepInfo[] | null>) | undefined;
}

export interface AutoStatusOptions {
  stateDir?: string | undefined;
  backupsDir?: string | undefined;
  backupWarnMaxFiles?: number | undefined;
  backupWarnMaxBytes?: number | undefined;
}

export interface AutoEnableOptions {
  target?: string | undefined;
  days?: number | string | undefined;
  stateDir?: string | undefined;
}

export interface AutoStopOptions {
  stateDir?: string | undefined;
}

// ---------------------------------------------------------------------------
// Masking
// ---------------------------------------------------------------------------

/** Replaces real paths with placeholders and removes anything that looks like a secret. */
export function maskAutoOutput(text: string, stateDir: string): string {
  let result = text;
  const variants = new Set([stateDir, stateDir.replace(/\\/g, '/'), stateDir.replace(/\//g, '\\')]);
  for (const variant of variants) {
    if (variant) result = result.split(variant).join('<STATE_DIR>');
  }
  const home = os.homedir();
  for (const variant of new Set([home, home.replace(/\\/g, '/')])) {
    if (variant) result = result.split(variant).join('<HOME>');
  }
  result = result
    .replace(/[A-Za-z]:[\\/][^\s"'<>|]*/g, '<PATH>')
    .replace(/(?<![A-Za-z0-9_])\/(?:Users|home|var|tmp|private|etc|opt)\/[^\s"'<>|]*/g, '<PATH>')
    .replace(/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{8,}/g, '<REDACTED>')
    .replace(/Bearer\s+\S+/gi, 'Bearer <REDACTED>')
    .replace(/\b[A-Fa-f0-9]{40,}\b/g, '<REDACTED>')
    .replace(/\b(api[_-]?key|token|secret|password)\s*[=:]\s*\S+/gi, '$1=<REDACTED>');
  return result;
}

// ---------------------------------------------------------------------------
// Default (real) dependencies - loaded lazily so tests can inject mocks
// ---------------------------------------------------------------------------

function defaultIsAdministrator(platform: NodeJS.Platform): boolean | null {
  if (platform !== 'win32') return null;
  const res = spawnSync('net', ['session'], { stdio: 'ignore', windowsHide: true });
  if (res.error) return null;
  return res.status === 0;
}

async function defaultConsentGrant(options: ConsentGrantOptions): Promise<void> {
  const { runConsentGrantCommand } = await import('./consent.js');
  await runConsentGrantCommand(options);
}

async function defaultConsentRevoke(options: ConsentRevokeOptions): Promise<void> {
  const { runConsentRevokeCommand } = await import('./consent.js');
  await runConsentRevokeCommand(options);
}

async function defaultRunSchedule(request: AutoScheduleRequest): Promise<boolean> {
  const { runScheduleCommand } = await import('./schedule.js');
  const previousExitCode = process.exitCode;
  const originalLog = console.log;
  process.exitCode = undefined;
  if (request.dryRun) {
    // The dry-run output is a very long artifact dump; only its success matters here.
    console.log = () => undefined;
  }
  try {
    const options: RunScheduleCommandOptions = {
      action: request.action,
      ...(request.dryRun ? { dryRun: true } : {}),
      ...(request.intervalMinutes ? { intervalMinutes: request.intervalMinutes } : {}),
      ...(request.mode ? { mode: request.mode } : {}),
      ...(request.stateDir ? { stateDir: request.stateDir } : {}),
    };
    await runScheduleCommand(options);
    const failed = process.exitCode !== undefined && Number(process.exitCode) !== 0;
    return !failed;
  } catch {
    return false;
  } finally {
    console.log = originalLog;
    process.exitCode = previousExitCode;
  }
}

function readLastTickLine(stateDir: string): { lastRun?: string; mode?: string } {
  try {
    const lines = fs
      .readFileSync(path.join(stateDir, 'tick.log'), 'utf8')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const last = lines[lines.length - 1];
    if (!last) return {};
    const match = /^(\d{4}-\d{2}-\d{2}T\S+)\s+(.*)$/.exec(last);
    if (!match) return {};
    const mode = /(?:^|\s)mode=(\S+)/.exec(match[2] ?? '')?.[1];
    return { lastRun: match[1] as string, ...(mode ? { mode } : {}) };
  } catch {
    return {};
  }
}

async function defaultScheduleQuery(stateDir: string): Promise<ScheduleSnapshot> {
  // queryScheduleStatus is a read-only query (schtasks /query, plist or crontab read).
  const { queryScheduleStatus } = await import('./schedule.js');
  return { ...queryScheduleStatus(), ...readLastTickLine(stateDir) };
}

async function defaultComboSteps(target: string): Promise<ComboStepInfo[] | null> {
  try {
    const parsed = parseTargetScope(target);
    if (parsed.targetKind !== 'router' || !parsed.routerId || !parsed.comboName) return null;
    const { loadConfigFile } = await import('../config/loader.js');
    const { createAdapterForRouter } = await import('../adapters.js');
    const { config } = loadConfigFile(undefined);
    const router = config.routers.find((r) => r.id === parsed.routerId);
    if (!router) return null;
    const combos = await createAdapterForRouter(router).readCombos();
    const combo = combos.find((c) => c.name === parsed.comboName);
    if (!combo) return null;
    return combo.models.map((name) => ({ name }));
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// auto status
// ---------------------------------------------------------------------------

/**
 * C175: reads the Windows wrapper file only (0 network, 0 writes) and reports whether it has an
 * uncommented line that sets the live router write flag to "1".
 */
function scheduledLiveRouterWriteEnabled(stateDir: string): boolean {
  try {
    const wrapper = fs.readFileSync(path.join(stateDir, WINDOWS_WRAPPER_FILE_NAME), 'utf8');
    return wrapper.split(/\r?\n/).some((rawLine) => {
      const line = rawLine.trim();
      return (
        !line.startsWith("'") &&
        line.includes(`"${LIVE_ROUTER_WRITE_ENV_NAME}"`) &&
        /=\s*"1"\s*$/.test(line)
      );
    });
  } catch {
    return false;
  }
}

/** Distinct `[AUTO-SAFE-NOT-RUN] <reason>` codes in inbox order: the tick unshifts each new item, so the most recently added item is listed first. */
function readAutoSafeNotRunReasons(stateDir: string): string[] {
  const reasons: string[] = [];
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(stateDir, 'inbox.json'), 'utf8')) as unknown;
    const items = Array.isArray(raw) ? raw : (raw as { items?: unknown[] } | null)?.items;
    if (!Array.isArray(items)) return reasons;
    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as { label?: unknown; title?: unknown };
      const title = typeof rec.title === 'string' ? rec.title : '';
      if (rec.label !== 'AUTO-SAFE-NOT-RUN' && !title.startsWith('[AUTO-SAFE-NOT-RUN]')) continue;
      const reason = title.replace(/^\[AUTO-SAFE-NOT-RUN\]\s*/, '').trim();
      if (reason && !reasons.includes(reason)) reasons.push(reason);
    }
  } catch {
    // Missing or unreadable inbox: no reasons.
  }
  return reasons.slice(0, MAX_NOT_RUN_REASONS_SHOWN);
}

function countInboxCategories(stateDir: string): Record<string, number> {
  const counts: Record<string, number> = Object.fromEntries(INBOX_CATEGORIES.map((c) => [c, 0]));
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(stateDir, 'inbox.json'), 'utf8')) as unknown;
    const items = Array.isArray(raw) ? raw : (raw as { items?: unknown[] } | null)?.items;
    if (!Array.isArray(items)) return counts;
    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as { label?: unknown; title?: unknown };
      const label = typeof rec.label === 'string' ? rec.label : '';
      const title = typeof rec.title === 'string' ? rec.title : '';
      for (const category of INBOX_CATEGORIES) {
        if (label === category || title.startsWith(`[${category}]`)) counts[category] = (counts[category] ?? 0) + 1;
      }
    }
  } catch {
    // Missing or unreadable inbox: report zero counts.
  }
  return counts;
}

export async function runAutoStatusCommand(
  options: AutoStatusOptions = {},
  deps: AutoDeps = {}
): Promise<number> {
  const stateDir = resolveControlStateDir(deps.stateDir ?? options.stateDir);
  const write = deps.out ?? ((line: string) => console.log(line));
  const say = (line: string): void => write(maskAutoOutput(line, stateDir));

  say('ROUTERSYNC AUTO STATUS (chỉ đọc: SQLite chỉ-đọc cục bộ, 0 ghi, 0 HTTP, 0 LLM)');
  say(`Thư mục trạng thái: ${stateDir}`);

  const consent = readStandingConsent(stateDir);
  const freeze = readFreezeState(stateDir);
  const activeEntries = consent.targets.filter((t) => !t.expired && t.level !== 'off');
  say(
    `Consent: present=${consent.present ? 'yes' : 'no'} valid=${consent.valid ? 'yes' : 'no'} active=${activeEntries.length}`
  );
  for (const t of consent.targets) {
    say(`  - ${t.target} level=${t.level} expiresAt=${t.expiresAt}${t.expired ? ' [EXPIRED]' : ''}`);
  }

  let schedule: ScheduleSnapshot | null = null;
  try {
    schedule = await (deps.scheduleQuery ?? (() => defaultScheduleQuery(stateDir)))();
  } catch {
    schedule = null;
  }
  if (schedule) {
    say(
      `Lịch tick: installed=${schedule.installed ? 'yes' : 'no'} os=${schedule.os} task=${schedule.taskName} mode=${schedule.mode ?? 'n/a'} interval=${schedule.intervalMinutes ?? 'n/a'} lastRun=${schedule.lastRun ?? 'n/a'} exitCode=${schedule.lastExitCode ?? 'n/a'}`
    );
    say(`  detail: ${schedule.detail}`);
  } else {
    say('Lịch tick: không đọc được');
  }

  say(
    scheduledLiveRouterWriteEnabled(stateDir)
      ? 'ghi router thật cho tick lịch: bật (cờ trong tệp bọc)'
      : 'ghi router thật cho tick lịch: tắt'
  );

  const tickLock = fs.existsSync(path.join(stateDir, 'tick.lock'));
  say(`Frozen: ${freeze.frozen ? 'yes' : 'no'} | tick.lock: ${tickLock ? 'có' : 'không'}`);

  const digest = buildDailyDigestReport({ stateDir, windowHours: 720 });
  say(
    `Tick (30 ngày): ticks=${digest.totalTicks} llmCalls=${digest.llmCalls} tokens=${digest.tokens} paidRequests=${digest.paidRequests}`
  );

  const counts = countInboxCategories(stateDir);
  say(`Inbox: ${INBOX_CATEGORIES.map((c) => `${c}=${counts[c]}`).join(' ')}`);

  if ((counts['AUTO-SAFE-NOT-RUN'] ?? 0) > 0) {
    say(`Lý do auto-safe chưa chạy (mới nhất): ${readAutoSafeNotRunReasons(stateDir).join(', ')}`);
  }

  const backupUsage = inspectSqliteBackupUsage({
    backupsDir: resolveBackupsDirForState(stateDir, deps.backupsDir ?? options.backupsDir),
    maxFiles: options.backupWarnMaxFiles,
    maxBytes: options.backupWarnMaxBytes,
  });
  say(`Sao lưu SQLite: ${backupUsage.fileCount} tệp (${backupUsage.formattedSize})`);
  if (backupUsage.exceeded) {
    say(backupUsage.warningMessage);
  }

  const history = readApplyHistory(stateDir);
  const latest = history.valid ? history.receipts[history.receipts.length - 1] : undefined;
  say(
    latest
      ? `Biên nhận apply gần nhất: readBackVerified=${latest.readBackVerified ? 'yes' : 'no'} rolledBack=${latest.rolledBack ? 'yes' : 'no'} appliedAt=${latest.appliedAt}`
      : 'Biên nhận apply gần nhất: chưa có'
  );

  const readSteps = deps.readComboSteps ?? defaultComboSteps;
  for (const entry of activeEntries) {
    const steps = await readSteps(entry.target).catch(() => null);
    if (!steps) {
      say(`Combo ${entry.target}: không đọc được danh sách bước`);
      continue;
    }
    const hasLabels = steps.some((s) => s.label !== undefined);
    const paid = steps.filter((s) => s.label === 'PAID').length;
    say(
      `Combo ${entry.target}: ${steps.length} bước, ${hasLabels ? `${paid} bước PAID` : 'PAID: chưa có dữ liệu nhãn'}`
    );
    const listed = steps.filter((s) => typeof s.l2Price === 'number' && s.l2Price > 0);
    if (listed.length > 0) {
      say(
        `  ${listed.length} bước có giá niêm yết khác 0 trên nhà cung cấp hạn mức miễn phí: ${listed
          .map((s) => s.name)
          .slice(0, 10)
          .join(', ')}`
      );
    }
  }
  return 0;
}

// ---------------------------------------------------------------------------
// auto enable
// ---------------------------------------------------------------------------

function parseDays(value: number | string | undefined): number | null {
  const days = value === undefined ? AUTO_DEFAULT_DAYS : Number(String(value).trim());
  if (!Number.isInteger(days) || days < 1 || days > MAX_CONSENT_TTL_DAYS) return null;
  return days;
}

function hasValidSignedConsentSnapshot(stateDir: string, snapshot: Buffer): boolean {
  const signingKey = readConsentSigningKeyIfPresent(stateDir);
  if (!signingKey) return false;
  try {
    const parsed = JSON.parse(snapshot.toString('utf8')) as Record<string, unknown>;
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      parsed['version'] !== 1 ||
      typeof parsed['policyId'] !== 'string' ||
      typeof parsed['updatedAt'] !== 'string' ||
      !Array.isArray(parsed['targets']) ||
      typeof parsed['hmacSha256'] !== 'string'
    ) {
      return false;
    }
    const canonicalPayload = canonicalJsonStringify({
      version: 1,
      policyId: parsed['policyId'],
      updatedAt: parsed['updatedAt'],
      targets: parsed['targets'],
    });
    return verifyHmacSha256Hex(signingKey, canonicalPayload, parsed['hmacSha256']);
  } catch {
    return false;
  }
}

export async function runAutoEnableCommand(
  options: AutoEnableOptions = {},
  deps: AutoDeps = {}
): Promise<number> {
  const stateDir = resolveControlStateDir(deps.stateDir ?? options.stateDir);
  const say = (line: string): void => (deps.out ?? ((l: string) => console.log(l)))(maskAutoOutput(line, stateDir));
  const complain = (line: string): void =>
    (deps.err ?? ((l: string) => console.error(l)))(maskAutoOutput(line, stateDir));

  // Any attempt to pass a confirmation bypass is refused outright.
  if ((options as { yes?: unknown }).yes) {
    complain('auto enable không cho phép bỏ qua bước xác nhận (AUTO_REFUSED reason=yes-flag).');
    return 1;
  }

  const days = parseDays(options.days);
  if (days === null) {
    complain(`--days không hợp lệ '${String(options.days)}'. Cần số nguyên từ 1 đến ${MAX_CONSENT_TTL_DAYS}.`);
    return 1;
  }
  const rawTarget = (options.target ?? AUTO_DEFAULT_TARGET).trim();
  let target: string;
  try {
    target = parseTargetScope(rawTarget).target;
  } catch (error) {
    complain(`--target không hợp lệ: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }

  const platform = deps.platform ?? process.platform;
  const runSchedule = deps.runSchedule ?? defaultRunSchedule;
  const grant = deps.consentGrant ?? defaultConsentGrant;
  const revoke = deps.consentRevoke ?? defaultConsentRevoke;
  const query = deps.scheduleQuery ?? (() => defaultScheduleQuery(stateDir));
  const stateDirArg = deps.stateDir ?? options.stateDir;

  // Guard 1: dry-run + privilege check BEFORE any consent prompt.
  const dryRunOk = await runSchedule({
    action: 'install',
    dryRun: true,
    intervalMinutes: AUTO_INTERVAL_MINUTES,
    mode: AUTO_SCHEDULE_MODE,
    ...(stateDirArg ? { stateDir: stateDirArg } : {}),
  });
  if (!dryRunOk) {
    complain('schedule install --dry-run thất bại. Không cấp consent.');
    return 1;
  }
  const admin = (deps.isAdministrator ?? (() => defaultIsAdministrator(platform)))();
  if (admin === false) {
    complain(
      'Thiếu quyền Administrator: hãy mở terminal bằng "Run as administrator" rồi chạy lại `routersync auto enable`. Chưa cấp consent.'
    );
    return 1;
  }

  const consentPath = path.join(stateDir, STANDING_CONSENT_FILENAME);
  const priorConsent = readStandingConsent(stateDir);
  const priorSignedSnapshot =
    priorConsent.present && priorConsent.valid && fs.existsSync(consentPath)
      ? fs.readFileSync(consentPath)
      : null;

  // Step 1: consent grant (its own TTY gate and typed 'consent' prompt).
  say(`Bước 1/2: cấp consent auto-safe cho ${target} (${days} ngày)`);
  await grant({ target, level: 'auto-safe', days, ...(stateDirArg ? { stateDir: stateDirArg } : {}) });

  // Step 2: schedule install (its own TTY gate and typed 'chay' prompt).
  say(`Bước 2/2: cài lịch tick mỗi ${AUTO_INTERVAL_MINUTES} phút, mode ${AUTO_SCHEDULE_MODE}`);
  let installed = false;
  try {
    const ok = await runSchedule({
      action: 'install',
      intervalMinutes: AUTO_INTERVAL_MINUTES,
      mode: AUTO_SCHEDULE_MODE,
      ...(stateDirArg ? { stateDir: stateDirArg } : {}),
    });
    installed = ok && (await query()).installed;
  } catch {
    installed = false;
  }

  if (!installed) {
    if (priorSignedSnapshot !== null) {
      complain('Cài lịch thất bại hoặc bị hủy. Đang khôi phục bản ghi consent trước đó.');
      try {
        if (!hasValidSignedConsentSnapshot(stateDir, priorSignedSnapshot)) {
          throw new Error('CONSENT_HMAC_INVALID');
        }
        atomicWriteFileSync(consentPath, priorSignedSnapshot, { mode: 0o600 });
        if (!readStandingConsent(stateDir).valid) {
          throw new Error('CONSENT_RESTORE_VERIFY_FAILED');
        }
        complain('Đã khôi phục bản ghi consent trước đó.');
      } catch (error) {
        complain(
          `KHÔNG khôi phục được bản ghi consent trước đó: ${error instanceof Error ? error.message : String(error)}. Chạy \`routersync auto stop\`.`
        );
      }
      return 1;
    }
    complain('Cài lịch thất bại hoặc bị hủy. Đang thu hồi (revoke) consent vừa cấp.');
    try {
      await revoke({ target, ...(stateDirArg ? { stateDir: stateDirArg } : {}) });
      complain(`Đã revoke consent cho ${target}.`);
    } catch (error) {
      complain(
        `KHÔNG revoke được consent cho ${target}: ${error instanceof Error ? error.message : String(error)}. Chạy \`routersync auto stop\`.`
      );
    }
    return 1;
  }

  say(`AUTO-ENABLED target=${target} interval=${AUTO_INTERVAL_MINUTES}m mode=${AUTO_SCHEDULE_MODE} days=${days}`);
  return 0;
}

// ---------------------------------------------------------------------------
// auto stop
// ---------------------------------------------------------------------------

export async function runAutoStopCommand(
  options: AutoStopOptions = {},
  deps: AutoDeps = {}
): Promise<number> {
  const stateDir = resolveControlStateDir(deps.stateDir ?? options.stateDir);
  const say = (line: string): void => (deps.out ?? ((l: string) => console.log(l)))(maskAutoOutput(line, stateDir));
  const complain = (line: string): void =>
    (deps.err ?? ((l: string) => console.error(l)))(maskAutoOutput(line, stateDir));
  const stateDirArg = deps.stateDir ?? options.stateDir;
  let failed = false;

  try {
    await (deps.consentRevoke ?? defaultConsentRevoke)({ all: true, ...(stateDirArg ? { stateDir: stateDirArg } : {}) });
    say('Bước 1/2: consent revoke --all: OK');
  } catch (error) {
    failed = true;
    complain(`Bước 1/2: consent revoke --all: THẤT BẠI (${error instanceof Error ? error.message : String(error)})`);
  }

  try {
    const ok = await (deps.runSchedule ?? defaultRunSchedule)({
      action: 'uninstall',
      ...(stateDirArg ? { stateDir: stateDirArg } : {}),
    });
    if (ok) {
      say('Bước 2/2: schedule uninstall: OK');
    } else {
      failed = true;
      complain('Bước 2/2: schedule uninstall: THẤT BẠI');
    }
  } catch (error) {
    failed = true;
    complain(`Bước 2/2: schedule uninstall: THẤT BẠI (${error instanceof Error ? error.message : String(error)})`);
  }

  return failed ? 1 : 0;
}
