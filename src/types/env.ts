/**
 * Cloudflare Worker environment bindings and runtime configuration.
 * All secrets are injected via `wrangler secret put` or local `.dev.vars`.
 */

export interface EpisodeIngestionJobParams {
  jobId: string;
  groupId: string;
  name: string;
  content: string;
  source: 'text' | 'json' | 'message' | 'fact_triple';
  sourceDescription: string;
  uuid?: string | null;
  referenceTime: string;
  excludedEntityTypes?: string[] | null;
  customExtractionInstructions?: string | null;
  previousEpisodeUuids?: string[] | null;
  updateCommunities: boolean;
  strictEdgeTypes?: boolean;
  saga?: string | null;
  sagaPreviousEpisodeUuid?: string | null;
}

export interface CommunityBuildJobParams {
  jobId: string;
  groupIds: string[];
}

export interface WorkflowBinding<P> {
  create(options?: { id?: string; params?: P }): Promise<{
    id: string;
    status(): Promise<{ status: string; output?: unknown; error?: string }>;
  }>;
  get(id: string): Promise<{
    id: string;
    status(): Promise<{ status: string; output?: unknown; error?: string }>;
  }>;
}

export interface WorkersAIBinding {
  run(model: string, input: Record<string, unknown>): Promise<{
    data?: number[][];
    choices?: Array<{ message?: { content?: unknown } }>;
    response?: unknown;
  }>;
}

export interface D1PreparedStatementLike {
  bind(...values: unknown[]): D1PreparedStatementLike;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all?<T = Record<string, unknown>>(): Promise<{ results?: T[] }>;
  run(): Promise<{ success?: boolean; meta?: { changes?: number } }>;
}

export interface D1DatabaseLike {
  prepare(query: string): D1PreparedStatementLike;
  exec(query: string): Promise<unknown>;
}

export interface R2HTTPMetadataLike {
  contentType?: string;
  contentDisposition?: string;
  cacheControl?: string;
}

export interface R2ObjectLike {
  key: string;
  size: number;
  etag?: string;
  httpEtag?: string;
  uploaded?: Date;
  httpMetadata?: R2HTTPMetadataLike;
  customMetadata?: Record<string, string>;
}

export interface R2ObjectBodyLike extends R2ObjectLike {
  body: ReadableStream | null;
  arrayBuffer(): Promise<ArrayBuffer>;
}

export interface R2ObjectsLike {
  objects: R2ObjectLike[];
  truncated: boolean;
  cursor?: string;
}

export interface R2PutOptionsLike {
  httpMetadata?: R2HTTPMetadataLike;
  customMetadata?: Record<string, string>;
}

export interface R2ListOptionsLike {
  prefix?: string;
  limit?: number;
  cursor?: string;
  startAfter?: string;
  include?: Array<'httpMetadata' | 'customMetadata'>;
}

export interface R2BucketLike {
  put(
    key: string,
    value: ArrayBuffer | ArrayBufferView | ReadableStream | string,
    options?: R2PutOptionsLike,
  ): Promise<R2ObjectLike | null>;
  get(key: string): Promise<R2ObjectBodyLike | null>;
  head?(key: string): Promise<R2ObjectLike | null>;
  delete(keys: string | string[]): Promise<void>;
  list(options?: R2ListOptionsLike): Promise<R2ObjectsLike>;
}

// Compile-time guard ensuring real Cloudflare Workers R2Bucket remains assignable to R2BucketLike
type _AssertR2Compat = R2Bucket extends R2BucketLike ? true : never;
export const _R2_BUCKET_TYPE_COMPAT: _AssertR2Compat = true;

export interface Env {
  CF_ACCOUNT_ID?: string;
  CF_ANALYTICS_TOKEN?: string;
  ASSETS?: Fetcher;
  CONFIG_DB?: D1DatabaseLike;
  IMAGE_BUCKET?: R2BucketLike;
  HYPERDRIVE?: Hyperdrive;
  GROUP_QUEUE_DO?: DurableObjectNamespace;
  EPISODE_WORKFLOW?: WorkflowBinding<EpisodeIngestionJobParams>;
  COMMUNITY_WORKFLOW?: WorkflowBinding<CommunityBuildJobParams>;
  AI?: WorkersAIBinding;

  // Optional auth token protecting /mcp and /api/*
  API_AUTH_TOKEN?: string;
  // Optional one-shot console passcode reset marker (clears stored passcode once per distinct value)
  CONSOLE_PASSCODE_RESET_TOKEN?: string;

  // Default namespace
  DEFAULT_GROUP_ID?: string;

  // OpenAI-compatible LLM settings
  OPENAI_API_KEY?: string;
  OPENAI_BASE_URL?: string;
  LLM_PROVIDER?: 'openai' | 'workers_ai';
  WORKERS_LLM_MODEL?: string;
  LLM_MODEL?: string;
  LLM_SMALL_MODEL?: string;
  LLM_TEMPERATURE?: string;

  // Embedder settings (defaults to OPENAI_* when EMBEDDER_PROVIDER=openai)
  EMBEDDER_PROVIDER?: 'openai' | 'workers_ai';
  EMBEDDING_API_KEY?: string;
  EMBEDDING_BASE_URL?: string;
  EMBEDDING_MODEL?: string;
  EMBEDDING_DIM?: string;

  // Cross-encoder reranker model override
  RERANKER_MODEL?: string;

  // MySQL 5.7 pure vector scan safety cap per query
  MAX_VECTOR_SCAN_ROWS?: string;

  // MySQL 5.7 connection string secret (used directly when HYPERDRIVE binding is not attached)
  MYSQL_URI?: string;

  // SophNet Vision Image Generation API + R2 public URL settings
  IMAGE_API_BASE_URL?: string;
  IMAGE_API_KEY?: string;
  IMAGE_MODEL?: string;
  IMAGE_R2_PUBLIC_BASE_URL?: string;
}

export const DEFAULT_SOPHNET_IMAGE_BASE_URL =
  'https://www.sophnet.com/api/open-apis/projects/easyllms';
export const DEFAULT_SOPHNET_IMAGE_MODEL = 'Qwen-Image-Plus';

export function getImageApiBaseUrl(env: Env): string {
  const value = env.IMAGE_API_BASE_URL?.trim();
  return (value && value.length > 0 ? value : DEFAULT_SOPHNET_IMAGE_BASE_URL).replace(/\/+$/, '');
}

export function getImageModel(env: Env): string {
  const value = env.IMAGE_MODEL?.trim();
  return value && value.length > 0 ? value : DEFAULT_SOPHNET_IMAGE_MODEL;
}

export function getDefaultGroupId(env: Env): string {
  const value = env.DEFAULT_GROUP_ID?.trim();
  return value && value.length > 0 ? value : 'main';
}

export function getMaxVectorScanRows(env: Env): number {
  const parsed = Number.parseInt(env.MAX_VECTOR_SCAN_ROWS ?? '5000', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 5000;
}

export function getEmbeddingDim(env: Env): number {
  const parsed = Number.parseInt(env.EMBEDDING_DIM ?? '1536', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 1536;
}
