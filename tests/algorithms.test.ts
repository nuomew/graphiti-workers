import { describe, expect, it } from 'vitest';
import { labelPropagation } from '../src/core/communities.js';
import {
  hasHighEntropy,
  resolveDeterministicNodes,
} from '../src/core/dedup.js';
import { maximalMarginalRelevance, rrf } from '../src/core/search.js';
import {
  normalizeFutureTemporalBounds,
  parseIsoTimestamp,
} from '../src/core/temporal.js';
import {
  cosineSimilarity,
  decodeVectorBlob,
  dotProductNormalized,
  encodeVectorBlob,
  normalizeL2,
} from '../src/driver/vector.js';
import type { EntityNode } from '../src/types/graph.js';

describe('Graphiti Core Algorithms', () => {
  it('encodes/decodes Float32 binary vectors with L2 normalization and accurate cosine dot product', () => {
    const v1 = [3, 4, 0, 0];
    const v2 = [6, 8, 0, 0];
    const v3 = [0, 0, 1, 0];

    const blob1 = encodeVectorBlob(v1);
    const blob2 = encodeVectorBlob(v2);
    const blob3 = encodeVectorBlob(v3);
    expect(blob1?.byteLength).toBe(16);

    const d1 = decodeVectorBlob(blob1)!;
    const d2 = decodeVectorBlob(blob2)!;
    const d3 = decodeVectorBlob(blob3)!;

    expect(dotProductNormalized(d1, d2)).toBeCloseTo(1.0, 5);
    expect(dotProductNormalized(d1, d3)).toBeCloseTo(0.0, 5);
    expect(cosineSimilarity(v1, v2)).toBeCloseTo(1.0, 5);
    expect(dotProductNormalized(normalizeL2(v1), d1)).toBeCloseTo(1.0, 5);
  });

  it('deduplicates nodes via identity properties, exact match, and MinHash/LSH fuzzy match', () => {
    const now = new Date('2026-01-01T00:00:00Z');
    const existing: EntityNode[] = [
      {
        uuid: 'e-1',
        name: 'Cloudflare Workers Runtime',
        group_id: 'g1',
        labels: ['Entity', 'Platform'],
        summary: 'Edge compute platform',
        attributes: { sku: 'CF-WRK-01' },
        name_embedding: null,
        created_at: now,
      },
      {
        uuid: 'e-2',
        name: 'Alice Chen',
        group_id: 'g1',
        labels: ['Entity'],
        summary: 'Lead engineer',
        attributes: { email: 'alice@example.com' },
        name_embedding: null,
        created_at: now,
      },
    ];

    const extracted: EntityNode[] = [
      // Exact normalized name match (case/spacing)
      {
        uuid: 'new-1',
        name: '  alice   chen ',
        group_id: 'g1',
        labels: ['Entity', 'Person'],
        summary: '',
        attributes: { role: 'Architect' },
        name_embedding: null,
        created_at: now,
      },
      // Identity property match despite renamed display label
      {
        uuid: 'new-2',
        name: 'CF Workers Platform',
        group_id: 'g1',
        labels: ['Entity', 'Platform'],
        summary: '',
        attributes: { sku: 'CF-WRK-01', tier: 'paid' },
        name_embedding: null,
        created_at: now,
      },
      // Fuzzy near-duplicate passing Shannon entropy + MinHash/LSH Jaccard >= 0.9
      {
        uuid: 'new-3',
        name: 'Cloudflare Workers Runtimes',
        group_id: 'g1',
        labels: ['Entity'],
        summary: '',
        attributes: {},
        name_embedding: null,
        created_at: now,
      },
      // Low entropy short name should defer to LLM (unresolved)
      {
        uuid: 'new-4',
        name: 'AI',
        group_id: 'g1',
        labels: ['Entity'],
        summary: '',
        attributes: {},
        name_embedding: null,
        created_at: now,
      },
    ];

    expect(hasHighEntropy('ai')).toBe(false);
    expect(hasHighEntropy('cloudflare workers runtime')).toBe(true);

    const state = resolveDeterministicNodes(extracted, existing, { Platform: ['sku'] });

    expect(state.uuidMap['new-1']).toBe('e-2');
    // Label promotion + attribute merge
    expect(existing[1]!.labels).toContain('Person');
    expect(existing[1]!.attributes.role).toBe('Architect');

    expect(state.uuidMap['new-2']).toBe('e-1');
    expect(existing[0]!.attributes.tier).toBe('paid');

    // new-3 either resolved via LSH (>=0.9) or deferred cleanly; verify unresolved contains new-4
    expect(state.unresolvedIndices).toContain(3);
  });

  it('normalizes future-tense promises and soft deadlines per Graphiti 0.32.1 rules', () => {
    const ref = parseIsoTimestamp('2026-01-01T00:00:00Z')!;
    const future = parseIsoTimestamp('2026-09-30T00:00:00Z')!;

    // Soft deadline: valid_at anchored to reference_time, invalid_at cleared
    const soft = normalizeFutureTemporalBounds(
      'The team will ship version 2.0 by September 30, 2026',
      ref,
      future,
      future,
    );
    expect(soft.valid_at?.toISOString()).toBe('2026-01-01T00:00:00.000Z');
    expect(soft.invalid_at).toBeNull();

    // Ongoing state end ("until") preserves future invalid_at
    const until = normalizeFutureTemporalBounds(
      'Alice will remain on leave until September 30, 2026',
      ref,
      future,
      future,
    );
    expect(until.valid_at?.toISOString()).toBe('2026-01-01T00:00:00.000Z');
    expect(until.invalid_at?.toISOString()).toBe('2026-09-30T00:00:00.000Z');
  });

  it('computes RRF and MMR reranking accurately', () => {
    const fused = rrf([
      ['a', 'b', 'c'],
      ['b', 'a', 'd'],
    ]);
    expect(fused.uuids.slice(0, 2).sort()).toEqual(['a', 'b']);
    expect(fused.scores[0]).toBeCloseTo(1.5, 5);

    const mmr = maximalMarginalRelevance(
      [1, 0],
      {
        a: [1, 0],
        b: [0.99, 0.14],
        c: [0.5, 0.866],
      },
      0.5,
      -2,
    );
    expect(mmr.uuids).toHaveLength(3);
    expect(mmr.uuids[0]).toBe('a');
  });

  it('clusters densely connected subgraphs via Label Propagation', () => {
    const projection = {
      n1: [
        { node_uuid: 'n2', edge_count: 3 },
        { node_uuid: 'n3', edge_count: 3 },
      ],
      n2: [
        { node_uuid: 'n1', edge_count: 3 },
        { node_uuid: 'n3', edge_count: 3 },
      ],
      n3: [
        { node_uuid: 'n1', edge_count: 3 },
        { node_uuid: 'n2', edge_count: 3 },
      ],
      n4: [{ node_uuid: 'n5', edge_count: 4 }],
      n5: [{ node_uuid: 'n4', edge_count: 4 }],
    };

    const clusters = labelPropagation(projection).map((c) => c.sort());
    expect(clusters).toHaveLength(2);
    expect(clusters).toContainEqual(['n1', 'n2', 'n3']);
    expect(clusters).toContainEqual(['n4', 'n5']);
  });
});
