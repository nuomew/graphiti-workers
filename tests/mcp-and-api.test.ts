import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { InMemoryMySQL57Driver } from '../src/driver/memory.js';
import type { EmbedderClient, GenerateJsonOptions, LLMClient } from '../src/llm/types.js';
import {
  buildMysqlUriFromParts,
  InMemoryRuntimeConfigStore,
  parseMysqlUri,
} from '../src/runtime/config-store.js';
import {
  issuePasscodeSessionToken,
  PASSCODE_SESSION_HEADER,
  verifyPasscodeSessionToken,
} from '../src/runtime/passcode.js';
import type { D1DatabaseLike, D1PreparedStatementLike, Env } from '../src/types/env.js';
import type { z } from 'zod';

class MockLLM implements LLMClient {
  readonly model = 'mock-model';
  readonly smallModel = 'mock-small';
  async generateJson<T extends z.ZodTypeAny>(options: GenerateJsonOptions<T>): Promise<z.infer<T>> {
    if (options.schemaName === 'ExtractedEntities') {
      return options.schema.parse({
        extracted_entities: [
          { name: 'Zeus', entity_type_id: 0 },
          { name: 'Olympus', entity_type_id: 0 },
        ],
      });
    }
    if (options.schemaName === 'ExtractedEdges') {
      return options.schema.parse({
        edges: [
          {
            source_entity_name: 'Zeus',
            target_entity_name: 'Olympus',
            relation_type: 'RULES',
            fact: 'Zeus rules Mount Olympus',
            valid_at: '2026-01-01T00:00:00Z',
            invalid_at: null,
          },
        ],
      });
    }
    if (options.schemaName === 'SummarizedEntities') {
      return options.schema.parse({
        summaries: [
          { name: 'Zeus', summary: 'Zeus rules Mount Olympus.' },
          { name: 'Olympus', summary: 'Mount Olympus is ruled by Zeus.' },
        ],
      });
    }
    if (options.schemaName === 'Summary') return options.schema.parse({ summary: 'Olympus mythos' });
    if (options.schemaName === 'SummaryDescription') {
      return options.schema.parse({ description: 'Greek Pantheon' });
    }
    if (options.schemaName === 'SagaSummary') {
      return options.schema.parse({ summary: 'Zeus established rule over Olympus.' });
    }
    return options.schema.parse({});
  }
}

class MockEmbedder implements EmbedderClient {
  readonly model = 'mock-emb';
  readonly dim = 4;
  async create(): Promise<number[]> {
    return [0.5, 0.5, 0.5, 0.5];
  }
  async createBatch(inputs: string[]): Promise<number[][]> {
    return inputs.map(() => [0.5, 0.5, 0.5, 0.5]);
  }
}

async function callMcpJsonRpc(
  app: ReturnType<typeof createApp>,
  env: Env,
  body: Record<string, unknown>,
  token?: string,
) {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  const req = new Request('http://localhost/mcp', {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
  const res = await app.fetch(req, env);
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

describe('All 13 MCP Tools (Streamable HTTP), REST API & Auth Boundary', () => {
  it('enforces Bearer API_AUTH_TOKEN while keeping /health accessible', async () => {
    const driver = new InMemoryMySQL57Driver();
    const app = createApp({ driver, llmClient: new MockLLM(), embedder: new MockEmbedder() });
    const env: Env = { DEFAULT_GROUP_ID: 'main', API_AUTH_TOKEN: 'secret-token-123' };

    const health = await app.fetch(new Request('http://localhost/health'), env);
    expect(health.status).toBe(200);

    const noAuth = await app.fetch(new Request('http://localhost/api/status'), env);
    expect(noAuth.status).toBe(401);

    const wrongAuth = await app.fetch(
      new Request('http://localhost/api/status', {
        headers: { Authorization: 'Bearer wrong-token' },
      }),
      env,
    );
    expect(wrongAuth.status).toBe(401);

    const okAuth = await app.fetch(
      new Request('http://localhost/api/status', {
        headers: { Authorization: 'Bearer secret-token-123' },
      }),
      env,
    );
    expect(okAuth.status).toBe(200);
  });

  it('registers all 13 upstream MCP tools and executes them end-to-end over Streamable HTTP', async () => {
    const driver = new InMemoryMySQL57Driver();
    const app = createApp({ driver, llmClient: new MockLLM(), embedder: new MockEmbedder() });
    const env: Env = { DEFAULT_GROUP_ID: 'myth' };

    // 1. tools/list must contain all 13 upstream + 8 learning-loop + 3 engineering-compounding tools (24 total)
    const listRes = await callMcpJsonRpc(app, env, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
      params: {},
    });
    expect(listRes.status).toBe(200);
    const tools = ((listRes.json.result as { tools: Array<{ name: string }> }).tools).map(
      (t) => t.name,
    );
    const expected24 = [
      'add_memory',
      'search_nodes',
      'search_memory_facts',
      'delete_entity_edge',
      'delete_episode',
      'get_entity_edge',
      'get_episodes',
      'summarize_saga',
      'build_communities',
      'add_triplet',
      'get_episode_entities',
      'clear_graph',
      'get_status',
      'search_skills',
      'get_skill',
      'upsert_skill',
      'record_skill_feedback',
      'get_user_profile',
      'upsert_user_profile',
      'save_session_digest',
      'search_sessions',
      'record_pitfall',
      'record_design_blueprint',
      'recall_guardrails',
    ];
    for (const toolName of expected24) {
      expect(tools).toContain(toolName);
    }
    expect(tools).toHaveLength(24);

    // 1b. Stateless MCP endpoint MUST return 405 on GET SSE & DELETE so clients skip standalone SSE retries
    const getSseRes = await app.fetch(
      new Request('http://localhost/mcp', {
        method: 'GET',
        headers: { Accept: 'text/event-stream' },
      }),
      env,
    );
    expect(getSseRes.status).toBe(405);
    expect(getSseRes.headers.get('Allow')).toBe('POST');

    const delSessionRes = await app.fetch(
      new Request('http://localhost/mcp', { method: 'DELETE' }),
      env,
    );
    expect(delSessionRes.status).toBe(405);

    const invokeTool = async (name: string, args: Record<string, unknown> = {}) => {
      const res = await callMcpJsonRpc(app, env, {
        jsonrpc: '2.0',
        id: Math.floor(Math.random() * 100000),
        method: 'tools/call',
        params: { name, arguments: args },
      });
      expect(res.status).toBe(200);
      const content = (res.json.result as { content: Array<{ text: string }> }).content;
      return JSON.parse(content[0]!.text) as Record<string, unknown>;
    };

    // 2. get_status
    const st = await invokeTool('get_status');
    expect(st.status).toBe('ok');

    // 3. add_memory (creates episode, entities, edge, saga)
    const added = await invokeTool('add_memory', {
      name: 'Myth 1',
      episode_body: 'Zeus rules Mount Olympus.',
      group_id: 'myth',
      saga: 'olympus-saga',
    });
    expect(String(added.message)).toContain('queued for processing');

    // 4. get_episodes
    const eps = await invokeTool('get_episodes', { group_ids: 'myth', max_episodes: 5 });
    const episodeList = eps.episodes as Array<{ uuid: string }>;
    expect(episodeList).toHaveLength(1);
    const epUuid = episodeList[0]!.uuid;

    // 5. get_episode_entities
    const prov = await invokeTool('get_episode_entities', {
      episode_uuids: [epUuid],
      group_id: 'myth',
    });
    expect((prov.nodes as unknown[]).length).toBe(2);
    expect((prov.edges as unknown[]).length).toBe(1);

    // 6. search_nodes & search_memory_facts
    const nodeSearch = await invokeTool('search_nodes', { query: 'Zeus', group_ids: 'myth' });
    expect((nodeSearch.nodes as Array<{ name: string }>).some((n) => n.name === 'Zeus')).toBe(true);

    const factSearch = await invokeTool('search_memory_facts', { query: 'Olympus', group_ids: 'myth' });
    const facts = factSearch.facts as Array<{ uuid: string; fact: string }>;
    expect(facts.length).toBeGreaterThanOrEqual(1);
    const factUuid = facts[0]!.uuid;

    // 7. get_entity_edge
    const gotEdge = await invokeTool('get_entity_edge', { uuid: factUuid, group_id: 'myth' });
    expect(gotEdge.uuid).toBe(factUuid);

    // 8. add_triplet
    const triplet = await invokeTool('add_triplet', {
      source_node_name: 'Athena',
      edge_name: 'PATRON_OF',
      fact: 'Athena is the patron of Athens',
      target_node_name: 'Athens',
      group_id: 'myth',
    });
    const tripletEdges = triplet.edges as Array<{ uuid: string }>;
    expect(tripletEdges).toHaveLength(1);

    // 9. build_communities & summarize_saga
    const comms = await invokeTool('build_communities', { group_ids: 'myth' });
    expect(comms.community_count).toBeGreaterThanOrEqual(1);

    const saga = await invokeTool('summarize_saga', { saga_name: 'olympus-saga', group_id: 'myth' });
    expect(String(saga.summary)).toContain('Zeus');

    // 10. delete_entity_edge
    const delEdge = await invokeTool('delete_entity_edge', {
      uuid: tripletEdges[0]!.uuid,
      group_id: 'myth',
    });
    expect(String(delEdge.message)).toContain('deleted successfully');

    // 11. delete_episode
    const delEp = await invokeTool('delete_episode', { uuid: epUuid, group_id: 'myth' });
    expect(String(delEp.message)).toContain('deleted successfully');

    // 12. clear_graph
    const cleared = await invokeTool('clear_graph', { group_ids: 'myth' });
    expect(String(cleared.message)).toContain('cleared successfully');
  });

  it('serves REST Console API endpoints (graph snapshot, triplets, ontology, search, jobs)', async () => {
    const driver = new InMemoryMySQL57Driver();
    const app = createApp({ driver, llmClient: new MockLLM(), embedder: new MockEmbedder() });
    const env: Env = { DEFAULT_GROUP_ID: 'console' };

    // One-click schema init endpoint
    const initRes = await app.fetch(
      new Request('http://localhost/api/init-schema', { method: 'POST' }),
      env,
    );
    expect(initRes.status).toBe(200);

    // Save & read custom ontology
    const putOnt = await app.fetch(
      new Request('http://localhost/api/ontology/console', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          entity_types: [{ name: 'Service', description: 'Microservice node' }],
          edge_types: [{ name: 'DEPENDS_ON', description: 'Runtime dependency' }],
          edge_type_map: [{ source: 'Service', target: 'Service', edge_types: ['DEPENDS_ON'] }],
        }),
      }),
      env,
    );
    expect(putOnt.status).toBe(200);

    const getOnt = await app.fetch(new Request('http://localhost/api/ontology/console'), env);
    const ontJson = (await getOnt.json()) as { entity_types: Array<{ name: string }> };
    expect(ontJson.entity_types[0]?.name).toBe('Service');

    // Add triplet via REST and verify graph snapshot + hybrid search
    const postTri = await app.fetch(
      new Request('http://localhost/api/triplets', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          source_node_name: 'Gateway',
          edge_name: 'DEPENDS_ON',
          target_node_name: 'MySQL57',
          fact: 'Gateway persists temporal graph state in MySQL57',
          group_id: 'console',
        }),
      }),
      env,
    );
    expect(postTri.status).toBe(200);

    const snapRes = await app.fetch(new Request('http://localhost/api/graph?group_id=console'), env);
    const snap = (await snapRes.json()) as { counts: { entities: number; edges: number } };
    expect(snap.counts.entities).toBe(2);
    expect(snap.counts.edges).toBe(1);

    const searchRes = await app.fetch(
      new Request('http://localhost/api/search', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          query: 'MySQL57',
          recipe: 'COMBINED_HYBRID_SEARCH_RRF',
          group_ids: ['console'],
        }),
      }),
      env,
    );
    expect(searchRes.status).toBe(200);
    const searchJson = (await searchRes.json()) as { facts: unknown[]; nodes: unknown[] };
    expect(searchJson.facts.length).toBeGreaterThanOrEqual(1);
    expect(searchJson.nodes.length).toBeGreaterThanOrEqual(1);
  });

  it('supports Console runtime DB/LLM config persistence, secret redaction, and graceful unconfigured status', async () => {
    const configStore = new InMemoryRuntimeConfigStore();
    const app = createApp({ configStore });
    const env: Env = { DEFAULT_GROUP_ID: 'main' };

    // 1. Before DB is configured, /api/status returns 200 gracefully (not 500)
    const statusBefore = await app.fetch(new Request('http://localhost/api/status'), env);
    expect(statusBefore.status).toBe(200);
    const stJson = (await statusBefore.json()) as {
      status: string;
      database: { configured: boolean; connected: boolean; source: string };
    };
    expect(stJson.status).toBe('error');
    expect(stJson.database.configured).toBe(false);
    expect(stJson.database.connected).toBe(false);
    expect(stJson.database.source).toBe('none');

    // Graph endpoint also degrades cleanly before DB setup
    const emptyGraph = await app.fetch(new Request('http://localhost/api/graph'), env);
    expect(emptyGraph.status).toBe(200);

    // 2. Parse/build URI round-trip with special characters in password
    const builtUri = buildMysqlUriFromParts({
      host: 'db.example.com',
      port: 3307,
      user: 'admin',
      password: 'p@ss#w/rd%1',
      database: 'graphiti_prod',
      ssl: true,
    });
    const parsedUri = parseMysqlUri(builtUri);
    expect(parsedUri.host).toBe('db.example.com');
    expect(parsedUri.port).toBe(3307);
    expect(parsedUri.password).toBe('p@ss#w/rd%1');
    expect(parsedUri.ssl).toBe(true);

    // 3. Save DB + LLM config via PUT /api/config and verify plaintext secrets are NEVER returned
    const putCfg = await app.fetch(
      new Request('http://localhost/api/config', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mysql_host: 'mysql.example.com',
          mysql_port: 3306,
          mysql_user: 'graphiti',
          mysql_password: 'super-secret-db-pass',
          mysql_database: 'graphiti_db',
          mysql_ssl: true,
          openai_base_url: 'https://api.deepseek.com/v1',
          openai_api_key: 'sk-live-secret-9876',
          llm_model: 'deepseek-chat',
        }),
      }),
      env,
    );
    expect(putCfg.status).toBe(200);
    const putText = await putCfg.text();
    expect(putText).not.toContain('super-secret-db-pass');
    expect(putText).not.toContain('sk-live-secret-9876');

    const getCfg = await app.fetch(new Request('http://localhost/api/config'), env);
    expect(getCfg.status).toBe(200);
    const cfgJson = (await getCfg.json()) as {
      database_source: string;
      database_configured: boolean;
      mysql_host: string;
      mysql_ssl: boolean;
      has_mysql_password: boolean;
      has_openai_api_key: boolean;
      openai_api_key_hint: string | null;
      llm_model: string;
    };
    expect(cfgJson.database_source).toBe('console');
    expect(cfgJson.database_configured).toBe(true);
    expect(cfgJson.mysql_host).toBe('mysql.example.com');
    expect(cfgJson.mysql_ssl).toBe(true);
    expect(cfgJson.has_mysql_password).toBe(true);
    expect(cfgJson.has_openai_api_key).toBe(true);
    expect(cfgJson.openai_api_key_hint).toBe('••••9876');
    expect(cfgJson.llm_model).toBe('deepseek-chat');

    // 4. Updating non-secret field preserves stored password & API key
    await app.fetch(
      new Request('http://localhost/api/config', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ llm_model: 'deepseek-reasoner' }),
      }),
      env,
    );
    const storedAfter = await configStore.get();
    expect(storedAfter.mysql_password).toBe('super-secret-db-pass');
    expect(storedAfter.openai_api_key).toBe('sk-live-secret-9876');
    expect(storedAfter.llm_model).toBe('deepseek-reasoner');

    // 5. Setting console API_AUTH_TOKEN immediately protects /api/* endpoints
    await app.fetch(
      new Request('http://localhost/api/config', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ api_auth_token: 'console-guard-token' }),
      }),
      env,
    );
    const blocked = await app.fetch(new Request('http://localhost/api/config'), env);
    expect(blocked.status).toBe(401);
    const allowed = await app.fetch(
      new Request('http://localhost/api/config', {
        headers: { Authorization: 'Bearer console-guard-token' },
      }),
      env,
    );
    expect(allowed.status).toBe(200);
  });

  it('tests both Chat LLM and Embedding endpoints via POST /api/config/test-llm with dim check & redaction', async () => {
    const configStore = new InMemoryRuntimeConfigStore();
    const app = createApp({ configStore });
    const env: Env = { DEFAULT_GROUP_ID: 'main' };

    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/chat/completions')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { model?: string };
        if (body.model === 'bad-model') {
          return new Response(
            JSON.stringify({ error: { message: 'Model not found for Bearer sk-secret-leak999' } }),
            { status: 404, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({ choices: [{ message: { content: 'OK' } }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/embeddings')) {
        return new Response(
          JSON.stringify({ data: [{ index: 0, embedding: [0.1, 0.2, 0.3, 0.4] }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return originalFetch(input, init);
    }) as typeof fetch;

    try {
      // 1. Both succeed, detects actual embedding dim mismatch (4 vs 1536)
      const okRes = await app.fetch(
        new Request('http://localhost/api/config/test-llm', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            openai_base_url: 'https://mock-llm.example.com/v1',
            openai_api_key: 'sk-test-key-1234',
            llm_model: 'gpt-4.1-mini',
            embedding_model: 'text-embedding-3-small',
            embedding_dim: 1536,
          }),
        }),
        env,
      );
      expect(okRes.status).toBe(200);
      const okJson = (await okRes.json()) as {
        ok: boolean;
        llm: { ok: boolean; reply?: string };
        embedding: { ok: boolean; actual_dim?: number; dim_mismatch?: boolean };
      };
      expect(okJson.ok).toBe(true);
      expect(okJson.llm.ok).toBe(true);
      expect(okJson.llm.reply).toBe('OK');
      expect(okJson.embedding.ok).toBe(true);
      expect(okJson.embedding.actual_dim).toBe(4);
      expect(okJson.embedding.dim_mismatch).toBe(true);

      // 2. Chat fails while embedding passes — error message redacts leaked key
      const failRes = await app.fetch(
        new Request('http://localhost/api/config/test-llm', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            openai_base_url: 'https://mock-llm.example.com/v1',
            openai_api_key: 'sk-secret-leak999',
            llm_model: 'bad-model',
            embedding_model: 'text-embedding-3-small',
            embedding_dim: 4,
          }),
        }),
        env,
      );
      expect(failRes.status).toBe(200);
      const failText = await failRes.text();
      expect(failText).not.toContain('sk-secret-leak999');
      const failJson = JSON.parse(failText) as {
        ok: boolean;
        llm: { ok: boolean };
        embedding: { ok: boolean; dim_mismatch?: boolean };
      };
      expect(failJson.ok).toBe(false);
      expect(failJson.llm.ok).toBe(false);
      expect(failJson.embedding.ok).toBe(true);
      expect(failJson.embedding.dim_mismatch).toBe(false);

      // 3. Cloudflare Workers AI embedding provider test using native env.AI binding
      let calledAiModel = '';
      const envWithAi: Env = {
        DEFAULT_GROUP_ID: 'main',
        AI: {
          run: async (model: string) => {
            calledAiModel = model;
            return { data: [Array.from({ length: 1024 }, () => 0.03125)] };
          },
        },
      };
      const aiRes = await app.fetch(
        new Request('http://localhost/api/config/test-llm', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            openai_base_url: 'https://mock-llm.example.com/v1',
            openai_api_key: 'sk-test-key-1234',
            llm_model: 'gpt-4.1-mini',
            embedder_provider: 'workers_ai',
            embedding_model: '@cf/baai/bge-m3',
            embedding_dim: 1024,
          }),
        }),
        envWithAi,
      );
      expect(aiRes.status).toBe(200);
      const aiJson = (await aiRes.json()) as {
        ok: boolean;
        llm: { ok: boolean };
        embedding: { ok: boolean; provider: string; actual_dim?: number; dim_mismatch?: boolean };
      };
      expect(calledAiModel).toBe('@cf/baai/bge-m3');
      expect(aiJson.ok).toBe(true);
      expect(aiJson.embedding.ok).toBe(true);
      expect(aiJson.embedding.provider).toBe('workers_ai');
      expect(aiJson.embedding.actual_dim).toBe(1024);
      expect(aiJson.embedding.dim_mismatch).toBe(false);

      // 4. Verify /api/status reports daily Workers AI free quota usage & remaining percentage
      const statusWithQuota = await app.fetch(new Request('http://localhost/api/status'), envWithAi);
      expect(statusWithQuota.status).toBe(200);
      const stQuotaJson = (await statusWithQuota.json()) as {
        workers_ai_quota: {
          daily_limit_neurons: number;
          calls: number;
          used_tokens: number;
          remaining_neurons: number;
          remaining_percent: number;
        };
      };
      expect(stQuotaJson.workers_ai_quota.daily_limit_neurons).toBe(10000);
      expect(stQuotaJson.workers_ai_quota.calls).toBe(1);
      expect(stQuotaJson.workers_ai_quota.used_tokens).toBeGreaterThanOrEqual(1);
      expect(stQuotaJson.workers_ai_quota.remaining_neurons).toBeLessThanOrEqual(10000);
      expect(stQuotaJson.workers_ai_quota.remaining_percent).toBeGreaterThan(99);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('runs the full Hermes-style Learning Loop via MCP tools and REST API (skill evolution, nudges, profile, session search)', async () => {
    const driver = new InMemoryMySQL57Driver();
    const app = createApp({ driver, llmClient: new MockLLM(), embedder: new MockEmbedder() });
    const env: Env = { DEFAULT_GROUP_ID: 'demo-app' };

    const invokeTool = async (name: string, args: Record<string, unknown> = {}) => {
      const res = await callMcpJsonRpc(app, env, {
        jsonrpc: '2.0',
        id: Math.floor(Math.random() * 100000),
        method: 'tools/call',
        params: { name, arguments: args },
      });
      expect(res.status).toBe(200);
      const content = (res.json.result as { content: Array<{ text: string }> }).content;
      return JSON.parse(content[0]!.text) as Record<string, unknown>;
    };

    // 1. Empty user profile returns a nudge
    const emptyProfile = await invokeTool('get_user_profile', { group_ids: 'demo-app' });
    expect((emptyProfile.traits as unknown[]).length).toBe(0);
    expect(String(emptyProfile.nudge)).toContain('upsert_user_profile');

    // 2. Upsert global `main` + project traits and verify cross-group merge + reinforcement count
    await invokeTool('upsert_user_profile', {
      group_id: 'main',
      traits: [
        {
          category: 'constraint',
          trait_key: 'no_local_wrangler_dev',
          trait_value: 'Target Cloudflare Workers cloud deploy only',
          confidence: 98,
        },
        {
          category: 'preference',
          trait_key: 'language',
          trait_value: 'Chinese discussion, English code',
          confidence: 95,
        },
      ],
    });
    await invokeTool('upsert_user_profile', {
      group_id: 'main',
      traits: [
        {
          category: 'preference',
          trait_key: 'language',
          trait_value: 'Chinese discussion, English code',
          confidence: 99,
        },
      ],
    });
    const profRes = await invokeTool('get_user_profile', { group_ids: 'demo-app' });
    const traits = profRes.traits as Array<{ trait_key: string; evidence_count: number }>;
    expect(traits.length).toBe(2);
    expect(traits.find((t) => t.trait_key === 'language')?.evidence_count).toBe(2);

    // 3. Create skill v1 -> record failures -> receive nudge -> evolve to v2 (resets failure count & preserves history)
    const createdSkill = await invokeTool('upsert_skill', {
      group_id: 'demo-app',
      slug: 'CF Workers MySQL57 Deploy',
      name: 'Cloudflare Workers MySQL 5.7 Deploy',
      description: 'Deploy Graphiti Workers safely with MySQL 5.7 schema',
      triggers: ['wrangler deploy', 'mysql 5.7'],
      tags: ['cloudflare', 'mysql57'],
      content: 'Step 1: npm run typecheck\nStep 2: wrangler deploy',
    });
    expect(createdSkill.created).toBe(true);
    expect((createdSkill.skill as { slug: string; version: number }).slug).toBe(
      'cf-workers-mysql57-deploy',
    );
    expect((createdSkill.skill as { version: number }).version).toBe(1);

    const fb1 = await invokeTool('record_skill_feedback', {
      identifier: 'cf-workers-mysql57-deploy',
      outcome: 'failure',
      note: 'Forgot npm test before deploy',
    });
    expect(String(fb1.nudge)).toContain('upsert_skill');
    expect((fb1.skill as { failure_count: number }).failure_count).toBe(1);

    const fb2 = await invokeTool('record_skill_feedback', {
      identifier: 'cf-workers-mysql57-deploy',
      outcome: 'needs_update',
      note: 'Also verify init-schema',
    });
    expect((fb2.skill as { failure_count: number }).failure_count).toBe(2);

    // Search skills surfaces attention nudge before evolution
    const searchBefore = await invokeTool('search_skills', {
      query: 'Cloudflare MySQL deploy',
      group_ids: 'demo-app',
    });
    expect((searchBefore.skills as unknown[]).length).toBe(1);
    expect((searchBefore.nudges as string[]).length).toBe(1);

    // Evolve skill to v2 with updated content -> history keeps v1, failure_count resets to 0
    const evolved = await invokeTool('upsert_skill', {
      group_id: 'demo-app',
      slug: 'cf-workers-mysql57-deploy',
      name: 'Cloudflare Workers MySQL 5.7 Deploy',
      description: 'Deploy Graphiti Workers safely with MySQL 5.7 schema',
      triggers: ['wrangler deploy', 'mysql 5.7'],
      tags: ['cloudflare', 'mysql57'],
      content: 'Step 1: npm run typecheck && npm test\nStep 2: wrangler deploy\nStep 3: POST /api/init-schema',
      changelog: 'Added test gate and init-schema verification',
    });
    expect(evolved.created).toBe(false);
    expect((evolved.skill as { version: number; failure_count: number }).version).toBe(2);
    expect((evolved.skill as { failure_count: number }).failure_count).toBe(0);

    const gotSkill = await invokeTool('get_skill', {
      identifier: 'cf-workers-mysql57-deploy',
      include_history: true,
    });
    expect(
      ((gotSkill.skill as { history: Array<{ version: number }> }).history)[0]?.version,
    ).toBe(1);

    // 4. Save session digest & search sessions (CJK + English)
    const savedSess = await invokeTool('save_session_digest', {
      group_id: 'demo-app',
      session_id: 'sess-2026-11-28',
      title: '内置学习闭环集成',
      summary: '新增云端技能库、用户画像与跨会话全文检索，适配 MySQL 5.7 与 Workers Free',
      transcript_excerpt: 'agent_skills user_profiles session_digests FULLTEXT BM25',
      key_decisions: ['Use bounded history_json in agent_skills', 'Auto-heal missing tables on ER_NO_SUCH_TABLE'],
      skills_used: ['cf-workers-mysql57-deploy'],
    });
    expect(savedSess.created).toBe(true);

    const sessSearch = await invokeTool('search_sessions', {
      query: '学习闭环 MySQL',
      group_ids: 'demo-app',
    });
    expect((sessSearch.sessions as Array<{ session_id: string }>)[0]?.session_id).toBe(
      'sess-2026-11-28',
    );

    // 5. Verify REST Console Learning API overview & mutations
    const overviewRes = await app.fetch(
      new Request('http://localhost/api/learning/overview?group_id=demo-app'),
      env,
    );
    expect(overviewRes.status).toBe(200);
    const overview = (await overviewRes.json()) as {
      stats: { active_skills: number; profile_traits: number; session_digests: number };
      skills: Array<{ uuid: string; version: number }>;
    };
    expect(overview.stats.active_skills).toBe(1);
    expect(overview.stats.profile_traits).toBe(2);
    expect(overview.stats.session_digests).toBe(1);
    expect(overview.skills[0]?.version).toBe(2);

    // 6. get_status reports learning_loop metrics without breaking upstream schema
    const statusRes = await invokeTool('get_status');
    expect(statusRes.status).toBe('ok');
    expect((statusRes.learning_loop as { active_skills: number }).active_skills).toBe(1);

    // 7. Engineering Compounding: record_pitfall (create + reinforce hit_count), record_design_blueprint (v1 -> v2), recall_guardrails & native MCP Prompts
    const pf1 = await invokeTool('record_pitfall', {
      group_id: 'demo-app',
      slug: 'mysql57-utf8mb4-index-limit',
      title: 'MySQL 5.7 utf8mb4 767-byte InnoDB index limit',
      severity: 'critical',
      symptom: 'Specified key was too long; max key length is 767 bytes',
      root_cause: 'Indexed VARCHAR(255) under utf8mb4 exceeds 767 bytes on default MySQL 5.7',
      anti_pattern: 'Declaring VARCHAR(255) on indexed columns',
      correct_pattern: 'Cap indexed VARCHAR columns at <= 191 chars',
      verify_command: 'npm test',
      tags: ['mysql57', 'schema'],
    });
    expect(pf1.created).toBe(true);
    expect((pf1.pitfall as { hit_count: number }).hit_count).toBe(1);

    const pf2 = await invokeTool('record_pitfall', {
      group_id: 'demo-app',
      slug: 'mysql57-utf8mb4-index-limit',
      title: 'MySQL 5.7 utf8mb4 767-byte InnoDB index limit',
      severity: 'critical',
      symptom: 'Repeated index length failure on new table',
      root_cause: 'Indexed VARCHAR(255) under utf8mb4 exceeds 767 bytes',
      anti_pattern: 'Declaring VARCHAR(255) on indexed columns',
      correct_pattern: 'Cap indexed VARCHAR columns at <= 191 chars',
      tags: ['mysql57', 'schema'],
    });
    expect(pf2.created).toBe(false);
    expect((pf2.pitfall as { hit_count: number }).hit_count).toBe(2);

    const bp1 = await invokeTool('record_design_blueprint', {
      group_id: 'demo-app',
      slug: 'adr-mysql57-vector-blob',
      title: 'Store L2-normalized vectors in MEDIUMBLOB on MySQL 5.7',
      context: 'MySQL 5.7 lacks native VECTOR columns and external vector DBs add ops cost',
      options_considered: 'A) External Qdrant/Pinecone; B) JSON arrays; C) Binary Float32 MEDIUMBLOB',
      decision: 'Use Float32Array L2-normalized MEDIUMBLOB with bounded scan + SQL filter pushdown',
      guardrails: 'Never use MySQL 8 CTEs, window functions, or VECTOR columns',
      tags: ['mysql57', 'architecture'],
    });
    expect(bp1.created).toBe(true);
    expect((bp1.blueprint as { version: number }).version).toBe(1);

    const bp2 = await invokeTool('record_design_blueprint', {
      group_id: 'demo-app',
      slug: 'adr-mysql57-vector-blob',
      title: 'Store L2-normalized vectors in MEDIUMBLOB on MySQL 5.7',
      context: 'MySQL 5.7 lacks native VECTOR columns',
      decision: 'Use Float32Array L2-normalized MEDIUMBLOB with Workers AI bge-m3 1024-dim support',
      guardrails: 'Never use MySQL 8 CTEs, window functions, or VECTOR columns',
      tags: ['mysql57', 'architecture'],
    });
    expect(bp2.created).toBe(false);
    expect((bp2.blueprint as { version: number }).version).toBe(2);

    // Pre-flight recall_guardrails returns warnings, pitfalls, blueprints, skills, and profile constraints in one call
    const guardrails = await invokeTool('recall_guardrails', {
      task: 'Add new MySQL 5.7 schema table and vector search',
      group_ids: 'demo-app',
    });
    expect((guardrails.pitfalls as Array<{ slug: string }>)[0]?.slug).toBe(
      'mysql57-utf8mb4-index-limit',
    );
    expect((guardrails.blueprints as Array<{ slug: string }>)[0]?.slug).toBe(
      'adr-mysql57-vector-blob',
    );
    expect((guardrails.warnings as string[]).length).toBeGreaterThanOrEqual(2);
    expect((guardrails.profile_traits as unknown[]).length).toBe(2);

    // Native MCP prompts/list & prompts/get
    const promptsList = await callMcpJsonRpc(app, env, {
      jsonrpc: '2.0',
      id: 901,
      method: 'prompts/list',
      params: {},
    });
    expect(promptsList.status).toBe(200);
    const promptNames = (
      (promptsList.json.result as { prompts: Array<{ name: string }> }).prompts
    ).map((p) => p.name);
    expect(promptNames).toContain('compound_pitfall_review');
    expect(promptNames).toContain('architecture_blueprint_design');

    const promptGet = await callMcpJsonRpc(app, env, {
      jsonrpc: '2.0',
      id: 902,
      method: 'prompts/get',
      params: {
        name: 'architecture_blueprint_design',
        arguments: { feature: 'New schema extension', group_id: 'demo-app' },
      },
    });
    expect(promptGet.status).toBe(200);
    const promptText = (
      promptGet.json.result as { messages: Array<{ content: { text: string } }> }
    ).messages[0]?.content.text;
    expect(promptText).toContain('recall_guardrails');
    expect(promptText).toContain('record_design_blueprint');

    // REST guardrails & overview include pitfalls + blueprints stats
    const overviewAfter = await app.fetch(
      new Request('http://localhost/api/learning/overview?group_id=demo-app'),
      env,
    );
    expect(overviewAfter.status).toBe(200);
    const ovJson = (await overviewAfter.json()) as {
      stats: { active_pitfalls: number; critical_pitfalls: number; active_blueprints: number };
      pitfalls: Array<{ slug: string }>;
      blueprints: Array<{ slug: string }>;
    };
    expect(ovJson.stats.active_pitfalls).toBe(1);
    expect(ovJson.stats.critical_pitfalls).toBe(1);
    expect(ovJson.stats.active_blueprints).toBe(1);
    expect(ovJson.pitfalls[0]?.slug).toBe('mysql57-utf8mb4-index-limit');
    expect(ovJson.blueprints[0]?.slug).toBe('adr-mysql57-vector-blob');

    const restRecall = await app.fetch(
      new Request('http://localhost/api/learning/guardrails/recall', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ task: 'MySQL 5.7 schema', group_id: 'demo-app' }),
      }),
      env,
    );
    expect(restRecall.status).toBe(200);
    const restRecallJson = (await restRecall.json()) as { warnings: string[] };
    expect(restRecallJson.warnings.length).toBeGreaterThanOrEqual(2);
  });

  it('enforces Console access passcode with 1-30 day local-only session while keeping /mcp unaffected', async () => {
    const driver = new InMemoryMySQL57Driver();
    const configStore = new InMemoryRuntimeConfigStore();
    const app = createApp({
      driver,
      configStore,
      llmClient: new MockLLM(),
      embedder: new MockEmbedder(),
    });
    const env: Env = { DEFAULT_GROUP_ID: 'main' };

    // 1. Initially passcode is disabled
    const initStatus = await app.fetch(new Request('http://localhost/api/passcode/status'), env);
    expect(initStatus.status).toBe(200);
    const initJson = (await initStatus.json()) as {
      enabled: boolean;
      authenticated: boolean;
      remember_days: number;
    };
    expect(initJson.enabled).toBe(false);
    expect(initJson.authenticated).toBe(true);
    expect(initJson.remember_days).toBe(7);

    // 2. Reject remember_days outside 1-30
    const badDays = await app.fetch(
      new Request('http://localhost/api/passcode', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ passcode: 'starlight-2026', remember_days: 31 }),
      }),
      env,
    );
    expect(badDays.status).toBe(400);

    // 3. Enable passcode with 15-day local exemption; plaintext/hash/secret must never be echoed
    const enableRes = await app.fetch(
      new Request('http://localhost/api/passcode', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ passcode: 'starlight-2026', remember_days: 15 }),
      }),
      env,
    );
    expect(enableRes.status).toBe(200);
    const enableText = await enableRes.text();
    expect(enableText).not.toContain('starlight-2026');
    expect(enableText).not.toContain('console_passcode_hash');
    expect(enableText).not.toContain('console_passcode_secret');
    const enableJson = JSON.parse(enableText) as {
      enabled: boolean;
      remember_days: number;
      session_token: string;
      expires_at: string;
      config: { has_console_passcode: boolean; console_passcode_remember_days: number };
    };
    expect(enableJson.enabled).toBe(true);
    expect(enableJson.remember_days).toBe(15);
    expect(enableJson.session_token).toMatch(/^v1\./);
    expect(enableJson.config.has_console_passcode).toBe(true);
    expect(enableJson.config.console_passcode_remember_days).toBe(15);

    // 4. Simulating cleared browser cache or another computer (no local session header)
    const statusWithoutLocal = await app.fetch(
      new Request('http://localhost/api/passcode/status'),
      env,
    );
    expect(statusWithoutLocal.status).toBe(200);
    const statusNoLocalJson = (await statusWithoutLocal.json()) as {
      enabled: boolean;
      authenticated: boolean;
    };
    expect(statusNoLocalJson.enabled).toBe(true);
    expect(statusNoLocalJson.authenticated).toBe(false);

    const blockedApi = await app.fetch(new Request('http://localhost/api/graph'), env);
    expect(blockedApi.status).toBe(401);
    const blockedBody = (await blockedApi.json()) as { code: string };
    expect(blockedBody.code).toBe('PASSCODE_REQUIRED');

    // 5. `/mcp` endpoint MUST remain unaffected by Web Console passcode
    const mcpOk = await callMcpJsonRpc(app, env, {
      jsonrpc: '2.0',
      id: 777,
      method: 'tools/list',
      params: {},
    });
    expect(mcpOk.status).toBe(200);

    // 6. Wrong passcode is rejected; correct passcode issues a valid local session token
    const wrongVerify = await app.fetch(
      new Request('http://localhost/api/passcode/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ passcode: 'wrong-pass' }),
      }),
      env,
    );
    expect(wrongVerify.status).toBe(401);

    const okVerify = await app.fetch(
      new Request('http://localhost/api/passcode/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ passcode: 'starlight-2026' }),
      }),
      env,
    );
    expect(okVerify.status).toBe(200);
    const verifiedJson = (await okVerify.json()) as {
      ok: boolean;
      session_token: string;
      remember_days: number;
    };
    expect(verifiedJson.ok).toBe(true);
    expect(verifiedJson.remember_days).toBe(15);

    const allowedWithLocal = await app.fetch(
      new Request('http://localhost/api/config', {
        headers: { [PASSCODE_SESSION_HEADER]: verifiedJson.session_token },
      }),
      env,
    );
    expect(allowedWithLocal.status).toBe(200);

    // 7. Token expiration boundary: valid before 15d, rejected after 15d
    const stored = await configStore.get();
    const baseMs = Date.UTC(2026, 10, 1, 0, 0, 0);
    const issued = await issuePasscodeSessionToken(stored.console_passcode_secret!, 15, baseMs);
    const beforeExp = await verifyPasscodeSessionToken(
      issued.token,
      stored.console_passcode_secret,
      baseMs + 14 * 86_400_000,
    );
    expect(beforeExp.valid).toBe(true);
    const afterExp = await verifyPasscodeSessionToken(
      issued.token,
      stored.console_passcode_secret,
      baseMs + 15 * 86_400_000 + 1_000,
    );
    expect(afterExp.valid).toBe(false);

    // 8. Rotating passcode invalidates old local session tokens on other devices
    const rotateRes = await app.fetch(
      new Request('http://localhost/api/passcode', {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          [PASSCODE_SESSION_HEADER]: verifiedJson.session_token,
        },
        body: JSON.stringify({ passcode: 'astra-new-99', remember_days: 30 }),
      }),
      env,
    );
    expect(rotateRes.status).toBe(200);
    const rotateJson = (await rotateRes.json()) as { session_token: string; remember_days: number };
    expect(rotateJson.remember_days).toBe(30);

    const oldDeviceRejected = await app.fetch(
      new Request('http://localhost/api/status', {
        headers: { [PASSCODE_SESSION_HEADER]: verifiedJson.session_token },
      }),
      env,
    );
    expect(oldDeviceRejected.status).toBe(401);

    const newDeviceAllowed = await app.fetch(
      new Request('http://localhost/api/status', {
        headers: { [PASSCODE_SESSION_HEADER]: rotateJson.session_token },
      }),
      env,
    );
    expect(newDeviceAllowed.status).toBe(200);

    // 9. Disabling passcode restores open Console access
    const disableRes = await app.fetch(
      new Request('http://localhost/api/passcode', {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          [PASSCODE_SESSION_HEADER]: rotateJson.session_token,
        },
        body: JSON.stringify({ clear_passcode: true }),
      }),
      env,
    );
    expect(disableRes.status).toBe(200);

    const openAgain = await app.fetch(new Request('http://localhost/api/status'), env);
    expect(openAgain.status).toBe(200);
  });

  it('hard-blocks / with 401 gate HTML on fresh computers even when API_AUTH_TOKEN is active, and persists settings in D1', async () => {
    // Minimal in-memory D1 double verifying real SQL table creation & persistence
    const d1Rows = new Map<string, { config_key: string; value_json: string; updated_at: string }>();
    const fakeD1: D1DatabaseLike = {
      async exec() {
        return { count: 1 };
      },
      prepare(query: string): D1PreparedStatementLike {
        let bound: unknown[] = [];
        const stmt: D1PreparedStatementLike = {
          bind(...values: unknown[]) {
            bound = values;
            return stmt;
          },
          async first<T = Record<string, unknown>>() {
            if (/SELECT\s+value_json/i.test(query)) {
              const row = d1Rows.get(String(bound[0] ?? ''));
              return (row ? { value_json: row.value_json } : null) as T | null;
            }
            return null;
          },
          async run() {
            if (/INSERT\s+INTO\s+runtime_config/i.test(query)) {
              d1Rows.set(String(bound[0]), {
                config_key: String(bound[0]),
                value_json: String(bound[1]),
                updated_at: String(bound[2]),
              });
            }
            return { success: true };
          },
        };
        return stmt;
      },
    };

    const fakeAssets = {
      async fetch(req: Request) {
        const pathname = new URL(req.url).pathname;
        if (pathname === '/assets/astra-mascot.jpg') {
          return new Response('img-bytes', { status: 200, headers: { 'Content-Type': 'image/jpeg' } });
        }
        return new Response('<html><body>CONSOLE_APP_SHELL</body></html>', {
          status: 200,
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        });
      },
    } as unknown as Fetcher;

    const driver = new InMemoryMySQL57Driver();
    const app = createApp({ driver, llmClient: new MockLLM(), embedder: new MockEmbedder() });
    const env: Env = {
      DEFAULT_GROUP_ID: 'main',
      API_AUTH_TOKEN: 'mcp-prod-secret-token',
      CONFIG_DB: fakeD1,
      ASSETS: fakeAssets,
    };

    // 1. Original computer (authenticated with API_AUTH_TOKEN) saves web settings + 10-day passcode into D1
    const saveSettings = await app.fetch(
      new Request('https://astra.example.com/api/config', {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer mcp-prod-secret-token',
        },
        body: JSON.stringify({
          mysql_host: 'd1-persisted-mysql.internal',
          mysql_database: 'graphiti_d1',
          llm_model: 'deepseek-chat',
        }),
      }),
      env,
    );
    expect(saveSettings.status).toBe(200);
    const savedCfg = (await saveSettings.json()) as { config: { config_store_backend: string } };
    expect(savedCfg.config.config_store_backend).toBe('d1');

    const enablePasscode = await app.fetch(
      new Request('https://astra.example.com/api/passcode', {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer mcp-prod-secret-token',
        },
        body: JSON.stringify({ passcode: 'princess-lock-88', remember_days: 10 }),
      }),
      env,
    );
    expect(enablePasscode.status).toBe(200);
    expect(enablePasscode.headers.get('set-cookie')).toContain('graphiti_console_passcode=');
    expect(enablePasscode.headers.get('set-cookie')).toContain('HttpOnly');
    expect(enablePasscode.headers.get('set-cookie')).toContain('Max-Age=864000');

    // 2. Fresh computer / cleared cache (NO cookie, NO API_AUTH_TOKEN):
    //    - GET / is hard-blocked at the Worker edge with HTTP 401 & standalone gate HTML (never leaks console shell)
    const blockedHome = await app.fetch(new Request('https://astra.example.com/'), env);
    expect(blockedHome.status).toBe(401);
    const blockedHtml = await blockedHome.text();
    expect(blockedHtml).toContain('GRAPHITI ASTRA 控制台已锁定');
    expect(blockedHtml).not.toContain('CONSOLE_APP_SHELL');

    //    - Direct app JS bundle fetch is also blocked with 401, while gate mascot image is allowed
    const blockedBundle = await app.fetch(
      new Request('https://astra.example.com/assets/index-abc123.js'),
      env,
    );
    expect(blockedBundle.status).toBe(401);

    const allowedMascot = await app.fetch(
      new Request('https://astra.example.com/assets/astra-mascot.jpg'),
      env,
    );
    expect(allowedMascot.status).toBe(200);

    //    - GET /api/passcode/status is reachable without API_AUTH_TOKEN and accurately reports locked
    const freshStatus = await app.fetch(
      new Request('https://astra.example.com/api/passcode/status'),
      env,
    );
    expect(freshStatus.status).toBe(200);
    const freshStatusJson = (await freshStatus.json()) as {
      enabled: boolean;
      authenticated: boolean;
      remember_days: number;
      config_store_backend: string;
    };
    expect(freshStatusJson.enabled).toBe(true);
    expect(freshStatusJson.authenticated).toBe(false);
    expect(freshStatusJson.remember_days).toBe(10);
    expect(freshStatusJson.config_store_backend).toBe('d1');

    //    - /api/config & /api/graph are hard-blocked
    const blockedConfig = await app.fetch(new Request('https://astra.example.com/api/config'), env);
    expect(blockedConfig.status).toBe(401);

    //    - /mcp still strictly requires API_AUTH_TOKEN and works unaffected by console passcode
    const mcpNoToken = await callMcpJsonRpc(app, env, {
      jsonrpc: '2.0',
      id: 101,
      method: 'tools/list',
      params: {},
    });
    expect(mcpNoToken.status).toBe(401);
    const mcpWithToken = await callMcpJsonRpc(
      app,
      env,
      { jsonrpc: '2.0', id: 102, method: 'tools/list', params: {} },
      'mcp-prod-secret-token',
    );
    expect(mcpWithToken.status).toBe(200);

    // 3. Fresh computer enters the passcode -> receives local HttpOnly Cookie -> full console & D1 settings work WITHOUT re-entering API_AUTH_TOKEN
    const verifyRes = await app.fetch(
      new Request('https://astra.example.com/api/passcode/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ passcode: 'princess-lock-88' }),
      }),
      env,
    );
    expect(verifyRes.status).toBe(200);
    const setCookie = verifyRes.headers.get('set-cookie') ?? '';
    expect(setCookie).toContain('graphiti_console_passcode=');
    const cookiePair = setCookie.split(';')[0]!;

    const unlockedHome = await app.fetch(
      new Request('https://astra.example.com/', { headers: { Cookie: cookiePair } }),
      env,
    );
    expect(unlockedHome.status).toBe(200);
    expect(unlockedHome.headers.get('cache-control')).toContain('no-store');
    expect(await unlockedHome.text()).toContain('CONSOLE_APP_SHELL');

    const unlockedConfig = await app.fetch(
      new Request('https://astra.example.com/api/config', { headers: { Cookie: cookiePair } }),
      env,
    );
    expect(unlockedConfig.status).toBe(200);
    const unlockedCfgJson = (await unlockedConfig.json()) as {
      mysql_host: string;
      mysql_database: string;
      llm_model: string;
      config_store_backend: string;
    };
    expect(unlockedCfgJson.mysql_host).toBe('d1-persisted-mysql.internal');
    expect(unlockedCfgJson.mysql_database).toBe('graphiti_d1');
    expect(unlockedCfgJson.llm_model).toBe('deepseek-chat');
    expect(unlockedCfgJson.config_store_backend).toBe('d1');

    // 4. Logout clears the local cookie; next visit is hard-blocked again
    const logoutRes = await app.fetch(
      new Request('https://astra.example.com/api/passcode/logout', { method: 'POST' }),
      env,
    );
    expect(logoutRes.status).toBe(200);
    expect(logoutRes.headers.get('set-cookie')).toContain('Max-Age=0');
  });

  it('includes learning-only groups (skills, pitfalls, blueprints) in /api/groups and /api/status', async () => {
    const driver = new InMemoryMySQL57Driver();
    const app = createApp({ driver, llmClient: new MockLLM(), embedder: new MockEmbedder() });
    const env: Env = { DEFAULT_GROUP_ID: 'main' };

    const upsertRes = await app.fetch(
      new Request('http://localhost/api/learning/skills', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          group_id: 'custom-learning-group',
          slug: 'android-reverse-engineering',
          name: 'Android Reverse Engineering',
          description: 'Decompile APKs and extract APIs with JADX',
          content: '# Android RE\nUse jadx after framework fingerprinting.',
          tags: ['逆向工程'],
        }),
      }),
      env,
    );
    expect(upsertRes.status).toBe(200);

    const groupsRes = await app.fetch(new Request('http://localhost/api/groups'), env);
    expect(groupsRes.status).toBe(200);
    const groupsJson = (await groupsRes.json()) as { groups: string[] };
    expect(groupsJson.groups).toContain('custom-learning-group');

    const statusRes = await app.fetch(new Request('http://localhost/api/status'), env);
    expect(statusRes.status).toBe(200);
    const statusJson = (await statusRes.json()) as { groups: string[] };
    expect(statusJson.groups).toContain('custom-learning-group');
  });
});
