import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { InMemoryMySQL57Driver } from '../src/driver/memory.js';
import type { EmbedderClient, GenerateJsonOptions, LLMClient } from '../src/llm/types.js';
import {
  buildMysqlUriFromParts,
  checkPasscodeRateLimit,
  clearPasscodeRateLimit,
  DurableObjectSqlConfigStore,
  InMemoryRuntimeConfigStore,
  parseMysqlUri,
  readRuntimeConfig,
  recordPasscodeFailure,
  saveRuntimeConfig,
} from '../src/runtime/config-store.js';
import type { CfSqlStorageLike } from '../src/runtime/group-queue.js';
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
    const expected26 = [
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
      'get_ingestion_job',
      'delete_learning_record',
    ];
    for (const toolName of expected26) {
      expect(tools).toContain(toolName);
    }
    expect(tools).toHaveLength(26);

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

  it('supports get_ingestion_job, delete_learning_record, recall_guardrails tags, and add_memory bounds via MCP', async () => {
    const driver = new InMemoryMySQL57Driver();
    const app = createApp({ driver, llmClient: new MockLLM(), embedder: new MockEmbedder() });
    const env: Env = { DEFAULT_GROUP_ID: 'proj-ops' };

    const callTool = async (name: string, args: Record<string, unknown>) => {
      const res = await callMcpJsonRpc(app, env, {
        jsonrpc: '2.0',
        id: Math.floor(Math.random() * 100000),
        method: 'tools/call',
        params: { name, arguments: args },
      });
      const result = res.json.result as
        | { isError?: boolean; content: Array<{ text: string }> }
        | undefined;
      return { httpStatus: res.status, result, error: res.json.error };
    };

    const addRes = await callTool('add_memory', {
      name: 'Deploy Spec',
      episode_body: 'Zeus manages Olympus cluster.',
      group_id: 'proj-ops',
    });
    const addData = JSON.parse(addRes.result!.content[0]!.text) as { job_id: string };
    expect(addData.job_id).toBeTruthy();

    const jobRes = await callTool('get_ingestion_job', { job_id: addData.job_id });
    const jobData = JSON.parse(jobRes.result!.content[0]!.text) as {
      job_id: string;
      status: string;
      job_type: string;
    };
    expect(jobData.job_id).toBe(addData.job_id);
    expect(jobData.status).toBe('completed');
    expect(jobData.job_type).toBe('episode');

    // Enforce name <= 191 Zod bound on add_memory
    const oversized = await callTool('add_memory', {
      name: 'x'.repeat(192),
      episode_body: 'too long title',
    });
    expect(oversized.result?.isError || Boolean(oversized.error)).toBe(true);

    // Tag-filtered recall_guardrails & delete_learning_record
    await callTool('record_pitfall', {
      group_id: 'proj-ops',
      slug: 'tag-pitfall-db',
      title: 'DB Lock Pitfall',
      symptom: 'Timeout under concurrency',
      root_cause: 'Missing connection lock',
      anti_pattern: 'Duplicate createConnection',
      correct_pattern: 'Single in-flight promise',
      tags: ['故障排查'],
    });
    await callTool('record_pitfall', {
      group_id: 'proj-ops',
      slug: 'tag-pitfall-ui',
      title: 'UI Glitch',
      symptom: 'Overflow on narrow screens',
      root_cause: 'Missing wrap',
      anti_pattern: 'nowrap toolbar',
      correct_pattern: 'flex-wrap',
      tags: ['前端设计'],
    });

    const filteredRecall = await callTool('recall_guardrails', {
      task: '',
      group_ids: ['proj-ops'],
      tags: ['故障排查'],
      include_global: false,
    });
    const recallJson = JSON.parse(filteredRecall.result!.content[0]!.text) as {
      pitfalls: Array<{ slug: string }>;
    };
    expect(recallJson.pitfalls.map((p) => p.slug)).toEqual(['tag-pitfall-db']);

    const delRes = await callTool('delete_learning_record', {
      kind: 'pitfall',
      group_id: 'proj-ops',
      slug_or_session_id: 'tag-pitfall-ui',
    });
    const delJson = JSON.parse(delRes.result!.content[0]!.text) as { deleted: boolean };
    expect(delJson.deleted).toBe(true);

    const remaining = await driver.listPitfalls(['proj-ops'], 'all', 20);
    expect(remaining.map((p) => p.slug)).toEqual(['tag-pitfall-db']);
  });

  it('rate-limits /api/passcode/verify after 5 failures, clears config fields cleanly, and exposes node delete + reindex + jobs reset + 16-table init', async () => {
    const driver = new InMemoryMySQL57Driver();
    const configStore = new InMemoryRuntimeConfigStore();
    const app = createApp({
      driver,
      llmClient: new MockLLM(),
      embedder: new MockEmbedder(),
      configStore,
    });
    const env: Env = { DEFAULT_GROUP_ID: 'main', EMBEDDING_DIM: '4' };

    // Configure console passcode and save an API auth token
    await app.fetch(
      new Request('http://localhost/api/passcode', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ passcode: 'valid-code-99', remember_days: 7 }),
      }),
      env,
    );

    // 4 wrong attempts -> 401; 5th wrong attempt triggers 429 lockout; 6th blocked immediately
    for (let i = 0; i < 4; i++) {
      const bad = await app.fetch(
        new Request('http://localhost/api/passcode/verify', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': '203.0.113.10' },
          body: JSON.stringify({ passcode: 'wrong' }),
        }),
        env,
      );
      expect(bad.status).toBe(401);
    }
    const fifth = await app.fetch(
      new Request('http://localhost/api/passcode/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': '203.0.113.10' },
        body: JSON.stringify({ passcode: 'wrong' }),
      }),
      env,
    );
    expect(fifth.status).toBe(429);
    expect(Number(fifth.headers.get('Retry-After'))).toBeGreaterThan(0);

    // Different client IP succeeds and resets counter
    const good = await app.fetch(
      new Request('http://localhost/api/passcode/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': '203.0.113.99' },
        body: JSON.stringify({ passcode: 'valid-code-99' }),
      }),
      env,
    );
    expect(good.status).toBe(200);
    const { session_token: sessionToken } = (await good.json()) as { session_token: string };
    const authHeaders = {
      'Content-Type': 'application/json',
      [PASSCODE_SESSION_HEADER]: sessionToken,
    };

    // Init-schema reports all 16 tables
    const initRes = await app.fetch(
      new Request('http://localhost/api/init-schema', { method: 'POST', headers: authHeaders }),
      env,
    );
    const initJson = (await initRes.json()) as { message: string };
    expect(initJson.message).toContain('16 张');

    // Clear API token & MySQL config via explicit clear flags
    await app.fetch(
      new Request('http://localhost/api/config', {
        method: 'PUT',
        headers: authHeaders,
        body: JSON.stringify({ api_auth_token: 'temp-tok-123', openai_api_key: 'sk-test-123' }),
      }),
      env,
    );
    const clearedRes = await app.fetch(
      new Request('http://localhost/api/config', {
        method: 'PUT',
        headers: authHeaders,
        body: JSON.stringify({ clear_api_auth_token: true, clear_openai_api_key: true }),
      }),
      env,
    );
    const clearedCfg = (await clearedRes.json()) as {
      config: { has_api_auth_token: boolean; has_openai_api_key: boolean };
    };
    expect(clearedCfg.config.has_api_auth_token).toBe(false);
    expect(clearedCfg.config.has_openai_api_key).toBe(false);

    // Insert 8-dim node -> /api/vectors/reindex upgrades it to MockEmbedder's 4-dim -> DELETE /api/nodes/:uuid deletes it
    const mismatchUuid = crypto.randomUUID();
    await driver.saveEntityNode({
      uuid: mismatchUuid,
      group_id: 'main',
      name: 'LegacyVectorEntity',
      labels: ['Entity'],
      summary: 'Stored with old 8-dim vector',
      attributes: {},
      name_embedding: [1, 0, 0, 0, 0, 0, 0, 0],
      created_at: new Date(),
    });
    const reindexRes = await app.fetch(
      new Request('http://localhost/api/vectors/reindex', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ group_ids: ['main'], batch_size: 10 }),
      }),
      env,
    );
    expect(reindexRes.status).toBe(200);
    const reindexJson = (await reindexRes.json()) as { updated_count: number; remaining_mismatched: number };
    expect(reindexJson.updated_count).toBe(1);
    expect(reindexJson.remaining_mismatched).toBe(0);

    const delNodeRes = await app.fetch(
      new Request(`http://localhost/api/nodes/${mismatchUuid}?group_id=main`, {
        method: 'DELETE',
        headers: authHeaders,
      }),
      env,
    );
    expect(delNodeRes.status).toBe(200);
    expect(await driver.getEntityNodeByUuid(mismatchUuid)).toBeNull();

    // Stuck job recovery via POST /api/jobs/reset
    await driver.createIngestionJob({
      job_id: 'stuck-job-1',
      group_id: 'main',
      job_type: 'episode',
      status: 'running',
      workflow_instance_id: 'wf-stuck',
      payload: {},
      result: null,
      error_message: null,
      created_at: new Date(),
      started_at: new Date(),
      completed_at: null,
    });
    const resetRes = await app.fetch(
      new Request('http://localhost/api/jobs/reset', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ group_id: 'main' }),
      }),
      env,
    );
    expect(resetRes.status).toBe(200);
    const resetJson = (await resetRes.json()) as { aborted_jobs: number };
    expect(resetJson.aborted_jobs).toBe(1);
    expect((await driver.getIngestionJob('stuck-job-1'))?.status).toBe('failed');
  });

  it('syncs full config snapshots to GROUP_QUEUE_DO with retry and enforces DurableObjectSqlConfigStore CAS & dual passcode limits', async () => {
    // 1. Real SQLite storage double verifying DurableObjectSqlConfigStore monotonic updated_at CAS & passcode rate limits
    const runtimeConfigRows = new Map<string, { value_json: string; updated_at: string }>();
    const rateLimitRows = new Map<
      string,
      { failures: number; window_started_at: number; locked_until: number }
    >();
    const fakeSql: CfSqlStorageLike = {
      exec(query: string, ...bindings: unknown[]) {
        const sql = query.trim();
        if (/^CREATE TABLE/i.test(sql)) {
          return { toArray: () => [] };
        }
        if (sql.includes('SELECT value_json FROM runtime_config')) {
          const row = runtimeConfigRows.get(String(bindings[0]));
          return { toArray: () => (row ? [{ value_json: row.value_json }] : []) };
        }
        if (sql.includes('INSERT INTO runtime_config')) {
          runtimeConfigRows.set(String(bindings[0]), {
            value_json: String(bindings[1]),
            updated_at: String(bindings[2]),
          });
          return { toArray: () => [] };
        }
        if (sql.includes('SELECT failures, window_started_at, locked_until FROM passcode_rate_limits')) {
          const row = rateLimitRows.get(String(bindings[0]));
          return { toArray: () => (row ? [row] : []) };
        }
        if (sql.includes('DELETE FROM passcode_rate_limits')) {
          rateLimitRows.delete(String(bindings[0]));
          return { toArray: () => [] };
        }
        if (sql.includes('INSERT INTO passcode_rate_limits')) {
          rateLimitRows.set(String(bindings[0]), {
            failures: Number(bindings[1]),
            window_started_at: Number(bindings[2]),
            locked_until: Number(bindings[3]),
          });
          return { toArray: () => [] };
        }
        return { toArray: () => [] };
      },
    };

    const doStore = new DurableObjectSqlConfigStore(fakeSql);
    const pastIso = new Date(Date.now() - 86_400_000).toISOString();
    const newer = doStore.replaceSnapshotSync({
      mysql_host: 'fresh.db.local',
      mysql_port: 3307,
      updated_at: pastIso,
    });
    expect(newer.mysql_host).toBe('fresh.db.local');
    // Stale timestamp snapshot must be rejected so older D1 mirror retries cannot overwrite newer writes
    const staleIgnored = doStore.replaceSnapshotSync({
      mysql_host: 'stale.db.local',
      updated_at: '2025-01-01T00:00:00.000Z',
    });
    expect(staleIgnored.mysql_host).toBe('fresh.db.local');

    // Dual passcode limits: 5 attempts per client key, custom 25 attempts globally
    const baseMs = 1_700_000_000_000;
    for (let i = 0; i < 4; i++) {
      expect(doStore.handlePasscodeRateLimitSync('fail', 'ip-1', 5, baseMs).allowed).toBe(true);
    }
    const lock5 = doStore.handlePasscodeRateLimitSync('fail', 'ip-1', 5, baseMs);
    expect(lock5.allowed).toBe(false);
    expect(lock5.remainingAttempts).toBe(0);

    for (let i = 0; i < 24; i++) {
      expect(
        doStore.handlePasscodeRateLimitSync('fail', '__global_passcode__', 25, baseMs).allowed,
      ).toBe(true);
    }
    expect(
      doStore.handlePasscodeRateLimitSync('fail', '__global_passcode__', 25, baseMs).allowed,
    ).toBe(false);

    // 2. D1 + DO full-snapshot sync with retry on transient DO error, preserving snapshot if D1 goes unavailable
    const d1Rows = new Map<string, string>();
    let d1Unavailable = false;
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
            if (d1Unavailable) throw new Error('D1 temporarily unavailable');
            if (/SELECT\s+value_json/i.test(query)) {
              const raw = d1Rows.get(String(bound[0] ?? ''));
              return (raw ? { value_json: raw } : null) as T | null;
            }
            return null;
          },
          async run() {
            if (/INSERT\s+INTO\s+runtime_config/i.test(query)) {
              d1Rows.set(String(bound[0]), String(bound[1]));
            }
            return { success: true };
          },
        };
        return stmt;
      },
    };

    let snapshotAttempts = 0;
    const mockDoNamespace = {
      idFromName: (name: string) => ({ name }) as unknown as DurableObjectId,
      get: () =>
        ({
          fetch: async (urlOrReq: string | Request, init?: RequestInit) => {
            const reqUrl = typeof urlOrReq === 'string' ? urlOrReq : urlOrReq.url;
            const pathname = new URL(reqUrl).pathname;
            const method = init?.method ?? (typeof urlOrReq === 'string' ? 'GET' : urlOrReq.method);
            if (method === 'PUT' && pathname === '/runtime-config-snapshot') {
              snapshotAttempts++;
              if (snapshotAttempts === 1) {
                return new Response('transient mirror failure', { status: 500 });
              }
              const body = JSON.parse(String(init?.body ?? '{}'));
              const saved = doStore.replaceSnapshotSync(body);
              return Response.json({ ok: true, config: saved });
            }
            if (method === 'GET' && pathname === '/runtime-config') {
              return Response.json({ config: doStore.getSync() });
            }
            return Response.json({ ok: true });
          },
        }) as unknown as DurableObjectStub,
    } as unknown as DurableObjectNamespace;

    const env: Env = { DEFAULT_GROUP_ID: 'main', CONFIG_DB: fakeD1, GROUP_QUEUE_DO: mockDoNamespace };
    await saveRuntimeConfig(env, {
      mysql_host: 'd1-synced.db.local',
      mysql_port: 3308,
      mysql_user: 'admin',
      mysql_password: 'secret-pw',
      mysql_database: 'graphiti',
      openai_api_key: 'sk-mirror-test',
    });
    expect(snapshotAttempts).toBe(2); // Retried once and succeeded on full snapshot endpoint

    d1Unavailable = true;
    const fallbackRead = await readRuntimeConfig(env);
    expect(fallbackRead.configStoreBackend).toBe('durable_object');
    expect(fallbackRead.stored.mysql_host).toBe('d1-synced.db.local');
    expect(fallbackRead.stored.openai_api_key).toBe('sk-mirror-test');
  });

  it('preserves clear flags over trailing defaults, supports legacy MCP compat & >200 learning delete, and auto-probes Workers AI reindex without double-billing', async () => {
    const driver = new InMemoryMySQL57Driver();
    const store = new InMemoryRuntimeConfigStore();
    const aiUsage = { utc_date: new Date().toISOString().slice(0, 10), calls: 0, input_tokens: 0, neurons_used: 0, updated_at: null as string | null };
    let aiRunCalls = 0;

    const mockDoNamespace = {
      idFromName: (name: string) => ({ name }) as unknown as DurableObjectId,
      get: (idObj: unknown) => {
        const name = (idObj as { name?: string })?.name ?? '';
        return {
          fetch: async (urlOrReq: string | Request, init?: RequestInit) => {
            const reqUrl = typeof urlOrReq === 'string' ? urlOrReq : urlOrReq.url;
            const pathname = new URL(reqUrl).pathname;
            if (pathname === '/ai-usage' && (init?.method ?? 'GET') === 'POST') {
              const delta = JSON.parse(String(init?.body ?? '{}')) as {
                utc_date: string;
                calls: number;
                input_tokens: number;
                neurons_used: number;
              };
              aiUsage.utc_date = delta.utc_date;
              aiUsage.calls += delta.calls;
              aiUsage.input_tokens += delta.input_tokens;
              aiUsage.neurons_used += delta.neurons_used;
              aiUsage.updated_at = new Date().toISOString();
              return Response.json({ ok: true, usage: aiUsage });
            }
            if (pathname === '/ai-usage') {
              return Response.json({ usage: aiUsage });
            }
            if (pathname === '/state' && name === 'compat-g') {
              return Response.json({
                runningJobId: 'live-job-99',
                queuedCount: 2,
                items: [{ job_id: 'live-job-99', group_id: 'compat-g', status: 'running', workflow_instance_id: 'wf-live', created_at: new Date().toISOString() }],
              });
            }
            return Response.json({});
          },
        } as unknown as DurableObjectStub;
      },
    } as unknown as DurableObjectNamespace;

    // App 1 (no embedder override so WorkersAIEmbedder runs for real against env.AI)
    const app = createApp({ driver, llmClient: new MockLLM(), configStore: store });
    let failCommunityWorkflowOnce = false;
    const env: Env = {
      DEFAULT_GROUP_ID: 'main',
      OPENAI_API_KEY: 'env-openai-key',
      EMBEDDER_PROVIDER: 'workers_ai',
      EMBEDDING_MODEL: '@cf/baai/bge-m3',
      EMBEDDING_DIM: '1536',
      AI: {
        run: async (_model: string, input: unknown) => {
          aiRunCalls++;
          const texts = ((input as { text?: string[] })?.text ?? []);
          return { data: texts.map(() => new Array(1024).fill(0.25)) };
        },
      },
      GROUP_QUEUE_DO: mockDoNamespace,
      COMMUNITY_WORKFLOW: {
        create: async (opts) => {
          if (failCommunityWorkflowOnce) {
            failCommunityWorkflowOnce = false;
            throw new Error('workflow dispatch unavailable sk-leak-test');
          }
          return {
            id: `wf-comm-${opts?.id ?? 'x'}`,
            status: async () => ({ status: 'queued' }),
          };
        },
        get: async (id: string) => ({
          id,
          status: async () => ({ status: 'queued' }),
        }),
      },
    };

    // 1. clear_mysql_config with trailing mysql_port: 3306, mysql_ssl: false + key source fields + selective key clears
    const put1 = await app.fetch(
      new Request('http://localhost/api/config', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mysql_host: 'db.local',
          mysql_port: 3307,
          mysql_database: 'app',
          mysql_user: 'root',
          mysql_password: 'pw',
          embedding_api_key: 'sk-emb-console',
        }),
      }),
      env,
    );
    const cfg1 = (await put1.json()) as {
      config: { openai_api_key_source: string; embedding_api_key_source: string; has_mysql_password: boolean };
    };
    expect(cfg1.config.openai_api_key_source).toBe('env');
    expect(cfg1.config.embedding_api_key_source).toBe('console');
    expect(cfg1.config.has_mysql_password).toBe(true);

    const put2 = await app.fetch(
      new Request('http://localhost/api/config', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          clear_mysql_config: true,
          mysql_port: 3306,
          mysql_ssl: false,
          clear_embedding_api_key: true,
        }),
      }),
      env,
    );
    const cfg2 = (await put2.json()) as {
      config: {
        mysql_host: string;
        mysql_port: number;
        mysql_user: string;
        has_mysql_password: boolean;
        has_embedding_api_key: boolean;
        embedding_api_key_source: string;
      };
    };
    expect(cfg2.config.mysql_host).toBe('');
    expect(cfg2.config.mysql_user).toBe('');
    expect(cfg2.config.has_mysql_password).toBe(false);
    expect(cfg2.config.has_embedding_api_key).toBe(false);
    expect(cfg2.config.embedding_api_key_source).toBe('none');

    // 2. Auto-probe 1024-dim Workers AI model despite stale EMBEDDING_DIM=1536, with exact 1x billing
    await driver.saveEntityNode({
      uuid: 'wai-n1',
      group_id: 'wai-g',
      name: 'NodeWaiOne',
      labels: ['Entity'],
      summary: 'Old 1536d node',
      attributes: {},
      name_embedding: new Array(1536).fill(0.1),
      created_at: new Date(),
    });
    await driver.saveEntityNode({
      uuid: 'wai-n2',
      group_id: 'wai-g',
      name: 'NodeWaiTwo',
      labels: ['Entity'],
      summary: 'Old 1536d node 2',
      attributes: {},
      name_embedding: new Array(1536).fill(0.1),
      created_at: new Date(),
    });

    const reindexRes = await app.fetch(
      new Request('http://localhost/api/vectors/reindex', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ group_ids: ['wai-g'], batch_size: 20 }),
      }),
      env,
    );
    expect(reindexRes.status).toBe(200);
    const reindexData = (await reindexRes.json()) as {
      expected_dim: number;
      updated_count: number;
      remaining_mismatched: number;
    };
    expect(reindexData.expected_dim).toBe(1024);
    expect(reindexData.updated_count).toBe(2);
    expect(reindexData.remaining_mismatched).toBe(0);
    // Exactly 2 calls: 1 dim probe + 1 createBatch (NOT doubled by duplicate recordWorkersAiUsage!)
    expect(aiRunCalls).toBe(2);
    expect(aiUsage.calls).toBe(2);

    // 3. POST /api/search with group_ids: '__all__' expands listGroupIds()
    await driver.saveEntityNode({
      uuid: 'cross-n1',
      group_id: 'alpha-g',
      name: 'AlphaBeacon',
      labels: ['Entity'],
      summary: 'Alpha group beacon entity',
      attributes: {},
      name_embedding: new Array(1024).fill(0.25),
      created_at: new Date(),
    });
    const allSearchRes = await app.fetch(
      new Request('http://localhost/api/search', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: 'AlphaBeacon', group_ids: '__all__', limit: 10 }),
      }),
      env,
    );
    expect(allSearchRes.status).toBe(200);
    const allSearchJson = (await allSearchRes.json()) as { nodes: Array<{ name: string }> };
    expect(allSearchJson.nodes.some((n) => n.name === 'AlphaBeacon')).toBe(true);

    // 4. Backward-compatible MCP calls + async build_communities failure rollback + live get_ingestion_job + >200 delete isolation
    const callTool = async (name: string, args: Record<string, unknown>) => {
      const res = await callMcpJsonRpc(app, env, {
        jsonrpc: '2.0',
        id: Math.floor(Math.random() * 100000),
        method: 'tools/call',
        params: { name, arguments: args },
      });
      const result = res.json.result as { isError?: boolean; content: Array<{ text: string }> } | undefined;
      return { result, error: res.json.error };
    };

    // add_memory accepts legacy capitalized source & empty group_id falling back to defaultGroupId
    const legacyAdd = await callTool('add_memory', {
      name: 'LegacyCompat',
      episode_body: 'Zeus oversees Olympus.',
      source: 'Text',
      group_id: '',
    });
    expect(legacyAdd.error).toBeUndefined();
    expect(legacyAdd.result?.isError).not.toBe(true);
    const legacyEpisodes = await driver.getEpisodicNodesByGroupIds(['main'], 20);
    const legacyEp = legacyEpisodes.find((e) => e.name === 'LegacyCompat');
    expect(legacyEp?.source).toBe('text');

    // add_triplet sets labels, temporal bounds, and expired_at === null
    const tripRes = await callTool('add_triplet', {
      source_node_name: 'Apollo',
      target_node_name: 'Delphi',
      edge_name: 'PATRON_OF',
      fact: 'Apollo is patron of Delphi',
      source_labels: ['Deity'],
      target_labels: ['Sanctuary'],
      valid_at: '2026-01-01T00:00:00Z',
      invalid_at: '2026-12-31T00:00:00Z',
      group_id: 'compat-g',
    });
    const tripJson = JSON.parse(tripRes.result!.content[0]!.text) as {
      edges: Array<{ uuid: string; expired_at: string | null }>;
    };
    const storedTripEdge = await driver.getEntityEdgeByUuid(tripJson.edges[0]!.uuid, 'compat-g');
    expect(storedTripEdge?.expired_at).toBeNull();

    // build_communities({ async: true }) marks job failed if workflow create throws
    failCommunityWorkflowOnce = true;
    const failedComm = await callTool('build_communities', { group_ids: ['compat-g'], async: true });
    expect(failedComm.result?.isError).toBe(true);
    expect(failedComm.result?.content[0]?.text).not.toContain('sk-leak-test');
    const failedJobs = await driver.listIngestionJobs('compat-g', 10);
    expect(failedJobs.some((j) => j.job_type === 'communities' && j.status === 'failed')).toBe(true);

    // get_ingestion_job attaches live DO queue_state
    await driver.createIngestionJob({
      job_id: 'live-job-99',
      group_id: 'compat-g',
      job_type: 'episode',
      status: 'running',
      workflow_instance_id: 'wf-live',
      payload: {},
      result: null,
      error_message: null,
      created_at: new Date(),
      started_at: new Date(),
      completed_at: null,
    });
    const liveJobRes = await callTool('get_ingestion_job', { job_id: 'live-job-99' });
    const liveJobJson = JSON.parse(liveJobRes.result!.content[0]!.text) as {
      queue_state: { runningJobId: string } | null;
    };
    expect(liveJobJson.queue_state?.runningJobId).toBe('live-job-99');

    // >200 learning records delete + strict group_id isolation
    for (let i = 1; i <= 205; i++) {
      await driver.upsertPitfall({
        group_id: 'scale-g',
        slug: `pit-${String(i).padStart(3, '0')}`,
        title: `Scale Pitfall ${i}`,
        symptom: 'S',
        root_cause: 'R',
        anti_pattern: 'A',
        correct_pattern: 'C',
      });
    }
    const crossGroupDel = await callTool('delete_learning_record', {
      kind: 'pitfall',
      group_id: 'wrong-g',
      slug_or_session_id: 'pit-001',
    });
    expect(crossGroupDel.result?.isError).toBe(true);

    const oldestDel = await callTool('delete_learning_record', {
      kind: 'pitfall',
      group_id: 'scale-g',
      slug_or_session_id: 'PIT-001',
    });
    expect(oldestDel.result?.isError).not.toBe(true);
    expect(await driver.listPitfalls(['scale-g'], 'all', 300)).toHaveLength(204);

    // 5. POST /api/communities/build validates request body via Zod (returns 400 instead of 500 TypeError)
    const invalidCommBuild = await app.fetch(
      new Request('http://localhost/api/communities/build', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ group_ids: 12345 }),
      }),
      env,
    );
    expect(invalidCommBuild.status).toBe(400);

    // 6. get_status redacts secrets on ping exception, and DO /enqueue failure redacts DB credentials
    const leakingPingDriver = Object.create(driver) as InMemoryMySQL57Driver;
    leakingPingDriver.ping = async () => {
      throw new Error('Access denied for mysql://root:supersecret123@db.internal:3306/prod');
    };
    const leakApp = createApp({ driver: leakingPingDriver, llmClient: new MockLLM(), embedder: new MockEmbedder() });
    const leakStatusRes = await callMcpJsonRpc(leakApp, env, {
      jsonrpc: '2.0',
      id: 7001,
      method: 'tools/call',
      params: { name: 'get_status', arguments: {} },
    });
    const statusText = (leakStatusRes.json.result as { content: Array<{ text: string }> }).content[0]!.text;
    expect(statusText).toContain('"status": "error"');
    expect(statusText).not.toContain('supersecret123');
    expect(statusText).toContain('****');

    const failEnqueueDo = {
      idFromName: (name: string) => ({ name }) as unknown as DurableObjectId,
      get: () =>
        ({
          fetch: async () =>
            new Response('enqueue failure mysql://admin:pw_secret_99@h:3306/db', { status: 500 }),
        }) as unknown as DurableObjectStub,
    } as unknown as DurableObjectNamespace;
    const failEnqueueEnv: Env = {
      DEFAULT_GROUP_ID: 'do-err-g',
      GROUP_QUEUE_DO: failEnqueueDo,
      EPISODE_WORKFLOW: {
        create: async () => ({ id: 'wf-unused', status: async () => ({ status: 'queued' }) }),
        get: async (id: string) => ({ id, status: async () => ({ status: 'queued' }) }),
      },
    };
    const doErrApp = createApp({ driver, llmClient: new MockLLM(), embedder: new MockEmbedder() });
    const doErrRes = await callMcpJsonRpc(doErrApp, failEnqueueEnv, {
      jsonrpc: '2.0',
      id: 7002,
      method: 'tools/call',
      params: {
        name: 'add_memory',
        arguments: { name: 'DoErr', episode_body: 'Test DO redaction', group_id: 'do-err-g' },
      },
    });
    const doErrText = (doErrRes.json.result as { content: Array<{ text: string }> }).content[0]!.text;
    expect(doErrText).not.toContain('pw_secret_99');
    const errJobs = await driver.listIngestionJobs('do-err-g', 5);
    expect(errJobs[0]?.status).toBe('failed');
    expect(errJobs[0]?.error_message).not.toContain('pw_secret_99');

    // 7. Fallback rate-limit map preserves __global_passcode__ under 500+ distributed flood keys
    const noDoEnv: Env = { DEFAULT_GROUP_ID: 'main' };
    try {
      for (let i = 0; i < 25; i++) {
        await recordPasscodeFailure(noDoEnv, '__global_passcode__', undefined, 25);
      }
      for (let i = 0; i < 505; i++) {
        await recordPasscodeFailure(noDoEnv, `flood-ip-${i}`, undefined, 5);
      }
      const globalCheck = await checkPasscodeRateLimit(noDoEnv, '__global_passcode__', undefined, 25);
      expect(globalCheck.allowed).toBe(false);
      expect(globalCheck.remainingAttempts).toBe(0);
    } finally {
      await clearPasscodeRateLimit(noDoEnv, '__global_passcode__');
    }
  });
});
