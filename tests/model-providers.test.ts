import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createApp } from '../src/app.js';
import { InMemoryMySQL57Driver } from '../src/driver/memory.js';
import { createRerankerFromEnv } from '../src/llm/reranker.js';
import { InMemoryRuntimeConfigStore, mergeRuntimeConfigWithEnv, resolveEffectiveEnv } from '../src/runtime/config-store.js';
import { createRequestService } from '../src/runtime/service.js';
import { WORKERS_LLM_MODELS } from '../src/types/ai-models.js';
import type { Env } from '../src/types/env.js';

const binding: NonNullable<Env['AI']> = {
  async run(_model, input) {
    if (input.text) return { data: [Array(1024).fill(0.01)] };
    return { choices: [{ message: { content: '{"reply":"OK"}' } }] };
  },
};

describe('model providers', () => {
  it('uses native chat and embedding on a fresh bound Worker, including the console probe', async () => {
    const env: Env = {
      AI: binding, LLM_MODEL: 'gpt-4.1-mini', EMBEDDER_PROVIDER: 'openai',
      EMBEDDING_MODEL: 'text-embedding-3-small', EMBEDDING_DIM: '1536',
    };
    const app = createApp({ configStore: new InMemoryRuntimeConfigStore() });
    const res = await app.fetch(new Request('https://local.test/api/config/test-llm', {
      method: 'POST', body: '{}',
    }), env);
    expect(await res.json()).toMatchObject({
      ok: true, llm: { model: WORKERS_LLM_MODELS[0], reply: 'OK' },
      embedding: { provider: 'workers_ai', model: '@cf/baai/bge-m3', configured_dim: 1024, actual_dim: 1024 },
    });
  });

  it('keeps legacy OpenAI settings, switches chat independently and never probes the old endpoint for reranking', async () => {
    const configStore = new InMemoryRuntimeConfigStore();
    const env: Env = { AI: binding, OPENAI_API_KEY: crypto.randomUUID() };
    await configStore.save({ llm_model: 'existing', embedding_model: 'existing-vector', embedding_dim: 512 });
    const old = await resolveEffectiveEnv(env, configStore);
    expect(old.env.LLM_PROVIDER).toBe('openai');
    const app = createApp({ configStore });
    const response = await app.fetch(new Request('https://local.test/api/config', {
      method: 'PUT', body: JSON.stringify({
        llm_provider: 'workers_ai', workers_llm_model: WORKERS_LLM_MODELS[1], embedder_provider: 'openai',
      }),
    }), env);
    expect(response.status).toBe(200);
    const raw = await response.text();
    expect(raw).not.toContain(env.OPENAI_API_KEY);
    expect(JSON.parse(raw)).toMatchObject({ config: {
      llm_provider: 'workers_ai', workers_llm_model: WORKERS_LLM_MODELS[1], llm_model: 'existing',
      embedder_provider: 'openai', embedding_model: 'existing-vector', embedding_dim: 512,
    } });
    const resolved = await resolveEffectiveEnv(env, configStore);
    const run = vi.fn(async (_model: string, _input: Record<string, unknown>) => ({
      response: { scores: [{ id: 0, score: 0.9 }] },
    }));
    const active = { ...resolved.env, AI: { run } };
    const { engine } = createRequestService(active, { driver: new InMemoryMySQL57Driver() });
    expect(engine.embedder?.model).toBe('existing-vector');
    const request = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected HTTP'));
    try {
      const ranker = createRerankerFromEnv(active, engine.llmClient);
      expect(await ranker.rank('query', ['hit'])).toEqual([['hit', 0.9]]);
      expect(request).not.toHaveBeenCalled();
      expect(run).toHaveBeenCalledWith(WORKERS_LLM_MODELS[1], expect.objectContaining({ messages: expect.any(Array) }));
    } finally {
      request.mockRestore();
    }
    await configStore.save({ llm_provider: 'openai' });
    const restored = await resolveEffectiveEnv(env, configStore);
    expect(restored.env.LLM_MODEL).toBe('existing');
    expect(restored.env.OPENAI_API_KEY).toBe(env.OPENAI_API_KEY);
  });

  it('restores the inactive vector model and dimensions after a persisted provider switch', async () => {
    const store = new InMemoryRuntimeConfigStore();
    await store.save({ embedding_model: 'custom-vector', embedding_dim: 512 });
    await store.save({ embedder_provider: 'workers_ai', embedding_model: '@cf/baai/bge-m3', embedding_dim: 1024 });
    const app = createApp({ configStore: store });
    const res = await app.fetch(new Request('https://local.test/api/config'), { AI: binding });
    expect(await res.json()).toMatchObject({
      alternate_embedding: { model: 'custom-vector', dim: 512 }, embedding_dim: 1024,
    });
    const restored = await store.save({ embedder_provider: 'openai' });
    expect(restored).toMatchObject({
      embedding_model: 'custom-vector', embedding_dim: 512,
      alternate_embedding: { model: '@cf/baai/bge-m3', dim: 1024 },
    });
  });

  it('validates model responses and uses the chosen model for small calls without a key', async () => {
    const run = vi.fn().mockResolvedValueOnce({ response: '{"count":"invalid"}' })
      .mockResolvedValueOnce({ choices: [{ message: { content: '{"count":3}' } }] });
    const { env } = mergeRuntimeConfigWithEnv({ AI: { run } }, {
      llm_provider: 'workers_ai', workers_llm_model: WORKERS_LLM_MODELS[1],
    }, true);
    const { engine } = createRequestService(env, { driver: new InMemoryMySQL57Driver() });
    const result = await engine.llmClient?.generateJson({
      schema: z.object({ count: z.number() }), schemaName: 'count', modelSize: 'small',
      messages: [{ role: 'user', content: 'Count three items' }],
    });
    expect(result).toEqual({ count: 3 });
    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls[1]?.[0]).toBe(WORKERS_LLM_MODELS[1]);
  });

  it('rejects missing bindings or unsupported models and never falls back to a stored key', async () => {
    const configStore = new InMemoryRuntimeConfigStore();
    const app = createApp({ configStore });
    const put = (body: unknown, env: Env) => app.fetch(new Request('https://local.test/api/config', {
      method: 'PUT', body: JSON.stringify(body),
    }), env);
    expect((await put({ llm_provider: 'workers_ai' }, {})).status).toBe(400);
    expect((await put({ workers_llm_model: '@cf/invalid' }, { AI: binding })).status).toBe(400);
    const { env } = mergeRuntimeConfigWithEnv({ OPENAI_API_KEY: crypto.randomUUID() }, {
      llm_provider: 'workers_ai', embedder_provider: 'workers_ai',
    }, true);
    const { engine } = createRequestService(env, { driver: new InMemoryMySQL57Driver() });
    expect(engine.llmClient).toBeNull();
    expect(engine.embedder).toBeNull();
  });
});
