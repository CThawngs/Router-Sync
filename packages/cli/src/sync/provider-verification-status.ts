/**
 * Summarizes provider verification-state transitions across report frames.
 * A transition from unverifiable to verifiable invalidates any earlier ABSENT
 * conclusion until it is cross-checked against the raw catalog (OP-01).
 * priorStatus carries the last known status from the previous frame so a
 * flip at a frame boundary or during a build cutover still fires the gate.
 */

export interface ProviderVerificationObservation {
  providerId: string;
  timestamp: string;
  unverifiable: boolean;
}

export interface ProviderVerificationChanges {
  providersStatusChanged: number;
  changedProviderIds: string[];
  requiresAbsentCrossCheck: boolean;
  latestStatus: Record<string, boolean>;
}

export function evaluateProviderVerificationChanges(
  observations: readonly ProviderVerificationObservation[],
  priorStatus: Readonly<Record<string, boolean>> = {}
): ProviderVerificationChanges {
  const ordered = observations
    .map((observation, index) => ({ observation, index }))
    .sort((a, b) => {
      const timestampOrder = Date.parse(a.observation.timestamp) - Date.parse(b.observation.timestamp);
      return timestampOrder !== 0 ? timestampOrder : a.index - b.index;
    });
  const lastStatusByProvider = new Map<string, boolean>();
  for (const [providerId, unverifiable] of Object.entries(priorStatus)) {
    if (typeof unverifiable === 'boolean') lastStatusByProvider.set(providerId, unverifiable);
  }
  const changedProviderIds = new Set<string>();
  let requiresAbsentCrossCheck = false;

  for (const { observation } of ordered) {
    const previous = lastStatusByProvider.get(observation.providerId);
    if (previous !== undefined && previous !== observation.unverifiable) {
      changedProviderIds.add(observation.providerId);
      if (previous && !observation.unverifiable) requiresAbsentCrossCheck = true;
    }
    lastStatusByProvider.set(observation.providerId, observation.unverifiable);
  }

  const changed = [...changedProviderIds].sort();
  const latestStatus: Record<string, boolean> = {};
  for (const [providerId, unverifiable] of lastStatusByProvider) {
    latestStatus[providerId] = unverifiable;
  }
  return {
    providersStatusChanged: changed.length,
    changedProviderIds: changed,
    requiresAbsentCrossCheck,
    latestStatus,
  };
}
