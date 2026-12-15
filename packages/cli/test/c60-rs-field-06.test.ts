/**
 * packages/cli/test/c60-rs-field-06.test.ts
 *
 * C60 / RS-FIELD-06 — regression tests.
 * A model the router has disabled (Tier B) must never be planned as a plain combo
 * addition, and apply must fail closed (zero write) if such a step ever reaches it.
 *
 * Coverage added after the independent review:
 *  - alias breadth: the router stores the disabled model under its UI alias
 *    (`ds`) while the tracker reports the provider id (`deepseek`);
 *  - fail closed: a router database without the disabled-model evidence is a
 *    refusal, never an empty "nothing is disabled" set;
 *  - OmniRoute: the gate is active there too (hidden custom models);
 *  - plan/apply parity: both paths use the same reader and the same verdict.
 *
 * All fixtures are synthetic: no real provider, model or combo names.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { createRequire } from 'node:module';
import {
  type RouterModelState,
} from '@routersync/core';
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

/** 9Router UI alias of the `deepseek` provider in the shipped 9Router registry. */
const NINE_ROUTER_ALIAS = 'ds';
/** Provider id the tracker uses for the same provider. */
const REGISTRY_PROVIDER = 'deepseek';

/** 9Router router state with a matched app version (G2a does not trigger). */
function nineMatchedState(): RouterModelState {
  return {
    router: '9router',
    appVersion: '0.5.119',
    versionMismatch: false,
    enabledModels: new Set([ENABLED_MODEL]),
    disabledModels: new Set([DISABLED_MODEL]),
    comboModels: new Set([`${PROV}/base1`, `${PROV}/base2`]),
    comboNames: new Set([COMBO]),
    customModels: new Set(),
    catalogModels: new Set(),
    availableModels: new Set([ENABLED_MODEL]),
    connectionEnabledModels: new Set(),
    availabilityProviders: new Set(),
    diagnostics: {
      dbResolved: true,
      dbOpened: true,
      missingTables: [],
      parseErrors: 0,
      versionMismatch: false,
      availabilitySource: 'direct',
    },
    classify: (_provider: string, modelId: string) => {
      const id = `${_provider}/${modelId.startsWith('models/') ? modelId.slice('models/'.length) : modelId}`;
      if (id === DISABLED_MODEL) {
        return { tier: 'B', inCombo: false, inconsistent: false, reason: 'Disabled in router kv' };
      }
      return { tier: 'A', inCombo: false, inconsistent: false, reason: 'Available in router UI' };
    },
  };
}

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
    disabledModels: [],
    routerState: nineMatchedState(),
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

interface NineFixtureOptions {
  /** Provider id reported by the tracker (the combo rule uses it too). */
  provider?: string;
  /** Model id reported by the tracker. */
  model?: string;
  /** kv key that stores the disabled model (9Router UI alias). */
  disabledKey?: string;
  /** Model id stored as disabled. */
  disabledModel?: string;
  /** Set false to leave the `kv` table out (missing evidence). */
  includeEvidenceTable?: boolean;
}

/**
 * Synthetic 9Router DB: one managed combo, one tracker event and (optionally)
 * a `kv` row listing a disabled model.
 */
function makeNineFixture(options: NineFixtureOptions = {}): ApplyFixture {
  const provider = options.provider ?? PROV;
  const model = options.model ?? 'alpha';
  const disabledKey = options.disabledKey ?? provider;
  const disabledModel = options.disabledModel ?? model;
  const includeEvidenceTable = options.includeEvidenceTable !== false;

  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-c60-field06-'));
  tempDirs.push(stateDir);
  const dbPath = path.join(stateDir, 'router.sqlite');
  const now = new Date().toISOString();
  const beforeModels = [`${provider}/base1`, `${provider}/base2`];

  const db = new DatabaseSync(dbPath);
  db.exec(
    'CREATE TABLE combos (id TEXT, name TEXT, kind TEXT, models TEXT, createdAt TEXT, updatedAt TEXT);' +
      'CREATE TABLE _meta (key TEXT, value TEXT);' +
      'CREATE TABLE settings (id INTEGER, data TEXT);' +
      (includeEvidenceTable ? 'CREATE TABLE kv (scope TEXT, key TEXT, value TEXT);' : '')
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
  db.prepare("INSERT INTO _meta VALUES ('appVersion', '0.5.119')").run();
  if (includeEvidenceTable) {
    db.prepare('INSERT INTO kv VALUES (?, ?, ?)').run(
      'disabledModels',
      disabledKey,
      JSON.stringify([disabledModel])
    );
  }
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
      `      providers: [${provider}]`,
      '      maxAdds: 3',
      'adopt: []',
      '',
    ].join('\n'),
    'utf8'
  );

  fs.writeFileSync(
    path.join(stateDir, 'tracker-state.json'),
    JSON.stringify({ providers: { [provider]: { status: 'ok', lastScanAt: now } } }),
    'utf8'
  );
  fs.writeFileSync(
    path.join(stateDir, 'track-events.jsonl'),
    JSON.stringify({ provider, type: 'model_added', models: [model], timestamp: now }) + '\n',
    'utf8'
  );

  return { stateDir, dbPath, configPath, beforeModels };
}

/**
 * Synthetic OmniRoute DB: one managed combo plus a hidden custom model, which is
 * how OmniRoute records "this model is disabled".
 */
function makeOmniFixture(options: { provider: string; model: string }): ApplyFixture {
  const { provider, model } = options;

  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-c60-field06-omni-'));
  tempDirs.push(stateDir);
  const dbPath = path.join(stateDir, 'router.sqlite');
  const now = new Date().toISOString();
  const beforeModels = [`${provider}/base1`, `${provider}/base2`];

  const db = new DatabaseSync(dbPath);
  db.exec(
    'CREATE TABLE combos (id TEXT, name TEXT, data TEXT, created_at TEXT, updated_at TEXT, sort_order INTEGER, system_message TEXT);' +
      'CREATE TABLE key_value (namespace TEXT, key TEXT, value TEXT);'
  );
  db.prepare('INSERT INTO combos VALUES (?, ?, ?, ?, ?, ?, ?)').run(
    COMBO,
    COMBO,
    JSON.stringify({ strategy: 'priority', models: beforeModels, managed: true }),
    now,
    now,
    0,
    null
  );
  db.prepare('INSERT INTO key_value VALUES (?, ?, ?)').run(
    'customModels',
    provider,
    JSON.stringify([{ id: model, name: model, source: 'manual', isHidden: true }])
  );
  db.close();

  const configPath = path.join(stateDir, 'routersync.yaml');
  fs.writeFileSync(
    configPath,
    [
      'version: 1',
      'routers:',
      '  - id: synthetic-omni',
      '    adapter: omniroute',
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
      '      - synthetic-omni',
      '    size: 3',
      '    autoMaintain:',
      '      enabled: true',
      `      providers: [${provider}]`,
      '      maxAdds: 3',
      'adopt: []',
      '',
    ].join('\n'),
    'utf8'
  );

  fs.writeFileSync(
    path.join(stateDir, 'tracker-state.json'),
    JSON.stringify({ providers: { [provider]: { status: 'ok', lastScanAt: now } } }),
    'utf8'
  );
  fs.writeFileSync(
    path.join(stateDir, 'track-events.jsonl'),
    JSON.stringify({ provider, type: 'model_added', models: [model], timestamp: now }) + '\n',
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

function readOmniModels(dbPath: string): string[] {
  const db = new DatabaseSync(dbPath);
  try {
    const rows = db.prepare('SELECT data FROM combos').all() as Array<{ data: string }>;
    const parsed = JSON.parse(rows[0]?.data ?? '{}') as { models?: string[] };
    return parsed.models ?? [];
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

  it('excludes a router-disabled model from plan.adds and reports model-disabled-needs-enable', () => {
    const res = computePlan(basePlanInput({ disabledModels: [DISABLED_MODEL] }));

    expect(res.adds).toEqual([{ combo: COMBO, model: ENABLED_MODEL, position: 'end' }]);
    expect(res.adds.map((a) => a.model)).not.toContain(DISABLED_MODEL);
    expect(res.blocked).toContainEqual({
      combo: COMBO,
      model: DISABLED_MODEL,
      reason: 'model-disabled-needs-enable',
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
      reason: 'model-disabled-needs-enable',
    });
  });

  it('never plain-adds an unresolvable model id; reports model-tier-unknown-needs-configure', () => {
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
      reason: 'model-tier-unknown-needs-configure',
    });
  });

  it('maintain plan reads the router disabled set and never plans a disabled model', async () => {
    const fixture = makeNineFixture();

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
      reason: 'model-disabled-needs-enable',
    });
  });

  it('blocks a model the router disabled under its UI alias while the tracker uses the provider id', async () => {
    // The router stores the disabled model under the 9Router UI alias `ds`;
    // the tracker reports the provider id `deepseek`. Both address one provider.
    const fixture = makeNineFixture({
      provider: REGISTRY_PROVIDER,
      model: 'synthmodel',
      disabledKey: NINE_ROUTER_ALIAS,
      disabledModel: 'synthmodel',
    });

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
    const candidate = `${REGISTRY_PROVIDER}/synthmodel`;
    expect(plan.adds.map((a) => a.model)).not.toContain(candidate);
    expect(plan.blocked).toContainEqual({
      combo: COMBO,
      model: candidate,
      reason: 'model-disabled-needs-enable',
    });
  });

  it('refuses to plan when the router database carries no disabled-model evidence', async () => {
    const fixture = makeNineFixture({ includeEvidenceTable: false });

    const result = await captureRun(() =>
      runMaintainPlanCommand({
        configPath: fixture.configPath,
        router: 'synthetic-nine',
        stateDir: fixture.stateDir,
        json: true,
      })
    );

    const output = [...result.stdout, ...result.stderr].join('\n');
    expect(result.exitCode).toBe(1);
    expect(output).toContain('MAINTAIN-REFUSED reason=router-state-indeterminate');
    expect(output).toContain('router-db-missing-table:kv');
  });

  it('blocks a model OmniRoute has hidden (the gate is active for OmniRoute too)', async () => {
    const fixture = makeOmniFixture({ provider: PROV, model: 'alpha' });

    const result = await captureRun(() =>
      runMaintainPlanCommand({
        configPath: fixture.configPath,
        router: 'synthetic-omni',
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
      reason: 'add-unsupported-router',
    });
  });

  it('apply fails closed with zero write when the plan carries a router-disabled add', async () => {
    const fixture = makeNineFixture();
    rememberEnv('ROUTERSYNC_TEST_FAST');
    rememberEnv('ROUTERSYNC_TEST_CONFIRM');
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

  it('plan and apply agree: the model blocked at plan time is refused at apply time', async () => {
    const fixture = makeNineFixture({
      provider: REGISTRY_PROVIDER,
      model: 'synthmodel',
      disabledKey: NINE_ROUTER_ALIAS,
      disabledModel: 'synthmodel',
    });
    const candidate = `${REGISTRY_PROVIDER}/synthmodel`;

    const planRun = await captureRun(() =>
      runMaintainPlanCommand({
        configPath: fixture.configPath,
        router: 'synthetic-nine',
        stateDir: fixture.stateDir,
        json: true,
      })
    );
    expect(planRun.exitCode).toBe(0);
    const plan = JSON.parse(planRun.stdout.join('\n')) as MaintainPlanResult;
    expect(plan.blocked).toContainEqual({
      combo: COMBO,
      model: candidate,
      reason: 'model-disabled-needs-enable',
    });

    rememberEnv('ROUTERSYNC_TEST_FAST');
    rememberEnv('ROUTERSYNC_TEST_CONFIRM');
    process.env['ROUTERSYNC_TEST_FAST'] = '1';
    process.env['ROUTERSYNC_TEST_CONFIRM'] = 'chay';

    const craftedPlan: MaintainPlanResult = {
      removes: [],
      adds: [{ combo: COMBO, model: candidate, position: 'end' }],
      blocked: [],
      agentTargets: [],
      summary: { unmanagedTouched: 0, autoEligible: [] },
      planHash: '0000000000000000',
    };

    const result = await captureRun(() =>
      runMaintainApplyCommand({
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
      })
    );
    const output = [...result.stdout, ...result.stderr].join('\n');

    expect(result.exitCode).toBe(1);
    expect(output).toContain('MAINTAIN-REFUSED reason=model-disabled');
    expect(readModels(fixture.dbPath)).toEqual(fixture.beforeModels);
  });

  it('apply refuses when the router state cannot be read (no empty disabled set)', async () => {
    const fixture = makeNineFixture({ includeEvidenceTable: false });
    rememberEnv('ROUTERSYNC_TEST_FAST');
    rememberEnv('ROUTERSYNC_TEST_CONFIRM');
    process.env['ROUTERSYNC_TEST_FAST'] = '1';
    process.env['ROUTERSYNC_TEST_CONFIRM'] = 'chay';

    const craftedPlan: MaintainPlanResult = {
      removes: [],
      adds: [{ combo: COMBO, model: ENABLED_MODEL, position: 'end' }],
      blocked: [],
      agentTargets: [],
      summary: { unmanagedTouched: 0, autoEligible: [] },
      planHash: '0000000000000000',
    };

    const result = await captureRun(() =>
      runMaintainApplyCommand({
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
      })
    );
    const output = [...result.stdout, ...result.stderr].join('\n');

    expect(result.exitCode).toBe(1);
    expect(output).toContain('MAINTAIN-REFUSED reason=router-state-indeterminate');
    expect(readModels(fixture.dbPath)).toEqual(fixture.beforeModels);
  });

  it('keeps the OmniRoute combo untouched when the apply is refused', async () => {
    const fixture = makeOmniFixture({ provider: PROV, model: 'alpha' });
    rememberEnv('ROUTERSYNC_TEST_FAST');
    rememberEnv('ROUTERSYNC_TEST_CONFIRM');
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

    const result = await captureRun(() =>
      runMaintainApplyCommand({
        only: COMBO,
        agents: 'hermes',
        planHash: craftedPlan.planHash,
        configPath: fixture.configPath,
        router: 'synthetic-omni',
        stateDir: fixture.stateDir,
        dryRun: false,
        isTTY: false,
        allowTestBypass: true,
        planResultOverride: craftedPlan,
      })
    );
    const output = [...result.stdout, ...result.stderr].join('\n');

    expect(result.exitCode).toBe(1);
    expect(output).toContain('MAINTAIN-REFUSED reason=model-disabled');
    expect(readOmniModels(fixture.dbPath)).toEqual(fixture.beforeModels);
  });
});
