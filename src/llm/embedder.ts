/**
 * OpenAI-compatible EmbedderClient + optional Cloudflare Workers AI binding EmbedderClient.
 */

import { recordWorkersAiUsage } from '../runtime/config-store.js';
import type { Env, WorkersAIBinding } from '../types/env.js';
import { getEmbeddingDim } from '../types/env.js';
import type { EmbedderClient } from './types.js';

interface OpenAIEmbeddingResponse {
  data?: Array<{ embedding: number[]; index: number }>;
  error?: { message?: string };
}

export interface OpenAIEmbedderConfig {
  apiKey: string;
  baseUrl: string;
  model: string;
  dim: number;
}

export class OpenAICompatibleEmbedder implements EmbedderClient {
  readonly model: string;
  readonly dim: number;
  private readonly apiKey: string;
  private readonly baseUrl: string;

  constructor(config: OpenAIEmbedderConfig) {
    if (!config.apiKey) {
      throw new Error('EMBEDDING_API_KEY (or OPENAI_API_KEY) is required for OpenAI embeddings');
    }
    this.apiKey = config.apiKey;
    this.baseUrl = (config.baseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '');
    this.model = config.model || 'text-embedding-3-small';
    this.dim = config.dim || 1536;
  }

  async create(input: string | string[]): Promise<number[]> {
    const text = Array.isArray(input) ? input.join(' ') : input;
    const [vec] = await this.createBatch([text]);
    if (!vec) throw new Error('Embedder returned no vector');
    return vec;
  }

  async createBatch(inputs: string[]): Promise<number[][]> {
    if (inputs.length === 0) return [];
    const cleaned = inputs.map((s) => s.replace(/\n/g, ' ').trim() || ' ');
    const results: number[][] = [];
    const batchSize = 64;

    for (let i = 0; i < cleaned.length; i += batchSize) {
      const slice = cleaned.slice(i, i + batchSize);
      const res = await fetch(`${this.baseUrl}/embeddings`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify({
          model: this.model,
          input: slice,
        }),
        signal: AbortSignal.timeout(25_000),
      });
      const data = (await res.json().catch(() => ({}))) as OpenAIEmbeddingResponse;
      if (!res.ok || !data.data) {
        throw new Error(
          `Embedding request failed (${res.status}): ${data.error?.message ?? res.statusText}`,
        );
      }
      const sorted = [...data.data].sort((a, b) => a.index - b.index);
      for (const item of sorted) {
        results.push(item.embedding);
      }
    }
    return results;
  }
}

export class WorkersAIEmbedder implements EmbedderClient {
  readonly model: string;
  readonly dim: number;
  private readonly ai: WorkersAIBinding;
  private readonly onUsage?: (texts: string[]) => Promise<void> | void;

  constructor(
    ai: WorkersAIBinding,
    model = '@cf/baai/bge-m3',
    dim = 1024,
    onUsage?: (texts: string[]) => Promise<void> | void,
  ) {
    this.ai = ai;
    this.model = model;
    this.dim = dim;
    this.onUsage = onUsage;
  }

  async create(input: string | string[]): Promise<number[]> {
    const text = Array.isArray(input) ? input.join(' ') : input;
    const [vec] = await this.createBatch([text]);
    if (!vec) throw new Error('Workers AI embedder returned no vector');
    return vec;
  }

  async createBatch(inputs: string[]): Promise<number[][]> {
    if (inputs.length === 0) return [];
    const cleaned = inputs.map((s) => s.replace(/\n/g, ' ').trim() || ' ');
    const results: number[][] = [];
    const batchSize = 32;

    for (let i = 0; i < cleaned.length; i += batchSize) {
      const slice = cleaned.slice(i, i + batchSize);
      const response = await this.ai.run(this.model, { text: slice });
      if (!response.data || response.data.length !== slice.length) {
        throw new Error('Workers AI returned unexpected embedding batch shape');
      }
      if (this.onUsage) {
        await Promise.resolve(this.onUsage(slice)).catch(() => {});
      }
      results.push(...response.data);
    }
    return results;
  }
}

export function hasEmbedder(env: Env): boolean {
  return Boolean(env.EMBEDDER_PROVIDER === 'workers_ai' ? env.AI :
    env.EMBEDDING_API_KEY?.trim() || env.OPENAI_API_KEY?.trim());
}

export function createEmbedderFromEnv(env: Env): EmbedderClient {
  if (env.EMBEDDER_PROVIDER === 'workers_ai') {
    if (!env.AI) throw new Error('当前 Worker 未绑定 Workers AI');
    const model = env.EMBEDDING_MODEL || '@cf/baai/bge-m3';
    return new WorkersAIEmbedder(env.AI, model, getEmbeddingDim(env), (slice) =>
      recordWorkersAiUsage(env, model, slice),
    );
  }
  return new OpenAICompatibleEmbedder({
    apiKey: env.EMBEDDING_API_KEY || env.OPENAI_API_KEY || '',
    baseUrl: env.EMBEDDING_BASE_URL || env.OPENAI_BASE_URL || 'https://api.openai.com/v1',
    model: env.EMBEDDING_MODEL || 'text-embedding-3-small',
    dim: getEmbeddingDim(env),
  });
}
