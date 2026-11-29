/**
 * Model client interfaces for LLM generation, embeddings, and cross-encoder reranking.
 */

import type { z } from 'zod';

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export type ModelSize = 'small' | 'medium';

export interface GenerateJsonOptions<T extends z.ZodTypeAny> {
  messages: ChatMessage[];
  schema: T;
  schemaName: string;
  modelSize?: ModelSize;
  maxTokens?: number;
  temperature?: number;
}

export interface LLMClient {
  readonly model: string;
  readonly smallModel: string;
  generateJson<T extends z.ZodTypeAny>(options: GenerateJsonOptions<T>): Promise<z.infer<T>>;
}

export interface EmbedderClient {
  readonly model: string;
  readonly dim: number;
  create(input: string | string[]): Promise<number[]>;
  createBatch(inputs: string[]): Promise<number[][]>;
}

export interface CrossEncoderClient {
  rank(query: string, passages: string[]): Promise<Array<[string, number]>>;
}
