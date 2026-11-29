/**
 * Exact 1:1 port of `graphiti_core/utils/maintenance/dedup_helpers.py`:
 * - Identity-property exact matching
 * - Normalized exact name matching
 * - Shannon character entropy gate
 * - 3-gram Shingles + 32-permutation deterministic MinHash + 8-band LSH + Jaccard >= 0.9
 * - Canonical node promotion & non-empty attribute merging
 */

import type { EntityNode } from '../types/graph.js';

export const NAME_ENTROPY_THRESHOLD = 1.5;
export const MIN_NAME_LENGTH = 6;
export const MIN_TOKEN_COUNT = 2;
export const FUZZY_JACCARD_THRESHOLD = 0.9;
export const MINHASH_PERMUTATIONS = 32;
export const MINHASH_BAND_SIZE = 4;
export const ENTITY_BASE_LABEL = 'Entity';

export function normalizeStringExact(name: string): string {
  return name.toLowerCase().replace(/\s+/g, ' ').trim();
}

export function normalizeNameForFuzzy(name: string): string {
  return normalizeStringExact(name)
    .replace(/[^a-z0-9'\u4e00-\u9fff ]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function nameEntropy(normalizedName: string): number {
  const stripped = normalizedName.replace(/\s+/g, '');
  if (!stripped) return 0;
  const counts = new Map<string, number>();
  for (const ch of stripped) {
    counts.set(ch, (counts.get(ch) ?? 0) + 1);
  }
  const total = stripped.length;
  let entropy = 0;
  for (const count of counts.values()) {
    const p = count / total;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

export function hasHighEntropy(normalizedName: string): boolean {
  const tokens = normalizedName.split(/\s+/).filter(Boolean);
  if (normalizedName.length < MIN_NAME_LENGTH && tokens.length < MIN_TOKEN_COUNT) {
    return false;
  }
  return nameEntropy(normalizedName) >= NAME_ENTROPY_THRESHOLD;
}

export function createShingles(normalizedName: string): Set<string> {
  const cleaned = normalizedName.replace(/\s+/g, '');
  if (!cleaned) return new Set();
  if (cleaned.length < 3) return new Set([cleaned]);
  const out = new Set<string>();
  for (let i = 0; i <= cleaned.length - 3; i++) {
    out.add(cleaned.slice(i, i + 3));
  }
  return out;
}

/**
 * Deterministic 64-bit FNV-1a + SplitMix64 hash per (seed, shingle) for fast Workers-native MinHash.
 */
function hashShingle(shingle: string, seed: number): bigint {
  let h = 0xcbf29ce484222325n ^ BigInt(seed * 0x9e3779b1);
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (let i = 0; i < shingle.length; i++) {
    h ^= BigInt(shingle.charCodeAt(i));
    h = (h * prime) & mask;
  }
  // Final avalanche mix
  h ^= h >> 30n;
  h = (h * 0xbf58476d1ce4e5b9n) & mask;
  h ^= h >> 27n;
  h = (h * 0x94d049bb133111ebn) & mask;
  h ^= h >> 31n;
  return h;
}

export function minhashSignature(shingles: Set<string>): bigint[] {
  if (shingles.size === 0) return [];
  const sig: bigint[] = [];
  for (let seed = 0; seed < MINHASH_PERMUTATIONS; seed++) {
    let minHash = 0xffffffffffffffffn;
    for (const shingle of shingles) {
      const val = hashShingle(shingle, seed);
      if (val < minHash) minHash = val;
    }
    sig.push(minHash);
  }
  return sig;
}

export function lshBands(signature: bigint[]): string[] {
  const bands: string[] = [];
  for (let start = 0; start + MINHASH_BAND_SIZE <= signature.length; start += MINHASH_BAND_SIZE) {
    const bandIndex = start / MINHASH_BAND_SIZE;
    const chunk = signature
      .slice(start, start + MINHASH_BAND_SIZE)
      .map((v) => v.toString(16))
      .join(':');
    bands.push(`${bandIndex}|${chunk}`);
  }
  return bands;
}

export function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 1.0;
  if (a.size === 0 || b.size === 0) return 0.0;
  let intersection = 0;
  for (const item of a) {
    if (b.has(item)) intersection++;
  }
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

export function mergeNonEmptyAttributes(resolved: EntityNode, extracted: EntityNode): void {
  if (!extracted.attributes) return;
  const merged: Record<string, unknown> = { ...(resolved.attributes ?? {}) };
  for (const [key, value] of Object.entries(extracted.attributes)) {
    if (value === null || value === undefined) continue;
    if (typeof value === 'string' && value.trim().length === 0) continue;
    merged[key] = value;
  }
  resolved.attributes = merged;
}

export function promoteResolvedNode(extracted: EntityNode, resolved: EntityNode): EntityNode {
  mergeNonEmptyAttributes(resolved, extracted);
  const resolvedSpecific = resolved.labels.filter((l) => l !== ENTITY_BASE_LABEL);
  const extractedSpecific = extracted.labels.filter((l) => l !== ENTITY_BASE_LABEL);
  const resolvedSet = new Set(resolvedSpecific);
  const isStrictSuperset =
    resolvedSpecific.every((l) => extractedSpecific.includes(l)) &&
    extractedSpecific.some((l) => !resolvedSet.has(l));
  if (!isStrictSuperset) return resolved;

  const promoted: string[] = [];
  for (const label of [ENTITY_BASE_LABEL, ...resolvedSpecific, ...extractedSpecific]) {
    if (!promoted.includes(label)) promoted.push(label);
  }
  resolved.labels = promoted;
  return resolved;
}

export interface DedupCandidateIndexes {
  existingNodes: EntityNode[];
  nodesByUuid: Map<string, EntityNode>;
  normalizedExisting: Map<string, EntityNode[]>;
  shinglesByCandidate: Map<string, Set<string>>;
  lshBuckets: Map<string, string[]>;
}

export interface DedupResolutionState {
  resolvedNodes: Array<EntityNode | null>;
  uuidMap: Record<string, string>;
  unresolvedIndices: number[];
  duplicatePairs: Array<[EntityNode, EntityNode]>;
}

export function identityTypeForNode(
  node: EntityNode,
  identityProperties: Record<string, string[]> | null | undefined,
): string | null {
  if (!identityProperties) return null;
  for (let i = node.labels.length - 1; i >= 0; i--) {
    const label = node.labels[i]!;
    if (label !== ENTITY_BASE_LABEL && label in identityProperties) {
      return label;
    }
  }
  return null;
}

function normalizeIdentityValue(val: unknown): string | number | boolean | null {
  if (val === null || val === undefined) return null;
  if (typeof val === 'string') {
    const trimmed = val.trim();
    return trimmed ? trimmed : null;
  }
  if (typeof val === 'boolean') return val;
  if (typeof val === 'number') return Number.isNaN(val) ? null : val;
  return null;
}

export function identityKeyForNode(
  node: EntityNode,
  identityProperties: Record<string, string[]> | null | undefined,
): string | null {
  const idType = identityTypeForNode(node, identityProperties);
  if (!idType || !identityProperties) return null;
  const props = identityProperties[idType];
  if (!props || props.length === 0) return null;
  const pairs: Array<[string, string | number | boolean]> = [];
  for (const prop of props) {
    const v = normalizeIdentityValue(node.attributes?.[prop]);
    if (v === null) return null;
    pairs.push([prop, v]);
  }
  return JSON.stringify([idType, pairs]);
}

export function buildCandidateIndexes(existingNodes: EntityNode[]): DedupCandidateIndexes {
  const normalizedExisting = new Map<string, EntityNode[]>();
  const nodesByUuid = new Map<string, EntityNode>();
  const shinglesByCandidate = new Map<string, Set<string>>();
  const lshBuckets = new Map<string, string[]>();

  for (const candidate of existingNodes) {
    const exact = normalizeStringExact(candidate.name);
    const list = normalizedExisting.get(exact) ?? [];
    list.push(candidate);
    normalizedExisting.set(exact, list);
    nodesByUuid.set(candidate.uuid, candidate);

    const shingles = createShingles(normalizeNameForFuzzy(candidate.name));
    shinglesByCandidate.set(candidate.uuid, shingles);

    const sig = minhashSignature(shingles);
    for (const bandKey of lshBands(sig)) {
      const bucket = lshBuckets.get(bandKey) ?? [];
      bucket.push(candidate.uuid);
      lshBuckets.set(bandKey, bucket);
    }
  }

  return {
    existingNodes,
    nodesByUuid,
    normalizedExisting,
    shinglesByCandidate,
    lshBuckets,
  };
}

export function resolveDeterministicNodes(
  extractedNodes: EntityNode[],
  existingNodes: EntityNode[],
  identityProperties?: Record<string, string[]> | null,
): DedupResolutionState {
  const indexes = buildCandidateIndexes(existingNodes);
  const state: DedupResolutionState = {
    resolvedNodes: extractedNodes.map(() => null),
    uuidMap: {},
    unresolvedIndices: [],
    duplicatePairs: [],
  };

  // Pass 1: Configured identity properties
  if (identityProperties && Object.keys(identityProperties).length > 0) {
    for (let i = 0; i < extractedNodes.length; i++) {
      const node = extractedNodes[i]!;
      const key = identityKeyForNode(node, identityProperties);
      if (!key) continue;
      const matches = indexes.existingNodes
        .filter((c) => c.uuid !== node.uuid && identityKeyForNode(c, identityProperties) === key)
        .sort((a, b) => a.created_at.getTime() - b.created_at.getTime() || a.uuid.localeCompare(b.uuid));
      if (matches[0]) {
        const canonical = promoteResolvedNode(node, matches[0]);
        state.resolvedNodes[i] = canonical;
        state.uuidMap[node.uuid] = canonical.uuid;
        state.duplicatePairs.push([node, canonical]);
      }
    }
  }

  // Pass 2: Exact normalized name & MinHash/LSH Jaccard fuzzy matching
  for (let i = 0; i < extractedNodes.length; i++) {
    if (state.resolvedNodes[i] !== null) continue;
    const node = extractedNodes[i]!;
    const exact = normalizeStringExact(node.name);
    const fuzzy = normalizeNameForFuzzy(node.name);

    const exactMatches = indexes.normalizedExisting.get(exact) ?? [];
    if (exactMatches.length === 1) {
      const match = promoteResolvedNode(node, exactMatches[0]!);
      state.resolvedNodes[i] = match;
      state.uuidMap[node.uuid] = match.uuid;
      if (match.uuid !== node.uuid) {
        state.duplicatePairs.push([node, match]);
      }
      continue;
    }
    if (exactMatches.length > 1) {
      state.unresolvedIndices.push(i);
      continue;
    }

    if (!hasHighEntropy(fuzzy)) {
      state.unresolvedIndices.push(i);
      continue;
    }

    const shingles = createShingles(fuzzy);
    const sig = minhashSignature(shingles);
    const candidateIds = new Set<string>();
    for (const bandKey of lshBands(sig)) {
      for (const cid of indexes.lshBuckets.get(bandKey) ?? []) {
        candidateIds.add(cid);
      }
    }

    let bestCandidate: EntityNode | null = null;
    let bestScore = 0;
    for (const cid of candidateIds) {
      const cShingles = indexes.shinglesByCandidate.get(cid);
      if (!cShingles) continue;
      const score = jaccardSimilarity(shingles, cShingles);
      if (score > bestScore) {
        bestScore = score;
        bestCandidate = indexes.nodesByUuid.get(cid) ?? null;
      }
    }

    if (bestCandidate && bestScore >= FUZZY_JACCARD_THRESHOLD) {
      const match = promoteResolvedNode(node, bestCandidate);
      state.resolvedNodes[i] = match;
      state.uuidMap[node.uuid] = match.uuid;
      if (match.uuid !== node.uuid) {
        state.duplicatePairs.push([node, match]);
      }
      continue;
    }

    state.unresolvedIndices.push(i);
  }

  return state;
}
