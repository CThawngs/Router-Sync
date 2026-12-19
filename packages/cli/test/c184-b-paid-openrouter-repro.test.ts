/**
 * C184 §4(B) — Isolated reproduction test ONLY (read-only investigation; 0 src edits).
 * Reproduces how paid OpenRouter models (`google/gemini-helium` & `~google/gemini-helium-latest`,
 * priced at $1.5/$7.5) enter `9Router-Agent` (`combos.kind = null`) via L1 delta `ADD_MODEL`
 * + Block 1 `l2Res.state.models[step]` key mismatch (`openrouter/<id>` vs bare `<id>`).
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { appendApplyReceipt } from '@routersync/core';
import { runConsentGrantCommand } from '../src/commands/consent.js';
import { runTickCommand } from '../src/commands/tick.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const SCHEMA = `
  CREATE TABLE _meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE combos (id TEXT PRIMARY KEY, name TEXT UNIQUE NOT NULL, kind TEXT, models TEXT NOT NULL, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL);
  CREATE TABLE kv (scope TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (scope, key));
  CREATE TABLE providerConnections (id TEXT PRIMARY KEY, provider TEXT NOT NULL, authType TEXT NOT NULL, name TEXT, email TEXT, priority INTEGER, isActive INTEGER DEFAULT 1, data TEXT NOT NULL, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL);
  CREATE TABLE providerNodes (id TEXT PRIMARY KEY, type TEXT, name TEXT, data TEXT NOT NULL, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL);
  CREATE TABLE settings (id INTEGER PRIMARY KEY CHECK (id = 1), data TEXT NOT NULL);
`;
const T0 = '2026-12-01T00:00:00.000Z';
const NOW_MS = Date.parse('2026-12-19T00:00:00.000Z');
const COMBO = '9Router-Agent';
const PAID_REGULAR = 'google/gemini-helium';
const PAID_TILDE_ALIAS = '~google/gemini-helium-latest';
const FREE_CONTROL = 'meta/control-zero:free';
const DIRS: string[] = [];

afterEach(() => {
  process.exitCode = 0;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  while (DIRS.length) fs.rmSync(DIRS.pop()!, { recursive: true, force: true });
});

function readComboModels(dbPath: string): string[] {
  const db = new Database(dbPath, { readonly: true });
  try {
    return JSON.parse((db.prepare('SELECT models FROM combos WHERE name = ?').get(COMBO) as { models: string }).models) as string[];
  } finally {
    db.close();
  }
}

describe('C184 §4(B): paid OpenRouter models must NOT enter combo via L1 delta ADD_MODEL', () => {
  it('must exclude paid OpenRouter L1 delta models (google/gemini-helium & ~google/gemini-helium-latest) when combos.kind is null', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-c184-b-repro-'));
    DIRS.push(root);
    const [stateDir, home, cfgHome, routerDir] = ['state', 'home', 'cfg', 'router'].map((n) => path.join(root, n));
    for (const d of [stateDir, home, path.join(cfgHome, 'routersync'), routerDir]) fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(cfgHome, 'routersync', 'ranking.yaml'), 'version: 1\n', 'utf8');
    const dbPath = path.join(routerDir, 'data.sqlite');

    for (const [k, v] of Object.entries({
      ROUTERSYNC_STATE_DIR: stateDir, ROUTERSYNC_HOME: home, HOME: home, USERPROFILE: home, APPDATA: cfgHome, XDG_CONFIG_HOME: cfgHome,
      LOCALAPPDATA: path.join(root, 'localappdata'), XDG_STATE_HOME: path.join(root, 'xdg-state'),
      ROUTERSYNC_9ROUTER_DB: dbPath, ROUTERSYNC_OMNIROUTE_DB: path.join(routerDir, 'absent-omni.sqlite'),
    })) vi.stubEnv(k, v);

    const db = new Database(dbPath);
    db.exec(SCHEMA);
    db.prepare("INSERT INTO _meta VALUES ('appVersion','0.6.2')").run();
    db.prepare('INSERT INTO settings VALUES (1, ?)').run('{}');
    db.prepare('INSERT INTO providerConnections VALUES (?,?,?,?,?,?,?,?,?,?)').run(
      'pc-or', 'openrouter', 'apikey', 'OpenRouter', 'or@example.invalid', 1, 1,
      '{"baseUrl":"https://openrouter.ai/api/v1","apiKey":"or_dummy_test"}', T0, T0
    );
    db.prepare('INSERT INTO combos VALUES (?,?,?,?,?,?)').run(
      'c1', COMBO, null, JSON.stringify(['openrouter/keep-1:free', 'openrouter/keep-2:free']), T0, T0
    );
    db.close();

    const configPath = path.join(routerDir, 'routersync.yaml');
    fs.writeFileSync(
      configPath,
      `version: 1\nadopt:\n  - router: 9router\n    name: ${COMBO}\n    mode: guard\nrouters:\n  - id: nine\n    adapter: 9router\n    isolated: true\n    baseUrl: http://127.0.0.1:9\n    db:\n      path: ${JSON.stringify(dbPath)}\n    reload:\n      type: none\n`,
      'utf8'
    );

    const target = `router:9router/${COMBO}`;
    appendApplyReceipt(stateDir, {
      target, planHash: 'b'.repeat(64), appliedAt: T0, appliedAtLevel: 'propose', authorizedVia: 'interactive-tty',
      success: true, readBackVerified: true, readBackLevel: 'db-only', rolledBack: false,
      snapshotOrBackupRef: 'fixture-snapshot', build: 'test-build', operation: 'c184-b-fixture',
      source: 'routersync-test', sourceOrigin: 'verified',
    }, { allowSyntheticFixture: true });
    await runConsentGrantCommand({ target, level: 'auto-safe', stateDir, isTTY: true, promptFn: async () => 'consent', json: true, nowMs: NOW_MS - 120_000 });

    const makeOrRow = (id: string, prompt: string, completion: string) => ({
      id, name: id, context_length: 200_000, pricing: { prompt, completion },
      architecture: { modality: 'text->text', output_modalities: ['text'] },
    });
    const jsonResp = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

    // Cycle 1 (observe): establish L1 baseline on openrouter
    await runTickCommand({
      configPath, stateDir, mode: 'observe', nowMs: NOW_MS - 3_600_000, minScanIntervalMs: 0, json: true,
      fetchFn: async (input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        return url.includes('openrouter.ai') ? jsonResp({ data: [makeOrRow('keep-1:free', '0', '0'), makeOrRow('keep-2:free', '0', '0')] }) : jsonResp({});
      },
    });

    // Seed l2-cache.json under real OpenRouter bare key shape (`<id>`, without `openrouter/`)
    fs.writeFileSync(path.join(stateDir, 'l2-cache.json'), JSON.stringify({
      version: 1,
      updatedAt: new Date(NOW_MS - 30_000).toISOString(),
      models: {
        'keep-1:free': { id: 'keep-1:free', price: 0, inputPrice: 0, outputPrice: 0, isZeroPriceHidden: false, contextLength: 200_000, source: 'openrouter', rawPricing: { prompt: '0', completion: '0' } },
        'keep-2:free': { id: 'keep-2:free', price: 0, inputPrice: 0, outputPrice: 0, isZeroPriceHidden: false, contextLength: 200_000, source: 'openrouter', rawPricing: { prompt: '0', completion: '0' } },
        [FREE_CONTROL]: { id: FREE_CONTROL, price: 0, inputPrice: 0, outputPrice: 0, isZeroPriceHidden: false, contextLength: 200_000, source: 'openrouter', rawPricing: { prompt: '0', completion: '0' } },
        [PAID_REGULAR]: { id: PAID_REGULAR, price: 9, inputPrice: 1.5, outputPrice: 7.5, isZeroPriceHidden: false, contextLength: 200_000, source: 'openrouter', rawPricing: { prompt: '0.0000015', completion: '0.0000075' } },
        [PAID_TILDE_ALIAS]: { id: PAID_TILDE_ALIAS, price: 9, inputPrice: 1.5, outputPrice: 7.5, isZeroPriceHidden: false, contextLength: 200_000, source: 'openrouter', rawPricing: { prompt: '0.0000015', completion: '0.0000075' } },
      },
    }), 'utf8');

    // Cycle 2 (auto-safe): L1 delta introduces PAID_REGULAR ($1.5/$7.5), PAID_TILDE_ALIAS ($1.5/$7.5), and FREE_CONTROL ($0/$0)
    await runTickCommand({
      configPath, stateDir, mode: 'auto-safe', nowMs: NOW_MS, minScanIntervalMs: 0, json: true,
      fetchFn: async (input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        return url.includes('openrouter.ai')
          ? jsonResp({ data: [makeOrRow('keep-1:free', '0', '0'), makeOrRow('keep-2:free', '0', '0'), makeOrRow(PAID_REGULAR, '0.0000015', '0.0000075'), makeOrRow(PAID_TILDE_ALIAS, '0.0000015', '0.0000075'), makeOrRow(FREE_CONTROL, '0', '0')] })
          : jsonResp({});
      },
    });

    const afterModels = readComboModels(dbPath);
    const leakedPaidModels = afterModels.filter(
      (m) => m === `openrouter/${PAID_REGULAR}` || m === `openrouter/${PAID_TILDE_ALIAS}`
    );
    expect(leakedPaidModels).toEqual([]);
    expect(afterModels).not.toContain(`openrouter/${PAID_REGULAR}`);
    expect(afterModels).not.toContain(`openrouter/${PAID_TILDE_ALIAS}`);
  });
});
