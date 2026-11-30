/**
 * packages/cli/src/commands/pilot-report-provenance.ts
 *
 * Read-only provenance chain verification for `routersync pilot-report`.
 *
 * The sign-off aggregator only trusts a removal when the whole chain is
 * present and consistent:
 *
 *   receipt -> archived plan (by planHash) -> REMOVE_MODEL action
 *   action  -> detection episode (absence) or official detection
 *   official detection -> research-ledger record (stable lineage identity)
 *
 * Missing proof is reported as `missingProofs` (the caller turns it into
 * `INCOMPLETE`). Contradictory proof is reported as `conflicts` (the caller
 * turns it into `FAIL`). Synthetic evidence is reported separately so only
 * `isolated-fixture` mode may accept it.
 */

import {
  computeCanonicalTickPlanHash,
  parseRemovalEvidenceTimestamp,
  researchEvidenceLineageIdentity,
  type ResearchEvidenceRecord,
} from '@routersync/core';

export type PilotReportMode = 'live' | 'isolated-fixture';

export interface PilotArchivedPlanArtifact {
  planHash?: string | undefined;
  planCreatedAt?: string | undefined;
  routerActions?: Record<string, unknown>[] | undefined;
  harnessActions?: Record<string, unknown>[] | undefined;
}

export interface PilotRemovalProvenanceEntry {
  receiptId: string;
  target: string;
  provider: string;
  modelId: string;
  removalPath: 'absence-only' | 'official-notice' | undefined;
  appliedAt?: string | undefined;
  detectionEvidenceId?: string | undefined;
  detectionEpisodeId?: string | undefined;
  sourceUrl?: string | undefined;
  sourceRecordId?: string | undefined;
  sourceLineageId?: string | undefined;
  syntheticNotice?: boolean | undefined;
  planHash: string;
}

export interface PilotProvenanceVerification {
  missingProofs: string[];
  conflicts: string[];
  syntheticEvidence: string[];
}

export interface PilotProvenanceInput {
  entries: readonly PilotRemovalProvenanceEntry[];
  archivedPlans: ReadonlyMap<string, PilotArchivedPlanArtifact>;
  researchRecords: readonly ResearchEvidenceRecord[];
  absenceEpisodes: readonly Record<string, unknown>[];
  officialDetections: readonly Record<string, unknown>[];
  routerTargetAliases?: ReadonlySet<string> | undefined;
}

function normalizeSourceUrl(rawUrl: string | undefined | null): string | null {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) return null;
  try {
    return new URL(trimmed).toString();
  } catch {
    return trimmed;
  }
}

function readStringField(record: object, field: string): string | null {
  const value = (record as Record<string, unknown>)[field];
  return typeof value === 'string' && value.trim().length > 0 ? value : null;
}

function readBooleanField(record: object, field: string): boolean | null {
  const value = (record as Record<string, unknown>)[field];
  return typeof value === 'boolean' ? value : null;
}

function matchesTargetScope(
  action: Record<string, unknown>,
  target: string,
  routerTargetAliases: ReadonlySet<string> | undefined
): boolean {
  const targetType = readStringField(action, 'targetType');
  if (target.startsWith('router:')) {
    // `router:<routerId>/<comboName>` splits into exactly two path segments.
    const rest = target.slice('router:'.length);
    const slashIdx = rest.indexOf('/');
    if (slashIdx <= 0) return false;
    const router = rest.slice(0, slashIdx);
    const combo = rest.slice(slashIdx + 1);
    if (targetType !== 'router') return false;
    if (readStringField(action, 'comboName') !== combo) return false;
    const actionRouter = readStringField(action, 'router');
    if (actionRouter === router) return true;
    return routerTargetAliases?.has(`router:${actionRouter}/${combo}`) === true;
  }
  if (target.startsWith('harness:')) {
    const harnessId = target.slice('harness:'.length);
    if (targetType !== 'harness') return false;
    return readStringField(action, 'harnessId') === harnessId;
  }
  return false;
}

function findPlanAction(
  artifact: PilotArchivedPlanArtifact,
  entry: PilotRemovalProvenanceEntry,
  routerTargetAliases: ReadonlySet<string> | undefined
): Record<string, unknown> | null {
  const actions = [
    ...(artifact.routerActions ?? []),
    ...(artifact.harnessActions ?? []),
  ];
  for (const action of actions) {
    if (readStringField(action, 'action') !== 'REMOVE_MODEL') continue;
    if (!matchesTargetScope(action, entry.target, routerTargetAliases)) continue;
    const actionProvider =
      readStringField(action, 'provider') ?? readStringField(action, 'providerId');
    if (actionProvider !== entry.provider) continue;
    if (readStringField(action, 'modelId') !== entry.modelId) continue;
    return action;
  }
  return null;
}

function compareOptionalBinding(
  label: string,
  receiptValue: string | null | undefined,
  actionValue: string | null | undefined,
  missingProofs: string[],
  conflicts: string[]
): void {
  if (!receiptValue) {
    missingProofs.push(`${label} is missing from the receipt proof.`);
    return;
  }
  if (!actionValue) {
    missingProofs.push(`${label} is missing from the archived plan action.`);
    return;
  }
  if (receiptValue !== actionValue) {
    conflicts.push(`${label} mismatch (receipt=${receiptValue}, plan=${actionValue}).`);
  }
}

/**
 * Resolve the official detection that produced a receipt.
 *
 * A receipt may cite the current generation of a continuous actionable chain
 * (exact match) or an ancestor generation that was superseded in place by a
 * follow-up notice (ancestor match through `previousEvidenceIds` /
 * `previousRecordKeys`). The ancestor case keeps rolled-back receipts from
 * earlier notices verifiable instead of failing closed with a false
 * `INCOMPLETE`.
 */
function findOfficialDetection(
  entry: PilotRemovalProvenanceEntry,
  officialDetections: readonly Record<string, unknown>[]
): { detection: Record<string, unknown> | null; generation: 'current' | 'ancestor' | null } {
  const evidenceId = entry.detectionEvidenceId;
  if (!evidenceId) return { detection: null, generation: null };

  for (const record of officialDetections) {
    if (readStringField(record, 'evidenceId') !== evidenceId) continue;
    if (entry.detectionEpisodeId === undefined || readStringField(record, 'recordKey') === entry.detectionEpisodeId) {
      return { detection: record, generation: 'current' };
    }
  }

  for (const record of officialDetections) {
    const previousEvidenceIds = Array.isArray(record['previousEvidenceIds'])
      ? (record['previousEvidenceIds'] as unknown[]).filter((value): value is string => typeof value === 'string')
      : [];
    const previousRecordKeys = Array.isArray(record['previousRecordKeys'])
      ? (record['previousRecordKeys'] as unknown[]).filter((value): value is string => typeof value === 'string')
      : [];
    if (!previousEvidenceIds.includes(evidenceId)) continue;
    if (entry.detectionEpisodeId === undefined) {
      return { detection: record, generation: 'ancestor' };
    }
    if (!previousRecordKeys.includes(entry.detectionEpisodeId)) continue;
    // The episode key embeds the evidence identity, so an ancestor pair can
    // never be matched against a different generation of the same chain.
    try {
      const parsed = JSON.parse(entry.detectionEpisodeId) as unknown;
      if (!Array.isArray(parsed) || parsed[1] !== evidenceId) continue;
    } catch {
      continue;
    }
    return { detection: record, generation: 'ancestor' };
  }

  return { detection: null, generation: null };
}

/**
 * Does the archived plan remove a model for the given target?
 *
 * The sign-off uses this to detect receipts that applied a removal without
 * carrying the C48 settlement evidence. The MCP `apply_plan` surface signs
 * receipts without `removedModels`, so such a removal would otherwise be
 * invisible to the settlement accounting.
 */
export function archivedPlanRemovesTarget(
  artifact: PilotArchivedPlanArtifact,
  target: string,
  routerTargetAliases: ReadonlySet<string> | undefined
): boolean {
  const actions = [
    ...(artifact.routerActions ?? []),
    ...(artifact.harnessActions ?? []),
  ];
  return actions.some(
    (action) =>
      readStringField(action, 'action') === 'REMOVE_MODEL' &&
      matchesTargetScope(action, target, routerTargetAliases)
  );
}

/**
 * Verify the receipt -> plan -> action -> detection -> research-ledger chain.
 *
 * The function is pure and read-only: it never mutates state and never throws
 * for missing proof. Conflicts are reported separately from missing proof so
 * the caller can distinguish `FAIL` from `INCOMPLETE`.
 */
export function verifyRemovalProvenance(
  input: PilotProvenanceInput
): PilotProvenanceVerification {
  const missingProofs: string[] = [];
  const conflicts: string[] = [];
  const syntheticEvidence: string[] = [];

  // `recordId` changes when the same research claim is resubmitted. The stable
  // lineage identity is therefore the lookup key; the record id is evidence,
  // not identity.
  const researchByLineage = new Map<string, ResearchEvidenceRecord>();
  for (const record of input.researchRecords) {
    const lineageId = researchEvidenceLineageIdentity(record);
    if (!researchByLineage.has(lineageId)) researchByLineage.set(lineageId, record);
  }

  for (const entry of input.entries) {
    const label = `${entry.target}/${entry.provider}/${entry.modelId}`;
    const artifact = input.archivedPlans.get(entry.planHash);
    if (!artifact) {
      missingProofs.push(
        `receipt ${entry.receiptId}: archived plan ${entry.planHash} is missing for ${label}.`
      );
      continue;
    }

    const artifactPlanHash = readStringField(artifact, 'planHash');
    if (!artifactPlanHash) {
      missingProofs.push(`receipt ${entry.receiptId}: archived plan has no plan hash for ${label}.`);
    } else if (artifactPlanHash !== entry.planHash) {
      conflicts.push(
        `receipt ${entry.receiptId}: archived plan hash mismatch for ${label} ` +
        `(receipt=${entry.planHash}, plan=${artifactPlanHash}).`
      );
    }

    const computedPlanHash = computeCanonicalTickPlanHash({
      routerActions: artifact.routerActions as never,
      harnessActions: artifact.harnessActions as never,
    });
    if (!computedPlanHash) {
      missingProofs.push(`receipt ${entry.receiptId}: archived plan hash cannot be recomputed for ${label}.`);
    } else if (computedPlanHash !== entry.planHash) {
      conflicts.push(
        `receipt ${entry.receiptId}: archived plan integrity mismatch for ${label} ` +
        `(receipt=${entry.planHash}, computed=${computedPlanHash}).`
      );
    }

    const action = findPlanAction(artifact, entry, input.routerTargetAliases);
    if (!action) {
      missingProofs.push(
        `receipt ${entry.receiptId}: archived plan ${entry.planHash} has no matching REMOVE_MODEL action for ${label}.`
      );
      continue;
    }

    // Chronology is evaluated per plan. A follow-up official notice updates the
    // provenance of an episode in place but keeps the episode's latched
    // `firstPlanCreatedAt`, so only the plan that actually produced this
    // action is a valid reference for "published before planned".
    const publishedRaw = readStringField(action, 'sourcePublishedAt');
    const publishedMs = parseRemovalEvidenceTimestamp(publishedRaw);
    const planAtRaw =
      readStringField(action, 'planCreatedAt') ?? readStringField(action, 'firstPlanCreatedAt');
    const planAtMs = parseRemovalEvidenceTimestamp(planAtRaw);

    const expectedDetectionKind = entry.removalPath === 'official-notice'
      ? 'official-notice'
      : entry.removalPath === 'absence-only'
        ? 'absence-settled'
        : null;
    const actionDetectionKind = readStringField(action, 'detectionKind');
    if (!expectedDetectionKind) {
      missingProofs.push(`receipt ${entry.receiptId}: removal path is missing for ${label}.`);
    } else if (!actionDetectionKind) {
      missingProofs.push(`receipt ${entry.receiptId}: plan detection kind is missing for ${label}.`);
    } else if (actionDetectionKind !== expectedDetectionKind) {
      conflicts.push(
        `receipt ${entry.receiptId}: plan detection kind mismatch for ${label} ` +
        `(receipt=${expectedDetectionKind}, plan=${actionDetectionKind}).`
      );
    }

    compareOptionalBinding(
      `receipt ${entry.receiptId}: detection episode for ${label}`,
      entry.detectionEpisodeId,
      readStringField(action, 'episodeId'),
      missingProofs,
      conflicts
    );

    if (entry.removalPath === 'official-notice') {
      compareOptionalBinding(
        `receipt ${entry.receiptId}: detection evidence for ${label}`,
        entry.detectionEvidenceId,
        readStringField(action, 'evidenceId'),
        missingProofs,
        conflicts
      );
      compareOptionalBinding(
        `receipt ${entry.receiptId}: source URL for ${label}`,
        entry.sourceUrl,
        readStringField(action, 'sourceUrl'),
        missingProofs,
        conflicts
      );
      compareOptionalBinding(
        `receipt ${entry.receiptId}: source record id for ${label}`,
        entry.sourceRecordId,
        readStringField(action, 'sourceRecordId'),
        missingProofs,
        conflicts
      );
      compareOptionalBinding(
        `receipt ${entry.receiptId}: source lineage id for ${label}`,
        entry.sourceLineageId,
        readStringField(action, 'sourceLineageId'),
        missingProofs,
        conflicts
      );

      const { detection, generation } = findOfficialDetection(entry, input.officialDetections);
      if (!detection) {
        missingProofs.push(
          `receipt ${entry.receiptId}: official detection for ${label} is missing from tick-catalog.json.`
        );
      } else if (generation === 'current') {
        compareOptionalBinding(
          `receipt ${entry.receiptId}: detection source URL for ${label}`,
          entry.sourceUrl,
          readStringField(detection, 'sourceUrl'),
          missingProofs,
          conflicts
        );
        compareOptionalBinding(
          `receipt ${entry.receiptId}: detection source record id for ${label}`,
          entry.sourceRecordId,
          readStringField(detection, 'sourceRecordId'),
          missingProofs,
          conflicts
        );
        compareOptionalBinding(
          `receipt ${entry.receiptId}: detection source lineage id for ${label}`,
          entry.sourceLineageId,
          readStringField(detection, 'sourceLineageId'),
          missingProofs,
          conflicts
        );

        const detectionPublishedAt = readStringField(detection, 'sourcePublishedAt');
        const detectionPlanAt = readStringField(detection, 'firstPlanCreatedAt');
        const detectionPublishedMs = parseRemovalEvidenceTimestamp(detectionPublishedAt);
        const detectionPlanMs = parseRemovalEvidenceTimestamp(detectionPlanAt);
        if (detectionPublishedMs === null) {
          missingProofs.push(
            `receipt ${entry.receiptId}: official detection has no publication timestamp for ${label}.`
          );
        } else if (detectionPlanMs === null) {
          missingProofs.push(
            `receipt ${entry.receiptId}: official detection has no first plan timestamp for ${label}.`
          );
        } else if (
          planAtMs !== null &&
          detectionPublishedMs > detectionPlanMs &&
          detectionPlanMs >= planAtMs
        ) {
          // The detection generation is the one that produced this plan, so its
          // publication must precede the plan. A follow-up notice keeps the
          // latched `firstPlanCreatedAt` of the episode, so the bound plan
          // timestamp is used whenever it is later than the latched one.
          conflicts.push(
            `receipt ${entry.receiptId}: detection publication is after the first plan for ${label}.`
          );
        }
        if (readBooleanField(detection, 'synthetic') === true) {
          syntheticEvidence.push(
            `receipt ${entry.receiptId}: official detection ${entry.detectionEvidenceId ?? 'missing'} is synthetic.`
          );
        }
      }

      if (!entry.sourceRecordId) {
        missingProofs.push(
          `receipt ${entry.receiptId}: official removal for ${label} has no research-ledger record id.`
        );
      }
      if (!entry.sourceLineageId) {
        missingProofs.push(
          `receipt ${entry.receiptId}: official removal for ${label} has no research-ledger lineage id.`
        );
      } else {
        const record = researchByLineage.get(entry.sourceLineageId);
        if (!record) {
          missingProofs.push(
            `receipt ${entry.receiptId}: research-ledger lineage ${entry.sourceLineageId} is missing for ${label}.`
          );
        } else {
          const expectedLineage = researchEvidenceLineageIdentity(record);
          if (record.lineageId !== expectedLineage) {
            conflicts.push(
              `receipt ${entry.receiptId}: research-ledger lineage is not reproducible for ${label}.`
            );
          }
          if (record.provider !== entry.provider || record.modelId !== entry.modelId) {
            conflicts.push(
              `receipt ${entry.receiptId}: research-ledger provider/model mismatch for ${label}.`
            );
          }
          const ledgerUrl = normalizeSourceUrl(record.url);
          const receiptUrl = normalizeSourceUrl(entry.sourceUrl);
          if (!receiptUrl) {
            missingProofs.push(
              `receipt ${entry.receiptId}: official removal for ${label} has no source URL.`
            );
          } else if (ledgerUrl !== receiptUrl) {
            conflicts.push(
              `receipt ${entry.receiptId}: research-ledger URL mismatch for ${label} ` +
              `(receipt=${receiptUrl}, ledger=${ledgerUrl}).`
            );
          }
          if (record.synthetic === true) {
            syntheticEvidence.push(
              `receipt ${entry.receiptId}: research-ledger record ${record.recordId} is synthetic.`
            );
          }
        }
      }

      if (publishedMs === null) {
        missingProofs.push(
          `receipt ${entry.receiptId}: official removal for ${label} has no source publication timestamp.`
        );
      } else if (planAtMs === null) {
        missingProofs.push(
          `receipt ${entry.receiptId}: official removal for ${label} has no plan creation timestamp.`
        );
      } else if (publishedMs > planAtMs) {
        conflicts.push(
          `receipt ${entry.receiptId}: source publication is after the plan for ${label}.`
        );
      }

      const appliedAtMs = parseRemovalEvidenceTimestamp(entry.appliedAt);
      if (publishedMs !== null && appliedAtMs !== null && publishedMs > appliedAtMs) {
        conflicts.push(
          `receipt ${entry.receiptId}: source publication is after the removal receipt for ${label}.`
        );
      }
      if (planAtMs !== null && appliedAtMs !== null && planAtMs > appliedAtMs) {
        conflicts.push(
          `receipt ${entry.receiptId}: plan creation is after the removal receipt for ${label}.`
        );
      }

      const artifactPlanAtMs = parseRemovalEvidenceTimestamp(artifact.planCreatedAt);
      if (artifactPlanAtMs === null) {
        missingProofs.push(
          `receipt ${entry.receiptId}: archived plan has no creation timestamp for ${label}.`
        );
      } else if (planAtMs !== null && planAtMs > artifactPlanAtMs) {
        conflicts.push(
          `receipt ${entry.receiptId}: plan creation is after the archived plan creation for ${label}.`
        );
      }
    } else if (entry.removalPath === 'absence-only') {
      const episode = input.absenceEpisodes.find(
        (record) => readStringField(record, 'episodeId') === entry.detectionEpisodeId
      );
      if (!episode) {
        missingProofs.push(
          `receipt ${entry.receiptId}: absence detection episode ${entry.detectionEpisodeId ?? 'missing'} is missing for ${label}.`
        );
      } else {
        if (readStringField(episode, 'provider') !== entry.provider ||
            readStringField(episode, 'modelId') !== entry.modelId) {
          conflicts.push(
            `receipt ${entry.receiptId}: absence detection provider/model mismatch for ${label}.`
          );
        }
      }
    }

    if (entry.syntheticNotice === true || readBooleanField(action, 'sourceSyntheticNotice') === true) {
      syntheticEvidence.push(
        `receipt ${entry.receiptId}: removal proof for ${label} uses synthetic official notice evidence.`
      );
    }
  }

  return { missingProofs, conflicts, syntheticEvidence };
}
