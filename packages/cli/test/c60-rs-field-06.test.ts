/**
 * packages/cli/test/c60-rs-field-06.test.ts
 *
 * C60 / RS-FIELD-06 — RED-FIRST regression tests.
 * A model the router has disabled (Tier B) must never be planned as a plain combo
 * addition, and apply must fail closed (zero write) if such a step ever reaches it.
 *
 * All fixtures are synthetic: no real provider, model or combo names.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { createRequire } from 'node:module';
import { computePlan, type MaintainPlanInput, type MaintainPlanResult } from '../src/maintain/plan.js';
import { runMaintainApplyCommand, runMaintainPlanCommand, type MaintainApplyOptions } from '../src/commands/maintain.js';

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('node:sqlite') as {
  DatabaseSync: new (p: string) => {
    exec(sql: string): void;
    prepare(sql: string): { run(...args: unknown[]): unknown; all(): unknown };
    close(): void;
  };
};

class ExitSignal extends Error {
  readonly code: number;
  constructor(code: number) {
    super(`EXIT_${code}`);
    this.code = code;
  }
}

const PROV = 'synthprov';
const DISABLED_MODEL = `${PROV}/alpha`;
const ENABLED_MODEL = `${PROV}/beta`;
const COMBO = 'synth-combo';

function basePlanInput(overrides: Partial<MaintainPlanInput> = {}): MaintainPlanInput {
  return {
    router: 'synthetic-router',
    combos: [
      {
        id: COMBO,
        managed: true,
        models: [`${PROV}/base1`, `${PROV}/base2`],
        rule: { providers: [PROV] },
      },
    ],
    providers: {
      [PROV]: {
        status: 'ok',
        added: [{ id: DISABLED_MODEL }, { id: ENABLED_MODEL }],
      },
    },
    ...overrides,
  };
}

const tempDirs: string[] = [];
const savedEnv = new Map<string, string | undefined>();

function rememberEnv(key: string): void {
  if (!savedEnv.has(key)) savedEnv.set(key, process.env[key]);
}

function restoreEnv(): void {
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  savedEnv.clear();
}

interface ApplyFixture {
  stateDir: string;
  dbPath: string;
  configPath: string;
  beforeModels: string[];
}

/** Synthetic 9Router DB: one managed combo + a kv row listing a disabled model. */
function makeApplyFixture(): ApplyFixture {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-c60-field06-'));
  tempDirs.push(stateDir);
  const dbPath = path.join(stateDir, 'router.sqlite');
  const now = new Date().toISOString();
  const beforeModels = [`${PROV}/base1`, `${PROV}/base2`];

  const db = new DatabaseSync(dbPath);
  db.exec(
    'CREATE TABLE combos (id TEXT, name TEXT, kind TEXT, models TEXT, createdAt TEXT, updatedAt TEXT);' +
      'CREATE TABLE settings (id INTEGER, data TEXT);' +
      'CREATE TABLE kv (scope TEXT, key TEXT, value TEXT);'
  );
  db.prepare('INSERT INTO combos VALUES (?, ?, ?, ?, ?, ?)').run(
    COMBO,
    COMBO,
    null,
    JSON.stringify(beforeModels),
    now,
    now
  );
  db.prepare('INSERT INTO settings VALUES (?, ?)').run(1, '{}');
  db.prepare('INSERT INTO kv VALUES (?, ?, ?)').run(
    'disabledModels',
    PROV,
    JSON.stringify(['alpha'])
  );
  db.close();

  const configPath = path.join(stateDir, 'routersync.yaml');
  fs.writeFileSync(
    configPath,
    [
      'version: 1',
      'routers:',
      '  - id: synthetic-nine',
      '    adapter: 9router',
      '    write: db',
      '    db:',
      `      path: ${dbPath}`,
      '    baseUrl: http://127.0.0.1:1',
      '    servingWaitMs: 10',
      '    reload:',
      '      type: none',
      'policy:',
      '  mode: manual',
      'combos:',
      `  - name: ${COMBO}`,
      '    routers:',
      '      - synthetic-nine',
      '    size: 3',
      '    autoMaintain:',
      '      enabled: true',
      `      providers: [${PROV}]`,
      '      maxAdds: 3',
      'adopt: []',
      '',
    ].join('\n'),
    'utf8'
  );

  fs.writeFileSync(
    path.join(stateDir, 'tracker-state.json'),
    JSON.stringify({ providers: { [PROV]: { status: 'ok', lastScanAt: now } } }),
    'utf8'
  );
  fs.writeFileSync(
    path.join(stateDir, 'track-events.jsonl'),
    JSON.stringify({ provider: PROV, type: 'model_added', models: ['alpha'], timestamp: now }) + '\n',
    'utf8'
  );

  return { stateDir, dbPath, configPath, beforeModels };
}

function readModels(dbPath: string): string[] {
  const db = new DatabaseSync(dbPath);
  try {
    const rows = db.prepare('SELECT models FROM combos').all() as Array<{ models: string }>;
    return JSON.parse(rows[0]?.models ?? '[]');
  } finally {
    db.close();
  }
}

async function captureRun(fn: () => Promise<void>): Promise<{
  exitCode: number;
  stdout: string[];
  stderr: string[];
}> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const logSpy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    stdout.push(args.map(String).join(' '));
  });
  const errSpy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    stderr.push(args.map(String).join(' '));
  });
  const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number | string | null) => {
    throw new ExitSignal(typeof code === 'number' ? code : Number(code ?? 0));
  }) as never);

  let exitCode = 0;
  try {
    await fn();
  } catch (err) {
    if (err instanceof ExitSignal) exitCode = err.code;
    else {
      logSpy.mockRestore();
      errSpy.mockRestore();
      exitSpy.mockRestore();
      throw err;
    }
  }
  logSpy.mockRestore();
  errSpy.mockRestore();
  exitSpy.mockRestore();
  return { exitCode, stdout, stderr };
}

describe('C60 / RS-FIELD-06: disabled (Tier B) models never become plain combo adds', () => {
  beforeEach(() => {
    savedEnv.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    restoreEnv();
    for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('excludes a router-disabled model from plan.adds and reports MODEL_DISABLED_NEEDS_ENABLE', () => {
    const res = computePlan(basePlanInput({ disabledModels: [DISABLED_MODEL] }));

    expect(res.adds).toEqual([{ combo: COMBO, model: ENABLED_MODEL, position: 'end' }]);
    expect(res.adds.map((a) => a.model)).not.toContain(DISABLED_MODEL);
    expect(res.blocked).toContainEqual({
      combo: COMBO,
      model: DISABLED_MODEL,
      reason: 'MODEL_DISABLED_NEEDS_ENABLE',
    });
  });

  it('matches the disabled entry after normalising the models/ prefix', () => {
    const prefixed = `${PROV}/models/alpha`;
    const input = basePlanInput({
      combos: [
        {
          id: COMBO,
          managed: true,
          models: [`${PROV}/base1`, `${PROV}/base2`],
          rule: { providers: [PROV] },
        },
      ],
      providers: { [PROV]: { status: 'ok', added: [{ id: prefixed }] } },
      disabledModels: [DISABLED_MODEL],
    });

    const res = computePlan(input);
    expect(res.adds).toHaveLength(0);
    expect(res.blocked).toContainEqual({
      combo: COMBO,
      model: prefixed,
      reason: 'MODEL_DISABLED_NEEDS_ENABLE',
    });
  });

  it('never plain-adds an unresolvable model id; reports MODEL_TIER_UNKNOWN_NEEDS_CONFIGURE', () => {
    const malformed = 'unresolvable-model-id';
    const input = basePlanInput({
      providers: { [PROV]: { status: 'ok', added: [{ id: malformed }] } },
      disabledModels: [],
    });

    const res = computePlan(input);
    expect(res.adds).toHaveLength(0);
    expect(res.blocked).toContainEqual({
      combo: COMBO,
      model: malformed,
      reason: 'MODEL_TIER_UNKNOWN_NEEDS_CONFIGURE',
    });
  });

  it('maintain plan reads the router disabled set and never plans a disabled model', async () => {
    const fixture = makeApplyFixture();
    rememberEnv('ROUTERSYNC_9ROUTER_DB');
    process.env['ROUTERSYNC_9ROUTER_DB'] = fixture.dbPath;

    const result = await captureRun(() =>
      runMaintainPlanCommand({
        configPath: fixture.configPath,
        router: 'synthetic-nine',
        stateDir: fixture.stateDir,
        json: true,
      })
    );

    expect(result.exitCode).toBe(0);
    const plan = JSON.parse(result.stdout.join('\n')) as MaintainPlanResult;
    expect(plan.adds.map((a) => a.model)).not.toContain(DISABLED_MODEL);
    expect(plan.blocked).toContainEqual({
      combo: COMBO,
      model: DISABLED_MODEL,
      reason: 'MODEL_DISABLED_NEEDS_ENABLE',
    });
  });

  it('apply fails closed with zero write when the plan carries a router-disabled add', async () => {
    const fixture = makeApplyFixture();
    rememberEnv('ROUTERSYNC_9ROUTER_DB');
    rememberEnv('ROUTERSYNC_TEST_FAST');
    rememberEnv('ROUTERSYNC_TEST_CONFIRM');
    process.env['ROUTERSYNC_9ROUTER_DB'] = fixture.dbPath;
    process.env['ROUTERSYNC_TEST_FAST'] = '1';
    process.env['ROUTERSYNC_TEST_CONFIRM'] = 'chay';

    const craftedPlan: MaintainPlanResult = {
      removes: [],
      adds: [{ combo: COMBO, model: DISABLED_MODEL, position: 'end' }],
      blocked: [],
      agentTargets: [],
      summary: { unmanagedTouched: 0, autoEligible: [] },
      planHash: '0000000000000000',
    };

    const options: MaintainApplyOptions = {
      only: COMBO,
      agents: 'hermes',
      planHash: craftedPlan.planHash,
      configPath: fixture.configPath,
      router: 'synthetic-nine',
      stateDir: fixture.stateDir,
      dryRun: false,
      isTTY: false,
      allowTestBypass: true,
      planResultOverride: craftedPlan,
    };

    const result = await captureRun(() => runMaintainApplyCommand(options));
    const output = [...result.stdout, ...result.stderr].join('\n');

    expect(result.exitCode).toBe(1);
    expect(output).toContain('MAINTAIN-REFUSED reason=model-disabled');
    expect(readModels(fixture.dbPath)).toEqual(fixture.beforeModels);
  });
});
