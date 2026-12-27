/**
 * OpenAI-compatible CrossEncoder reranker (logprobs True/False scoring mirroring
 * upstream OpenAIRerankerClient, with automatic structured JSON score fallback for
 * OpenAI-compatible proxies that omit logprobs/logit_bias).
 */

import { z } from 'zod';
import type { Env } from '../types/env.js';
import type { CrossEncoderClient, LLMClient } from './types.js';

interface LogprobResponse {
  choices?: Array<{
    logprobs?: {
      content?: Array<{
        top_logprobs?: Array<{ token: string; logprob: number }>;
      }> | null;
    } | null;
    message?: { content?: string | null };
  }>;
}

const BatchRankSchema = z.object({
  scores: z.array(
    z.object({
      id: z.number().int(),
      score: z.number().min(0).max(1),
    }),
  ),
});

export class OpenAICompatibleReranker implements CrossEncoderClient {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly model: string;
  private readonly llmFallback: LLMClient | null;

  constructor(options: {
    apiKey: string;
    baseUrl: string;
    model: string;
    llmFallback?: LLMClient | null;
  }) {
    this.apiKey = options.apiKey;
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.model = options.model || 'gpt-4.1-mini';
    this.llmFallback = options.llmFallback ?? null;
  }

  async rank(query: string, passages: string[]): Promise<Array<[string, number]>> {
    if (passages.length === 0) return [];
    if (!this.apiKey) {
      if (this.llmFallback) return this.rankViaJsonBatch(query, passages, this.llmFallback);
      return passages.map((p) => [p, 0.5]);
    }

    // Probe ONLY the first passage for logprobs support to avoid burning Workers subrequests on unsupported proxies
    try {
      const firstScore = await this.scoreSingleLogprob(query, passages[0]!);
      const scored: Array<[string, number]> = [[passages[0]!, firstScore]];
      const batchSize = 5;
      for (let i = 1; i < passages.length; i += batchSize) {
        const slice = passages.slice(i, i + batchSize);
        const batchRes = await Promise.all(
          slice.map(async (passage) => {
            const score = await this.scoreSingleLogprob(query, passage);
            return [passage, score] as [string, number];
          }),
        );
        scored.push(...batchRes);
      }
      return scored.sort((a, b) => b[1] - a[1]);
    } catch {
      // Fallback: single batched JSON relevance call (works across DeepSeek, OpenRouter, etc.)
      if (this.llmFallback) {
        return this.rankViaJsonBatch(query, passages, this.llmFallback);
      }
      return passages.map((p) => [p, 0.5]);
    }
  }

  private async scoreSingleLogprob(query: string, passage: string): Promise<number> {
    const res = await fetch(`${this.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.apiKey}`,
      },
      signal: AbortSignal.timeout(20_000),
      body: JSON.stringify({
        model: this.model,
        temperature: 0,
        max_tokens: 1,
        logprobs: true,
        top_logprobs: 2,
        messages: [
          {
            role: 'system',
            content:
              'You are an expert tasked with determining whether the passage is relevant to the query',
          },
          {
            role: 'user',
            content: `Respond with "True" if PASSAGE is relevant to QUERY and "False" otherwise.\n<PASSAGE>\n${passage}\n</PASSAGE>\n<QUERY>\n${query}\n</QUERY>`,
          },
        ],
      }),
    });
    if (!res.ok) {
      throw new Error(`Logprob rerank unsupported (${res.status})`);
    }
    const data = (await res.json()) as LogprobResponse;
    const top = data.choices?.[0]?.logprobs?.content?.[0]?.top_logprobs;
    if (!top || top.length === 0) {
      throw new Error('No top_logprobs returned');
    }
    const first = top[0]!;
    const prob = Math.exp(first.logprob);
    const token = first.token.trim().split(' ')[0]?.toLowerCase() ?? '';
    return token === 'true' ? prob : 1 - prob;
  }

  private async rankViaJsonBatch(
    query: string,
    passages: string[],
    llm: LLMClient,
  ): Promise<Array<[string, number]>> {
    const indexed = passages.map((text, id) => ({ id, text }));
    const resp = await llm.generateJson({
      schemaName: 'BatchRelevanceScores',
      schema: BatchRankSchema,
      modelSize: 'small',
      temperature: 0,
      messages: [
        {
          role: 'system',
          content:
            'You score passage relevance to a query on a 0.0 to 1.0 scale. Return JSON {"scores": [{"id": number, "score": number}]}.',
        },
        {
          role: 'user',
          content: `<QUERY>\n${query}\n</QUERY>\n<PASSAGES>\n${JSON.stringify(indexed)}\n</PASSAGES>`,
        },
      ],
    });
    const scoreMap = new Map(resp.scores.map((s) => [s.id, s.score]));
    const results: Array<[string, number]> = passages.map((p, id) => [p, scoreMap.get(id) ?? 0]);
    results.sort((a, b) => b[1] - a[1]);
    return results;
  }
}

export function createRerankerFromEnv(env: Env, llmFallback?: LLMClient | null): CrossEncoderClient {
  return new OpenAICompatibleReranker({
    apiKey: env.LLM_PROVIDER === 'workers_ai' ? '' : env.OPENAI_API_KEY ?? '',
    baseUrl: env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1',
    model: env.RERANKER_MODEL || env.LLM_SMALL_MODEL || env.LLM_MODEL || 'gpt-4.1-mini',
    llmFallback,
  });
}
