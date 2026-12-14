import { describe, expect, it } from 'vitest';
import { computePlan, type MaintainPlanInput } from '../src/maintain/plan.js';

const PROVIDER = 'synthprov';
const MODEL = 'new-model';
const COMBO = 'synth-combo';

function routerState(versionMismatch: boolean, router: '9router' | 'omniroute' = '9router') {
  return {
    router,
    appVersion: versionMismatch ? '0.6.2' : '0.5.119',
    versionMismatch,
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
      versionMismatch,
      availabilitySource: 'direct',
    },
    classify: () => ({ tier: 'A', inCombo: false, inconsistent: false, reason: 'ok' }),
  };
}

function planInput(router: string, model: string, routerState: unknown): MaintainPlanInput {
  return {
    router,
    policyMode: 'manual',
    combos: [
      {
        id: COMBO,
        managed: true,
        models: [`${PROVIDER}/base1`, `${PROVIDER}/base2`],
        rule: { providers: [PROVIDER] },
      },
    ],
    providers: { [PROVIDER]: { status: 'ok', added: [{ id: model }] } },
    disabledModels: [],
    routerState,
  };
}

describe('G2: hard-gate ADD/ENABLE for 9Router-only', () => {
  it('G2a: 9Router version mismatch blocks ADD with runtime-version-unverified', () => {
    const res = computePlan(planInput('9router', `${PROVIDER}/${MODEL}`, routerState(true)));
    expect(res.adds).toHaveLength(0);
    expect(res.blocked).toContainEqual({
      combo: COMBO,
      model: `${PROVIDER}/${MODEL}`,
      reason: 'runtime-version-unverified',
    });
  });

  it('G2a: 9Router version match allows ADD', () => {
    const res = computePlan(planInput('9router', `${PROVIDER}/${MODEL}`, routerState(false)));
    expect(res.adds).toEqual([{ combo: COMBO, model: `${PROVIDER}/${MODEL}`, position: 'end' }]);
    expect(res.blocked).toHaveLength(0);
  });

  it('G2b: OmniRoute ADD blocked with add-unsupported-router', () => {
    const res = computePlan(
      planInput('omniroute', `${PROVIDER}/${MODEL}`, routerState(false, 'omniroute'))
    );
    expect(res.adds).toHaveLength(0);
    expect(res.blocked).toContainEqual({
      combo: COMBO,
      model: `${PROVIDER}/${MODEL}`,
      reason: 'add-unsupported-router',
    });
  });

  it('G2b: LiteLLM ADD blocked with add-unsupported-router', () => {
    const res = computePlan(planInput('litellm', `${PROVIDER}/${MODEL}`, routerState(false, 'litellm')));
    expect(res.adds).toHaveLength(0);
    expect(res.blocked).toContainEqual({
      combo: COMBO,
      model: `${PROVIDER}/${MODEL}`,
      reason: 'add-unsupported-router',
    });
  });

  it('G2b: unknown router kind (no routerState) blocks ADD with add-unsupported-router', () => {
    const res = computePlan(planInput('9router', `${PROVIDER}/${MODEL}`, undefined));
    expect(res.adds).toHaveLength(0);
    expect(res.blocked).toContainEqual({
      combo: COMBO,
      model: `${PROVIDER}/${MODEL}`,
      reason: 'add-unsupported-router',
    });
  });

  it('G2b: OmniRoute XÓA unchanged (removals still planned)', () => {
    const res = computePlan({
      router: 'omniroute',
      policyMode: 'manual',
      combos: [
        {
          id: COMBO,
          managed: true,
          models: [`${PROVIDER}/base1`, `${PROVIDER}/base2`, `${PROVIDER}/base3`],
          rule: { providers: [PROVIDER] },
        },
      ],
      providers: { [PROVIDER]: { status: 'ok', removed: [`${PROVIDER}/base1`], added: [] } },
      disabledModels: [],
      routerState: routerState(false, 'omniroute'),
    });
    expect(res.removes).toContainEqual({
      combo: COMBO,
      model: `${PROVIDER}/base1`,
      reason: 'model-removed',
    });
  });
});
