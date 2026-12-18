/**
 * Red-First integration suite for Issue #152:
 * Branch-2 pre-write online SQLite backup (`PRAGMA quick_check`), abort + `[AUTO-SAFE-NOT-RUN]`,
 * `branch2-9router` prefix & `apply-history.json` pin isolation (zero collision with `9router-*`),
 * and tmpdir sandbox fail-closed guard.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { appendApplyReceipt, getDefaultRestrictDir, readFreezeState, setDefaultRestrictDir } from '@routersync/core';
import { runConsentGrantCommand } from '../src/commands/consent.js';
import { runTickCommand } from '../src/commands/tick.js';
import { defaultBackupsDir } from '../src/sync/add-plan-generator.js';
import { BRANCH2_BACKUP_PREFIX, createOnlineSqliteBackup } from '../src/sync/sqlite-backup.js';
import { planRouterBackupPrune, pruneRouterBackupsSafely } from '../src/sync/write.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const SCHEMA = `
  CREATE TABLE _meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE apiKeys (id TEXT PRIMARY KEY, key TEXT UNIQUE NOT NULL, name TEXT, machineId TEXT, isActive INTEGER DEFAULT 1, createdAt TEXT NOT NULL, accessRestricted INTEGER DEFAULT 0, accessAllow TEXT, note TEXT, limitType TEXT, limitValue REAL, limitReset TEXT, expiresAt TEXT);
  CREATE TABLE combos (id TEXT PRIMARY KEY, name TEXT UNIQUE NOT NULL, kind TEXT, models TEXT NOT NULL, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL);
  CREATE TABLE kv (scope TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (scope, key));
  CREATE TABLE providerConnections (id TEXT PRIMARY KEY, provider TEXT NOT NULL, authType TEXT NOT NULL, name TEXT, email TEXT, priority INTEGER, isActive INTEGER DEFAULT 1, data TEXT NOT NULL, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL);
  CREATE TABLE providerNodes (id TEXT PRIMARY KEY, type TEXT, name TEXT, data TEXT NOT NULL, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL);
  CREATE TABLE proxyPools (id TEXT PRIMARY KEY, isActive INTEGER DEFAULT 1, testStatus TEXT, data TEXT NOT NULL, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL);
  CREATE TABLE requestDetails (id TEXT PRIMARY KEY, timestamp TEXT NOT NULL, provider TEXT, model TEXT, connectionId TEXT, status TEXT, data TEXT NOT NULL);
  CREATE TABLE settings (id INTEGER PRIMARY KEY CHECK (id = 1), data TEXT NOT NULL);
  CREATE TABLE usageDaily (dateKey TEXT PRIMARY KEY, data TEXT NOT NULL);
  CREATE TABLE usageHistory (id INTEGER PRIMARY KEY AUTOINCREMENT, timestamp TEXT NOT NULL, provider TEXT, model TEXT, connectionId TEXT, apiKey TEXT, endpoint TEXT, promptTokens INTEGER DEFAULT 0, completionTokens INTEGER DEFAULT 0, cost REAL DEFAULT 0, status TEXT, tokens TEXT, meta TEXT);
`;
const T0 = '2026-12-01T00:00:00.000Z';
const COMBO = '9Router-Agent';
const SEED_MODEL = 'in/combo:free';
const SEED_STEPS = [`openrouter/${SEED_MODEL}`];
const DIRS: string[] = [];

afterEach(() => {
  process.exitCode = 0;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  while (DIRS.length) fs.rmSync(DIRS.pop()!, { recursive: true, force: true });
});

interface Sandbox { root: string; stateDir: string; dbPath: string; configPath: string; backupsDir: string; }

const pinReceipt = (stateDir: string, ref: string, op: string): void => {
  appendApplyReceipt(
    stateDir,
    { target: `router:9router/${COMBO}`, planHash: 'a'.repeat(64), appliedAt: new Date().toISOString(), appliedAtLevel: 'propose', authorizedVia: 'interactive-tty', success: true, readBackVerified: true, readBackLevel: 'db-only', rolledBack: false, snapshotOrBackupRef: ref, build: 'test-build', operation: op, source: 'routersync-test', sourceOrigin: 'verified' },
    { allowSyntheticFixture: true }
  );
};

async function buildBranch2Sandbox(): Promise<Sandbox> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-c179-a2-'));
  DIRS.push(root);
  const [stateDir, home, cfgHome, routerDir] = ['state', 'home', 'cfg', 'router'].map((d) => path.join(root, d));
  for (const d of [stateDir!, home!, path.join(cfgHome!, 'routersync'), routerDir!]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(cfgHome!, 'routersync', 'ranking.yaml'), 'version: 1\n', 'utf8');
  for (const [k, v] of [['ROUTERSYNC_STATE_DIR', stateDir!], ['ROUTERSYNC_HOME', home!], ['HOME', home!], ['USERPROFILE', home!], ['APPDATA', cfgHome!], ['XDG_CONFIG_HOME', cfgHome!], ['LOCALAPPDATA', path.join(root, 'localappdata')], ['XDG_STATE_HOME', path.join(root, 'xdg-state')]] as const) vi.stubEnv(k, v);
  const dbPath = path.join(routerDir!, 'data.sqlite');
  const db = new Database(dbPath);
  db.exec(SCHEMA);
  db.prepare("INSERT INTO _meta VALUES ('appVersion','0.6.2')").run();
  db.prepare('INSERT INTO settings VALUES (1, ?)').run('{}');
  db.prepare('INSERT INTO providerConnections VALUES (?,?,?,?,?,?,?,?,?,?)').run('pc-or', 'openrouter', 'api_key', 'OR', 'or@example.invalid', 1, 1, '{}', T0, T0);
  db.prepare('INSERT INTO combos VALUES (?,?,?,?,?,?)').run('c1', COMBO, null, JSON.stringify(SEED_STEPS), T0, T0);
  db.close();
  const configPath = path.join(routerDir!, 'routersync.yaml');
  fs.writeFileSync(configPath, `version: 1\nrouters:\n  - id: nine\n    adapter: 9router\n    isolated: false\n    baseUrl: http://127.0.0.1:9\n    db:\n      path: ${JSON.stringify(dbPath)}\n    reload:\n      type: none\nschedule:\n  intervalMinutes: 15\nresearch:\n  maxWeeklyResearchSessions: 5\n`, 'utf8');
  pinReceipt(stateDir!, 'fixture-snapshot', 'c179-a2-fixture');
  await runConsentGrantCommand({ target: `router:9router/${COMBO}`, level: 'auto-safe', stateDir: stateDir!, isTTY: true, promptFn: async () => 'consent', json: true });
  return { root, stateDir: stateDir!, dbPath, configPath, backupsDir: defaultBackupsDir() };
}

const jsonResponse = (body: unknown): Response => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
const makeOpenRouterFetch = (modelIds: readonly string[]): typeof globalThis.fetch => async (input) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
  if (!url.includes('openrouter.ai')) return jsonResponse({});
  return jsonResponse({ data: modelIds.map((id, idx) => ({ id, name: `Model ${idx + 1}`, context_length: 262_144, pricing: { prompt: '0', completion: '0' }, architecture: { modality: 'text->text', output_modalities: ['text'] } })) });
};
const runTick = (sb: Sandbox, modelIds: readonly string[], nowMs = Date.now()) =>
  runTickCommand({ configPath: sb.configPath, stateDir: sb.stateDir, mode: 'auto-safe', nowMs, minScanIntervalMs: 0, fetchFn: makeOpenRouterFetch(modelIds), json: true });

function comboModels(dbPath: string): string[] {
  const db = new Database(dbPath, { readonly: true });
  try { return JSON.parse((db.prepare('SELECT models FROM combos WHERE name = ?').get(COMBO) as { models: string }).models) as string[]; }
  finally { db.close(); }
}
const listBackupFiles = (dir: string): string[] => fs.existsSync(dir) && fs.statSync(dir).isDirectory() ? fs.readdirSync(dir).filter((f) => f.endsWith('.sqlite')).sort() : [];
function runQuickCheck(filePath: string): string {
  const db = new Database(filePath, { readonly: true });
  try { return String(db.pragma('quick_check', { simple: true })); }
  finally { db.close(); }
}
function readNotRunItems(stateDir: string): Array<{ id: string; title: string; label?: string; body: string }> {
  const inboxPath = path.join(stateDir, 'inbox.json');
  if (!fs.existsSync(inboxPath)) return [];
  const raw = JSON.parse(fs.readFileSync(inboxPath, 'utf8')) as { items?: Array<{ id: string; title: string; label?: string; body: string }> };
  return (raw.items ?? []).filter((i) => i.label === 'AUTO-SAFE-NOT-RUN' || i.title.startsWith('[AUTO-SAFE-NOT-RUN]'));
}

describe('Branch-2 pre-write online SQLite backup & 5-file retention (#152)', () => {
  it('(a) creates a valid branch2-9router-*.sqlite backup passing PRAGMA quick_check before a Branch-2 write, and zero backups on no-op ticks', async () => {
    const sb = await buildBranch2Sandbox();
    const t0 = Date.now();
    await runTick(sb, [SEED_MODEL], t0);
    expect(listBackupFiles(sb.backupsDir)).toEqual([]);

    await runTick(sb, [SEED_MODEL, 'vendor/or-new-1:free'], t0 + 60_000);
    expect(comboModels(sb.dbPath)).toContain('openrouter/vendor/or-new-1:free');
    const files = listBackupFiles(sb.backupsDir);
    expect(files).toHaveLength(1);
    expect(files[0]?.startsWith(`${BRANCH2_BACKUP_PREFIX}-`)).toBe(true);
    const backupPath = path.join(sb.backupsDir, files[0]!);
    expect(runQuickCheck(backupPath)).toBe('ok');
    expect(comboModels(backupPath)).toEqual(SEED_STEPS);

    await runTick(sb, [SEED_MODEL, 'vendor/or-new-1:free'], t0 + 120_000);
    expect(listBackupFiles(sb.backupsDir)).toEqual(files);
  });

  it('(b1) aborts Branch-2 DB write, emits [AUTO-SAFE-NOT-RUN], and scrubs host + Linux /root paths when online backup fails', async () => {
    const sb = await buildBranch2Sandbox();
    vi.spyOn(Database.prototype, 'backup').mockRejectedValueOnce(new Error('EACCES: open /root/.local/state/routersync/backups/db.sqlite'));
    const before = comboModels(sb.dbPath);
    await runTick(sb, [SEED_MODEL, 'vendor/or-blocked:free']);

    expect(comboModels(sb.dbPath)).toEqual(before);
    expect(readFreezeState(sb.stateDir).frozen).toBe(false);
    const notRun = readNotRunItems(sb.stateDir);
    expect(notRun).toHaveLength(1);
    expect(notRun[0]?.title).toMatch(/^\[AUTO-SAFE-NOT-RUN\]\s+\S+/);
    const serialized = JSON.stringify(notRun[0]);
    for (const forbidden of [sb.root, os.homedir(), '/root/.local']) expect(serialized).not.toContain(forbidden);
  });

  it('(b2) removes corrupt backup, aborts the Branch-2 DB write (DB unchanged), and emits [AUTO-SAFE-NOT-RUN] when PRAGMA quick_check fails', async () => {
    const sb = await buildBranch2Sandbox();
    vi.spyOn(Database.prototype, 'backup').mockImplementation(async (destPath: string) => {
      fs.writeFileSync(destPath, 'corrupt-sqlite-header-not-valid', 'utf8');
      return { totalPages: 1, remainingPages: 0 };
    });
    const before = comboModels(sb.dbPath);
    await runTick(sb, [SEED_MODEL, 'vendor/or-corrupt:free']);

    expect(comboModels(sb.dbPath)).toEqual(before);
    expect(listBackupFiles(sb.backupsDir)).toEqual([]);
    expect(readFreezeState(sb.stateDir).frozen).toBe(false);
    expect(readNotRunItems(sb.stateDir)).toHaveLength(1);
  });

  it('(c) prunes only unpinned Branch-2 backups beyond 5 newest while preserving omniroute, propose 9router, pinned receipts, and 5 healthy backups alongside a 0-byte file (P1-1)', async () => {
    const sb = await buildBranch2Sandbox();
    fs.mkdirSync(sb.backupsDir, { recursive: true });
    const omniBak = path.join(sb.backupsDir, 'omniroute-2026-11-01T00-00-00-000Z.sqlite');
    const manualNineBak = path.join(sb.backupsDir, '9router-2026-11-02T00-00-00-000Z.sqlite');
    fs.copyFileSync(sb.dbPath, omniBak);
    fs.copyFileSync(sb.dbPath, manualNineBak);
    fs.writeFileSync(path.join(sb.backupsDir, `${BRANCH2_BACKUP_PREFIX}-2099-01-01T00-00-00-000Z-00000.sqlite`), '');

    const activeModels = [SEED_MODEL];
    const baseMs = Date.now();
    let pinnedOldestBranch2 = '';
    let secondUnpinnedBranch2 = '';
    const healthyOf = () => listBackupFiles(sb.backupsDir).filter((f) => f.startsWith(`${BRANCH2_BACKUP_PREFIX}-`) && fs.statSync(path.join(sb.backupsDir, f)).size > 0);

    for (let step = 1; step <= 7; step += 1) {
      activeModels.push(`vendor/or-ret-${step}:free`);
      await runTick(sb, activeModels, baseMs + step * 60_000);
      const valid = healthyOf();
      if (step === 1) {
        pinnedOldestBranch2 = path.join(sb.backupsDir, valid[0]!);
        pinReceipt(sb.stateDir, pinnedOldestBranch2, 'pin-branch2-01');
      } else if (step === 2) {
        secondUnpinnedBranch2 = path.join(sb.backupsDir, valid.find((f) => path.join(sb.backupsDir, f) !== pinnedOldestBranch2)!);
      }
    }

    expect(fs.existsSync(omniBak)).toBe(true);
    expect(fs.existsSync(manualNineBak)).toBe(true);
    expect(fs.existsSync(pinnedOldestBranch2)).toBe(true);
    expect(fs.existsSync(secondUnpinnedBranch2)).toBe(false);
    const healthyBranch2 = healthyOf();
    expect(healthyBranch2).toHaveLength(6);
    for (const f of healthyBranch2) expect(runQuickCheck(path.join(sb.backupsDir, f))).toBe('ok');
  });

  it('(d) fails closed when sourceDbPath is inside os.tmpdir() and target backupsDir is outside os.tmpdir(), and isolates unstubbed tick runs (P1-2)', async () => {
    const sb = await buildBranch2Sandbox();
    const outsideDir = path.join(process.cwd(), `.tmp-outside-guard-${Date.now()}-${process.pid}`);
    const prevRestrict = getDefaultRestrictDir();
    setDefaultRestrictDir(undefined);
    try {
      await expect(createOnlineSqliteBackup({ sourceDbPath: sb.dbPath, backupsDir: outsideDir })).rejects.toThrow(/SANDBOX_VIOLATION|tmpdir/i);
      expect(fs.existsSync(outsideDir)).toBe(false);
      vi.stubEnv('LOCALAPPDATA', outsideDir);
      vi.stubEnv('XDG_STATE_HOME', outsideDir);
      await runTick(sb, [SEED_MODEL, 'vendor/or-isolated:free'], Date.now() + 60_000);
      expect(comboModels(sb.dbPath)).toContain('openrouter/vendor/or-isolated:free');
      expect(fs.existsSync(outsideDir)).toBe(false);
    } finally {
      setDefaultRestrictDir(prevRestrict);
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it('(e) bidirectional prefix isolation: legacy 9router pruning ignores BRANCH2_BACKUP_PREFIX files and discoverBackupRouterPrefixes discovers both prefixes', async () => {
    const sb = await buildBranch2Sandbox();
    fs.mkdirSync(sb.backupsDir, { recursive: true });
    const legacyPaths: string[] = [];
    for (let i = 1; i <= 8; i += 1) {
      const p = path.join(sb.backupsDir, `9router-2026-11-0${i}T00-00-00-000Z.sqlite`);
      fs.copyFileSync(sb.dbPath, p);
      legacyPaths.push(p);
    }
    const branch2Paths: string[] = [];
    for (let i = 1; i <= 5; i += 1) {
      const b = await createOnlineSqliteBackup({ sourceDbPath: sb.dbPath, backupsDir: sb.backupsDir, stateDir: sb.stateDir, now: new Date(Date.UTC(2026, 11, i)) });
      branch2Paths.push(b.path);
    }
    for (const p of legacyPaths) expect(fs.existsSync(p)).toBe(true);

    const plan = planRouterBackupPrune({ backupsDir: sb.backupsDir, stateDir: sb.stateDir, maxKeepPerRouter: 5 });
    expect(Object.keys(plan.byRouter)).toEqual(expect.arrayContaining(['9router', BRANCH2_BACKUP_PREFIX]));

    const legacyPrune = pruneRouterBackupsSafely({ backupsDir: sb.backupsDir, routerPrefix: '9router', maxKeepPerRouter: 5, stateDir: sb.stateDir });
    for (const b2 of branch2Paths) {
      expect(legacyPrune.kept).not.toContain(b2);
      expect(legacyPrune.pruned).not.toContain(b2);
      expect(fs.existsSync(b2)).toBe(true);
    }
    expect(legacyPrune.kept).toHaveLength(5);
    expect(legacyPrune.pruned).toHaveLength(3);
  });
});
