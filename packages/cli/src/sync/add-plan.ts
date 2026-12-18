/**
 * packages/cli/src/sync/add-plan.ts
 *
 * Strict, preview-only validation for the C147 `add-plan` v1 contract.
 *
 * This module never writes a router database and never creates a backup. It
 * opens one WAL-safe read-only SQLite connection and reports every failed
 * precondition separately so the operator can correct the plan before a
 * future write-capable PR is considered.
 */

import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  canonicalJsonStringify,
  canonicalProviderId,
  getEquivalentProviderPrefixes,
  NINE_ROUTER_PROVIDER_ALIASES,
  openBetterSqlite3,
  sanitizeUntrustedString,
  type SqliteDriver,
} from '@routersync/core';
import { isFreeTierQuotaProvider } from '../rank/filters.js';

export const ADD_PLAN_MIN_CONTEXT_TOKENS = 128_000;

/**
 * Versions whose 9Router add-plan preview contract has been verified.
 *
 * This table covers preview-only schema and read behavior. It does not verify
 * write, enable, read-back, backup, or rollback behavior for future apply paths.
 */
export const ADD_PLAN_PREVIEW_VERIFIED_NINE_ROUTER_VERSIONS = [
  '0.5.119',
  '0.6.2',
] as const;

const HEX_64_RE = /^[0-9a-f]{64}$/i;
const ISO_DATE_TIME_RE =
  /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,6})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;

export type AddPlanValidationErrorCode =
  | 'add-plan-invalid-json'
  | 'add-plan-schema-invalid'
  | 'add-plan-hash-invalid'
  | 'add-plan-hash-mismatch'
  | 'add-unsupported-router';

export class AddPlanValidationError extends Error {
  readonly code: AddPlanValidationErrorCode;
  readonly fieldPaths: readonly string[];

  constructor(
    code: AddPlanValidationErrorCode,
    message: string,
    fieldPaths: readonly string[] = []
  ) {
    const safeMessage = sanitizeUntrustedString(message, 2000);
    super(`${code}: ${safeMessage}`);
    this.name = 'AddPlanValidationError';
    this.code = code;
    this.fieldPaths = fieldPaths;
  }
}

export interface AddPlanSourceEvidence {
  url: string;
  retrievedAt: string;
}

export interface AddPlanModelEvidence {
  priceUsd: {
    input: number;
    output: number;
  };
  contextTokens: number;
  outputModalities: string[];
  sources: AddPlanSourceEvidence[];
}

export interface AddPlanProviderActivation {
  provider: string;
  model: string;
  type: 'llm';
  evidence: AddPlanModelEvidence;
}

export interface AddPlanComboInsertion {
  combo: string;
  model: string;
  position: number;
  reason: string;
}

export interface ValidatedAddPlan {
  schemaVersion: 1;
  router: '9router';
  planHash: string;
  providerActivations: AddPlanProviderActivation[];
  comboInsertions: AddPlanComboInsertion[];
}

export type AddPlanBlockerCode =
  | 'runtime-version-unverified'
  | 'available-models-unverified'
  | 'live-db-unreadable'
  | 'live-schema-invalid'
  | 'model-key-invalid'
  | 'model-already-available'
  | 'model-already-custom'
  | 'duplicate-provider-activation'
  | 'provider-connection-missing'
  | 'provider-connection-inactive'
  | 'context-below-minimum'
  | 'price-not-zero'
  | 'output-not-text'
  | 'combo-not-found'
  | 'combo-models-invalid'
  | 'combo-model-already-present'
  | 'combo-model-not-planned'
  | 'duplicate-combo-insertion'
  | 'combo-position-conflict'
  | 'combo-position-out-of-range';

export interface AddPlanBlocker {
  code: AddPlanBlockerCode;
  message: string;
}

export type AddPlanWarningCode = 'free-tier-nonzero-l2-price';
export interface AddPlanWarning { code: AddPlanWarningCode; provider: string; model: string; message: string }

export interface AddPlanProviderPreview {
  provider: string;
  model: string;
  type: 'llm';
  customModelKey: string;
  state: 'ready' | 'blocked';
  blockers: AddPlanBlocker[];
}

export interface AddPlanComboPreview {
  combo: string;
  model: string;
  position: number;
  reason: string;
  state: 'ready' | 'blocked';
  resultingModels: string[];
  blockers: AddPlanBlocker[];
}

export interface AddPlanPreview {
  status: 'ready' | 'rejected';
  planHash: string;
  blockers: AddPlanBlocker[];
  warnings?: AddPlanWarning[] | undefined;
  providerActivations: AddPlanProviderPreview[];
  comboInsertions: AddPlanComboPreview[];
  writes: 0;
  backups: 0;
}

export interface AddPlanAvailableModels {
  runtimeVersion: string;
  byProvider: ReadonlyMap<string, ReadonlySet<string>>;
}

export interface AddPlanPreviewOptions {
  dbPath: string;
  availableModels?: AddPlanAvailableModels | undefined;
  strictZeroPrice?: boolean | undefined;
  freeTierProviders?: readonly string[] | undefined;
}

export interface AddPlanRuntimeCatalogPreviewOptions {
  dbPath: string;
  buildAvailableModels: (
    runtimeVersion: string | undefined
  ) => Promise<AddPlanAvailableModels>;
  strictZeroPrice?: boolean | undefined;
  freeTierProviders?: readonly string[] | undefined;
}

const AddPlanSourceSchema = z
  .object({
    url: z.string().trim().url().max(2000),
    retrievedAt: z
      .string()
      .trim()
      .refine(
        (value) => ISO_DATE_TIME_RE.test(value) && !Number.isNaN(Date.parse(value)),
        'retrievedAt must be a timezone-qualified ISO-8601 timestamp'
      ),
  })
  .strict();

const AddPlanEvidenceSchema = z
  .object({
    priceUsd: z
      .object({
        input: z.number().finite().nonnegative(),
        output: z.number().finite().nonnegative(),
      })
      .strict(),
    contextTokens: z.number().int().positive(),
    outputModalities: z.array(z.string().trim().min(1).max(100)).min(1).max(20),
    sources: z.array(AddPlanSourceSchema).min(1).max(20),
  })
  .strict();

const AddPlanProviderActivationSchema = z
  .object({
    provider: z.string().trim().min(1).max(100),
    model: z.string().trim().min(1).max(300),
    type: z.literal('llm'),
    evidence: AddPlanEvidenceSchema,
  })
  .strict();

const AddPlanComboInsertionSchema = z
  .object({
    combo: z.string().trim().min(1).max(200),
    model: z.string().trim().min(1).max(500),
    position: z.number().int().nonnegative(),
    reason: z.string().trim().min(1).max(1000),
  })
  .strict();

const AddPlanFileSchema = z
  .object({
    schemaVersion: z.literal(1),
    router: z.string().trim().min(1).max(50),
    planHash: z.string().regex(HEX_64_RE, 'planHash must be a 64-character SHA-256 hex digest'),
    providerActivations: z.array(AddPlanProviderActivationSchema).max(500),
    comboInsertions: z.array(AddPlanComboInsertionSchema).max(1000),
  })
  .strict();

export function computeAddPlanHashFromBody(rawWithoutPlanHash: unknown): string {
  return createHash('sha256')
    .update(canonicalJsonStringify(rawWithoutPlanHash), 'utf8')
    .digest('hex')
    .toLowerCase();
}

export function validateAndVerifyAddPlan(
  rawJsonText: string,
  expectedPlanHash: string
): ValidatedAddPlan {
  if (
    typeof expectedPlanHash !== 'string' ||
    !HEX_64_RE.test(expectedPlanHash)
  ) {
    throw new AddPlanValidationError(
      'add-plan-hash-invalid',
      '--expected-plan-hash must be an exact 64-character hexadecimal SHA-256 digest.'
    );
  }
  const normalizedExpectedHash = expectedPlanHash.toLowerCase();

  let rawParsed: unknown;
  try {
    rawParsed = JSON.parse(rawJsonText);
  } catch (error) {
    throw new AddPlanValidationError(
      'add-plan-invalid-json',
      `Malformed JSON in add-plan file: ${error instanceof Error ? error.message : String(error)}`
    );
  }

  if (!rawParsed || typeof rawParsed !== 'object' || Array.isArray(rawParsed)) {
    throw new AddPlanValidationError(
      'add-plan-schema-invalid',
      'Add-plan root must be a JSON object.',
      ['<root>']
    );
  }

  const parsedResult = AddPlanFileSchema.safeParse(rawParsed);
  if (!parsedResult.success) {
    const fieldPaths = parsedResult.error.issues.flatMap((issue) => {
      if (issue.code === 'unrecognized_keys') {
        return issue.keys.map((key) => String(key));
      }
      return [issue.path.join('.') || '<root>'];
    });
    throw new AddPlanValidationError(
      'add-plan-schema-invalid',
      parsedResult.error.issues
        .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
        .join('; '),
      fieldPaths
    );
  }

  const parsed = parsedResult.data;
  if (parsed.router !== '9router') {
    throw new AddPlanValidationError(
      'add-unsupported-router',
      `Add-plan v1 supports router "9router" only; received "${parsed.router}".`,
      ['router']
    );
  }

  const rawWithoutPlanHash = { ...(rawParsed as Record<string, unknown>) };
  delete rawWithoutPlanHash['planHash'];
  const recomputedHash = computeAddPlanHashFromBody(rawWithoutPlanHash);

  if (
    parsed.planHash.toLowerCase() !== recomputedHash ||
    normalizedExpectedHash !== recomputedHash
  ) {
    throw new AddPlanValidationError(
      'add-plan-hash-mismatch',
      `planHash mismatch (recomputed=${recomputedHash}, file=${parsed.planHash.toLowerCase()}, expected=${normalizedExpectedHash}).`
    );
  }

  return {
    schemaVersion: 1,
    router: '9router',
    planHash: recomputedHash,
    providerActivations: parsed.providerActivations,
    comboInsertions: parsed.comboInsertions,
  };
}

interface LiveProviderConnection {
  provider: string;
  isActive: boolean;
}

interface LiveCombo {
  id: string;
  name: string;
  models: string[];
  modelsAreValid: boolean;
}

interface LiveRouterState {
  appVersion: string | undefined;
  customModelKeys: Set<string>;
  connections: LiveProviderConnection[];
  combos: Map<string, LiveCombo>;
}

function blocker(code: AddPlanBlockerCode, message: string): AddPlanBlocker {
  return {
    code,
    message: sanitizeUntrustedString(message, 1000),
  };
}

function providerPrefixes(provider: string): Set<string> {
  return new Set(
    getEquivalentProviderPrefixes(provider.trim().toLowerCase(), NINE_ROUTER_PROVIDER_ALIASES)
  );
}

function providersMatch(left: string, right: string): boolean {
  const leftCanonical = canonicalProviderId(left);
  const rightCanonical = canonicalProviderId(right);
  if (leftCanonical && leftCanonical === rightCanonical) return true;

  const leftPrefixes = providerPrefixes(left);
  for (const prefix of providerPrefixes(right)) {
    if (leftPrefixes.has(prefix)) return true;
  }
  return false;
}

function normalizeModelId(modelId: string): string {
  return modelId.startsWith('models/') ? modelId.slice('models/'.length) : modelId;
}

function splitModelId(modelId: string): { provider: string; model: string } | undefined {
  const slashIndex = modelId.indexOf('/');
  if (slashIndex <= 0 || slashIndex >= modelId.length - 1) return undefined;
  return {
    provider: modelId.slice(0, slashIndex),
    model: normalizeModelId(modelId.slice(slashIndex + 1)),
  };
}

function modelIdsMatch(left: string, right: string): boolean {
  if (left === right) return true;
  const leftParts = splitModelId(left);
  const rightParts = splitModelId(right);
  if (!leftParts || !rightParts) return false;
  return (
    normalizeModelId(leftParts.model) === normalizeModelId(rightParts.model) &&
    providersMatch(leftParts.provider, rightParts.provider)
  );
}

function availableContainsModel(
  availableModels: ReadonlySet<string>,
  provider: string,
  model: string
): boolean {
  for (const candidate of availableModels) {
    if (candidate === model) return true;
    const candidateParts = splitModelId(candidate);
    if (!candidateParts) continue;
    if (
      normalizeModelId(candidateParts.model) === normalizeModelId(model) &&
      providersMatch(candidateParts.provider, provider)
    ) {
      return true;
    }
  }
  return false;
}

function findAvailableModelsForProvider(
  availableModels: AddPlanAvailableModels,
  provider: string
): ReadonlySet<string> | undefined {
  let found = false;
  const modelIds = new Set<string>();
  for (const [candidateProvider, candidateModelIds] of availableModels.byProvider) {
    if (!providersMatch(candidateProvider, provider)) continue;
    found = true;
    for (const modelId of candidateModelIds) modelIds.add(modelId);
  }
  return found && modelIds.size > 0 ? modelIds : undefined;
}

function readLiveRouterState(db: SqliteDriver): {
  state: LiveRouterState;
  blockers: AddPlanBlocker[];
} {
  const blockers: AddPlanBlocker[] = [];
  const requiredTables = ['_meta', 'kv', 'providerConnections', 'combos'];
  const existingTables = new Set(
    (
      db
        .prepare("SELECT name FROM sqlite_master WHERE type='table'")
        .all() as Array<{ name?: unknown }>
    ).map((row) => String(row.name ?? ''))
  );

  for (const table of requiredTables) {
    if (!existingTables.has(table)) {
      blockers.push(
        blocker('live-schema-invalid', `Required live table "${table}" is missing.`)
      );
    }
  }

  let appVersion: string | undefined;
  if (existingTables.has('_meta')) {
    try {
      const row = db
        .prepare("SELECT value FROM _meta WHERE key = 'appVersion'")
        .get() as { value?: unknown } | undefined;
      if (typeof row?.value === 'string' && row.value.trim().length > 0) {
        appVersion = row.value.trim();
      }
    } catch {
      blockers.push(blocker('live-schema-invalid', 'Cannot read the live app version.'));
    }
  }

  const customModelKeys = new Set<string>();
  if (existingTables.has('kv')) {
    try {
      const rows = db
        .prepare("SELECT key FROM kv WHERE scope = 'customModels'")
        .all() as Array<{ key?: unknown }>;
      for (const row of rows) {
        if (typeof row.key === 'string' && row.key.length > 0) {
          customModelKeys.add(row.key);
        }
      }
    } catch {
      blockers.push(blocker('live-schema-invalid', 'Cannot read live customModels rows.'));
    }
  }

  const connections: LiveProviderConnection[] = [];
  if (existingTables.has('providerConnections')) {
    try {
      const rows = db
        .prepare('SELECT provider, isActive FROM providerConnections')
        .all() as Array<{ provider?: unknown; isActive?: unknown }>;
      for (const row of rows) {
        if (typeof row.provider !== 'string' || row.provider.trim().length === 0) continue;
        connections.push({
          provider: row.provider.trim(),
          isActive: Number(row.isActive) === 1,
        });
      }
    } catch {
      blockers.push(
        blocker('live-schema-invalid', 'Cannot read live provider connection state.')
      );
    }
  }

  const combos = new Map<string, LiveCombo>();
  if (existingTables.has('combos')) {
    try {
      const rows = db
        .prepare('SELECT id, name, models FROM combos')
        .all() as Array<{ id?: unknown; name?: unknown; models?: unknown }>;
      for (const row of rows) {
        const name = typeof row.name === 'string' ? row.name.trim() : '';
        if (!name) continue;
        let models: string[] = [];
        let modelsAreValid = false;
        if (typeof row.models === 'string') {
          try {
            const parsed = JSON.parse(row.models) as unknown;
            if (
              Array.isArray(parsed) &&
              parsed.every((model) => typeof model === 'string')
            ) {
              models = parsed.map((model) => model.trim()).filter(Boolean);
              modelsAreValid = true;
            }
          } catch {
            modelsAreValid = false;
          }
        }
        combos.set(name, {
          id: typeof row.id === 'string' ? row.id : '',
          name,
          models,
          modelsAreValid,
        });
      }
    } catch {
      blockers.push(blocker('live-schema-invalid', 'Cannot read live combo state.'));
    }
  }

  return {
    state: { appVersion, customModelKeys, connections, combos },
    blockers,
  };
}

/**
 * Read every live 9Router fact used by the preview from one SQLite snapshot.
 */
export function readAddPlanLiveStateInSnapshot(db: SqliteDriver): {
  state: LiveRouterState;
  blockers: AddPlanBlocker[];
} {
  // BEGIN DEFERRED does not establish a read snapshot until the first read.
  // Start the transaction with a schema read so SQLite pins the WAL snapshot
  // before any live row is inspected. The connection remains read-only at the
  // SQLite file level and this path performs no mutation.
  db.exec('BEGIN DEFERRED');
  try {
    db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all();
    const result = readLiveRouterState(db);
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // The read-only connection may already be rolled back by SQLite.
    }
    throw error;
  }
}

function customModelKeyMatches(
  liveKey: string,
  activation: AddPlanProviderActivation
): boolean {
  const parts = liveKey.split('|');
  if (parts.length !== 3) return false;
  const [liveProvider, liveModel, liveType] = parts;
  if (!liveProvider || !liveModel || liveType !== activation.type) return false;
  return (
    normalizeModelId(liveModel) === normalizeModelId(activation.model) &&
    providersMatch(liveProvider, activation.provider)
  );
}

function providerActivationsMatch(
  left: AddPlanProviderActivation,
  right: AddPlanProviderActivation
): boolean {
  return (
    left.type === right.type &&
    modelIdsMatch(
      `${left.provider}/${left.model}`,
      `${right.provider}/${right.model}`
    )
  );
}

function previewProviderActivations(
  plan: ValidatedAddPlan,
  liveState: LiveRouterState,
  availableModels: AddPlanAvailableModels | undefined,
  policy?: { strictZeroPrice?: boolean | undefined; freeTierProviders?: readonly string[] | undefined }
): { activations: AddPlanProviderPreview[]; warnings: AddPlanWarning[] } {
  const warnings: AddPlanWarning[] = [];
  const duplicateActivation = plan.providerActivations.map((activation, index) =>
    plan.providerActivations.some(
      (candidate, candidateIndex) =>
        candidateIndex !== index && providerActivationsMatch(activation, candidate)
    )
  );

  const activations: AddPlanProviderPreview[] = plan.providerActivations.map((activation, activationIndex) => {
    const blockers: AddPlanBlocker[] = [];
    const customModelKey = `${activation.provider}|${activation.model}|${activation.type}`;

    if (
      activation.provider.includes('|') ||
      activation.model.includes('|') ||
      activation.type !== 'llm'
    ) {
      blockers.push(
        blocker(
          'model-key-invalid',
          'The 9Router custom-model key must use provider|model|type without a pipe in provider or model.'
        )
      );
    }

    if (
      [...liveState.customModelKeys].some((liveKey) =>
        customModelKeyMatches(liveKey, activation)
      )
    ) {
      blockers.push(
        blocker('model-already-custom', 'The model already exists in live customModels.')
      );
    }

    const providerAvailableModels =
      availableModels && availableModels.runtimeVersion === liveState.appVersion
        ? findAvailableModelsForProvider(availableModels, activation.provider)
        : undefined;
    if (!providerAvailableModels) {
      blockers.push(
        blocker(
          'available-models-unverified',
          'No Available-model evidence verified for this provider and live runtime version.'
        )
      );
    } else if (
      availableContainsModel(providerAvailableModels, activation.provider, activation.model)
    ) {
      blockers.push(
        blocker('model-already-available', 'The model already exists in Available models.')
      );
    }

    if (duplicateActivation[activationIndex]) {
      blockers.push(
        blocker(
          'duplicate-provider-activation',
          'The plan declares this provider/model activation more than once.'
        )
      );
    }

    const matchingConnections = liveState.connections.filter((connection) =>
      providersMatch(connection.provider, activation.provider)
    );
    if (matchingConnections.length === 0) {
      blockers.push(
        blocker(
          'provider-connection-missing',
          'No live provider connection matches the requested provider.'
        )
      );
    } else if (!matchingConnections.some((connection) => connection.isActive)) {
      blockers.push(
        blocker(
          'provider-connection-inactive',
          'The matching live provider connection is not active.'
        )
      );
    }

    if (activation.evidence.contextTokens < ADD_PLAN_MIN_CONTEXT_TOKENS) {
      blockers.push(
        blocker(
          'context-below-minimum',
          `Context length must be at least ${ADD_PLAN_MIN_CONTEXT_TOKENS} tokens.`
        )
      );
    }

    if (
      activation.evidence.priceUsd.input !== 0 ||
      activation.evidence.priceUsd.output !== 0
    ) {
      if (!policy?.strictZeroPrice && isFreeTierQuotaProvider(activation.provider, policy?.freeTierProviders)) {
        warnings.push({ code: 'free-tier-nonzero-l2-price', provider: activation.provider, model: activation.model, message: `Free-tier quota provider "${activation.provider}" has listed L2 price > 0 (informational only; set strictZeroPrice: true to exclude).` });
      } else {
        blockers.push(blocker('price-not-zero', 'Input and output prices must both be exactly zero.'));
      }
    }

    if (
      !activation.evidence.outputModalities.some(
        (modality) => modality.trim().toLowerCase() === 'text'
      )
    ) {
      blockers.push(
        blocker('output-not-text', 'The model must declare text output.')
      );
    }

    return {
      provider: activation.provider,
      model: activation.model,
      type: activation.type,
      customModelKey,
      state: blockers.length === 0 ? 'ready' : 'blocked',
      blockers,
    };
  });
  return { activations, warnings };
}

function previewComboInsertions(
  plan: ValidatedAddPlan,
  liveState: LiveRouterState
): AddPlanComboPreview[] {
  const duplicateInsertion = plan.comboInsertions.map((insertion, index) =>
    plan.comboInsertions.some(
      (candidate, candidateIndex) =>
        candidateIndex !== index &&
        candidate.combo.trim() === insertion.combo.trim() &&
        modelIdsMatch(candidate.model, insertion.model)
    )
  );

  const previews = plan.comboInsertions.map((insertion, insertionIndex) => {
    const blockers: AddPlanBlocker[] = [];
    const combo = liveState.combos.get(insertion.combo);
    if (!combo) {
      blockers.push(blocker('combo-not-found', 'The target live combo does not exist.'));
    } else if (!combo.modelsAreValid) {
      blockers.push(
        blocker('combo-models-invalid', 'The target live combo model list is invalid.')
      );
    } else if (combo.models.some((model) => modelIdsMatch(model, insertion.model))) {
      blockers.push(
        blocker(
          'combo-model-already-present',
          'The model already exists in the target live combo.'
        )
      );
    }

    const isPlanned = plan.providerActivations.some((activation) =>
      modelIdsMatch(insertion.model, `${activation.provider}/${activation.model}`)
    );
    if (!isPlanned) {
      blockers.push(
        blocker(
          'combo-model-not-planned',
          'The combo model was not declared in providerActivations.'
        )
      );
    }

    if (duplicateInsertion[insertionIndex]) {
      blockers.push(
        blocker(
          'duplicate-combo-insertion',
          'The plan inserts this model into the same combo more than once.'
        )
      );
    }

    return {
      combo: insertion.combo,
      model: insertion.model,
      position: insertion.position,
      reason: sanitizeUntrustedString(insertion.reason, 1000),
      state: blockers.length === 0 ? 'ready' : 'blocked',
      resultingModels: combo?.modelsAreValid ? [...combo.models] : [],
      blockers,
    };
  });

  const grouped = new Map<string, number[]>();
  for (const [index, insertion] of plan.comboInsertions.entries()) {
    const indexes = grouped.get(insertion.combo) ?? [];
    indexes.push(index);
    grouped.set(insertion.combo, indexes);
  }

  for (const [comboName, indexes] of grouped) {
    const combo = liveState.combos.get(comboName);
    if (!combo?.modelsAreValid) continue;

    const positions = new Map<number, number[]>();
    for (const index of indexes) {
      const position = plan.comboInsertions[index]?.position;
      if (position === undefined) continue;
      const positionIndexes = positions.get(position) ?? [];
      positionIndexes.push(index);
      positions.set(position, positionIndexes);
    }

    for (const positionIndexes of positions.values()) {
      if (positionIndexes.length < 2) continue;
      for (const index of positionIndexes) {
        previews[index]?.blockers.push(
          blocker(
            'combo-position-conflict',
            'Two insertions use the same final position in this combo.'
          )
        );
      }
    }

    const resultingLength = combo.models.length + indexes.length;
    for (const index of indexes) {
      const position = plan.comboInsertions[index]?.position;
      if (position === undefined || position >= resultingLength) {
        previews[index]?.blockers.push(
          blocker(
            'combo-position-out-of-range',
            'The final position is outside the resulting combo length.'
          )
        );
      }
    }

    const groupHasStructuralBlocker = indexes.some((index) =>
      previews[index]?.blockers.some(
        (entry) =>
          entry.code === 'combo-position-conflict' ||
          entry.code === 'combo-position-out-of-range'
      )
    );
    if (groupHasStructuralBlocker) continue;

    const projected = [...combo.models];
    const insertionsByAscendingPosition = [...indexes].sort((leftIndex, rightIndex) => {
      const leftPosition = plan.comboInsertions[leftIndex]?.position ?? 0;
      const rightPosition = plan.comboInsertions[rightIndex]?.position ?? 0;
      return leftPosition - rightPosition;
    });
    for (const index of insertionsByAscendingPosition) {
      const insertion = plan.comboInsertions[index];
      if (!insertion) continue;
      projected.splice(insertion.position, 0, insertion.model);
    }
    for (const index of indexes) {
      const preview = previews[index];
      if (preview) preview.resultingModels = [...projected];
    }
  }

  return previews.map((preview) => ({
    ...preview,
    state: preview.blockers.length === 0 ? 'ready' : 'blocked',
  }));
}

/** Open the live router database with SQLite-level read-only enforcement. */
export function openAddPlanReadOnlyDb(dbPath: string): SqliteDriver {
  return openBetterSqlite3(dbPath, { readOnly: true, busyTimeoutMs: 5000 });
}

function previewAddPlanAgainstLiveRead(
  plan: ValidatedAddPlan,
  liveRead: { state: LiveRouterState; blockers: AddPlanBlocker[] },
  availableModels: AddPlanAvailableModels | undefined,
  policy?: { strictZeroPrice?: boolean | undefined; freeTierProviders?: readonly string[] | undefined }
): AddPlanPreview {
  const globalBlockers = [...liveRead.blockers];

  if (
    !liveRead.state.appVersion ||
    !ADD_PLAN_PREVIEW_VERIFIED_NINE_ROUTER_VERSIONS.includes(
      liveRead.state.appVersion as (typeof ADD_PLAN_PREVIEW_VERIFIED_NINE_ROUTER_VERSIONS)[number]
    )
  ) {
    globalBlockers.push(
      blocker(
        'runtime-version-unverified',
        'The live 9Router runtime version is not in the verified preview-only add-plan version table.'
      )
    );
  }

  const { activations: providerActivations, warnings } = previewProviderActivations(
    plan,
    liveRead.state,
    availableModels,
    policy
  );
  const comboInsertions = previewComboInsertions(plan, liveRead.state);
  const itemBlocked =
    providerActivations.some((entry) => entry.blockers.length > 0) ||
    comboInsertions.some((entry) => entry.blockers.length > 0);

  return {
    status: globalBlockers.length > 0 || itemBlocked ? 'rejected' : 'ready',
    planHash: plan.planHash,
    blockers: globalBlockers,
    ...(warnings.length > 0 ? { warnings } : {}),
    providerActivations,
    comboInsertions,
    writes: 0,
    backups: 0,
  };
}

function createUnreadableAddPlanPreview(plan: ValidatedAddPlan): AddPlanPreview {
  return {
    status: 'rejected',
    planHash: plan.planHash,
    blockers: [
      blocker('live-db-unreadable', 'The live 9Router database could not be read.')
    ],
    providerActivations: plan.providerActivations.map((activation) => ({
      provider: activation.provider,
      model: activation.model,
      type: activation.type,
      customModelKey: `${activation.provider}|${activation.model}|${activation.type}`,
      state: 'blocked',
      blockers: [],
    })),
    comboInsertions: plan.comboInsertions.map((insertion) => ({
      combo: insertion.combo,
      model: insertion.model,
      position: insertion.position,
      reason: sanitizeUntrustedString(insertion.reason, 1000),
      state: 'blocked',
      resultingModels: [],
      blockers: [],
    })),
    writes: 0,
    backups: 0,
  };
}

export function previewAddPlanAgainstLiveDb(
  plan: ValidatedAddPlan,
  options: AddPlanPreviewOptions
): AddPlanPreview {
  let db: SqliteDriver | undefined;

  try {
    db = openAddPlanReadOnlyDb(options.dbPath);
    const liveRead = readAddPlanLiveStateInSnapshot(db);
    return previewAddPlanAgainstLiveRead(plan, liveRead, options.availableModels, options);
  } catch {
    return createUnreadableAddPlanPreview(plan);
  } finally {
    db?.close();
  }
}

/**
 * Preview against one captured live-state snapshot, then resolve the
 * runtime-bound Available catalog without reopening the router database.
 */
export async function previewAddPlanAgainstLiveDbWithRuntimeCatalog(
  plan: ValidatedAddPlan,
  options: AddPlanRuntimeCatalogPreviewOptions
): Promise<AddPlanPreview> {
  let db: SqliteDriver | undefined;
  let liveRead: { state: LiveRouterState; blockers: AddPlanBlocker[] } | undefined;

  try {
    db = openAddPlanReadOnlyDb(options.dbPath);
    liveRead = readAddPlanLiveStateInSnapshot(db);
  } catch {
    return createUnreadableAddPlanPreview(plan);
  } finally {
    db?.close();
  }

  if (!liveRead) {
    return createUnreadableAddPlanPreview(plan);
  }

  const availableModels = await options.buildAvailableModels(
    liveRead.state.appVersion
  );
  return previewAddPlanAgainstLiveRead(plan, liveRead, availableModels, options);
}
