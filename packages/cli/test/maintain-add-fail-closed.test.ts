import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createRequire } from 'node:module';
import {
  readRouterModelState,
  type ModelTierClassification,
  type RouterModelState,
} from '@routersync/core';
import { computePlan, type MaintainPlanInput } from '../src/maintain/plan.js';
import { classifyMaintainAdd } from '../src/sync/model-tier.js';

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('node:sqlite') as {
  DatabaseSync: new (path: string) => {
    exec(sql: string): void;
    prepare(sql: string): { run(...args: unknown[]): unknown };
    close(): void;
  };
};

const PROVIDER = 'synthprov';
const MODEL = 'unactivated-model';
const COMBO = 'synth-combo';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function routerStateWith(classification: ModelTierClassification): RouterModelState {
  return {
    router: '9router',
    appVersion: '0.5.119',
    versionMismatch: false,
    enabledModels: new Set(),
    disabledModels: new Set(),
    comboModels: new Set(),
    comboNames: new Set(),
    customModels: new Set(),
    catalogModels: new Set(),
    availableModels: new Set(),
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
    classify: () => classification,
  };
}

function planInput(model: string, routerState: RouterModelState): MaintainPlanInput {
  return {
    router: '9router',
    policyMode: 'manual',
    combos: [
      {
        id: COMBO,
        managed: true,
        models: [`${PROVIDER}/base1`, `${PROVIDER}/base2`],
        rule: { providers: [PROVIDER] },
      },
    ],
    providers: {
      [PROVIDER]: { status: 'ok', added: [{ id: model }] },
    },
    disabledModels: [],
    routerState,
  };
}

describe('classifyMaintainAdd fail-closed classification', () => {
  it('blocks UNKNOWN tier even when classification is not inconsistent', () => {
    const routerState = routerStateWith({
      tier: 'UNKNOWN',
      inCombo: false,
      inconsistent: false,
      reason: 'snapshot-version-mismatch',
    });

    expect(classifyMaintainAdd(`${PROVIDER}/${MODEL}`, new Set(), routerState)).toBe(
      'NEEDS_CONFIGURE'
    );

    const result = computePlan(planInput(`${PROVIDER}/${MODEL}`, routerState));
    expect(result.adds).toHaveLength(0);
    expect(result.blocked).toContainEqual({
      combo: COMBO,
      model: `${PROVIDER}/${MODEL}`,
      reason: 'model-tier-unknown-needs-configure',
    });
  });

  it('blocks a provider model absent from available and custom models', () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-maintain-add-'));
    tempDirs.push(stateDir);
    const dbPath = path.join(stateDir, 'router.sqlite');

    const db = new DatabaseSync(dbPath);
    db.exec(
      'CREATE TABLE _meta (key TEXT, value TEXT);' +
        'CREATE TABLE kv (scope TEXT, key TEXT, value TEXT);' +
        'CREATE TABLE combos (id TEXT, name TEXT, models TEXT);' +
        "INSERT INTO _meta VALUES ('appVersion', '0.6.2');" +
        `INSERT INTO kv VALUES ('disabledModels', '${PROVIDER}', '[]');`
    );
    db.close();

    const routerState = readRouterModelState('9router', {
      dbPath,
      availabilitySource: 'direct',
    });
    const modelId = `${PROVIDER}/${MODEL}`;

    expect(routerState.availableModels.has(modelId)).toBe(false);
    expect(routerState.customModels.has(modelId)).toBe(false);
    expect(routerState.classify(PROVIDER, MODEL)).toMatchObject({
      tier: 'UNKNOWN',
      inconsistent: false,
      reason: 'snapshot-version-mismatch',
    });

    const result = computePlan(planInput(modelId, routerState));
    expect(result.adds).toHaveLength(0);
    expect(result.blocked).toContainEqual({
      combo: COMBO,
      model: modelId,
      reason: 'model-tier-unknown-needs-configure',
    });
  });

  it('keeps tier A model as ADD', () => {
    const routerState = routerStateWith({
      tier: 'A',
      inCombo: false,
      inconsistent: false,
      reason: 'Available in router UI',
    });
    const modelId = `${PROVIDER}/${MODEL}`;

    expect(classifyMaintainAdd(modelId, new Set(), routerState)).toBe('ADD');

    const result = computePlan(planInput(modelId, routerState));
    expect(result.adds).toEqual([{ combo: COMBO, model: modelId, position: 'end' }]);
    expect(result.blocked).toHaveLength(0);
  });
});
