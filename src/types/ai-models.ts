// Shared by the console, configuration validation and runtime selection.
export const WORKERS_LLM_MODELS = [
  '@cf/google/gemma-4-26b-a4b-it',
  '@cf/qwen/qwen3.8-27b',
] as const;

export const WORKERS_EMBEDDINGS = [
  { model: '@cf/baai/bge-m3', dim: 1024 },
  { model: '@cf/baai/bge-large-en-v1.5', dim: 1024 },
  { model: '@cf/baai/bge-base-en-v1.5', dim: 768 },
  { model: '@cf/baai/bge-small-en-v1.5', dim: 384 },
] as const;
