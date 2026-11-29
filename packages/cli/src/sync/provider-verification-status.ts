/**
 * Summarizes provider verification-state transitions within one report window.
 * A transition from unverifiable to verifiable invalidates any earlier ABSENT
 * conclusion until it is cross-checked against the raw catalog (OP-01).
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
}

export function evaluateProviderVerificationChanges(
  observations: readonly ProviderVerificationObservation[]
): ProviderVerificationChanges {
  const ordered = observations
    .map((observation, index) => ({ observation, index }))
    .sort((a, b) => {
      const timestampOrder = Date.parse(a.observation.timestamp) - Date.parse(b.observation.timestamp);
      return timestampOrder !== 0 ? timestampOrder : a.index - b.index;
    });
  const lastStatusByProvider = new Map<string, boolean>();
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
  return {
    providersStatusChanged: changed.length,
    changedProviderIds: changed,
    requiresAbsentCrossCheck,
  };
}
