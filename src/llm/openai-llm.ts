/**
 * Unified OpenAI-compatible HTTP LLM client supporting custom Base URLs
 * (OpenAI, DeepSeek, OpenRouter, OneAPI, vLLM, Azure/proxy gateways) with
 * structured JSON extraction, Zod schema validation, and retry/repair logic.
 */

import type { z } from 'zod';
import type { Env } from '../types/env.js';
import { WORKERS_LLM_MODELS } from '../types/ai-models.js';
import type { ChatMessage, GenerateJsonOptions, LLMClient } from './types.js';

export interface OpenAICompatibleLLMConfig {
  apiKey: string;
  baseUrl: string;
  model: string;
  smallModel?: string;
  temperature?: number;
  maxRetries?: number;
  timeoutMs?: number;
}

function stripTrailingSlash(url: string): string {
  return url.replace(/\/+$/, '');
}

/**
 * Extract the outermost JSON object or array from an LLM response (handling markdown fences).
 */
export function extractJsonString(raw: string): string {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = (fenced?.[1] ?? trimmed).trim();
  const firstObj = candidate.indexOf('{');
  const firstArr = candidate.indexOf('[');
  let start = -1;
  let openChar = '{';
  let closeChar = '}';
  if (firstObj !== -1 && (firstArr === -1 || firstObj < firstArr)) {
    start = firstObj;
  } else if (firstArr !== -1) {
    start = firstArr;
    openChar = '[';
    closeChar = ']';
  }
  if (start === -1) return candidate;

  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < candidate.length; i++) {
    const ch = candidate[i]!;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === openChar) {
      depth++;
    } else if (ch === closeChar) {
      depth--;
      if (depth === 0) {
        return candidate.slice(start, i + 1);
      }
    }
  }
  return candidate.slice(start);
}

interface ChatCompletionResponse {
  choices?: Array<{
    message?: {
      content?: string | null;
    };
  }>;
  error?: { message?: string };
}

export class OpenAICompatibleLLMClient implements LLMClient {
  private readonly ai?: Env['AI'];
  readonly model: string;
  readonly smallModel: string;
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly temperature: number;
  private readonly maxRetries: number;
  private readonly timeoutMs: number;

  constructor(config: OpenAICompatibleLLMConfig | {
    ai: NonNullable<Env['AI']>; model: string; temperature: number; maxRetries?: number;
  }) {
    if ('ai' in config) {
      this.ai = config.ai;
      this.model = this.smallModel = config.model;
      this.temperature = config.temperature;
      this.maxRetries = config.maxRetries ?? 2;
      this.apiKey = this.baseUrl = '';
      this.timeoutMs = 0;
      return;
    }
    if (!config.apiKey) {
      throw new Error('OPENAI_API_KEY is required for LLM operations');
    }
    this.apiKey = config.apiKey;
    this.baseUrl = stripTrailingSlash(config.baseUrl || 'https://api.openai.com/v1');
    this.model = config.model || 'gpt-4.1-mini';
    this.smallModel = config.smallModel || this.model;
    this.temperature = config.temperature ?? 0.1;
    this.maxRetries = config.maxRetries ?? 2;
    this.timeoutMs = config.timeoutMs ?? 45_000;
  }

  private async callChat(
    messages: ChatMessage[],
    model: string,
    temperature: number,
    maxTokens: number | undefined,
    useJsonObjectFormat: boolean,
  ): Promise<string> {
    if (this.ai) {
      const result = await this.ai.run(model, {
        messages, temperature, max_tokens: maxTokens ?? 4096,
        chat_template_kwargs: { enable_thinking: false },
        response_format: { type: 'json_object' },
      });
      const content = result.choices?.[0]?.message?.content ?? result.response;
      if (typeof content === 'string' && content.trim()) return content;
      if (content && typeof content === 'object') return JSON.stringify(content);
      throw new Error('Workers AI returned empty content');
    }
    const body: Record<string, unknown> = {
      model,
      messages,
      temperature,
    };
    if (maxTokens !== undefined) {
      body.max_tokens = maxTokens;
    }
    if (useJsonObjectFormat) {
      body.response_format = { type: 'json_object' };
    }

    const res = await fetch(`${this.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(this.timeoutMs),
    });

    const data = (await res.json().catch(() => ({}))) as ChatCompletionResponse;
    if (!res.ok) {
      const msg = data.error?.message || `HTTP ${res.status} ${res.statusText}`;
      // Retry without response_format if provider rejects json_object
      if (useJsonObjectFormat && res.status === 400 && msg.toLowerCase().includes('response_format')) {
        return this.callChat(messages, model, temperature, maxTokens, false);
      }
      throw new Error(`LLM request failed (${res.status}): ${msg}`);
    }

    const content = data.choices?.[0]?.message?.content;
    if (!content) {
      throw new Error('LLM returned empty content');
    }
    return content;
  }

  async generateJson<T extends z.ZodTypeAny>(options: GenerateJsonOptions<T>): Promise<z.infer<T>> {
    const chosenModel = options.modelSize === 'small' ? this.smallModel : this.model;
    const temperature = options.temperature ?? this.temperature;

    // Append explicit strict JSON instruction to guarantee valid output across all OpenAI-compatible gateways
    const baseMessages: ChatMessage[] = options.messages.map((m, idx) =>
      idx === options.messages.length - 1
        ? {
            ...m,
            content: `${m.content}\n\nRespond ONLY with a single valid JSON object matching schema "${options.schemaName}". Do not include markdown fences or extra commentary.`,
          }
        : m,
    );

    let lastError: unknown;
    let currentMessages = baseMessages;

    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      try {
        const raw = await this.callChat(
          currentMessages,
          chosenModel,
          temperature,
          options.maxTokens,
          true,
        );
        const jsonStr = extractJsonString(raw);
        const parsed: unknown = JSON.parse(jsonStr);
        return options.schema.parse(parsed);
      } catch (err) {
        lastError = err;
        const message = err instanceof Error ? err.message : String(err);
        if (attempt < this.maxRetries) {
          currentMessages = [
            ...baseMessages,
            {
              role: 'user',
              content: `Your previous response failed JSON validation with error: ${message}. Output ONLY a valid JSON object strictly conforming to the required fields.`,
            },
          ];
          await new Promise((r) => setTimeout(r, 250 * (attempt + 1)));
        }
      }
    }

    throw new Error(
      `Failed structured LLM output (${options.schemaName}) after ${this.maxRetries + 1} attempts: ${
        lastError instanceof Error ? lastError.message : String(lastError)
      }`,
    );
  }
}

export function hasLLM(env: Env): boolean {
  return Boolean(env.LLM_PROVIDER === 'workers_ai' ? env.AI : env.OPENAI_API_KEY?.trim());
}

export function createLLMClientFromEnv(env: Env, maxRetries?: number): LLMClient {
  const temperature = Number.parseFloat(env.LLM_TEMPERATURE ?? '0.1');
  if (env.LLM_PROVIDER === 'workers_ai') {
    if (!env.AI) throw new Error('当前 Worker 未绑定 Workers AI');
    return new OpenAICompatibleLLMClient({
      ai: env.AI,
      model: env.WORKERS_LLM_MODEL ?? WORKERS_LLM_MODELS[0],
      temperature: Number.isFinite(temperature) ? temperature : 0.1,
      maxRetries,
    });
  }
  return new OpenAICompatibleLLMClient({
    apiKey: env.OPENAI_API_KEY ?? '',
    baseUrl: env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1',
    model: env.LLM_MODEL ?? 'gpt-4.1-mini',
    smallModel: env.LLM_SMALL_MODEL || env.LLM_MODEL || 'gpt-4.1-mini',
    temperature: Number.isFinite(temperature) ? temperature : 0.1,
  });
}
