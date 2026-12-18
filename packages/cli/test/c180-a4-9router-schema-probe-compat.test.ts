/**
 * Issue #142 (C180 A4): Data-driven 9Router 0.6.x schema-probe compatibility & tick downgrade.
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { appendApplyReceipt, appendResearchEvidence, canonicalJsonStringify, readApplyHistory, readRouterModelState } from '@routersync/core';
import { runConsentGrantCommand } from '../src/commands/consent.js';
import { runTickCommand } from '../src/commands/tick.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const FULL_SCHEMA = `
  CREATE TABLE _meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE combos (id TEXT PRIMARY KEY, name TEXT UNIQUE NOT NULL, kind TEXT, models TEXT NOT NULL, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL);
  CREATE TABLE kv (scope TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (scope, key));
  CREATE TABLE providerConnections (id TEXT PRIMARY KEY, provider TEXT NOT NULL, authType TEXT NOT NULL, name TEXT, email TEXT, priority INTEGER, isActive INTEGER DEFAULT 1, data TEXT NOT NULL, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL);
  CREATE TABLE providerNodes (id TEXT PRIMARY KEY, type TEXT, name TEXT, data TEXT NOT NULL, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL);
  CREATE TABLE settings (id INTEGER PRIMARY KEY CHECK (id = 1), data TEXT NOT NULL);
`;
const T0 = '2026-12-01T00:00:00.000Z';
const NOW_MS = Date.parse('2026-12-10T12:00:00.000Z');
const COMBO = '9Router-Agent';
const OR_NEW_MODEL = 'vendor/brand-new-free:free';
const DIRS: string[] = [];

afterEach(() => {
  process.exitCode = 0;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  while (DIRS.length) fs.rmSync(DIRS.pop()!, { recursive: true, force: true });
});

interface FixtureOpts {
  appVersion?: string | null;
  schemaSql?: string;
  seedCustomRetired?: boolean;
  insertConnections?: (db: Database.Database) => void;
}

async function createSandbox(opts: FixtureOpts = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-c180-a4-'));
  DIRS.push(root);
  const stateDir = path.join(root, 'state');
  const home = path.join(root, 'home');
  const cfgHome = path.join(root, 'cfg');
  const routerDir = path.join(root, 'router');
  for (const d of [stateDir, home, path.join(cfgHome, 'routersync'), routerDir]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(cfgHome, 'routersync', 'ranking.yaml'), 'version: 1\n', 'utf8');
  const dbPath = path.join(routerDir, 'data.sqlite');
  for (const [k, v] of Object.entries({
    ROUTERSYNC_STATE_DIR: stateDir, ROUTERSYNC_HOME: home, HOME: home, USERPROFILE: home, APPDATA: cfgHome, XDG_CONFIG_HOME: cfgHome,
    LOCALAPPDATA: path.join(root, 'localappdata'), XDG_STATE_HOME: path.join(root, 'xdg-state'),
    ROUTERSYNC_9ROUTER_DB: dbPath, ROUTERSYNC_OMNIROUTE_DB: path.join(routerDir, 'absent-omni.sqlite'),
  })) vi.stubEnv(k, v);

  const db = new Database(dbPath);
  db.exec(opts.schemaSql ?? FULL_SCHEMA);
  if (opts.appVersion !== null) {
    db.prepare("INSERT INTO _meta VALUES ('appVersion', ?)").run(opts.appVersion ?? '0.6.2');
  }
  const hasTable = (n: string) => Boolean(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(n));
  if (hasTable('settings')) db.prepare('INSERT INTO settings VALUES (1, ?)').run('{}');
  if (opts.insertConnections) {
    opts.insertConnections(db);
  } else if (hasTable('providerConnections')) {
    const conn = db.prepare('INSERT INTO providerConnections VALUES (?,?,?,?,?,?,?,?,?,?)');
    conn.run('pc-or', 'openrouter', 'api_key', 'OR', 'x@example.invalid', 1, 1, '{}', T0, T0);
    conn.run('pc-oai', 'openai', 'api_key', 'OAI', 'o@example.invalid', 2, 1, '{"baseUrl":"https://api.openai.com/v1"}', T0, T0);
  }
  const models = opts.seedCustomRetired
    ? ['openai/gpt-custom-retired', ...Array.from({ length: 9 }, (_, i) => `openrouter/keep-${i + 1}:free`)]
    : ['openrouter/keep-1:free', 'openai/gpt-4o'];
  if (opts.seedCustomRetired && hasTable('kv')) {
    db.prepare("INSERT INTO kv VALUES ('customModels', 'openai|gpt-custom-retired|llm', ?)").run(
      JSON.stringify({ providerAlias: 'openai', id: 'gpt-custom-retired', type: 'llm' })
    );
  }
  db.prepare('INSERT INTO combos VALUES (?,?,?,?,?,?)').run('c1', COMBO, null, JSON.stringify(models), T0, T0);
  db.close();

  const configPath = path.join(routerDir, 'routersync.yaml');
  fs.writeFileSync(
    configPath,
    `version: 1\nrouters:\n  - id: nine\n    adapter: 9router\n    isolated: false\n    baseUrl: http://127.0.0.1:9\n    db:\n      path: ${JSON.stringify(dbPath)}\n    reload:\n      type: none\nschedule:\n  intervalMinutes: 15\n`,
    'utf8'
  );
  const target = `router:9router/${COMBO}`;
  appendApplyReceipt(
    stateDir,
    {
      target, planHash: 'a'.repeat(64), appliedAt: T0, appliedAtLevel: 'propose', authorizedVia: 'interactive-tty',
      success: true, readBackVerified: true, readBackLevel: 'db-only', rolledBack: false,
      snapshotOrBackupRef: 'fixture-snapshot', build: 'test-build', operation: 'c180-a4-fixture',
      source: 'routersync-test', sourceOrigin: 'verified',
    },
    { allowSyntheticFixture: true }
  );
  await runConsentGrantCommand({ target, level: 'auto-safe', stateDir, isTTY: true, promptFn: async () => 'consent', json: true, nowMs: NOW_MS - 10_000 });
  if (opts.seedCustomRetired) {
    appendResearchEvidence(stateDir, {
      provider: 'openai', modelId: 'gpt-custom-retired', url: 'https://platform.openai.com/docs/deprecations',
      verdict: 'deprecated', quote: 'Retired custom model notice.', publishedAt: '2026-12-01T00:00:00.000Z',
      shutdownDate: '2026-12-05T00:00:00.000Z', submittedAt: '2026-12-06T00:00:00.000Z', submittedVia: 'cli',
    });
  }
  return { root, stateDir, dbPath, configPath };
}

function digestDb(dbPath: string): string {
  const db = new Database(dbPath, { readonly: true });
  try {
    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name ASC").all() as Array<{ name: string }>).map((r) => r.name);
    const parts = tables.map((t) => `${t}:${db.prepare(`SELECT * FROM "${t}"`).all().map((r) => canonicalJsonStringify(r)).sort().join('|')}`);
    return createHash('sha256').update(parts.join('\n')).digest('hex');
  } finally {
    db.close();
  }
}

function readComboModels(dbPath: string): string[] {
  const db = new Database(dbPath, { readonly: true });
  try {
    return JSON.parse((db.prepare('SELECT models FROM combos WHERE name = ?').get(COMBO) as { models: string }).models) as string[];
  } finally {
    db.close();
  }
}

function readInbox(stateDir: string): Array<{ id: string; title: string; type: string; body: string }> {
  const p = path.join(stateDir, 'inbox.json');
  return fs.existsSync(p) ? ((JSON.parse(fs.readFileSync(p, 'utf8')) as { items?: Array<{ id: string; title: string; type: string; body: string }> }).items ?? []) : [];
}

const mockFetch: typeof globalThis.fetch = async (input) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
  const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { 'content-type': 'application/json' } });
  if (url.includes('openrouter.ai')) {
    const data = Array.from({ length: 9 }, (_, i) => ({
      id: `keep-${i + 1}:free`, name: `Keep ${i + 1}`, context_length: 131_072,
      pricing: { prompt: '0', completion: '0' }, architecture: { modality: 'text->text', output_modalities: ['text'] },
    }));
    data.push({ id: OR_NEW_MODEL, name: 'New Free', context_length: 262_144, pricing: { prompt: '0', completion: '0' }, architecture: { modality: 'text->text', output_modalities: ['text'] } });
    return json({ data });
  }
  if (url.includes('api.openai.com')) return json({ data: [{ id: 'gpt-4o' }] });
  return json({});
};

const runTick = (sb: { configPath: string; stateDir: string }, offsetMs = 0) =>
  runTickCommand({ configPath: sb.configPath, stateDir: sb.stateDir, mode: 'auto-safe', nowMs: NOW_MS + offsetMs, minScanIntervalMs: 0, fetchFn: mockFetch, json: true });

describe('C180 A4 (#142): data-driven 9Router 0.6.x schema-probe compatibility & tick downgrade', () => {
  it('(a) accepts 0.6.x versions when schema probe matches expected tables/columns and applies auto-safe writes on 0.6.9', async () => {
    for (const ver of ['0.6.0', '0.6.2', '0.6.9']) {
      const sb = await createSandbox({ appVersion: ver });
      const state = readRouterModelState('9router', { dbPath: sb.dbPath });
      expect(state.appVersion).toBe(ver);
      expect(state.versionMismatch).toBe(false);
      expect(state.classify('mistral', 'mistral-large-latest').tier).toBe('A');
    }
    const sb069 = await createSandbox({ appVersion: '0.6.9' });
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const summary = await runTick(sb069);
    expect(summary.effectiveMode).toBe('auto-safe');
    expect(warnSpy).not.toHaveBeenCalled();
    expect(readComboModels(sb069.dbPath)).toContain(`openrouter/${OR_NEW_MODEL}`);
  });

  it('(b) downgrades tick to propose-only with warning and 0 DB writes on unknown/unverified version (0.7.0, 0.5.120, missing)', async () => {
    for (const badVersion of ['0.7.0', '0.5.120', null] as const) {
      const sb = await createSandbox({ appVersion: badVersion, seedCustomRetired: true });
      expect(readRouterModelState('9router', { dbPath: sb.dbPath }).versionMismatch).toBe(true);
      const before = digestDb(sb.dbPath);
      const warns: string[] = [];
      vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => { warns.push(args.map(String).join(' ')); });

      const summary = await runTick(sb);
      expect(summary.mode).toBe('auto-safe');
      expect(summary.effectiveMode).toBe('propose');
      expect(digestDb(sb.dbPath)).toBe(before);
      expect(readApplyHistory(sb.stateDir).receipts.filter((r) => r.appliedAtLevel === 'auto-safe')).toHaveLength(0);
      expect(warns.some((w) => /9router/i.test(w) && /propose/i.test(w))).toBe(true);
      const w1 = readInbox(sb.stateDir).filter((i) => i.type === 'warning' && /9ROUTER|9Router/i.test(`${i.title} ${i.body}`));
      expect(w1).toHaveLength(1);
      expect(JSON.stringify(w1)).not.toContain(sb.root);

      await runTick(sb, 60_000);
      expect(readInbox(sb.stateDir).filter((i) => i.type === 'warning' && /9ROUTER|9Router/i.test(`${i.title} ${i.body}`))).toHaveLength(1);
      expect(digestDb(sb.dbPath)).toBe(before);
    }
  });

  it('(c) downgrades tick to propose-only with warning and 0 DB writes on 0.6.2 when schema probe fails (missing column or table)', async () => {
    const missingIdColSchema = FULL_SCHEMA.replace(
      'CREATE TABLE providerConnections (id TEXT PRIMARY KEY, provider TEXT NOT NULL,',
      'CREATE TABLE providerConnections (provider TEXT NOT NULL,'
    );
    const sbCol = await createSandbox({
      appVersion: '0.6.2',
      schemaSql: missingIdColSchema,
      insertConnections: (db) => {
        db.prepare('INSERT INTO providerConnections VALUES (?,?,?,?,?,?,?,?,?)').run('openrouter', 'api_key', 'OR', 'x@example.invalid', 1, 1, '{}', T0, T0);
      },
    });
    expect(readRouterModelState('9router', { dbPath: sbCol.dbPath }).versionMismatch).toBe(true);
    const beforeCol = digestDb(sbCol.dbPath);
    const warns: string[] = [];
    vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => { warns.push(args.map(String).join(' ')); });

    const summaryCol = await runTick(sbCol);
    expect(summaryCol.effectiveMode).toBe('propose');
    expect(digestDb(sbCol.dbPath)).toBe(beforeCol);
    expect(readComboModels(sbCol.dbPath)).not.toContain(`openrouter/${OR_NEW_MODEL}`);
    expect(warns.some((w) => /schema/i.test(w) && /propose/i.test(w))).toBe(true);
    const inboxW = readInbox(sbCol.stateDir).filter((i) => i.type === 'warning' && /SCHEMA/i.test(`${i.title} ${i.body}`));
    expect(inboxW).toHaveLength(1);
    expect(JSON.stringify(inboxW)).not.toContain(sbCol.root);

    const missingTableSchema = FULL_SCHEMA.replace(/CREATE TABLE providerNodes[^;]+;/, '');
    const sbTbl = await createSandbox({ appVersion: '0.6.2', schemaSql: missingTableSchema });
    expect(readRouterModelState('9router', { dbPath: sbTbl.dbPath }).versionMismatch).toBe(true);
    const beforeTbl = digestDb(sbTbl.dbPath);
    const summaryTbl = await runTick(sbTbl);
    expect(summaryTbl.effectiveMode).toBe('propose');
    expect(digestDb(sbTbl.dbPath)).toBe(beforeTbl);
  });
});
