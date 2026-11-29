/**
 * packages/cli/src/sync/step-exists.ts
 * C3k K2c: a step may only claim EXISTS-IN-SCAN from a valid (HTTP 200) scan
 * conclusion of the same router|provider pair. A pair whose conclusion is
 * UNSUPPORTED / QUOTA / UNKNOWN-NO-SIGNAL / NOT-SCANNED yields NOT-SCANNED or
 * STALE-SCAN, never EXISTS-IN-SCAN / ABSENT-UNCONFIRMED. The bzl case:
 * 9router|bzl had HTTP 0 yet health showed EXISTS-IN-SCAN -- that was a
 * stale catalog file from an older scan, not a live conclusion.
 */
export function stepExistsLabel(
  status: number | undefined,
  set: ReadonlySet<string> | null,
  step: string,
  model: string,
  opts?: { conclusion?: string | undefined } | undefined
): 'NOT-SCANNED' | 'STALE-SCAN' | 'QUOTA-NO-LIST' | 'EXISTS-IN-SCAN' | 'ABSENT-UNCONFIRMED' | 'UNSTABLE' {
  if (!set) return 'NOT-SCANNED';
  if (opts?.conclusion === 'UNSTABLE') return 'UNSTABLE';
  // C3s S4d: catalog bị 429 (QUOTA) không có danh sách id -> QUOTA-NO-LIST,
  // không gọi là STALE-SCAN.
  if (status === 429) return 'QUOTA-NO-LIST';
  // C3m M1: catalog có nhưng conclusion lỗi mạng/chưa quét = STALE-SCAN, không kết luận vắng/có.
  if (status !== 200) return 'STALE-SCAN';
  // L1(a): namespace models/ is notation, not identity. Only strip models/.
  // Variant suffixes (-free, :free, -sale, -preview) never stripped here.
  const normSet = buildNormalizedModelIdSet(set);
  return catalogContainsModelId(normSet, step) || catalogContainsModelId(normSet, model)
    ? 'EXISTS-IN-SCAN'
    : 'ABSENT-UNCONFIRMED';
}

/**
 * L1(a) / RS-FIELD-04: Leading `models/` is API namespace notation, not model identity.
 * Strips ONLY a single leading `models/` prefix when non-empty; never strips `:free`,
 * `-free`, `-preview`, date suffixes, or provider prefixes.
 */
export function stripModelsNamespace(modelId: string): string {
  const stripped = modelId.replace(/^models\//, '');
  return stripped.length > 0 ? stripped : modelId;
}

export function buildNormalizedModelIdSet(ids: Iterable<string>): Set<string> {
  const out = new Set<string>();
  for (const id of ids) {
    out.add(id);
    out.add(stripModelsNamespace(id));
  }
  return out;
}

export function catalogContainsModelId(
  idsOrSet: Iterable<string> | ReadonlySet<string>,
  modelId: string
): boolean {
  const bare = stripModelsNamespace(modelId);
  if (idsOrSet instanceof Set) {
    if (idsOrSet.has(modelId) || idsOrSet.has(bare) || idsOrSet.has(`models/${bare}`)) {
      return true;
    }
    for (const entry of idsOrSet) {
      if (stripModelsNamespace(entry) === bare) return true;
    }
    return false;
  }
  for (const entry of idsOrSet) {
    if (entry === modelId || stripModelsNamespace(entry) === bare) {
      return true;
    }
  }
  return false;
}
