/**
 * packages/cli/test/add-plan-cli-apply.test.ts
 *
 * Red-first contract for `routersync add-plan --apply`: the default stays a
 * 0-write preview; --apply needs a real TTY on stdin+stdout AND the typed word.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { canonicalJsonStringify, canonicalProviderId } from '@routersync/core';
import { runAddPlanCommand } from '../src/commands/sync/add-plan-cli.js';
import { classifyCommand } from '../src/command-classification.js';


// Windows CI runners are slow with real SQLite fixtures; keep a generous per-test budget.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const DIRS: string[] = [];
const realIn = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
const realOut = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
const setTty = (v: boolean | undefined) => {
  Object.defineProperty(process.stdin, 'isTTY', { value: v, configurable: true });
  Object.defineProperty(process.stdout, 'isTTY', { value: v, configurable: true });
};
const restore = (s: NodeJS.ReadStream | NodeJS.WriteStream, d?: PropertyDescriptor) => {
  if (d) Object.defineProperty(s, 'isTTY', d);
  else delete (s as unknown as { isTTY?: boolean }).isTTY;
};

beforeEach(() => {
  process.exitCode = undefined;
});
afterEach(() => {
  restore(process.stdin, realIn);
  restore(process.stdout, realOut);
  process.exitCode = undefined;
  while (DIRS.length) fs.rmSync(DIRS.pop()!, { recursive: true, force: true });
});

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-ws2-cli-'));
  DIRS.push(root);
  const dbPath = path.join(root, 'data.sqlite');
  const T0 = '2026-12-01T00:00:00.000Z';
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE _meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE combos (id TEXT PRIMARY KEY, name TEXT UNIQUE NOT NULL, kind TEXT, models TEXT NOT NULL, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL);
    CREATE TABLE kv (scope TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (scope, key));
    CREATE TABLE providerConnections (id TEXT PRIMARY KEY, provider TEXT NOT NULL, authType TEXT NOT NULL, name TEXT, email TEXT, priority INTEGER, isActive INTEGER DEFAULT 1, data TEXT NOT NULL, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL);
  `);
  db.prepare("INSERT INTO _meta VALUES ('appVersion','0.6.2')").run();
  db.prepare('INSERT INTO providerConnections VALUES (?,?,?,?,?,?,?,?,?,?)').run('pc', 'openrouter', 'api_key', 'OR', 'x@example.invalid', 1, 1, '{}', T0, T0);
  db.prepare('INSERT INTO combos VALUES (?,?,?,?,?,?)').run('c1', '9Router-Agent', null, JSON.stringify(['groq/a', 'groq/b']), T0, T0);
  db.close();
  const body = {
    schemaVersion: 1, router: '9router',
    providerActivations: [{
      provider: 'openrouter', model: 'vendor/x:free', type: 'llm',
      evidence: { priceUsd: { input: 0, output: 0 }, contextTokens: 200000, outputModalities: ['text'],
        sources: [{ url: 'https://openrouter.ai/api/v1/models', retrievedAt: '2026-12-15T18:12:51Z' }] },
    }],
    comboInsertions: [{ combo: '9Router-Agent', model: 'openrouter/vendor/x:free', position: 1, reason: 'free' }],
  };
  const planHash = createHash('sha256').update(canonicalJsonStringify(body), 'utf8').digest('hex');
  const filePath = path.join(root, 'plan.json');
  fs.writeFileSync(filePath, JSON.stringify({ ...body, planHash }));
  const fetchFn = (async () =>
    new Response(JSON.stringify({ data: [{ id: 'openai/gpt-4o', context_length: 1, pricing: {}, architecture: {} }] }), { status: 200 })) as unknown as typeof fetch;
  return { root, dbPath, filePath, planHash, fetchFn, stateDir: path.join(root, 'state'), backupsDir: path.join(root, 'backups') };
}
const combosOf = (p: string) => {
  const db = new Database(p, { readonly: true });
  const r = (db.prepare("SELECT models FROM combos WHERE name='9Router-Agent'").get() as { models: string }).models;
  db.close();
  return r;
};

describe('add-plan --apply', () => {
  it('default (no --apply) is a read-only preview: no writes, no backups', async () => {
    const s = setup();
    const before = combosOf(s.dbPath);
    const out = await runAddPlanCommand({ filePath: s.filePath, expectedPlanHash: s.planHash, dbPath: s.dbPath, fetchFn: s.fetchFn, json: true });
    expect(out.writes).toBe(0);
    expect(combosOf(s.dbPath)).toBe(before);
    expect(fs.existsSync(s.backupsDir)).toBe(false);
  });

  it('--apply refuses without a TTY and never touches the database', async () => {
    const s = setup();
    setTty(false);
    const before = combosOf(s.dbPath);
    await expect(
      runAddPlanCommand({ filePath: s.filePath, expectedPlanHash: s.planHash, dbPath: s.dbPath, fetchFn: s.fetchFn, apply: true, stateDir: s.stateDir, backupsDir: s.backupsDir, promptFn: async () => 'chay' })
    ).rejects.toThrow(/TTY/);
    expect(combosOf(s.dbPath)).toBe(before);
  });

  it('--apply with a TTY but a wrong confirmation word aborts without writing', async () => {
    const s = setup();
    setTty(true);
    const before = combosOf(s.dbPath);
    await runAddPlanCommand({ filePath: s.filePath, expectedPlanHash: s.planHash, dbPath: s.dbPath, fetchFn: s.fetchFn, apply: true, stateDir: s.stateDir, backupsDir: s.backupsDir, promptFn: async () => 'yes' });
    expect(process.exitCode).toBe(1);
    expect(combosOf(s.dbPath)).toBe(before);
  });

  it('--apply with a TTY and the typed word "chay" applies the plan', async () => {
    const s = setup();
    setTty(true);
    await runAddPlanCommand({ filePath: s.filePath, expectedPlanHash: s.planHash, dbPath: s.dbPath, fetchFn: s.fetchFn, apply: true, stateDir: s.stateDir, backupsDir: s.backupsDir, promptFn: async () => ' Chay ' });
    expect(JSON.parse(combosOf(s.dbPath))).toContain('openrouter/vendor/x:free');
    expect(canonicalProviderId('openrouter')).toBeTruthy();
  });

  it('classifies add-plan --apply as interactive (no watchdog) but plain add-plan stays short', () => {
    const h = 'a'.repeat(64);
    expect(classifyCommand(['add-plan', '--file', 'p.json', '--expected-plan-hash', h])).toBe('short');
    expect(classifyCommand(['add-plan', '--file', 'p.json', '--expected-plan-hash', h, '--apply'])).toBe('interactive');
  });
});
