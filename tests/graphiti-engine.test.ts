import { describe, expect, it, vi } from 'vitest';
import { GraphitiEngine } from '../src/core/graphiti.js';
import { normalizeSkillSlug } from '../src/core/learning.js';
import { cloneRecipe } from '../src/core/search.js';
import { InMemoryMySQL57Driver } from '../src/driver/memory.js';
import { OpenAICompatibleReranker } from '../src/llm/reranker.js';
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

  it('handles bidirectional BFS, embedder failure fallback, CrossEncoder duplicate text, ontology in addTriplet, saga repair on delete, and single reranker probe', async () => {
    const driver = new InMemoryMySQL57Driver();
    const llm = new ScriptedGraphitiLLM();
    const embedder = new DeterministicTestEmbedder();

    // 1. Bidirectional BFS & dimension mismatch filtering
    const nodeA = {
      uuid: 'node-a',
      name: 'Origin Service',
      group_id: 'bfs-g',
      labels: ['Entity'],
      summary: 'Source service',
      attributes: {},
      name_embedding: await embedder.create('Origin Service'),
      created_at: new Date(),
    };
    const nodeB = {
      uuid: 'node-b',
      name: 'Target Database',
      group_id: 'bfs-g',
      labels: ['Entity'],
      summary: 'Sink database',
      attributes: {},
      name_embedding: [1, 0, 0, 0], // Old 4-dim mismatched embedding must safely be ignored in 16-dim search
      created_at: new Date(),
    };
    await driver.saveEntityNodesBulk([nodeA, nodeB]);
    await driver.saveEntityEdge({
      uuid: 'edge-ab',
      group_id: 'bfs-g',
      source_node_uuid: 'node-a',
      target_node_uuid: 'node-b',
      name: 'CONNECTS_TO',
      fact: 'Origin Service connects to Target Database',
      fact_embedding: await embedder.create('Origin Service connects to Target Database'),
      episodes: [],
      attributes: {},
      created_at: new Date(),
      valid_at: new Date(),
      invalid_at: null,
      expired_at: null,
      reference_time: new Date(),
    });

    // Inbound BFS starting from nodeB finds nodeA and edge-ab
    const inboundNodes = await driver.nodeBfsSearch(['node-b'], {}, 1, ['bfs-g'], 10);
    expect(inboundNodes.map((n) => n.uuid)).toContain('node-a');
    const inboundEdges = await driver.edgeBfsSearch(['node-b'], 1, {}, ['bfs-g'], 10);
    expect(inboundEdges.map((e) => e.uuid)).toContain('edge-ab');

    // Mismatched dimension vector search does not crash or corrupt results
    const engineOk = new GraphitiEngine({
      driver,
      llmClient: llm,
      embedder,
      crossEncoder: new DeterministicReranker(),
    });
    const simNodes = await driver.nodeSimilaritySearch(
      await embedder.create('Origin Service'),
      {},
      ['bfs-g'],
      10,
      0.1,
    );
    expect(simNodes.map((n) => n.uuid)).toEqual(['node-a']);

    // 2. Graceful degradation when embedder fails & duplicate CrossEncoder text preservation
    await driver.saveEntityNode({
      uuid: 'node-dup-1',
      name: 'Duplicate Worker',
      group_id: 'bfs-g',
      labels: ['Entity'],
      summary: 'Replica 1',
      attributes: {},
      name_embedding: null,
      created_at: new Date(),
    });
    await driver.saveEntityNode({
      uuid: 'node-dup-2',
      name: 'Duplicate Worker',
      group_id: 'bfs-g',
      labels: ['Entity'],
      summary: 'Replica 2',
      attributes: {},
      name_embedding: null,
      created_at: new Date(),
    });
    const brokenEmbedder: EmbedderClient = {
      model: 'broken',
      dim: 16,
      create: async () => {
        throw new Error('upstream embedding outage');
      },
      createBatch: async () => {
        throw new Error('upstream embedding outage');
      },
    };
    const degradedEngine = new GraphitiEngine({
      driver,
      llmClient: llm,
      embedder: brokenEmbedder,
      crossEncoder: new DeterministicReranker(),
    });
    const degradedRes = await degradedEngine.search_({
      query: 'Duplicate Worker',
      config: cloneRecipe('NODE_HYBRID_SEARCH_CROSS_ENCODER', 10),
      groupIds: ['bfs-g'],
    });
    expect(degradedRes.nodes.map((n) => n.uuid).sort()).toEqual(['node-dup-1', 'node-dup-2']);

    // 3. Deterministic non-ASCII slug fallback
    expect(normalizeSkillSlug('中文部署规范')).toBe(normalizeSkillSlug('中文部署规范'));
    expect(normalizeSkillSlug('中文部署规范')).toMatch(/^u-[0-9a-f]{16}$/);

    // 4. addTriplet respects stored ontology identity_properties & labels
    await driver.saveOntologyConfig({
      group_id: 'onto-g',
      entity_types: [
        {
          name: 'Service',
          description: 'Backend microservice',
          identity_properties: ['service_key'],
        },
      ],
      edge_types: [],
      edge_type_map: [],
      updated_at: new Date(),
    });
    await driver.saveEntityNode({
      uuid: 'svc-canonical-1',
      group_id: 'onto-g',
      name: 'Auth Gateway',
      labels: ['Entity', 'Service'],
      summary: 'Handles tokens',
      attributes: { service_key: 'auth-gw' },
      name_embedding: await embedder.create('Auth Gateway'),
      created_at: new Date(),
    });
    const tripRes = await engineOk.addTriplet({
      sourceNode: {
        uuid: 'svc-temp-src',
        group_id: 'onto-g',
        name: 'Auth Gateway',
        labels: ['Entity', 'Service'],
        summary: '',
        attributes: { service_key: 'auth-gw' },
        name_embedding: null,
        created_at: new Date(),
      },
      edge: {
        uuid: 'edge-trip-1',
        group_id: 'onto-g',
        source_node_uuid: 'svc-temp-src',
        target_node_uuid: 'db-dst-1',
        name: 'READS_FROM',
        fact: 'Auth Gateway reads from UserDB',
        fact_embedding: null,
        episodes: [],
        attributes: {},
        created_at: new Date(),
        valid_at: new Date(),
        invalid_at: null,
        expired_at: null,
        reference_time: new Date(),
      },
      targetNode: {
        uuid: 'db-dst-1',
        group_id: 'onto-g',
        name: 'UserDB',
        labels: ['Entity'],
        summary: '',
        attributes: {},
        name_embedding: null,
        created_at: new Date(),
      },
    });
    expect(tripRes.edges[0]?.source_node_uuid).toBe('svc-canonical-1');

    // 5. Saga repair when removing middle episode preserves prev -> next linkage
    await driver.saveSagaNode({
      uuid: 'saga-1',
      group_id: 'bfs-g',
      name: 'chain',
      labels: ['Saga'],
      summary: '',
      first_episode_uuid: 'ep-1',
      last_episode_uuid: 'ep-3',
      last_summarized_at: null,
      last_summarized_episode_valid_at: null,
      created_at: new Date(),
    });
    for (const [idx, epId] of ['ep-1', 'ep-2', 'ep-3'].entries()) {
      await driver.saveEpisodicNode({
        uuid: epId,
        group_id: 'bfs-g',
        name: epId,
        labels: ['Episodic'],
        source: 'text',
        source_description: '',
        content: `Step ${idx + 1}`,
        valid_at: new Date(1000 + idx * 1000),
        created_at: new Date(1000 + idx * 1000),
        entity_edges: [],
        episode_metadata: null,
      });
      await driver.saveHasEpisodeEdge({
        uuid: `has-${epId}`,
        group_id: 'bfs-g',
        source_node_uuid: 'saga-1',
        target_node_uuid: epId,
        created_at: new Date(1000 + idx * 1000),
      });
    }
    await driver.saveNextEpisodeEdge({
      uuid: 'next-12',
      group_id: 'bfs-g',
      source_node_uuid: 'ep-1',
      target_node_uuid: 'ep-2',
      created_at: new Date(2000),
    });
    await driver.saveNextEpisodeEdge({
      uuid: 'next-23',
      group_id: 'bfs-g',
      source_node_uuid: 'ep-2',
      target_node_uuid: 'ep-3',
      created_at: new Date(3000),
    });
    await engineOk.removeEpisode('ep-2', 'bfs-g');
    const linksAfter = Array.from(
      (driver as unknown as { nextEpisodeEdges: Map<string, { source_node_uuid: string; target_node_uuid: string }> })
        .nextEpisodeEdges.values(),
    );
    expect(linksAfter.some((l) => l.source_node_uuid === 'ep-1' && l.target_node_uuid === 'ep-3')).toBe(
      true,
    );

    // 6. OpenAICompatibleReranker probes 1 passage first before falling back to single JSON batch
    let fetchCalls = 0;
    const origFetch = globalThis.fetch;
    vi.stubGlobal('fetch', async () => {
      fetchCalls++;
      if (fetchCalls === 1) {
        return new Response('logprobs unsupported', { status: 400 });
      }
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify({ scores: [0.9, 0.2, 0.7] }) } }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });
    try {
      const reranker = new OpenAICompatibleReranker({
        baseUrl: 'https://llm.invalid/v1',
        apiKey: 'dummy',
        model: 'gpt-4.1-mini',
        llmFallback: {
          model: 'gpt-4.1-mini',
          smallModel: 'gpt-4.1-nano',
          generateJson: async <T extends z.ZodTypeAny>(opts: GenerateJsonOptions<T>) => {
            fetchCalls++;
            return opts.schema.parse({
              scores: [
                { id: 0, score: 0.9 },
                { id: 1, score: 0.2 },
                { id: 2, score: 0.7 },
              ],
            });
          },
        },
      });
      const ranked = await reranker.rank('query', ['p0', 'p1', 'p2']);
      expect(ranked[0]?.[0]).toBe('p0');
      expect(fetchCalls).toBe(2); // 1 probe + 1 fallback batch (NOT 3 parallel probes!)
    } finally {
      vi.stubGlobal('fetch', origFetch);
    }
  });

  it('preserves existing communities on embedding failure across >4 clusters, enforces strict camelCase edge types, and falls back on MMR/cross-encoder null', async () => {
    const driver = new InMemoryMySQL57Driver();
    const llm = new ScriptedGraphitiLLM();
    const embedder = new DeterministicTestEmbedder();
    const engine = new GraphitiEngine({ driver, llmClient: llm, embedder });

    // Create 6 disconnected 2-node pairs (> batchSize 4) to test multi-batch buildCommunities
    for (let i = 0; i < 6; i++) {
      const a = `cnode-${i}-a`;
      const b = `cnode-${i}-b`;
      await driver.saveEntityNode({
        uuid: a,
        group_id: 'comm-multi',
        name: `Node_${i}_A`,
        labels: ['Entity'],
        summary: `Node A ${i}`,
        attributes: {},
        name_embedding: await embedder.create(`Node_${i}_A`),
        created_at: new Date(),
      });
      await driver.saveEntityNode({
        uuid: b,
        group_id: 'comm-multi',
        name: `Node_${i}_B`,
        labels: ['Entity'],
        summary: `Node B ${i}`,
        attributes: {},
        name_embedding: await embedder.create(`Node_${i}_B`),
        created_at: new Date(),
      });
      await driver.saveEntityEdge({
        uuid: `cedge-${i}`,
        group_id: 'comm-multi',
        source_node_uuid: a,
        target_node_uuid: b,
        name: 'PAIRS_WITH',
        fact: `Node_${i}_A pairs with Node_${i}_B`,
        fact_embedding: await embedder.create(`Node_${i}_A pairs with Node_${i}_B`),
        episodes: [],
        attributes: {},
        created_at: new Date(),
        valid_at: new Date(),
        invalid_at: null,
        expired_at: null,
        reference_time: new Date(),
      });
    }

    const built = await engine.buildCommunities(['comm-multi']);
    expect(built.communities).toHaveLength(6);

    // Mid-embedding failure must preserve existing 6 communities untouched
    const failingEmbedder: EmbedderClient = {
      model: 'failing',
      dim: 16,
      create: async () => {
        throw new Error('query embedding outage');
      },
      createBatch: async () => {
        throw new Error('embedding outage during rebuild');
      },
    };
    const failingEngine = new GraphitiEngine({ driver, llmClient: llm, embedder: failingEmbedder });
    await expect(failingEngine.buildCommunities(['comm-multi'])).rejects.toThrow(
      'embedding outage during rebuild',
    );
    expect(await driver.getCommunityNodesByGroupIds(['comm-multi'], 20)).toHaveLength(6);

    // COMMUNITY_HYBRID_SEARCH_CROSS_ENCODER falls back to RRF when crossEncoder === null
    const commSearchRes = await engine.search_({
      query: 'Engineering',
      config: cloneRecipe('COMMUNITY_HYBRID_SEARCH_CROSS_ENCODER', 10),
      groupIds: ['comm-multi'],
    });
    expect(commSearchRes.communities.length).toBeGreaterThan(0);

    // MMR degrades genuinely to RRF across node, edge, and community search when embedder throws or is null
    const mmrNodeFallback = await failingEngine.search_({
      query: 'Node_0_A',
      config: cloneRecipe('NODE_HYBRID_SEARCH_MMR', 10),
      groupIds: ['comm-multi'],
    });
    expect(mmrNodeFallback.nodes.some((n) => n.name === 'Node_0_A')).toBe(true);

    const mmrEdgeFallback = await failingEngine.search_({
      query: 'Node_0_B',
      config: cloneRecipe('EDGE_HYBRID_SEARCH_MMR', 10),
      groupIds: ['comm-multi'],
    });
    expect(mmrEdgeFallback.edges.some((e) => e.uuid === 'cedge-0')).toBe(true);

    const nullEmbedderEngine = new GraphitiEngine({ driver, llmClient: llm, embedder: null });
    const mmrCommFallback = await nullEmbedderEngine.search_({
      query: 'Engineering',
      config: cloneRecipe('COMMUNITY_HYBRID_SEARCH_MMR', 10),
      groupIds: ['comm-multi'],
    });
    expect(mmrCommFallback.communities.length).toBeGreaterThan(0);

    // strict_edge_types with camelCase WorksAt + edgeTypeMap enforces mapped pairs and rejects mismatched/reverse pairs
    const strictLLM: LLMClient = {
      model: 'strict-llm',
      smallModel: 'strict-small',
      async generateJson<T extends z.ZodTypeAny>(options: GenerateJsonOptions<T>): Promise<z.infer<T>> {
        if (options.schemaName === 'ExtractedEntities') {
          return options.schema.parse({
            extracted_entities: [
              { name: 'Bob', entity_type_id: 1 },
              { name: 'FastCorp', entity_type_id: 2 },
            ],
          });
        }
        if (options.schemaName === 'NodeResolutions') {
          return options.schema.parse({ entity_resolutions: [] });
        }
        if (options.schemaName === 'ExtractedEdges') {
          return options.schema.parse({
            edges: [
              {
                source_entity_name: 'Bob',
                target_entity_name: 'FastCorp',
                relation_type: 'WORKS_AT',
                fact: 'Bob works at FastCorp',
                valid_at: '2026-06-01T00:00:00Z',
                invalid_at: null,
              },
              {
                source_entity_name: 'Bob',
                target_entity_name: 'FastCorp',
                relation_type: 'LIVES_IN',
                fact: 'Mapped out of (Person, Company) pair',
                valid_at: '2026-06-01T00:00:00Z',
                invalid_at: null,
              },
              {
                source_entity_name: 'FastCorp',
                target_entity_name: 'Bob',
                relation_type: 'WORKS_AT',
                fact: 'Reverse (Company, Person) direction not allowed in edgeTypeMap',
                valid_at: '2026-06-01T00:00:00Z',
                invalid_at: null,
              },
              {
                source_entity_name: 'Bob',
                target_entity_name: 'FastCorp',
                relation_type: 'DISALLOWED_REL',
                fact: 'Bob dislikes coffee',
                valid_at: '2026-06-01T00:00:00Z',
                invalid_at: null,
              },
            ],
          });
        }
        if (options.schemaName === 'EdgeResolutions') {
          return options.schema.parse({ duplicate_facts: [], contradicted_facts: [] });
        }
        if (options.schemaName === 'SummarizedEntities') {
          return options.schema.parse({
            summaries: [
              { name: 'Bob', summary: 'Engineer at FastCorp' },
              { name: 'FastCorp', summary: 'Tech company' },
            ],
          });
        }
        return options.schema.parse({});
      },
    };
    const strictEngine = new GraphitiEngine({ driver, llmClient: strictLLM, embedder });
    const strictRes = await strictEngine.addEpisode({
      name: 'Strict Episode',
      episode_body: 'Bob works at FastCorp.',
      source: 'text',
      source_description: 'test',
      reference_time: new Date('2026-06-01T00:00:00Z'),
      group_id: 'strict-g',
      entity_types: [
        { name: 'Person', description: 'Person entity' },
        { name: 'Company', description: 'Company entity' },
      ],
      edge_types: [
        { name: 'WorksAt', description: 'Employment edge' },
        { name: 'LivesIn', description: 'Residence edge' },
      ],
      edge_type_map: [{ source: 'Person', target: 'Company', edge_types: ['WorksAt'] }],
      strict_edge_types: true,
    });
    expect(strictRes.edges).toHaveLength(1);
    expect(strictRes.edges[0]?.name).toBe('WorksAt');
  });

  it('repairs saga first/last pointers on head/tail removal and isolates episodicEdges by groupIds in edgeBfsSearch', async () => {
    const driver = new InMemoryMySQL57Driver();
    const engine = new GraphitiEngine({
      driver,
      llmClient: new ScriptedGraphitiLLM(),
      embedder: new DeterministicTestEmbedder(),
    });

    await driver.saveSagaNode({
      uuid: 'saga-ht',
      group_id: 'ht-g',
      name: 'head-tail-saga',
      labels: ['Saga'],
      summary: '',
      first_episode_uuid: 'ht-ep-1',
      last_episode_uuid: 'ht-ep-3',
      last_summarized_at: null,
      last_summarized_episode_valid_at: null,
      created_at: new Date(),
    });
    for (const [idx, epId] of ['ht-ep-1', 'ht-ep-2', 'ht-ep-3'].entries()) {
      await driver.saveEpisodicNode({
        uuid: epId,
        group_id: 'ht-g',
        name: epId,
        labels: ['Episodic'],
        source: 'text',
        source_description: '',
        content: `Step ${idx + 1}`,
        valid_at: new Date(1000 + idx * 1000),
        created_at: new Date(1000 + idx * 1000),
        entity_edges: [],
        episode_metadata: null,
      });
      await driver.saveHasEpisodeEdge({
        uuid: `ht-has-${epId}`,
        group_id: 'ht-g',
        source_node_uuid: 'saga-ht',
        target_node_uuid: epId,
        created_at: new Date(1000 + idx * 1000),
      });
    }
    await driver.saveNextEpisodeEdge({
      uuid: 'ht-next-12',
      group_id: 'ht-g',
      source_node_uuid: 'ht-ep-1',
      target_node_uuid: 'ht-ep-2',
      created_at: new Date(2000),
    });
    await driver.saveNextEpisodeEdge({
      uuid: 'ht-next-23',
      group_id: 'ht-g',
      source_node_uuid: 'ht-ep-2',
      target_node_uuid: 'ht-ep-3',
      created_at: new Date(3000),
    });

    await engine.removeEpisode('ht-ep-1', 'ht-g');
    expect((await driver.getSagaByUuid('saga-ht'))?.first_episode_uuid).toBe('ht-ep-2');

    await engine.removeEpisode('ht-ep-3', 'ht-g');
    const finalSaga = await driver.getSagaByUuid('saga-ht');
    expect(finalSaga?.first_episode_uuid).toBe('ht-ep-2');
    expect(finalSaga?.last_episode_uuid).toBe('ht-ep-2');

    // InMemoryMySQL57Driver.edgeBfsSearch must scope depth-0 episodicEdges strictly by groupIds
    await driver.saveEntityNode({
      uuid: 'n-ga-1',
      group_id: 'g-a',
      name: 'NodeGA1',
      labels: ['Entity'],
      summary: '',
      attributes: {},
      name_embedding: null,
      created_at: new Date(),
    });
    await driver.saveEntityNode({
      uuid: 'n-ga-2',
      group_id: 'g-a',
      name: 'NodeGA2',
      labels: ['Entity'],
      summary: '',
      attributes: {},
      name_embedding: null,
      created_at: new Date(),
    });
    await driver.saveEntityNode({
      uuid: 'n-gb-1',
      group_id: 'g-b',
      name: 'NodeGB1',
      labels: ['Entity'],
      summary: '',
      attributes: {},
      name_embedding: null,
      created_at: new Date(),
    });
    await driver.saveEntityNode({
      uuid: 'n-gb-2',
      group_id: 'g-b',
      name: 'NodeGB2',
      labels: ['Entity'],
      summary: '',
      attributes: {},
      name_embedding: null,
      created_at: new Date(),
    });
    await driver.saveEntityEdge({
      uuid: 'edge-ga',
      group_id: 'g-a',
      source_node_uuid: 'n-ga-1',
      target_node_uuid: 'n-ga-2',
      name: 'IN_A',
      fact: 'Group A fact',
      fact_embedding: null,
      episodes: [],
      attributes: {},
      created_at: new Date(),
      valid_at: new Date(),
      invalid_at: null,
      expired_at: null,
      reference_time: new Date(),
    });
    await driver.saveEntityEdge({
      uuid: 'edge-gb',
      group_id: 'g-b',
      source_node_uuid: 'n-gb-1',
      target_node_uuid: 'n-gb-2',
      name: 'IN_B',
      fact: 'Group B fact',
      fact_embedding: null,
      episodes: [],
      attributes: {},
      created_at: new Date(),
      valid_at: new Date(),
      invalid_at: null,
      expired_at: null,
      reference_time: new Date(),
    });
    // Bridge edge labeled group_id 'g-a' touching 'n-gb-1': proves depth-0 episodicEdges filter blocks 'ep-mention-b'
    await driver.saveEntityEdge({
      uuid: 'edge-ga-bridge',
      group_id: 'g-a',
      source_node_uuid: 'n-gb-1',
      target_node_uuid: 'n-ga-2',
      name: 'CROSS_BRIDGE',
      fact: 'Bridge edge belonging to g-a on foreign node',
      fact_embedding: null,
      episodes: [],
      attributes: {},
      created_at: new Date(),
      valid_at: new Date(),
      invalid_at: null,
      expired_at: null,
      reference_time: new Date(),
    });
    await driver.saveEpisodicEdgesBulk([
      {
        uuid: 'ep-mention-a',
        group_id: 'g-a',
        source_node_uuid: 'shared-origin-ep',
        target_node_uuid: 'n-ga-1',
        created_at: new Date(),
      },
      {
        uuid: 'ep-mention-b',
        group_id: 'g-b',
        source_node_uuid: 'shared-origin-ep',
        target_node_uuid: 'n-gb-1',
        created_at: new Date(),
      },
    ]);

    const edgeBfsHits = await driver.edgeBfsSearch(['shared-origin-ep'], 2, {}, ['g-a'], 10);
    expect(edgeBfsHits.map((e) => e.uuid)).toEqual(['edge-ga']);
    const nodeBfsHits = await driver.nodeBfsSearch(['shared-origin-ep'], {}, 2, ['g-a'], 10);
    expect(nodeBfsHits.map((n) => n.uuid)).not.toContain('n-gb-1');
    expect(nodeBfsHits.map((n) => n.uuid)).not.toContain('n-gb-2');
  });
});
