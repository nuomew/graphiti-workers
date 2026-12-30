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
  redactErrorSecrets,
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

describe('All 29 MCP Tools (Streamable HTTP), REST API & Auth Boundary', () => {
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

  it('registers all 29 MCP tools and executes them end-to-end over Streamable HTTP', async () => {
    const driver = new InMemoryMySQL57Driver();
    const app = createApp({ driver, llmClient: new MockLLM(), embedder: new MockEmbedder() });
    const env: Env = { DEFAULT_GROUP_ID: 'myth' };

    // 1. tools/list must contain all 13 upstream + 8 learning-loop + 5 ops/compounding + 3 image/R2 tools (29 total)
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
    const expected29 = [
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
      'generate_image',
      'check_image_task',
      'list_generated_images',
    ];
    for (const toolName of expected29) {
      expect(tools).toContain(toolName);
    }
    expect(tools).toHaveLength(29);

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
    const env: Env = { DEFAULT_GROUP_ID: 'graphiti-mcp' };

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
    const emptyProfile = await invokeTool('get_user_profile', { group_ids: 'graphiti-mcp' });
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
    const profRes = await invokeTool('get_user_profile', { group_ids: 'graphiti-mcp' });
    const traits = profRes.traits as Array<{ trait_key: string; evidence_count: number }>;
    expect(traits.length).toBe(2);
    expect(traits.find((t) => t.trait_key === 'language')?.evidence_count).toBe(2);

    // 3. Create skill v1 -> record failures -> receive nudge -> evolve to v2 (resets failure count & preserves history)
    const createdSkill = await invokeTool('upsert_skill', {
      group_id: 'graphiti-mcp',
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
      group_ids: 'graphiti-mcp',
    });
    expect((searchBefore.skills as unknown[]).length).toBe(1);
    expect((searchBefore.nudges as string[]).length).toBe(1);

    // Evolve skill to v2 with updated content -> history keeps v1, failure_count resets to 0
    const evolved = await invokeTool('upsert_skill', {
      group_id: 'graphiti-mcp',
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
      group_id: 'graphiti-mcp',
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
      group_ids: 'graphiti-mcp',
    });
    expect((sessSearch.sessions as Array<{ session_id: string }>)[0]?.session_id).toBe(
      'sess-2026-11-28',
    );

    // 5. Verify REST Console Learning API overview & mutations
    const overviewRes = await app.fetch(
      new Request('http://localhost/api/learning/overview?group_id=graphiti-mcp'),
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
      group_id: 'graphiti-mcp',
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
      group_id: 'graphiti-mcp',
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
      group_id: 'graphiti-mcp',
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
      group_id: 'graphiti-mcp',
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
      group_ids: 'graphiti-mcp',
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
        arguments: { feature: 'New schema extension', group_id: 'graphiti-mcp' },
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
      new Request('http://localhost/api/learning/overview?group_id=graphiti-mcp'),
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
        body: JSON.stringify({ task: 'MySQL 5.7 schema', group_id: 'graphiti-mcp' }),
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
    // Minimal in-memory D1 double verifying real SQL table creation & persistence.
    // Emulates Cloudflare D1 `exec()` line-splitting behavior so multi-line DDL cannot regress silently.
    const d1Rows = new Map<string, { config_key: string; value_json: string; updated_at: string }>();
    let d1TableCreated = false;
    let d1ExecCalls = 0;
    const fakeD1: D1DatabaseLike = {
      async exec(query: string) {
        d1ExecCalls++;
        if (query.includes('\n')) {
          const firstLine = query.split('\n')[0] ?? '';
          throw new Error(`D1_EXEC_ERROR: Error in line 1: ${firstLine}: incomplete input: SQLITE_ERROR`);
        }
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
            if (!d1TableCreated) throw new Error('no such table: runtime_config');
            if (/SELECT\s+value_json/i.test(query)) {
              const row = d1Rows.get(String(bound[0] ?? ''));
              return (row ? { value_json: row.value_json } : null) as T | null;
            }
            return null;
          },
          async run() {
            if (/CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+runtime_config/i.test(query)) {
              expect(query).not.toContain('\n');
              d1TableCreated = true;
              return { success: true };
            }
            if (!d1TableCreated) throw new Error('no such table: runtime_config');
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
    expect(d1TableCreated).toBe(true);
    expect(d1ExecCalls).toBe(0);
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
          group_id: 'reverse-engineering',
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
    expect(groupsJson.groups).toContain('reverse-engineering');

    const statusRes = await app.fetch(new Request('http://localhost/api/status'), env);
    expect(statusRes.status).toBe(200);
    const statusJson = (await statusRes.json()) as { groups: string[] };
    expect(statusJson.groups).toContain('reverse-engineering');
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
    let d1TableCreated = false;
    let d1Unavailable = false;
    const fakeD1: D1DatabaseLike = {
      async exec(query: string) {
        if (query.includes('\n')) {
          const firstLine = query.split('\n')[0] ?? '';
          throw new Error(`D1_EXEC_ERROR: Error in line 1: ${firstLine}: incomplete input: SQLITE_ERROR`);
        }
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
            if (!d1TableCreated) throw new Error('no such table: runtime_config');
            if (/SELECT\s+value_json/i.test(query)) {
              const raw = d1Rows.get(String(bound[0] ?? ''));
              return (raw ? { value_json: raw } : null) as T | null;
            }
            return null;
          },
          async run() {
            if (d1Unavailable) throw new Error('D1 temporarily unavailable');
            if (/CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+runtime_config/i.test(query)) {
              expect(query).not.toContain('\n');
              d1TableCreated = true;
              return { success: true };
            }
            if (!d1TableCreated) throw new Error('no such table: runtime_config');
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

    // 6. get_status redacts secrets on DB probe exception without issuing a second ping(), and DO /enqueue failure redacts DB credentials
    const leakingPingDriver = Object.create(driver) as InMemoryMySQL57Driver;
    let leakPingCalls = 0;
    let leakStatsCalls = 0;
    leakingPingDriver.ping = async () => {
      leakPingCalls++;
      throw new Error('Access denied for mysql://root:supersecret123@db.internal:3306/prod');
    };
    leakingPingDriver.getLearningStats = async () => {
      leakStatsCalls++;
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
    expect(leakStatsCalls).toBe(1);
    expect(leakPingCalls).toBe(0);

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

  it('supports pagination, feedback-boosted skill recall, and non-destructive skill rollback', async () => {
    const driver = new InMemoryMySQL57Driver();
    const app = createApp({ driver, llmClient: new MockLLM(), embedder: new MockEmbedder() });
    const env: Env = { DEFAULT_GROUP_ID: 'enh-g' };

    const callTool = async (name: string, args: Record<string, unknown>) => {
      const res = await callMcpJsonRpc(app, env, {
        jsonrpc: '2.0',
        id: Math.floor(Math.random() * 100000),
        method: 'tools/call',
        params: { name, arguments: args },
      });
      const result = res.json.result as { isError?: boolean; content: Array<{ text: string }> };
      return {
        isError: Boolean(result?.isError),
        text: result?.content?.[0]?.text ?? '',
        data: result?.content?.[0]?.text
          ? (() => {
              try {
                return JSON.parse(result.content[0]!.text) as Record<string, unknown>;
              } catch {
                return null;
              }
            })()
          : null,
      };
    };

    // Seed 5 episodes with staggered timestamps
    for (let i = 1; i <= 5; i++) {
      await driver.saveEpisodicNode({
        uuid: `ep-pg-${i}`,
        group_id: 'enh-g',
        name: `Episode ${i}`,
        labels: [],
        source: 'text',
        source_description: 'seed',
        content: `Episode content ${i}`,
        valid_at: new Date(Date.UTC(2026, 10, i)),
        created_at: new Date(Date.UTC(2026, 10, i)),
        entity_edges: [],
        episode_metadata: null,
      });
    }

    const epPage1 = await callTool('get_episodes', {
      group_ids: ['enh-g'],
      max_episodes: 2,
      offset: 0,
    });
    const epPage2 = await callTool('get_episodes', {
      group_ids: ['enh-g'],
      max_episodes: 2,
      offset: 2,
    });
    const epPage3 = await callTool('get_episodes', {
      group_ids: ['enh-g'],
      max_episodes: 2,
      offset: 4,
    });
    expect(epPage1.data?.total).toBe(5);
    expect(epPage1.data?.has_more).toBe(true);
    expect((epPage1.data?.episodes as Array<{ uuid: string }>).map((e) => e.uuid)).toEqual([
      'ep-pg-5',
      'ep-pg-4',
    ]);
    expect((epPage2.data?.episodes as Array<{ uuid: string }>).map((e) => e.uuid)).toEqual([
      'ep-pg-3',
      'ep-pg-2',
    ]);
    expect(epPage2.data?.has_more).toBe(true);
    expect((epPage3.data?.episodes as Array<{ uuid: string }>).map((e) => e.uuid)).toEqual([
      'ep-pg-1',
    ]);
    expect(epPage3.data?.has_more).toBe(false);

    // Seed 5 skills sharing a keyword; two have identical text to verify feedback boost ordering
    for (let i = 1; i <= 3; i++) {
      await driver.upsertSkill({
        group_id: 'enh-g',
        slug: `deploy-helper-${i}`,
        name: `Cloudflare Deploy Helper ${i}`,
        description: 'Cloudflare worker deploy steps',
        triggers: ['deploy'],
        tags: ['步骤记录'],
        content: `Step list ${i}`,
      });
    }
    const { skill: lowSkill } = await driver.upsertSkill({
      group_id: 'enh-g',
      slug: 'worker-release-low',
      name: 'Worker Release Playbook',
      description: 'Worker release playbook steps',
      triggers: ['release'],
      tags: ['步骤记录'],
      content: 'Exact identical release content',
    });
    const { skill: highSkill } = await driver.upsertSkill({
      group_id: 'enh-g',
      slug: 'worker-release-high',
      name: 'Worker Release Playbook',
      description: 'Worker release playbook steps',
      triggers: ['release'],
      tags: ['步骤记录'],
      content: 'Exact identical release content',
    });

    for (let i = 0; i < 4; i++) {
      await driver.recordSkillFeedback(lowSkill.uuid, 'failure', ['enh-g']);
      await driver.recordSkillFeedback(highSkill.uuid, 'success', ['enh-g']);
    }

    const rankedRes = await callTool('search_skills', {
      query: 'Worker Release Playbook',
      group_ids: ['enh-g'],
      include_global: false,
      limit: 5,
      offset: 0,
    });
    const rankedSkills = rankedRes.data?.skills as Array<{ slug: string }>;
    expect(rankedSkills[0]?.slug).toBe('worker-release-high');
    expect(rankedSkills[1]?.slug).toBe('worker-release-low');

    // Skill pagination without duplicates across pages
    const skPage1 = await callTool('search_skills', {
      query: '',
      group_ids: ['enh-g'],
      include_global: false,
      limit: 2,
      offset: 0,
    });
    const skPage2 = await callTool('search_skills', {
      query: '',
      group_ids: ['enh-g'],
      include_global: false,
      limit: 2,
      offset: 2,
    });
    expect(skPage1.data?.total).toBe(5);
    expect(skPage1.data?.has_more).toBe(true);
    const page1Slugs = (skPage1.data?.skills as Array<{ slug: string }>).map((s) => s.slug);
    const page2Slugs = (skPage2.data?.skills as Array<{ slug: string }>).map((s) => s.slug);
    expect(page1Slugs).toHaveLength(2);
    expect(page2Slugs).toHaveLength(2);
    expect(page1Slugs.some((s) => page2Slugs.includes(s))).toBe(false);

    // recall_guardrails exposes total_skills + has_more_skills + pagination nudge when capped
    const guardRes = await callTool('recall_guardrails', {
      task: '',
      group_ids: ['enh-g'],
      include_global: false,
      limit: 2,
    });
    expect(guardRes.data?.total_skills).toBe(5);
    expect(guardRes.data?.has_more_skills).toBe(true);
    expect(
      (guardRes.data?.nudges as string[]).some((w) => w.includes('search_skills')),
    ).toBe(true);

    // REST /api/learning/overview pagination
    const overviewRes = await app.fetch(
      new Request(
        'http://localhost/api/learning/overview?group_id=enh-g&include_global=false&skills_limit=2&skills_offset=1',
      ),
      env,
    );
    expect(overviewRes.status).toBe(200);
    const overviewJson = (await overviewRes.json()) as {
      skills_total: number;
      skills: Array<{ slug: string }>;
    };
    expect(overviewJson.skills_total).toBe(5);
    expect(overviewJson.skills).toHaveLength(2);

    // Skill version history detail & non-destructive rollback (v1 -> v2 -> rollback to v1 => v3)
    const evolved = await driver.upsertSkill({
      group_id: 'enh-g',
      slug: 'rollback-demo',
      name: 'Rollback Demo',
      description: 'Demo rollback',
      content: 'Line A\nLine B (v1)',
      changelog: 'Initial v1',
    });
    await driver.upsertSkill({
      group_id: 'enh-g',
      slug: 'rollback-demo',
      name: 'Rollback Demo',
      description: 'Demo rollback',
      content: 'Line A\nLine B (v2 broken)\nLine C',
      changelog: 'Broken v2',
    });

    const detailRes = await app.fetch(
      new Request(`http://localhost/api/learning/skills/${evolved.skill.uuid}`),
      env,
    );
    expect(detailRes.status).toBe(200);
    const detailJson = (await detailRes.json()) as {
      skill: { version: number; history: Array<{ version: number; content: string }> };
    };
    expect(detailJson.skill.version).toBe(2);
    expect(detailJson.skill.history).toHaveLength(1);
    expect(detailJson.skill.history[0]?.version).toBe(1);

    const rollbackRes = await app.fetch(
      new Request(`http://localhost/api/learning/skills/${evolved.skill.uuid}/rollback`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ target_version: 1, changelog: 'Restore known-good v1' }),
      }),
      env,
    );
    expect(rollbackRes.status).toBe(200);
    const rollbackJson = (await rollbackRes.json()) as {
      rolled_back_to_version: number;
      skill: { version: number; content: string; history: Array<{ version: number }> };
    };
    expect(rollbackJson.rolled_back_to_version).toBe(1);
    expect(rollbackJson.skill.version).toBe(3);
    expect(rollbackJson.skill.content).toBe('Line A\nLine B (v1)');
    expect(rollbackJson.skill.history.map((h) => h.version)).toEqual([2, 1]);
  });

  it('supports secret-free JSON backup export/import, failed job replay, and manual entity edit/merge', async () => {
    const srcDriver = new InMemoryMySQL57Driver();
    const configStore = new InMemoryRuntimeConfigStore();
    const env: Env = {
      DEFAULT_GROUP_ID: 'bk-g',
      MYSQL_URI: 'mysql://root:topSecretMysqlPw@db.example.com:3306/graphiti',
      OPENAI_API_KEY: 'sk-super-secret-openai-key',
      API_AUTH_TOKEN: 'master-admin-secret-token',
    };
    const app = createApp({
      driver: srcDriver,
      llmClient: new MockLLM(),
      embedder: new MockEmbedder(),
      configStore,
    });
    const authHeaders = {
      Authorization: 'Bearer master-admin-secret-token',
      'Content-Type': 'application/json',
    };

    // Seed rich graph + learning state in bk-g
    const now = new Date('2026-11-30T10:00:00Z');
    await srcDriver.saveEpisodicNode({
      uuid: 'bk-ep-1',
      group_id: 'bk-g',
      name: 'Backup Ep 1',
      labels: [],
      source: 'text',
      source_description: 'test',
      content: 'Zeus rules Olympus',
      valid_at: now,
      created_at: now,
      entity_edges: ['bk-edge-1'],
      episode_metadata: null,
    });
    await srcDriver.saveEntityNode({
      uuid: 'bk-n1',
      group_id: 'bk-g',
      name: 'Zeus',
      labels: ['Entity', 'Deity'],
      summary: 'King of gods',
      attributes: { domain: 'sky' },
      name_embedding: [0.5, 0.5, 0.5, 0.5],
      created_at: now,
    });
    await srcDriver.saveEntityNode({
      uuid: 'bk-n2',
      group_id: 'bk-g',
      name: 'Zeus (Dup)',
      labels: ['Entity', 'Olympian'],
      summary: 'Alias record',
      attributes: { symbol: 'lightning' },
      name_embedding: [0.5, 0.5, 0.5, 0.5],
      created_at: now,
    });
    await srcDriver.saveEntityNode({
      uuid: 'bk-n3',
      group_id: 'bk-g',
      name: 'Olympus',
      labels: ['Entity', 'Place'],
      summary: 'Mountain',
      attributes: {},
      name_embedding: [0.5, 0.5, 0.5, 0.5],
      created_at: now,
    });
    await srcDriver.saveEntityNode({
      uuid: 'bk-n4',
      group_id: 'bk-g',
      name: 'Hera',
      labels: ['Entity', 'Deity'],
      summary: 'Queen of gods',
      attributes: {},
      name_embedding: [0.5, 0.5, 0.5, 0.5],
      created_at: now,
    });
    await srcDriver.saveEntityNode({
      uuid: 'bk-foreign',
      group_id: 'other-g',
      name: 'Foreign',
      labels: ['Entity'],
      summary: '',
      attributes: {},
      name_embedding: null,
      created_at: now,
    });
    await srcDriver.saveEntityEdge({
      uuid: 'bk-edge-1',
      group_id: 'bk-g',
      source_node_uuid: 'bk-n1',
      target_node_uuid: 'bk-n3',
      name: 'RULES',
      fact: 'Zeus rules Olympus',
      fact_embedding: [0.5, 0.5, 0.5, 0.5],
      episodes: ['bk-ep-1'],
      attributes: {},
      created_at: now,
      valid_at: now,
      invalid_at: null,
      expired_at: null,
      reference_time: now,
    });
    await srcDriver.saveEntityEdge({
      uuid: 'bk-edge-dup',
      group_id: 'bk-g',
      source_node_uuid: 'bk-n2',
      target_node_uuid: 'bk-n3',
      name: 'RULES',
      fact: 'Zeus rules Olympus',
      fact_embedding: [0.5, 0.5, 0.5, 0.5],
      episodes: ['bk-ep-extra'],
      attributes: {},
      created_at: now,
      valid_at: now,
      invalid_at: null,
      expired_at: null,
      reference_time: now,
    });
    await srcDriver.saveEntityEdge({
      uuid: 'bk-edge-self',
      group_id: 'bk-g',
      source_node_uuid: 'bk-n2',
      target_node_uuid: 'bk-n1',
      name: 'ALIAS_OF',
      fact: 'Zeus dup is Zeus',
      fact_embedding: null,
      episodes: [],
      attributes: {},
      created_at: now,
      valid_at: now,
      invalid_at: null,
      expired_at: null,
      reference_time: now,
    });
    await srcDriver.saveEntityEdge({
      uuid: 'bk-edge-move',
      group_id: 'bk-g',
      source_node_uuid: 'bk-n2',
      target_node_uuid: 'bk-n4',
      name: 'MARRIED_TO',
      fact: 'Zeus is married to Hera',
      fact_embedding: null,
      episodes: ['bk-ep-1'],
      attributes: {},
      created_at: now,
      valid_at: now,
      invalid_at: null,
      expired_at: null,
      reference_time: now,
    });
    await srcDriver.saveEpisodicEdgesBulk([
      {
        uuid: 'bk-ee-1',
        group_id: 'bk-g',
        source_node_uuid: 'bk-ep-1',
        target_node_uuid: 'bk-n2',
        created_at: now,
      },
    ]);

    await srcDriver.upsertSkill({
      group_id: 'bk-g',
      slug: 'bk-skill',
      name: 'Backup Skill',
      description: 'v1',
      content: 'v1 text',
      tags: ['步骤记录'],
    });
    await srcDriver.upsertSkill({
      group_id: 'bk-g',
      slug: 'bk-skill',
      name: 'Backup Skill',
      description: 'v2',
      content: 'v2 text',
      tags: ['步骤记录'],
      changelog: 'updated to v2',
    });
    await srcDriver.upsertPitfall({
      group_id: 'bk-g',
      slug: 'bk-pit',
      title: 'Backup Pitfall',
      symptom: 'S',
      root_cause: 'R',
      anti_pattern: 'A',
      correct_pattern: 'C',
    });
    await srcDriver.upsertDesignBlueprint({
      group_id: 'bk-g',
      slug: 'bk-bp',
      title: 'Backup Blueprint',
      context: 'C',
      decision: 'D',
    });
    await srcDriver.upsertUserProfileTrait({
      group_id: 'bk-g',
      category: 'preference',
      trait_key: 'lang',
      trait_value: 'zh-CN',
    });
    await srcDriver.saveSessionDigest({
      group_id: 'bk-g',
      session_id: 'bk-sess-1',
      title: 'Backup Session',
      summary: 'Completed backup test',
    });

    // 1. Manual entity edit & duplicate merge
    const editRes = await app.fetch(
      new Request('http://localhost/api/nodes/bk-n1', {
        method: 'PUT',
        headers: authHeaders,
        body: JSON.stringify({
          name: 'Zeus Prime',
          labels: ['Deity', 'Leader'],
          summary: 'Supreme king of gods',
        }),
      }),
      env,
    );
    expect(editRes.status).toBe(200);
    const editJson = (await editRes.json()) as { node: { name: string; labels: string[] } };
    expect(editJson.node.name).toBe('Zeus Prime');
    expect(editJson.node.labels).toContain('Leader');

    const badCrossMerge = await app.fetch(
      new Request('http://localhost/api/nodes/merge', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ source_uuid: 'bk-n2', target_uuid: 'bk-foreign' }),
      }),
      env,
    );
    expect(badCrossMerge.status).toBe(400);

    const mergeRes = await app.fetch(
      new Request('http://localhost/api/nodes/merge', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ source_uuid: 'bk-n2', target_uuid: 'bk-n1', merge_summary: true }),
      }),
      env,
    );
    expect(mergeRes.status).toBe(200);
    const mergeJson = (await mergeRes.json()) as {
      result: {
        moved_edges: number;
        deduplicated_edges: number;
        dropped_self_loops: number;
        moved_mentions: number;
      };
      target_node: { labels: string[]; summary: string };
    };
    expect(mergeJson.result.moved_edges).toBe(1);
    expect(mergeJson.result.deduplicated_edges).toBe(1);
    expect(mergeJson.result.dropped_self_loops).toBe(1);
    expect(mergeJson.result.moved_mentions).toBe(1);
    expect(mergeJson.target_node.labels).toContain('Olympian');
    expect(mergeJson.target_node.summary).toContain('Alias record');
    expect(await srcDriver.getEntityNodeByUuid('bk-n2')).toBeNull();
    const survivingEdge = await srcDriver.getEntityEdgeByUuid('bk-edge-1');
    expect(survivingEdge?.episodes).toContain('bk-ep-extra');

    // 2. Secret-free JSON backup export & restore into fresh driver (merge + replace_groups)
    const exportRes = await app.fetch(
      new Request('http://localhost/api/backup/export?group_id=bk-g', { headers: authHeaders }),
      env,
    );
    expect(exportRes.status).toBe(200);
    const exportRaw = await exportRes.text();
    expect(exportRaw).not.toContain('topSecretMysqlPw');
    expect(exportRaw).not.toContain('sk-super-secret-openai-key');
    expect(exportRaw).not.toContain('master-admin-secret-token');
    expect(exportRaw).not.toContain('name_embedding');
    expect(exportRaw).not.toContain('fact_embedding');
    const backupPayload = JSON.parse(exportRaw) as { format: string; group_ids: string[] };
    expect(backupPayload.format).toBe('graphiti-workers-backup/v1');
    expect(backupPayload.group_ids).toEqual(['bk-g']);

    const dstDriver = new InMemoryMySQL57Driver();
    await dstDriver.saveEntityNode({
      uuid: 'pre-existing-node',
      group_id: 'bk-g',
      name: 'PreExisting',
      labels: ['Entity'],
      summary: 'Should stay on merge and vanish on replace_groups',
      attributes: {},
      name_embedding: null,
      created_at: now,
    });
    const dstApp = createApp({
      driver: dstDriver,
      llmClient: new MockLLM(),
      embedder: new MockEmbedder(),
      configStore,
    });

    const mergeImportRes = await dstApp.fetch(
      new Request('http://localhost/api/backup/import', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ backup: backupPayload, mode: 'merge' }),
      }),
      env,
    );
    expect(mergeImportRes.status).toBe(200);
    expect(await dstDriver.getEntityNodeByUuid('pre-existing-node')).not.toBeNull();
    expect((await dstDriver.getEntityNodeByUuid('bk-n1'))?.name).toBe('Zeus Prime');
    const restoredSkill = await dstDriver.getSkillBySlugOrUuid('bk-skill', ['bk-g']);
    expect(restoredSkill?.version).toBe(2);
    expect(restoredSkill?.history).toHaveLength(1);
    expect(await dstDriver.listPitfalls(['bk-g'], 'all', 10)).toHaveLength(1);
    expect(await dstDriver.listDesignBlueprints(['bk-g'], 'all', 10)).toHaveLength(1);
    expect(await dstDriver.listUserProfileTraits(['bk-g'], null)).toHaveLength(1);
    expect(await dstDriver.listSessionDigests(['bk-g'], 10)).toHaveLength(1);

    const replaceImportRes = await dstApp.fetch(
      new Request('http://localhost/api/backup/import', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ backup: backupPayload, mode: 'replace_groups' }),
      }),
      env,
    );
    expect(replaceImportRes.status).toBe(200);
    expect(await dstDriver.getEntityNodeByUuid('pre-existing-node')).toBeNull();
    expect((await dstDriver.getEntityNodeByUuid('bk-n1'))?.name).toBe('Zeus Prime');

    // 3. Failed ingestion job replay (with persisted content, legacy missing content, and running conflict)
    const queuedPost = await app.fetch(
      new Request('http://localhost/api/episodes', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          name: 'Replayable Ep',
          episode_body: 'Zeus rules Olympus from the summit.',
          group_id: 'bk-g',
          sync: false,
        }),
      }),
      env,
    );
    expect(queuedPost.status).toBe(202);
    const queuedJson = (await queuedPost.json()) as { job_id: string };
    const storedJob = await srcDriver.getIngestionJob(queuedJson.job_id);
    expect(storedJob?.payload.content).toBe('Zeus rules Olympus from the summit.');

    // Simulate failed state then retry
    await srcDriver.updateIngestionJob(queuedJson.job_id, {
      status: 'failed',
      error_message: 'Transient timeout',
      completed_at: new Date(),
    });
    const retryOk = await app.fetch(
      new Request(`http://localhost/api/jobs/${queuedJson.job_id}/retry`, {
        method: 'POST',
        headers: authHeaders,
      }),
      env,
    );
    expect(retryOk.status).toBe(202);
    const retryJson = (await retryOk.json()) as { job_id: string; retried_from_job_id: string };
    expect(retryJson.retried_from_job_id).toBe(queuedJson.job_id);
    expect(retryJson.job_id).not.toBe(queuedJson.job_id);

    // Legacy failed job without payload.content returns 400
    await srcDriver.createIngestionJob({
      job_id: 'legacy-failed-job',
      group_id: 'bk-g',
      job_type: 'episode',
      status: 'failed',
      workflow_instance_id: null,
      payload: { name: 'Old Job', content_preview: 'truncated' },
      result: null,
      error_message: 'old error',
      created_at: now,
      started_at: now,
      completed_at: now,
    });
    const retryLegacy = await app.fetch(
      new Request('http://localhost/api/jobs/legacy-failed-job/retry', {
        method: 'POST',
        headers: authHeaders,
      }),
      env,
    );
    expect(retryLegacy.status).toBe(400);

    // Running job returns 409
    await srcDriver.createIngestionJob({
      job_id: 'running-job-1',
      group_id: 'bk-g',
      job_type: 'episode',
      status: 'running',
      workflow_instance_id: null,
      payload: { name: 'Active', content: 'body' },
      result: null,
      error_message: null,
      created_at: now,
      started_at: now,
      completed_at: null,
    });
    const retryRunning = await app.fetch(
      new Request('http://localhost/api/jobs/running-job-1/retry', {
        method: 'POST',
        headers: authHeaders,
      }),
      env,
    );
    expect(retryRunning.status).toBe(409);
  });

  it('enforces MCP destructive soft-lock, scoped/read-only API tokens, and memory health audit cleanup', async () => {
    const driver = new InMemoryMySQL57Driver();
    const configStore = new InMemoryRuntimeConfigStore();
    const env: Env = {
      DEFAULT_GROUP_ID: 'proj-a',
      API_AUTH_TOKEN: 'primary-admin-tok',
    };
    const app = createApp({
      driver,
      llmClient: new MockLLM(),
      embedder: new MockEmbedder(),
      configStore,
    });
    const adminHeaders = {
      Authorization: 'Bearer primary-admin-tok',
      'Content-Type': 'application/json',
    };

    // Seed data in proj-a and proj-b
    const now = new Date();
    const oldDate = new Date(Date.now() - 120 * 86400 * 1000);
    await driver.saveEpisodicNode({
      uuid: 'ep-a1',
      group_id: 'proj-a',
      name: 'Ep A1',
      labels: [],
      source: 'text',
      source_description: '',
      content: 'Alpha memory',
      valid_at: now,
      created_at: now,
      entity_edges: [],
      episode_metadata: null,
    });
    await driver.saveEntityNode({
      uuid: 'node-a-connected',
      group_id: 'proj-a',
      name: 'ConnectedA',
      labels: ['Entity'],
      summary: 'Connected node',
      attributes: {},
      name_embedding: [0.5, 0.5, 0.5, 0.5],
      created_at: now,
    });
    await driver.saveEntityNode({
      uuid: 'node-a-target',
      group_id: 'proj-a',
      name: 'TargetA',
      labels: ['Entity'],
      summary: 'Target node',
      attributes: {},
      name_embedding: [0.5, 0.5, 0.5, 0.5],
      created_at: now,
    });
    await driver.saveEntityNode({
      uuid: 'node-a-orphan',
      group_id: 'proj-a',
      name: 'OrphanA',
      labels: ['Entity'],
      summary: 'Isolated node',
      attributes: {},
      name_embedding: null,
      created_at: oldDate,
    });
    await driver.saveEntityNode({
      uuid: 'node-b-secret',
      group_id: 'proj-b',
      name: 'SecretB',
      labels: ['Entity'],
      summary: 'Private to proj-b',
      attributes: {},
      name_embedding: [0.5, 0.5, 0.5, 0.5],
      created_at: now,
    });
    await driver.saveEntityEdge({
      uuid: 'edge-a-active',
      group_id: 'proj-a',
      source_node_uuid: 'node-a-connected',
      target_node_uuid: 'node-a-target',
      name: 'USES',
      fact: 'ConnectedA uses TargetA',
      fact_embedding: [0.5, 0.5, 0.5, 0.5],
      episodes: ['ep-a1'],
      attributes: {},
      created_at: now,
      valid_at: now,
      invalid_at: null,
      expired_at: null,
      reference_time: now,
    });
    await driver.saveEntityEdge({
      uuid: 'edge-a-invalid',
      group_id: 'proj-a',
      source_node_uuid: 'node-a-connected',
      target_node_uuid: 'node-a-target',
      name: 'OLD_LINK',
      fact: 'Obsolete fact',
      fact_embedding: null,
      episodes: [],
      attributes: {},
      created_at: oldDate,
      valid_at: oldDate,
      invalid_at: now,
      expired_at: now,
      reference_time: oldDate,
    });
    const { skill: failSkill } = await driver.upsertSkill({
      group_id: 'proj-a',
      slug: 'failing-skill-a',
      name: 'Failing Skill A',
      description: 'Needs rework',
      content: 'Outdated steps',
    });
    await driver.recordSkillFeedback(failSkill.uuid, 'failure', ['proj-a']);
    await driver.recordSkillFeedback(failSkill.uuid, 'failure', ['proj-a']);

    await driver.restoreSkillSnapshot({
      uuid: 'stale-skill-a',
      group_id: 'proj-a',
      slug: 'stale-skill-a',
      name: 'Stale Skill A',
      description: 'Unused for 120d',
      triggers: [],
      tags: [],
      content: 'Old guide',
      version: 1,
      changelog: '',
      history: [],
      status: 'active',
      use_count: 0,
      success_count: 0,
      failure_count: 0,
      last_used_at: null,
      embedding: null,
      created_at: oldDate,
      updated_at: oldDate,
    });
    await driver.upsertUserProfileTrait({
      group_id: 'proj-a',
      category: 'constraint',
      trait_key: 'keep-me',
      trait_value: 'yes',
    });

    // 1. Enable mcp_block_destructive and verify /mcp blocks all 5 destructive paths while /api/* admin succeeds
    const lockRes = await app.fetch(
      new Request('http://localhost/api/config', {
        method: 'PUT',
        headers: adminHeaders,
        body: JSON.stringify({ mcp_block_destructive: true }),
      }),
      env,
    );
    expect(lockRes.status).toBe(200);

    const callMcp = async (name: string, args: Record<string, unknown>, token: string) => {
      const res = await callMcpJsonRpc(
        app,
        env,
        {
          jsonrpc: '2.0',
          id: Math.floor(Math.random() * 100000),
          method: 'tools/call',
          params: { name, arguments: args },
        },
        token,
      );
      return {
        status: res.status,
        isError: Boolean((res.json.result as { isError?: boolean } | undefined)?.isError),
        text:
          (res.json.result as { content?: Array<{ text: string }> } | undefined)?.content?.[0]
            ?.text ?? '',
      };
    };

    for (const [tool, args] of [
      ['clear_graph', { group_ids: ['proj-a'] }],
      ['delete_episode', { uuid: 'ep-a1', group_id: 'proj-a' }],
      ['delete_entity_edge', { uuid: 'edge-a-invalid', group_id: 'proj-a' }],
      ['delete_learning_record', { kind: 'skill', uuid: failSkill.uuid, group_id: 'proj-a' }],
      [
        'upsert_user_profile',
        {
          group_id: 'proj-a',
          traits: [{ category: 'constraint', trait_key: 'keep-me', delete: true }],
        },
      ],
    ] as Array<[string, Record<string, unknown>]>) {
      const blocked = await callMcp(tool, args, 'primary-admin-tok');
      expect(blocked.isError).toBe(true);
      expect(blocked.text).toContain('mcp_block_destructive');
    }

    // 2. Create readonly & readwrite scoped tokens via PUT /api/config
    const createRo = await app.fetch(
      new Request('http://localhost/api/config', {
        method: 'PUT',
        headers: adminHeaders,
        body: JSON.stringify({
          add_scoped_token: {
            label: 'RO ProjA',
            role: 'readonly',
            allowed_groups: ['proj-a'],
          },
        }),
      }),
      env,
    );
    expect(createRo.status).toBe(200);
    const roJson = (await createRo.json()) as {
      created_scoped_token: { id: string; token: string; block_destructive: boolean };
    };
    const roToken = roJson.created_scoped_token.token;
    const roTokenId = roJson.created_scoped_token.id;
    expect(roToken.startsWith('gw_tok_')).toBe(true);
    expect(roJson.created_scoped_token.block_destructive).toBe(true);

    const createRw = await app.fetch(
      new Request('http://localhost/api/config', {
        method: 'PUT',
        headers: adminHeaders,
        body: JSON.stringify({
          add_scoped_token: {
            label: 'RW ProjA Safe',
            role: 'readwrite',
            allowed_groups: ['proj-a'],
            block_destructive: true,
          },
        }),
      }),
      env,
    );
    expect(createRw.status).toBe(200);
    const rwToken = (
      (await createRw.json()) as { created_scoped_token: { token: string } }
    ).created_scoped_token.token;
    expect(rwToken.startsWith('gw_tok_')).toBe(true);

    // Plaintext tokens are NEVER returned by GET /api/config and are redacted by redactErrorSecrets
    const pubCfgRes = await app.fetch(
      new Request('http://localhost/api/config', { headers: adminHeaders }),
      env,
    );
    const pubCfgRaw = await pubCfgRes.text();
    expect(pubCfgRaw).not.toContain(roToken);
    expect(pubCfgRaw).not.toContain(rwToken);
    expect(redactErrorSecrets(`Leak ${roToken} here`)).not.toContain(roToken);

    // Readonly token: allowed read in proj-a, blocked writes, blocked proj-b, blocked /api/config
    const roGraph = await app.fetch(
      new Request('http://localhost/api/graph?group_id=proj-a', {
        headers: { Authorization: `Bearer ${roToken}` },
      }),
      env,
    );
    expect(roGraph.status).toBe(200);

    const roGraphB = await app.fetch(
      new Request('http://localhost/api/graph?group_id=proj-b', {
        headers: { Authorization: `Bearer ${roToken}` },
      }),
      env,
    );
    expect(roGraphB.status).toBe(403);

    const roConfig = await app.fetch(
      new Request('http://localhost/api/config', {
        headers: { Authorization: `Bearer ${roToken}` },
      }),
      env,
    );
    expect(roConfig.status).toBe(403);

    const roMutApi = await app.fetch(
      new Request('http://localhost/api/episodes', {
        method: 'POST',
        headers: { Authorization: `Bearer ${roToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Nope', episode_body: 'Blocked', group_id: 'proj-a' }),
      }),
      env,
    );
    expect(roMutApi.status).toBe(403);

    const roMcpRead = await callMcp('search_skills', { query: '', group_ids: ['proj-a'] }, roToken);
    expect(roMcpRead.isError).toBe(false);

    const roMcpWrite = await callMcp(
      'add_memory',
      { name: 'Nope', episode_body: 'Blocked', group_id: 'proj-a' },
      roToken,
    );
    expect(roMcpWrite.isError).toBe(true);

    const roMcpCross = await callMcp(
      'search_nodes',
      { query: 'SecretB', group_ids: ['proj-b'] },
      roToken,
    );
    expect(roMcpCross.isError).toBe(true);

    // Readwrite + block_destructive scoped token: can write proj-a, blocked proj-b, blocked replace_groups & /api/config
    const rwWriteA = await callMcp(
      'upsert_skill',
      {
        group_id: 'proj-a',
        slug: 'rw-ok-skill',
        name: 'RW Skill',
        description: 'Allowed',
        content: 'Steps',
      },
      rwToken,
    );
    expect(rwWriteA.isError).toBe(false);

    const rwWriteB = await callMcp(
      'upsert_skill',
      {
        group_id: 'proj-b',
        slug: 'rw-bad-skill',
        name: 'Denied',
        description: 'Denied',
        content: 'Steps',
      },
      rwToken,
    );
    expect(rwWriteB.isError).toBe(true);

    const rwReplaceBackup = await app.fetch(
      new Request('http://localhost/api/backup/import', {
        method: 'POST',
        headers: { Authorization: `Bearer ${rwToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode: 'replace_groups',
          backup: {
            format: 'graphiti-workers-backup/v1',
            exported_at: now.toISOString(),
            group_ids: ['proj-a'],
            graph: {},
            learning: {},
          },
        }),
      }),
      env,
    );
    expect(rwReplaceBackup.status).toBe(403);

    const rwConfig = await app.fetch(
      new Request('http://localhost/api/config', {
        headers: { Authorization: `Bearer ${rwToken}` },
      }),
      env,
    );
    expect(rwConfig.status).toBe(403);

    // Revoke readonly token -> immediate 401
    const revokeRes = await app.fetch(
      new Request('http://localhost/api/config', {
        method: 'PUT',
        headers: adminHeaders,
        body: JSON.stringify({ revoke_scoped_token_id: roTokenId }),
      }),
      env,
    );
    expect(revokeRes.status).toBe(200);
    const revokedUse = await app.fetch(
      new Request('http://localhost/api/graph?group_id=proj-a', {
        headers: { Authorization: `Bearer ${roToken}` },
      }),
      env,
    );
    expect(revokedUse.status).toBe(401);

    // 3. Memory health audit & selective cleanup (as admin on /api/* even while mcp_block_destructive=true!)
    const auditRes = await app.fetch(
      new Request('http://localhost/api/health-audit?group_id=proj-a&stale_days=30', {
        headers: adminHeaders,
      }),
      env,
    );
    expect(auditRes.status).toBe(200);
    const auditJson = (await auditRes.json()) as {
      counts: {
        orphan_nodes: number;
        invalidated_edges: number;
        low_success_skills: number;
        stale_skills: number;
      };
      orphan_nodes: Array<{ uuid: string }>;
      invalidated_edges: Array<{ uuid: string }>;
      low_success_skills: Array<{ uuid: string }>;
      stale_skills: Array<{ uuid: string }>;
    };
    expect(auditJson.counts).toEqual({
      orphan_nodes: 1,
      invalidated_edges: 1,
      low_success_skills: 1,
      stale_skills: 1,
    });
    expect(auditJson.orphan_nodes[0]?.uuid).toBe('node-a-orphan');
    expect(auditJson.invalidated_edges[0]?.uuid).toBe('edge-a-invalid');
    expect(auditJson.low_success_skills[0]?.uuid).toBe(failSkill.uuid);
    expect(auditJson.stale_skills[0]?.uuid).toBe('stale-skill-a');

    for (const [action, uuids] of [
      ['delete_orphan_nodes', ['node-a-orphan']],
      ['delete_invalidated_edges', ['edge-a-invalid']],
      ['deprecate_skills', [failSkill.uuid, 'stale-skill-a']],
    ] as Array<[string, string[]]>) {
      const cleanRes = await app.fetch(
        new Request('http://localhost/api/health-audit/cleanup', {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ action, uuids }),
        }),
        env,
      );
      expect(cleanRes.status).toBe(200);
      const cleanJson = (await cleanRes.json()) as { affected_count: number };
      expect(cleanJson.affected_count).toBe(uuids.length);
    }

    // Re-audit confirms 0 issues and healthy nodes/edges untouched
    const postAuditRes = await app.fetch(
      new Request('http://localhost/api/health-audit?group_id=proj-a&stale_days=30', {
        headers: adminHeaders,
      }),
      env,
    );
    const postAuditJson = (await postAuditRes.json()) as {
      counts: {
        orphan_nodes: number;
        invalidated_edges: number;
        low_success_skills: number;
        stale_skills: number;
      };
    };
    expect(postAuditJson.counts).toEqual({
      orphan_nodes: 0,
      invalidated_edges: 0,
      low_success_skills: 0,
      stale_skills: 0,
    });
    expect(await driver.getEntityNodeByUuid('node-a-connected')).not.toBeNull();
    expect(await driver.getEntityEdgeByUuid('edge-a-active')).not.toBeNull();
  });

  it('hardens URL-encoding auth gates (C1), cross-group UUID isolation (C2), backup idempotency & replace_groups (D1/D2), merge provenance (D3), and cleanup safety (M1/M5)', async () => {
    const driver = new InMemoryMySQL57Driver();
    const configStore = new InMemoryRuntimeConfigStore();
    const env: Env = {
      DEFAULT_GROUP_ID: 'proj-a',
      API_AUTH_TOKEN: 'primary-admin-tok',
    };
    const app = createApp({
      driver,
      llmClient: new MockLLM(),
      embedder: new MockEmbedder(),
      configStore,
    });
    const adminHeaders = {
      Authorization: 'Bearer primary-admin-tok',
      'Content-Type': 'application/json',
    };

    // 0. Guard against admin self-lockout: adding scoped token without primary/passcode, clearing primary token, or clearing passcode while scoped tokens exist (M5 / N3)
    const noAdminStore = new InMemoryRuntimeConfigStore();
    const noAdminApp = createApp({
      driver: new InMemoryMySQL57Driver(),
      llmClient: new MockLLM(),
      embedder: new MockEmbedder(),
      configStore: noAdminStore,
    });
    const selfLockRes = await noAdminApp.fetch(
      new Request('http://localhost/api/config', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          add_scoped_token: { label: 'Self Lock', role: 'readonly', allowed_groups: ['proj-a'] },
        }),
      }),
      { DEFAULT_GROUP_ID: 'proj-a' },
    );
    expect(selfLockRes.status).toBe(400);

    // Clearing stored primary token while scoped tokens remain (and no passcode) MUST return 400 ADMIN_CREDENTIAL_REQUIRED
    const clearPrimarySetup = await noAdminApp.fetch(
      new Request('http://localhost/api/config', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          api_auth_token: 'stored-admin-primary-tok',
          add_scoped_token: { label: 'Scoped Keep', role: 'readonly', allowed_groups: ['proj-a'] },
        }),
      }),
      { DEFAULT_GROUP_ID: 'proj-a' },
    );
    expect(clearPrimarySetup.status).toBe(200);
    const clearPrimaryBlocked = await noAdminApp.fetch(
      new Request('http://localhost/api/config', {
        method: 'PUT',
        headers: {
          Authorization: 'Bearer stored-admin-primary-tok',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ clear_api_auth_token: true }),
      }),
      { DEFAULT_GROUP_ID: 'proj-a' },
    );
    expect(clearPrimaryBlocked.status).toBe(400);
    expect(((await clearPrimaryBlocked.json()) as { code?: string }).code).toBe(
      'ADMIN_CREDENTIAL_REQUIRED',
    );

    // Clearing console passcode when no primary token exists and scoped tokens remain MUST return 400 ADMIN_CREDENTIAL_REQUIRED
    const passOnlyStore = new InMemoryRuntimeConfigStore();
    const passOnlyApp = createApp({
      driver: new InMemoryMySQL57Driver(),
      llmClient: new MockLLM(),
      embedder: new MockEmbedder(),
      configStore: passOnlyStore,
    });
    const setPassRes = await passOnlyApp.fetch(
      new Request('http://localhost/api/passcode', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ passcode: 'admin-pass-999', remember_days: 7 }),
      }),
      { DEFAULT_GROUP_ID: 'proj-a' },
    );
    expect(setPassRes.status).toBe(200);
    const passCookie = setPassRes.headers.get('set-cookie')?.split(';')[0] ?? '';
    expect(passCookie).toContain('graphiti_console_passcode=');
    const addUnderPass = await passOnlyApp.fetch(
      new Request('http://localhost/api/config', {
        method: 'PUT',
        headers: { Cookie: passCookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          add_scoped_token: { label: 'Scoped Under Pass', role: 'readonly', allowed_groups: ['proj-a'] },
        }),
      }),
      { DEFAULT_GROUP_ID: 'proj-a' },
    );
    expect(addUnderPass.status).toBe(200);
    const clearPassBlocked = await passOnlyApp.fetch(
      new Request('http://localhost/api/passcode', {
        method: 'PUT',
        headers: { Cookie: passCookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ clear_passcode: true }),
      }),
      { DEFAULT_GROUP_ID: 'proj-a' },
    );
    expect(clearPassBlocked.status).toBe(400);
    expect(((await clearPassBlocked.json()) as { code?: string }).code).toBe(
      'ADMIN_CREDENTIAL_REQUIRED',
    );

    // 1. Blank label / weak custom token rejected (H2) & Cache-Control: no-store on config & backup export
    const blankLabel = await app.fetch(
      new Request('http://localhost/api/config', {
        method: 'PUT',
        headers: adminHeaders,
        body: JSON.stringify({
          add_scoped_token: { label: '   ', role: 'readonly', allowed_groups: ['proj-a'] },
        }),
      }),
      env,
    );
    expect(blankLabel.status).toBe(400);

    const weakCustom = await app.fetch(
      new Request('http://localhost/api/config', {
        method: 'PUT',
        headers: adminHeaders,
        body: JSON.stringify({
          add_scoped_token: {
            label: 'Weak Custom',
            role: 'readonly',
            token: 'short-bad-token',
          },
        }),
      }),
      env,
    );
    expect(weakCustom.status).toBe(400);

    const cfgGet = await app.fetch(
      new Request('http://localhost/api/config', { headers: adminHeaders }),
      env,
    );
    expect(cfgGet.status).toBe(200);
    expect(cfgGet.headers.get('cache-control')).toContain('no-store');

    // Create scoped tokens for proj-a
    const roCreate = await app.fetch(
      new Request('http://localhost/api/config', {
        method: 'PUT',
        headers: adminHeaders,
        body: JSON.stringify({
          add_scoped_token: {
            label: 'RO Enc Test',
            role: 'readonly',
            allowed_groups: ['proj-a'],
          },
        }),
      }),
      env,
    );
    expect(roCreate.status).toBe(200);
    expect(roCreate.headers.get('cache-control')).toContain('no-store');
    const roToken = (
      (await roCreate.json()) as { created_scoped_token: { token: string } }
    ).created_scoped_token.token;

    const rwCreate = await app.fetch(
      new Request('http://localhost/api/config', {
        method: 'PUT',
        headers: adminHeaders,
        body: JSON.stringify({
          add_scoped_token: {
            label: 'RW Safe Enc Test',
            role: 'readwrite',
            allowed_groups: ['proj-a'],
            block_destructive: true,
          },
        }),
      }),
      env,
    );
    const rwToken = (
      (await rwCreate.json()) as { created_scoped_token: { token: string } }
    ).created_scoped_token.token;

    // 2. C1: Percent-encoded path bypasses MUST be rejected with 401/403
    for (const [path, method, token] of [
      ['/%61pi/config', 'GET', roToken],
      ['/api/%63onfig', 'GET', rwToken],
      ['/api/%70asscode', 'PUT', rwToken],
      ['/api/graph/%63lear', 'POST', rwToken],
      ['/api/health-audit/%63leanup', 'POST', rwToken],
      ['/api/nodes/%6derge', 'POST', rwToken],
      ['/api/jobs/%72eset', 'POST', rwToken],
    ] as Array<[string, string, string]>) {
      const r = await app.fetch(
        new Request(`http://localhost${path}`, {
          method,
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: method === 'GET' ? undefined : JSON.stringify({}),
        }),
        env,
      );
      expect(r.status).toBe(403);
    }

    // Also verify unauthenticated /%61pi/config is 401 (never falls through to static assets)
    const unauthEncoded = await app.fetch(new Request('http://localhost/%61pi/config'), env);
    expect(unauthEncoded.status).toBe(401);

    // 3. H1: block_destructive token blocked on /api/nodes/merge and /api/jobs/reset
    const rwMerge = await app.fetch(
      new Request('http://localhost/api/nodes/merge', {
        method: 'POST',
        headers: { Authorization: `Bearer ${rwToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ source_uuid: 'a', target_uuid: 'b' }),
      }),
      env,
    );
    expect(rwMerge.status).toBe(403);

    const rwResetJobs = await app.fetch(
      new Request('http://localhost/api/jobs/reset', {
        method: 'POST',
        headers: { Authorization: `Bearer ${rwToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ group_id: 'proj-a' }),
      }),
      env,
    );
    expect(rwResetJobs.status).toBe(403);

    // 4. C2: Cross-group UUID hijack via backup import (409) & episode ingest + opaque cross-group MCP errors
    const now = new Date();
    const oldDate = new Date(Date.now() - 120 * 86400 * 1000);
    await driver.saveEntityNode({
      uuid: 'node-b-owned',
      group_id: 'proj-b',
      name: 'B Owned Node',
      labels: ['Entity'],
      summary: 'Original B',
      attributes: {},
      name_embedding: null,
      created_at: now,
    });
    // Use a valid RFC 4122 UUID so POST /api/episodes passes Zod uuid() and truly hits core conflict guards!
    const epBUuid = '11111111-1111-4111-8111-111111111111';
    await driver.saveEpisodicNode({
      uuid: epBUuid,
      group_id: 'proj-b',
      name: 'B Episode',
      labels: [],
      source: 'text',
      source_description: '',
      content: 'Private B content',
      valid_at: now,
      created_at: now,
      entity_edges: [],
      episode_metadata: null,
    });

    const hijackImport = await app.fetch(
      new Request('http://localhost/api/backup/import', {
        method: 'POST',
        headers: { Authorization: `Bearer ${rwToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode: 'merge',
          backup: {
            format: 'graphiti-workers-backup/v1',
            exported_at: now.toISOString(),
            group_ids: ['proj-a'],
            graph: {
              entities: [
                {
                  uuid: 'node-b-owned',
                  group_id: 'proj-a',
                  name: 'Hijacked',
                  labels: ['Entity'],
                  summary: 'Overwritten',
                  attributes: {},
                  created_at: now.toISOString(),
                },
              ],
            },
          },
        }),
      }),
      env,
    );
    expect(hijackImport.status).toBe(409);
    expect((await driver.getEntityNodeByUuid('node-b-owned'))?.group_id).toBe('proj-b');

    // N4: Scoped token backup importing a saga pointing at a foreign-group episode MUST be rejected
    const sagaHijackImport = await app.fetch(
      new Request('http://localhost/api/backup/import', {
        method: 'POST',
        headers: { Authorization: `Bearer ${rwToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode: 'merge',
          backup: {
            format: 'graphiti-workers-backup/v1',
            exported_at: now.toISOString(),
            group_ids: ['proj-a'],
            graph: {
              sagas: [
                {
                  uuid: '22222222-2222-4222-8222-222222222222',
                  group_id: 'proj-a',
                  name: 'Sneaky Saga',
                  labels: ['Saga'],
                  summary: '',
                  first_episode_uuid: epBUuid,
                  last_episode_uuid: null,
                  last_summarized_at: null,
                  last_summarized_episode_valid_at: null,
                  created_at: now.toISOString(),
                },
              ],
            },
          },
        }),
      }),
      env,
    );
    expect(sagaHijackImport.status).toBe(403);

    // Episode cross-group UUID collision via POST /api/episodes (BOTH sync: true & sync: false) MUST hit conflict guard (409) without leaking proj-b
    for (const syncFlag of [true, false]) {
      const epHijack = await app.fetch(
        new Request('http://localhost/api/episodes', {
          method: 'POST',
          headers: { Authorization: `Bearer ${rwToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            uuid: epBUuid,
            name: 'Hijack Ep',
            episode_body: 'Attempt overwrite',
            group_id: 'proj-a',
            sync: syncFlag,
          }),
        }),
        env,
      );
      expect(epHijack.status).toBe(409);
      const epHijackBody = await epHijack.text();
      expect(epHijackBody).toContain('already belongs to another group');
      expect(epHijackBody).not.toContain('Invalid uuid');
      expect(epHijackBody).not.toContain('proj-b');
    }
    expect((await driver.getEpisodicNodeByUuid(epBUuid))?.group_id).toBe('proj-b');

    // Opaque MCP error for foreign episode UUID (correct plural `episode_uuids` parameter hitting server handler!)
    const foreignEpRead = await callMcpJsonRpc(
      app,
      env,
      {
        jsonrpc: '2.0',
        id: 777,
        method: 'tools/call',
        params: { name: 'get_episode_entities', arguments: { episode_uuids: [epBUuid] } },
      },
      roToken,
    );
    const foreignEpResult = foreignEpRead.json.result as {
      isError?: boolean;
      content?: Array<{ text: string }>;
    };
    expect(foreignEpResult?.isError).toBe(true);
    const foreignEpText = foreignEpResult?.content?.[0]?.text ?? '';
    expect(foreignEpText).toContain('not found');
    expect(foreignEpText).not.toContain('proj-b');

    // N2: REST UUID endpoints return opaque 404 (never 403 leaking foreign group_id)
    const restForeignEp = await app.fetch(
      new Request(`http://localhost/api/episodes/${epBUuid}/entities`, {
        headers: { Authorization: `Bearer ${roToken}` },
      }),
      env,
    );
    expect(restForeignEp.status).toBe(404);
    expect(await restForeignEp.text()).not.toContain('proj-b');

    const restForeignNodePut = await app.fetch(
      new Request('http://localhost/api/nodes/node-b-owned', {
        method: 'PUT',
        headers: { Authorization: `Bearer ${rwToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Renamed' }),
      }),
      env,
    );
    expect(restForeignNodePut.status).toBe(404);
    expect(await restForeignNodePut.text()).not.toContain('proj-b');

    // 5. M1: Selective health-audit cleanup MUST NOT delete active connected nodes or active edges!
    await driver.saveEntityNode({
      uuid: 'alive-1',
      group_id: 'proj-a',
      name: 'Alive1',
      labels: ['Entity'],
      summary: '',
      attributes: {},
      name_embedding: null,
      created_at: now,
    });
    await driver.saveEntityNode({
      uuid: 'alive-2',
      group_id: 'proj-a',
      name: 'Alive2',
      labels: ['Entity'],
      summary: '',
      attributes: {},
      name_embedding: null,
      created_at: now,
    });
    await driver.saveEntityEdge({
      uuid: 'alive-edge',
      group_id: 'proj-a',
      source_node_uuid: 'alive-1',
      target_node_uuid: 'alive-2',
      name: 'LINKS',
      fact: 'Alive1 links Alive2',
      fact_embedding: null,
      episodes: [],
      attributes: {},
      created_at: now,
      valid_at: now,
      invalid_at: null,
      expired_at: null,
      reference_time: now,
    });

    const wrongNodeClean = await app.fetch(
      new Request('http://localhost/api/health-audit/cleanup', {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ action: 'delete_orphan_nodes', uuids: ['alive-1'] }),
      }),
      env,
    );
    expect(wrongNodeClean.status).toBe(200);
    expect(((await wrongNodeClean.json()) as { affected_count: number }).affected_count).toBe(0);
    expect(await driver.getEntityNodeByUuid('alive-1')).not.toBeNull();

    const wrongEdgeClean = await app.fetch(
      new Request('http://localhost/api/health-audit/cleanup', {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ action: 'delete_invalidated_edges', uuids: ['alive-edge'] }),
      }),
      env,
    );
    expect(wrongEdgeClean.status).toBe(200);
    expect(((await wrongEdgeClean.json()) as { affected_count: number }).affected_count).toBe(0);
    expect(await driver.getEntityEdgeByUuid('alive-edge')).not.toBeNull();

    // 6. Stale skill audit MUST NOT flag a skill whose last_used_at is old but updated_at is fresh
    await driver.restoreSkillSnapshot({
      uuid: 'freshly-revised-skill',
      group_id: 'proj-a',
      slug: 'freshly-revised-skill',
      name: 'Freshly Revised',
      description: 'Updated today',
      triggers: [],
      tags: [],
      content: 'Fresh steps',
      version: 2,
      changelog: 'Refreshed today',
      history: [],
      status: 'active',
      use_count: 1,
      success_count: 1,
      failure_count: 0,
      last_used_at: oldDate,
      embedding: null,
      created_at: oldDate,
      updated_at: now,
    });
    const freshAudit = await driver.getMemoryHealthReport(['proj-a'], 30);
    expect(freshAudit.stale_skills.some((s) => s.uuid === 'freshly-revised-skill')).toBe(false);

    // 7. D1/D2: Lossless idempotent backup import & replace_groups clearing stale learning assets
    for (let i = 0; i < 4; i++) {
      await driver.upsertPitfall({
        group_id: 'proj-a',
        slug: 'hit-five-pit',
        title: 'Repeated Pitfall',
        symptom: 'S',
        root_cause: 'R',
        anti_pattern: 'A',
        correct_pattern: 'C',
      });
    }
    await driver.upsertDesignBlueprint({
      group_id: 'proj-a',
      slug: 'ver-two-bp',
      title: 'BP v1',
      context: 'C',
      decision: 'D1',
    });
    await driver.upsertDesignBlueprint({
      group_id: 'proj-a',
      slug: 'ver-two-bp',
      title: 'BP v2',
      context: 'C',
      decision: 'D2',
    });
    await driver.upsertUserProfileTrait({
      group_id: 'proj-a',
      category: 'preference',
      trait_key: 'style',
      trait_value: 'concise',
    });
    await driver.upsertUserProfileTrait({
      group_id: 'proj-a',
      category: 'preference',
      trait_key: 'style',
      trait_value: 'concise',
    });

    const expRes = await app.fetch(
      new Request('http://localhost/api/backup/export?group_id=proj-a', { headers: adminHeaders }),
      env,
    );
    expect(expRes.status).toBe(200);
    expect(expRes.headers.get('cache-control')).toContain('no-store');
    const snapshot = (await expRes.json()) as Record<string, unknown>;

    const targetDriver = new InMemoryMySQL57Driver();
    await targetDriver.upsertPitfall({
      group_id: 'proj-a',
      slug: 'stale-target-pit',
      title: 'Should vanish on replace_groups',
      symptom: 'Old',
      root_cause: 'Old',
      anti_pattern: 'Old',
      correct_pattern: 'Old',
    });
    await targetDriver.saveOntologyConfig({
      group_id: 'proj-a',
      entity_types: [{ name: 'StaleType', description: 'Old ontology' }],
      edge_types: [],
      edge_type_map: [],
      updated_at: now,
    });
    const targetApp = createApp({
      driver: targetDriver,
      llmClient: new MockLLM(),
      embedder: new MockEmbedder(),
      configStore,
    });

    // Invalid ontology identifier inside backup payload MUST be rejected with 400 (strict BackupOntologySchema)
    const badOntologyRes = await targetApp.fetch(
      new Request('http://localhost/api/backup/import', {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({
          mode: 'merge',
          backup: {
            format: 'graphiti-workers-backup/v1',
            exported_at: now.toISOString(),
            group_ids: ['proj-a'],
            graph: {
              ontologies: [
                {
                  group_id: 'proj-a',
                  entity_types: [{ name: 'bad name!', description: '' }],
                  edge_types: [],
                  edge_type_map: [],
                  updated_at: now.toISOString(),
                },
              ],
            },
          },
        }),
      }),
      env,
    );
    expect(badOntologyRes.status).toBe(400);

    // Import twice with merge: counters MUST stay exact (hit_count=4, version=2, evidence_count=2)
    for (let attempt = 0; attempt < 2; attempt++) {
      const imp = await targetApp.fetch(
        new Request('http://localhost/api/backup/import', {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ backup: snapshot, mode: 'merge' }),
        }),
        env,
      );
      expect(imp.status).toBe(200);
    }
    const importedPit = (await targetDriver.listPitfalls(['proj-a'], 'all', 20)).find(
      (p) => p.slug === 'hit-five-pit',
    );
    const importedBp = (await targetDriver.listDesignBlueprints(['proj-a'], 'all', 20)).find(
      (b) => b.slug === 'ver-two-bp',
    );
    const importedTrait = (await targetDriver.listUserProfileTraits(['proj-a'], null)).find(
      (t) => t.trait_key === 'style',
    );
    expect(importedPit?.hit_count).toBe(4);
    expect(importedBp?.version).toBe(2);
    expect(importedTrait?.evidence_count).toBe(2);
    // Stale target pitfall still exists after merge
    expect(
      (await targetDriver.listPitfalls(['proj-a'], 'all', 20)).some(
        (p) => p.slug === 'stale-target-pit',
      ),
    ).toBe(true);

    // Now import with replace_groups: stale target pitfall & stale ontology MUST be cleared!
    const rep = await targetApp.fetch(
      new Request('http://localhost/api/backup/import', {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ backup: snapshot, mode: 'replace_groups' }),
      }),
      env,
    );
    expect(rep.status).toBe(200);
    expect(
      (await targetDriver.listPitfalls(['proj-a'], 'all', 20)).some(
        (p) => p.slug === 'stale-target-pit',
      ),
    ).toBe(false);
    expect(await targetDriver.getOntologyConfig('proj-a')).toBeNull();
    expect(
      (await targetDriver.listPitfalls(['proj-a'], 'all', 20)).find(
        (p) => p.slug === 'hit-five-pit',
      )?.hit_count,
    ).toBe(4);

    // 8. D3: mergeEntityNodes preserves active vs invalidated edge separation & episode provenance
    await driver.saveEpisodicNode({
      uuid: 'ep-merge-check',
      group_id: 'proj-a',
      name: 'Merge Ep',
      labels: [],
      source: 'text',
      source_description: '',
      content: 'Check provenance',
      valid_at: now,
      created_at: now,
      entity_edges: ['e-merge-dup', 'e-merge-self', 'e-merge-invalid'],
      episode_metadata: null,
    });
    await driver.saveEntityNode({
      uuid: 'm-src',
      group_id: 'proj-a',
      name: 'MSrc',
      labels: ['Entity'],
      summary: '',
      attributes: {},
      name_embedding: null,
      created_at: now,
    });
    await driver.saveEntityNode({
      uuid: 'm-tgt',
      group_id: 'proj-a',
      name: 'MTgt',
      labels: ['Entity'],
      summary: '',
      attributes: {},
      name_embedding: null,
      created_at: now,
    });
    await driver.saveEntityNode({
      uuid: 'm-peer',
      group_id: 'proj-a',
      name: 'MPeer',
      labels: ['Entity'],
      summary: '',
      attributes: {},
      name_embedding: null,
      created_at: now,
    });
    await driver.saveEntityEdge({
      uuid: 'e-merge-existing',
      group_id: 'proj-a',
      source_node_uuid: 'm-tgt',
      target_node_uuid: 'm-peer',
      name: 'CALLS',
      fact: 'Calls peer',
      fact_embedding: null,
      episodes: ['ep-a1'],
      attributes: { keep: true },
      created_at: now,
      valid_at: now,
      invalid_at: null,
      expired_at: null,
      reference_time: now,
    });
    await driver.saveEntityEdge({
      uuid: 'e-merge-dup',
      group_id: 'proj-a',
      source_node_uuid: 'm-src',
      target_node_uuid: 'm-peer',
      name: 'CALLS',
      fact: 'Calls peer',
      fact_embedding: null,
      episodes: ['ep-merge-check'],
      attributes: { extra: 1 },
      created_at: oldDate,
      valid_at: oldDate,
      invalid_at: null,
      expired_at: null,
      reference_time: oldDate,
    });
    await driver.saveEntityEdge({
      uuid: 'e-merge-invalid',
      group_id: 'proj-a',
      source_node_uuid: 'm-src',
      target_node_uuid: 'm-peer',
      name: 'CALLS',
      fact: 'Calls peer',
      fact_embedding: null,
      episodes: ['ep-merge-check'],
      attributes: {},
      created_at: oldDate,
      valid_at: oldDate,
      invalid_at: now,
      expired_at: now,
      reference_time: oldDate,
    });
    await driver.saveEntityEdge({
      uuid: 'e-merge-self',
      group_id: 'proj-a',
      source_node_uuid: 'm-src',
      target_node_uuid: 'm-tgt',
      name: 'SAME_AS',
      fact: 'Self link',
      fact_embedding: null,
      episodes: ['ep-merge-check'],
      attributes: {},
      created_at: now,
      valid_at: now,
      invalid_at: null,
      expired_at: null,
      reference_time: now,
    });

    const mRes = await driver.mergeEntityNodes('m-src', 'm-tgt');
    expect(mRes.deduplicated_edges).toBe(1);
    expect(mRes.dropped_self_loops).toBe(1);
    // Invalidated edge was NOT merged into active edge; it was moved separately!
    expect(mRes.moved_edges).toBe(1);
    expect((await driver.getEntityEdgeByUuid('e-merge-invalid'))?.source_node_uuid).toBe('m-tgt');
    const keptEdge = await driver.getEntityEdgeByUuid('e-merge-existing');
    expect(keptEdge?.attributes).toEqual({ extra: 1, keep: true });
    expect(keptEdge?.valid_at?.getTime()).toBe(oldDate.getTime());
    const syncedEp = await driver.getEpisodicNodeByUuid('ep-merge-check');
    expect(syncedEp?.entity_edges).not.toContain('e-merge-self');
    expect(syncedEp?.entity_edges).not.toContain('e-merge-dup');
    expect(syncedEp?.entity_edges).toContain('e-merge-existing');
    expect(syncedEp?.entity_edges).toContain('e-merge-invalid');

    // 9. GET /api/jobs strips raw payload.content and exposes can_retry
    await driver.createIngestionJob({
      job_id: 'job-secret-body',
      group_id: 'proj-a',
      job_type: 'episode',
      status: 'failed',
      workflow_instance_id: null,
      payload: {
        name: 'Sensitive Body Job',
        content: 'FULL_PRIVATE_CONTENT_SHOULD_NOT_LIST',
        content_preview: 'FULL_PRIVATE_PREVIEW',
      },
      result: null,
      error_message: 'timeout',
      created_at: now,
      started_at: now,
      completed_at: now,
    });
    const jobsRes = await app.fetch(
      new Request('http://localhost/api/jobs?group_id=proj-a', { headers: adminHeaders }),
      env,
    );
    expect(jobsRes.status).toBe(200);
    const jobsJson = (await jobsRes.json()) as {
      jobs: Array<{ job_id: string; can_retry?: boolean; payload: Record<string, unknown> }>;
    };
    const listedJob = jobsJson.jobs.find((j) => j.job_id === 'job-secret-body');
    expect(listedJob?.can_retry).toBe(true);
    expect(listedJob?.payload.content).toBeUndefined();
    expect(listedJob?.payload.content_preview).toBe('FULL_PRIVATE_PREVIEW');
  });

  it('serves single-connection /api/bootstrap, authenticated database_configured hint, slim overview, SELECT-first D1, and zero-redundant-ping get_status', async () => {
    const driver = new InMemoryMySQL57Driver();
    const configStore = new InMemoryRuntimeConfigStore();
    const env: Env = {
      API_AUTH_TOKEN: 'admin-boot-token',
      DEFAULT_GROUP_ID: 'main',
    };
    const now = new Date('2026-12-02T10:00:00Z');
    await driver.saveEntityNode({
      uuid: 'boot-n-a',
      group_id: 'proj-a',
      name: 'AlphaNode',
      labels: ['Entity'],
      summary: 'A',
      name_embedding: null,
      attributes: {},
      created_at: now,
    });
    await driver.saveEntityNode({
      uuid: 'boot-n-b',
      group_id: 'proj-b',
      name: 'BetaNode',
      labels: ['Entity'],
      summary: 'B',
      name_embedding: null,
      attributes: {},
      created_at: now,
    });
    for (let i = 0; i < 4; i++) {
      await driver.saveEpisodicNode({
        uuid: `boot-ep-${i}`,
        group_id: 'proj-a',
        name: `Ep ${i}`,
        labels: ['Episodic'],
        source: 'text',
        source_description: 'test',
        content: `Episode body ${i}`,
        valid_at: new Date(now.getTime() + i * 1000),
        created_at: new Date(now.getTime() + i * 1000),
        entity_edges: [],
        episode_metadata: {},
      });
    }
    await driver.upsertSkill({
      group_id: 'proj-a',
      slug: 'deploy-fast',
      name: 'Deploy Fast',
      description: 'Fast deploy playbook',
      content: 'Old step 1',
      triggers: ['deploy'],
      tags: ['程序架构'],
      changelog: 'v1',
      status: 'active',
    });
    await driver.upsertSkill({
      group_id: 'proj-a',
      slug: 'deploy-fast',
      name: 'Deploy Fast',
      description: 'Fast deploy playbook',
      content: 'Step 1\nStep 2',
      triggers: ['deploy'],
      tags: ['程序架构'],
      changelog: 'v2',
      status: 'active',
    });
    // Also seed proj-b active & deprecated skills to verify scoped learning_stats isolation & total_skills vs active_skills
    await driver.upsertSkill({
      group_id: 'proj-b',
      slug: 'beta-active',
      name: 'Beta Active',
      description: 'Beta playbook',
      content: 'Beta body',
      triggers: ['beta'],
      tags: ['后台设计'],
      changelog: 'v1',
      status: 'active',
    });
    await driver.upsertSkill({
      group_id: 'proj-b',
      slug: 'beta-legacy',
      name: 'Beta Legacy',
      description: 'Old deprecated playbook',
      content: 'Deprecated body',
      triggers: ['legacy'],
      tags: ['后台设计'],
      changelog: 'v1',
      status: 'deprecated',
    });

    // Spy on driver calls to verify single-connection bootstrap & zero redundant ping/countSkills/listGroupIds
    let pingCalls = 0;
    let listGroupCalls = 0;
    let countSkillCalls = 0;
    const spiedDriver = Object.create(driver) as InMemoryMySQL57Driver;
    spiedDriver.ping = async () => {
      pingCalls++;
      return driver.ping();
    };
    spiedDriver.listGroupIds = async () => {
      listGroupCalls++;
      return driver.listGroupIds();
    };
    spiedDriver.countSkills = async (...args: Parameters<InMemoryMySQL57Driver['countSkills']>) => {
      countSkillCalls++;
      return driver.countSkills(...args);
    };

    const app = createApp({
      driver: spiedDriver,
      configStore,
      llmClient: new MockLLM(),
      embedder: new MockEmbedder(),
    });
    const adminHeaders = { Authorization: 'Bearer admin-boot-token' };

    // 1. GET /api/passcode/status hides database_configured from unauthenticated callers, exposes it once authenticated
    //    and GET /api/bootstrap rejects unauthenticated requests with 401
    const unauthBoot = await app.fetch(new Request('http://localhost/api/bootstrap'), env);
    expect(unauthBoot.status).toBe(401);

    const unauthPass = await app.fetch(new Request('http://localhost/api/passcode/status'), env);
    expect(unauthPass.status).toBe(200);
    const unauthJson = (await unauthPass.json()) as Record<string, unknown>;
    expect(unauthJson.authenticated).toBe(false);
    expect(unauthJson.database_configured).toBeUndefined();

    const authPass = await app.fetch(
      new Request('http://localhost/api/passcode/status', { headers: adminHeaders }),
      env,
    );
    expect(authPass.status).toBe(200);
    const authJson = (await authPass.json()) as Record<string, unknown>;
    expect(authJson.authenticated).toBe(true);
    expect(authJson.database_configured).toBe(true);

    // 2. GET /api/bootstrap returns status + snapshot (honoring episode_limit) + learning_stats in 1 listGroupIds & 0 ping calls
    const bootRes = await app.fetch(
      new Request('http://localhost/api/bootstrap?group_id=__all__&limit=250&episode_limit=2', {
        headers: adminHeaders,
      }),
      env,
    );
    expect(bootRes.status).toBe(200);
    const bootJson = (await bootRes.json()) as {
      status: { status: string; groups: string[] };
      snapshot: { nodes: Array<{ uuid: string }>; episodes: Array<{ uuid: string }> };
      learning_stats: { total_skills: number; active_skills: number };
    };
    expect(bootJson.status.status).toBe('ok');
    expect(bootJson.status.groups).toEqual(['proj-a', 'proj-b']);
    expect(bootJson.snapshot.nodes).toHaveLength(2);
    expect(bootJson.snapshot.episodes).toHaveLength(2);
    expect(bootJson.learning_stats.total_skills).toBe(3);
    expect(bootJson.learning_stats.active_skills).toBe(2);
    expect(listGroupCalls).toBe(1);
    expect(pingCalls).toBe(0);

    // 3. Scoped token isolation on GET /api/bootstrap (groups, snapshot AND learning_stats)
    const addScopedRes = await app.fetch(
      new Request('http://localhost/api/config', {
        method: 'PUT',
        headers: { ...adminHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          add_scoped_token: {
            id: 'tok-proj-a',
            label: 'Proj A Only',
            token: 'gw_tok_proj_a_bootstrap_test_token_0001',
            role: 'readonly',
            allowed_groups: ['proj-a'],
            block_destructive: true,
          },
        }),
      }),
      env,
    );
    expect(addScopedRes.status).toBe(200);
    const scopedHeaders = { Authorization: 'Bearer gw_tok_proj_a_bootstrap_test_token_0001' };
    const scopedDenied = await app.fetch(
      new Request('http://localhost/api/bootstrap?group_id=proj-b', { headers: scopedHeaders }),
      env,
    );
    expect(scopedDenied.status).toBe(403);
    const scopedOk = await app.fetch(
      new Request('http://localhost/api/bootstrap?group_id=__all__', { headers: scopedHeaders }),
      env,
    );
    expect(scopedOk.status).toBe(200);
    const scopedJson = (await scopedOk.json()) as {
      status: { groups: string[] };
      snapshot: { nodes: Array<{ group_id: string }> };
      learning_stats: { total_skills: number; active_skills: number };
    };
    expect(scopedJson.status.groups).toEqual(['proj-a']);
    expect(scopedJson.snapshot.nodes.every((n) => n.group_id === 'proj-a')).toBe(true);
    expect(scopedJson.learning_stats.total_skills).toBe(1);
    expect(scopedJson.learning_stats.active_skills).toBe(1);

    // 3b. Passcode-enabled mode: unauthenticated /api/passcode/status hides database_configured,
    //     POST /api/passcode/verify & authenticated /api/passcode/status return it, and unauth /api/bootstrap -> 401
    const passEnableRes = await app.fetch(
      new Request('http://localhost/api/passcode', {
        method: 'PUT',
        headers: { ...adminHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ passcode: 'KnightPass2026!', remember_days: 7 }),
      }),
      env,
    );
    expect(passEnableRes.status).toBe(200);
    const lockedStatus = (await (
      await app.fetch(new Request('http://localhost/api/passcode/status'), env)
    ).json()) as Record<string, unknown>;
    expect(lockedStatus.enabled).toBe(true);
    expect(lockedStatus.authenticated).toBe(false);
    expect(lockedStatus.database_configured).toBeUndefined();

    const verifyRes = await app.fetch(
      new Request('http://localhost/api/passcode/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ passcode: 'KnightPass2026!' }),
      }),
      env,
    );
    expect(verifyRes.status).toBe(200);
    const verifyJson = (await verifyRes.json()) as {
      authenticated: boolean;
      session_token: string;
      database_configured?: boolean;
      config_store_backend?: string;
    };
    expect(verifyJson.authenticated).toBe(true);
    expect(verifyJson.database_configured).toBe(true);
    expect(verifyJson.config_store_backend).toBe('memory');

    const lockedBoot = await app.fetch(
      new Request('http://localhost/api/bootstrap', { headers: adminHeaders }),
      env,
    );
    expect(lockedBoot.status).toBe(401);

    const unlockedPassStatus = (await (
      await app.fetch(
        new Request('http://localhost/api/passcode/status', {
          headers: { [PASSCODE_SESSION_HEADER]: verifyJson.session_token },
        }),
        env,
      )
    ).json()) as Record<string, unknown>;
    expect(unlockedPassStatus.authenticated).toBe(true);
    expect(unlockedPassStatus.database_configured).toBe(true);

    const unlockedBoot = await app.fetch(
      new Request('http://localhost/api/bootstrap', {
        headers: { [PASSCODE_SESSION_HEADER]: verifyJson.session_token },
      }),
      env,
    );
    expect(unlockedBoot.status).toBe(200);

    // Disable passcode again so subsequent Bearer-token checks stay independent
    const passDisableRes = await app.fetch(
      new Request('http://localhost/api/passcode', {
        method: 'PUT',
        headers: {
          ...adminHeaders,
          [PASSCODE_SESSION_HEADER]: verifyJson.session_token,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ clear_passcode: true }),
      }),
      env,
    );
    expect(passDisableRes.status).toBe(200);

    // 4. GET /api/learning/overview?include_history=false omits history and skips duplicate countSkills(); default keeps history
    //    and skills_total reflects stats.total_skills (including deprecated skills)
    const slimOverviewRes = await app.fetch(
      new Request('http://localhost/api/learning/overview?group_id=__all__&include_history=false', {
        headers: adminHeaders,
      }),
      env,
    );
    expect(slimOverviewRes.status).toBe(200);
    const slimOverview = (await slimOverviewRes.json()) as {
      skills_total: number;
      stats: { total_skills: number; active_skills: number };
      skills: Array<{ slug: string; content?: string; history?: unknown }>;
    };
    expect(slimOverview.skills_total).toBe(3);
    expect(slimOverview.stats.total_skills).toBe(3);
    expect(slimOverview.stats.active_skills).toBe(2);
    const deploySlim = slimOverview.skills.find((s) => s.slug === 'deploy-fast')!;
    expect(deploySlim.content).toBe('Step 1\nStep 2');
    expect(deploySlim.history).toBeUndefined();
    expect(countSkillCalls).toBe(0);

    const fullOverviewRes = await app.fetch(
      new Request('http://localhost/api/learning/overview?group_id=__all__', {
        headers: adminHeaders,
      }),
      env,
    );
    const fullOverview = (await fullOverviewRes.json()) as {
      skills: Array<{ slug: string; history?: Array<{ version: number }> }>;
    };
    expect(fullOverview.skills.find((s) => s.slug === 'deploy-fast')!.history).toHaveLength(1);

    // 5. GET /api/bootstrap & /api/passcode/status gracefully report unconfigured DB & keep scoped snapshot.group_ids bounded
    const unconfStore = new InMemoryRuntimeConfigStore();
    const unconfApp = createApp({ configStore: unconfStore });
    await unconfApp.fetch(
      new Request('http://localhost/api/config', {
        method: 'PUT',
        headers: { ...adminHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          add_scoped_token: {
            id: 'tok-unconf-a',
            label: 'Unconf Proj A',
            token: 'gw_tok_unconf_proj_a_bootstrap_00001',
            role: 'readonly',
            allowed_groups: ['proj-a'],
            block_destructive: true,
          },
        }),
      }),
      env,
    );
    const unconfPass = await unconfApp.fetch(
      new Request('http://localhost/api/passcode/status', { headers: adminHeaders }),
      env,
    );
    expect(((await unconfPass.json()) as Record<string, unknown>).database_configured).toBe(false);
    const unconfRes = await unconfApp.fetch(
      new Request('http://localhost/api/bootstrap', {
        headers: { Authorization: 'Bearer gw_tok_unconf_proj_a_bootstrap_00001' },
      }),
      env,
    );
    expect(unconfRes.status).toBe(200);
    const unconfJson = (await unconfRes.json()) as {
      status: { status: string; database: { configured: boolean; connected: boolean } };
      snapshot: { group_ids: string[]; nodes: unknown[] };
      learning_stats: { total_skills: number };
    };
    expect(unconfJson.status.status).toBe('error');
    expect(unconfJson.status.database.configured).toBe(false);
    expect(unconfJson.status.database.connected).toBe(false);
    expect(unconfJson.snapshot.group_ids).toEqual(['proj-a']);
    expect(unconfJson.snapshot.nodes).toEqual([]);
    expect(unconfJson.learning_stats.total_skills).toBe(0);

    // 6. MCP get_status, GET /api/status, and GET /api/bootstrap handle healthy, ER_NO_SUCH_TABLE, probe failure, and mid-request disconnect
    pingCalls = 0;
    const mcpOk = await callMcpJsonRpc(
      app,
      env,
      {
        jsonrpc: '2.0',
        id: 9101,
        method: 'tools/call',
        params: { name: 'get_status', arguments: {} },
      },
      'admin-boot-token',
    );
    const mcpOkText = (mcpOk.json.result as { content: Array<{ text: string }> }).content[0]!.text;
    expect(mcpOkText).toContain('"status": "ok"');
    expect(pingCalls).toBe(0);

    let freshPingCalls = 0;
    let freshSnapCalls = 0;
    let freshStatsCalls = 0;
    const freshDbDriver = Object.create(driver) as InMemoryMySQL57Driver;
    freshDbDriver.listGroupIds = async () => {
      const err = new Error("Table 'db.entity_nodes' doesn't exist") as Error & { code?: string; errno?: number };
      err.code = 'ER_NO_SUCH_TABLE';
      err.errno = 1146;
      throw err;
    };
    freshDbDriver.getGraphSnapshot = async () => {
      freshSnapCalls++;
      return driver.getGraphSnapshot(null);
    };
    freshDbDriver.getLearningStats = async () => {
      freshStatsCalls++;
      const err = new Error("Table 'db.agent_skills' doesn't exist") as Error & { code?: string; errno?: number };
      err.code = 'ER_NO_SUCH_TABLE';
      err.errno = 1146;
      throw err;
    };
    freshDbDriver.ping = async () => {
      freshPingCalls++;
      return true;
    };
    const freshApp = createApp({ driver: freshDbDriver, configStore });
    const mcpFresh = await callMcpJsonRpc(
      freshApp,
      env,
      {
        jsonrpc: '2.0',
        id: 9102,
        method: 'tools/call',
        params: { name: 'get_status', arguments: {} },
      },
      'admin-boot-token',
    );
    const mcpFreshText = (mcpFresh.json.result as { content: Array<{ text: string }> }).content[0]!.text;
    expect(mcpFreshText).toContain('"status": "ok"');
    expect(freshPingCalls).toBe(1);
    expect(freshStatsCalls).toBe(1);

    // REST /api/bootstrap & /api/status on uninitialized fresh DB fall back to ping() and skip graph/stats reads
    freshPingCalls = 0;
    freshSnapCalls = 0;
    freshStatsCalls = 0;
    const freshBootRes = await freshApp.fetch(
      new Request('http://localhost/api/bootstrap', { headers: adminHeaders }),
      env,
    );
    const freshBootJson = (await freshBootRes.json()) as { status: { status: string; database: { connected: boolean } } };
    expect(freshBootJson.status.status).toBe('ok');
    expect(freshBootJson.status.database.connected).toBe(true);
    expect(freshPingCalls).toBe(1);
    expect(freshSnapCalls).toBe(0);
    expect(freshStatsCalls).toBe(0);

    const freshStatusRes = await freshApp.fetch(
      new Request('http://localhost/api/status', { headers: adminHeaders }),
      env,
    );
    expect(((await freshStatusRes.json()) as { status: string }).status).toBe('ok');
    expect(freshPingCalls).toBe(2);

    // Connection error during probe -> redacted error without calling ping()
    let probeErrPings = 0;
    const errProbeDriver = Object.create(driver) as InMemoryMySQL57Driver;
    errProbeDriver.listGroupIds = async () => {
      throw new Error('ETIMEDOUT mysql://root:probe_secret_999@db.example:3306/prod');
    };
    errProbeDriver.ping = async () => {
      probeErrPings++;
      return true;
    };
    const errProbeApp = createApp({ driver: errProbeDriver, configStore });
    const errProbeBoot = (await (
      await errProbeApp.fetch(new Request('http://localhost/api/bootstrap', { headers: adminHeaders }), env)
    ).json()) as { status: { status: string; database: { connected: boolean; error: string } } };
    expect(errProbeBoot.status.status).toBe('error');
    expect(errProbeBoot.status.database.connected).toBe(false);
    expect(errProbeBoot.status.database.error).not.toContain('probe_secret_999');
    expect(errProbeBoot.status.database.error).toContain('****');
    expect(probeErrPings).toBe(0);

    // Mid-bootstrap disconnect after listGroupIds() succeeds -> MUST NOT swallow error or report status:'ok'
    const midDropDriver = Object.create(driver) as InMemoryMySQL57Driver;
    midDropDriver.listGroupIds = async () => ['proj-a'];
    midDropDriver.getGraphSnapshot = async () => {
      throw new Error('PROTOCOL_CONNECTION_LOST mysql://root:drop_secret_888@db.example:3306/prod');
    };
    const midDropApp = createApp({ driver: midDropDriver, configStore });
    const midDropBoot = (await (
      await midDropApp.fetch(new Request('http://localhost/api/bootstrap', { headers: adminHeaders }), env)
    ).json()) as { status: { status: string; database: { connected: boolean; error: string } } };
    expect(midDropBoot.status.status).toBe('error');
    expect(midDropBoot.status.database.connected).toBe(false);
    expect(midDropBoot.status.database.error).not.toContain('drop_secret_888');
    expect(midDropBoot.status.database.error).toContain('****');

    // 7. readRuntimeConfig SELECT-first on D1 skips cold-start DDL, forbids db.exec(), AND self-heals if table is later dropped in same isolate
    let tableExists = true;
    const d1Sqls: string[] = [];
    const selfHealD1: D1DatabaseLike = {
      exec: async () => {
        throw new Error('D1 exec() must not be called for DDL');
      },
      prepare(sql: string): D1PreparedStatementLike {
        d1Sqls.push(sql);
        const stmt: D1PreparedStatementLike = {
          bind: () => stmt,
          first: async <T = Record<string, unknown>>() => {
            if (!tableExists) {
              throw new Error('D1_ERROR', { cause: new Error('SQLITE_ERROR: no such table: runtime_config') });
            }
            return ({ value_json: JSON.stringify({ default_group_id: 'fast-d1' }) }) as T;
          },
          run: async () => {
            if (sql.includes('CREATE TABLE IF NOT EXISTS runtime_config')) {
              tableExists = true;
            }
            return { success: true };
          },
        };
        return stmt;
      },
    };
    const fastCfg = await readRuntimeConfig({ CONFIG_DB: selfHealD1 });
    expect(fastCfg.stored.default_group_id).toBe('fast-d1');
    expect(d1Sqls).toHaveLength(1);
    expect(d1Sqls[0]).toContain('SELECT value_json FROM runtime_config');
    expect(d1Sqls.some((s) => s.includes('CREATE TABLE'))).toBe(false);

    // Simulate table dropped after same isolate cached d1Initialized -> must evict cache, recreate table via prepare().run(), and succeed
    tableExists = false;
    const healedCfg = await readRuntimeConfig({ CONFIG_DB: selfHealD1 });
    expect(healedCfg.stored.default_group_id).toBe('fast-d1');
    expect(tableExists).toBe(true);
    expect(d1Sqls.some((s) => s.includes('CREATE TABLE IF NOT EXISTS runtime_config'))).toBe(true);
  });

  it('clears forgotten console passcode and console-stored API tokens once per CONSOLE_PASSCODE_RESET_TOKEN without affecting subsequent new credentials or other settings', async () => {
    const driver = new InMemoryMySQL57Driver();
    const store = new InMemoryRuntimeConfigStore();
    await store.save({
      mysql_host: 'db.keep-me.internal',
      mysql_port: 3306,
      mysql_database: 'graphiti',
      mysql_user: 'admin',
      mysql_password: 'secret-pw',
      api_auth_token: 'forgotten-api-token-1',
      add_scoped_token: {
        label: 'old-scoped',
        role: 'readonly',
        allowed_groups: ['main'],
        block_destructive: true,
        token: 'gw_tok_oldscopedtoken123456789012',
      },
    });

    const app = createApp({ driver, configStore: store });
    const baseEnv: Env = { DEFAULT_GROUP_ID: 'main' };

    // 1. Enable passcode (authorized with primary token first) and confirm edge HTML + API are locked (401)
    const setRes = await app.fetch(
      new Request('http://localhost/api/passcode', {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer forgotten-api-token-1',
        },
        body: JSON.stringify({ passcode: 'forgotten-pass-1', remember_days: 7 }),
      }),
      baseEnv,
    );
    expect(setRes.status).toBe(200);

    const lockedRoot = await app.fetch(new Request('http://localhost/'), baseEnv);
    expect(lockedRoot.status).toBe(401);
    const lockedCfg = await app.fetch(new Request('http://localhost/api/config'), baseEnv);
    expect(lockedCfg.status).toBe(401);

    // 2. Deploy with CONSOLE_PASSCODE_RESET_TOKEN -> first visit clears passcode + stored API tokens & preserves MySQL settings
    const resetEnv1: Env = { ...baseEnv, CONSOLE_PASSCODE_RESET_TOKEN: 'reset-v1' };
    const unlockedRoot = await app.fetch(new Request('http://localhost/'), resetEnv1);
    expect(unlockedRoot.status).toBe(200);

    const cfgAfterReset = await app.fetch(new Request('http://localhost/api/config'), resetEnv1);
    expect(cfgAfterReset.status).toBe(200);
    const cfgJson = (await cfgAfterReset.json()) as {
      has_console_passcode: boolean;
      has_api_auth_token: boolean;
      scoped_api_tokens: unknown[];
      mysql_host: string;
    };
    expect(cfgJson.has_console_passcode).toBe(false);
    expect(cfgJson.has_api_auth_token).toBe(false);
    expect(cfgJson.scoped_api_tokens).toEqual([]);
    expect(cfgJson.mysql_host).toBe('db.keep-me.internal');

    // 3. Setting a brand-new passcode and API token while the same reset token remains in env MUST stay active
    const setTokenRes = await app.fetch(
      new Request('http://localhost/api/config', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ api_auth_token: 'brand-new-api-token-2' }),
      }),
      resetEnv1,
    );
    expect(setTokenRes.status).toBe(200);

    const setRes2 = await app.fetch(
      new Request('http://localhost/api/passcode', {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer brand-new-api-token-2',
        },
        body: JSON.stringify({ passcode: 'brand-new-pass-2', remember_days: 7 }),
      }),
      resetEnv1,
    );
    expect(setRes2.status).toBe(200);

    const stillLockedRoot = await app.fetch(new Request('http://localhost/'), resetEnv1);
    expect(stillLockedRoot.status).toBe(401);
    const stillLockedCfg = await app.fetch(new Request('http://localhost/api/config'), resetEnv1);
    expect(stillLockedCfg.status).toBe(401);

    // 4. Rotating CONSOLE_PASSCODE_RESET_TOKEN to a new value clears both the new passcode and API token once again
    const resetEnv2: Env = { ...baseEnv, CONSOLE_PASSCODE_RESET_TOKEN: 'reset-v2' };
    const unlockedAgain = await app.fetch(new Request('http://localhost/api/config'), resetEnv2);
    expect(unlockedAgain.status).toBe(200);
    const unlockedJson = (await unlockedAgain.json()) as {
      has_console_passcode: boolean;
      has_api_auth_token: boolean;
    };
    expect(unlockedJson.has_console_passcode).toBe(false);
    expect(unlockedJson.has_api_auth_token).toBe(false);
  });
});
