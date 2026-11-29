import { describe, expect, it } from 'vitest';
import { GraphitiEngine } from '../src/core/graphiti.js';
import { cloneRecipe } from '../src/core/search.js';
import { InMemoryMySQL57Driver } from '../src/driver/memory.js';
import type { CrossEncoderClient, EmbedderClient, GenerateJsonOptions, LLMClient } from '../src/llm/types.js';
import type { z } from 'zod';

/** Deterministic semantic bag-of-words embedder for reproducible vector search tests. */
class DeterministicTestEmbedder implements EmbedderClient {
  readonly model = 'test-embed-16d';
  readonly dim = 16;

  private embedText(text: string): number[] {
    const vec = new Array<number>(this.dim).fill(0);
    const tokens = text.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(Boolean);
    for (const tok of tokens) {
      let hash = 0;
      for (let i = 0; i < tok.length; i++) {
        hash = (hash * 31 + tok.charCodeAt(i)) >>> 0;
      }
      vec[hash % this.dim] = (vec[hash % this.dim] ?? 0) + 1;
    }
    if (tokens.length === 0) vec[0] = 1;
    return vec;
  }

  async create(input: string | string[]): Promise<number[]> {
    return this.embedText(Array.isArray(input) ? input.join(' ') : input);
  }

  async createBatch(inputs: string[]): Promise<number[][]> {
    return inputs.map((t) => this.embedText(t));
  }
}

/** Deterministic mock LLM responding to all Graphiti prompt schemas. */
class ScriptedGraphitiLLM implements LLMClient {
  readonly model = 'mock-gpt-4.1-mini';
  readonly smallModel = 'mock-gpt-4.1-nano';
  public calls: string[] = [];

  async generateJson<T extends z.ZodTypeAny>(options: GenerateJsonOptions<T>): Promise<z.infer<T>> {
    this.calls.push(options.schemaName);
    const lastUser = options.messages[options.messages.length - 1]?.content ?? '';

    if (options.schemaName === 'ExtractedEntities') {
      if (lastUser.includes('Cloudflare')) {
        return options.schema.parse({
          extracted_entities: [
            { name: 'Alice', entity_type_id: 0 },
            { name: 'Cloudflare', entity_type_id: 0 },
          ],
        });
      }
      if (lastUser.includes('Acme Corp')) {
        return options.schema.parse({
          extracted_entities: [
            { name: 'Alice', entity_type_id: 0 },
            { name: 'Acme Corp', entity_type_id: 0 },
          ],
        });
      }
      return options.schema.parse({ extracted_entities: [] });
    }

    if (options.schemaName === 'NodeResolutions') {
      return options.schema.parse({ entity_resolutions: [] });
    }

    if (options.schemaName === 'ExtractedEdges') {
      if (lastUser.includes('Cloudflare')) {
        return options.schema.parse({
          edges: [
            {
              source_entity_name: 'Alice',
              target_entity_name: 'Cloudflare',
              relation_type: 'WORKS_AT',
              fact: 'Alice now works at Cloudflare as Staff Engineer',
              valid_at: '2026-06-01T00:00:00Z',
              invalid_at: null,
            },
          ],
        });
      }
      if (lastUser.includes('Acme Corp')) {
        return options.schema.parse({
          edges: [
            {
              source_entity_name: 'Alice',
              target_entity_name: 'Acme Corp',
              relation_type: 'WORKS_AT',
              fact: 'Alice works at Acme Corp as Backend Engineer',
              valid_at: '2024-01-01T00:00:00Z',
              invalid_at: null,
            },
          ],
        });
      }
      return options.schema.parse({ edges: [] });
    }

    if (options.schemaName === 'EdgeDuplicate') {
      // If new fact says Cloudflare and existing/invalidation candidate says Acme Corp, contradict old employment
      if (lastUser.includes('works at Cloudflare') && lastUser.includes('works at Acme Corp')) {
        return options.schema.parse({ duplicate_facts: [], contradicted_facts: [0] });
      }
      return options.schema.parse({ duplicate_facts: [], contradicted_facts: [] });
    }

    if (options.schemaName === 'SummarizedEntities') {
      return options.schema.parse({
        summaries: [
          { name: 'Alice', summary: 'Alice is an engineer who moved from Acme Corp to Cloudflare.' },
          { name: 'Acme Corp', summary: 'Acme Corp is a technology company.' },
          { name: 'Cloudflare', summary: 'Cloudflare provides edge compute and Zero Trust.' },
        ],
      });
    }

    if (options.schemaName === 'Summary') {
      return options.schema.parse({
        summary: 'Career transition of Alice from Acme Corp to Cloudflare.',
      });
    }

    if (options.schemaName === 'SummaryDescription') {
      return options.schema.parse({
        description: 'Alice Engineering Organizations',
      });
    }

    if (options.schemaName === 'SagaSummary') {
      return options.schema.parse({
        summary: 'Alice started at Acme Corp in 2024 and joined Cloudflare as Staff Engineer in June 2026.',
      });
    }

    return options.schema.parse({});
  }
}

class DeterministicReranker implements CrossEncoderClient {
  async rank(query: string, passages: string[]): Promise<Array<[string, number]>> {
    const q = query.toLowerCase();
    return passages
      .map((p): [string, number] => [p, p.toLowerCase().includes(q) ? 0.95 : 0.4])
      .sort((a, b) => b[1] - a[1]);
  }
}

describe('GraphitiEngine Full Bi-Temporal Lifecycle', () => {
  it('ingests episodes, resolves duplicates, invalidates contradicted facts, searches, clusters communities, summarizes sagas, and cascade-deletes', async () => {
    const driver = new InMemoryMySQL57Driver();
    const llm = new ScriptedGraphitiLLM();
    const embedder = new DeterministicTestEmbedder();
    const engine = new GraphitiEngine({
      driver,
      llmClient: llm,
      embedder,
      crossEncoder: new DeterministicReranker(),
    });

    // 1. Ingest Episode 1 into saga "alice-career"
    const res1 = await engine.addEpisode({
      name: 'Episode 1',
      episode_body: 'Alice joined Acme Corp as Backend Engineer.',
      source: 'text',
      source_description: 'hr-log',
      reference_time: new Date('2024-01-01T00:00:00Z'),
      group_id: 'org-1',
      saga: 'alice-career',
    });

    expect(res1.nodes).toHaveLength(2);
    expect(res1.edges).toHaveLength(1);
    const aliceUuid = res1.nodes.find((n) => n.name === 'Alice')!.uuid;
    const acmeEdgeUuid = res1.edges[0]!.uuid;

    // 2. Ingest Episode 2 contradicting Acme Corp employment -> sets invalid_at + expired_at on old edge
    const res2 = await engine.addEpisode({
      name: 'Episode 2',
      episode_body: 'Alice left Acme Corp and now works at Cloudflare as Staff Engineer.',
      source: 'text',
      source_description: 'hr-log',
      reference_time: new Date('2026-06-01T00:00:00Z'),
      group_id: 'org-1',
      saga: 'alice-career',
    });

    // Alice entity must be deduplicated (same canonical UUID)
    const aliceNode2 = res2.nodes.find((n) => n.name === 'Alice')!;
    expect(aliceNode2.uuid).toBe(aliceUuid);

    // Old Acme edge must be bi-temporally invalidated
    const oldEdge = await driver.getEntityEdgeByUuid(acmeEdgeUuid, 'org-1');
    expect(oldEdge?.invalid_at?.toISOString()).toBe('2026-06-01T00:00:00.000Z');
    expect(oldEdge?.expired_at).not.toBeNull();

    // 3. Hybrid search across multiple recipes (RRF, NODE_DISTANCE, CROSS_ENCODER, date filters)
    const combined = await engine.search_({
      query: 'Cloudflare',
      config: cloneRecipe('COMBINED_HYBRID_SEARCH_CROSS_ENCODER', 10),
      groupIds: ['org-1'],
    });
    expect(combined.edges.some((e) => e.fact.includes('Cloudflare'))).toBe(true);
    expect(combined.nodes.some((n) => n.name === 'Cloudflare')).toBe(true);

    const activeOnlyFacts = await engine.search({
      query: 'Alice',
      groupIds: ['org-1'],
      searchFilter: {
        invalid_at: [[{ date: null, comparison_operator: 'IS NULL' }]],
      },
    });
    expect(activeOnlyFacts.every((e) => e.invalid_at === null)).toBe(true);
    expect(activeOnlyFacts.some((e) => e.fact.includes('Cloudflare'))).toBe(true);

    // 4. Provenance lookup
    const prov = await engine.getNodesAndEdgesByEpisode([res1.episode.uuid], 'org-1');
    expect(prov.nodes.map((n) => n.name)).toContain('Alice');
    expect(prov.edges.map((e) => e.uuid)).toContain(acmeEdgeUuid);

    // 5. Build communities
    const commRes = await engine.buildCommunities(['org-1']);
    expect(commRes.communities.length).toBeGreaterThanOrEqual(1);
    expect(commRes.communityEdges.length).toBe(3);

    // 6. Incremental Saga summary with dual watermarks
    const sagas = await driver.getSagasByGroupIds(['org-1']);
    expect(sagas).toHaveLength(1);
    const summarized = await engine.summarizeSaga(sagas[0]!.uuid, 'org-1');
    expect(summarized.summary).toContain('Cloudflare');
    expect(summarized.last_summarized_at).not.toBeNull();
    expect(summarized.last_summarized_episode_valid_at?.toISOString()).toBe(
      '2026-06-01T00:00:00.000Z',
    );
    const callsBeforeSecond = llm.calls.length;
    await engine.summarizeSaga(sagas[0]!.uuid, 'org-1');
    expect(llm.calls.length).toBe(callsBeforeSecond); // No new episodes -> skipped

    // 7. Cascade delete Episode 1: Acme Corp is sole-episode -> deleted; Alice is shared -> survives
    await engine.removeEpisode(res1.episode.uuid, 'org-1');
    const remainingNodes = await driver.getEntityNodesByGroupIds(['org-1']);
    const remainingNames = remainingNodes.map((n) => n.name);
    expect(remainingNames).toContain('Alice');
    expect(remainingNames).toContain('Cloudflare');
    expect(remainingNames).not.toContain('Acme Corp');
  });
});
