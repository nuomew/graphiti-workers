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
  run(model: string, input: Record<string, unknown>): Promise<{ data?: number[][] }>;
}

export interface D1PreparedStatementLike {
  bind(...values: unknown[]): D1PreparedStatementLike;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  run(): Promise<{ success?: boolean }>;
}

export interface D1DatabaseLike {
  prepare(query: string): D1PreparedStatementLike;
  exec(query: string): Promise<unknown>;
}

export interface Env {
  ASSETS?: Fetcher;
  CONFIG_DB?: D1DatabaseLike;
  HYPERDRIVE?: Hyperdrive;
  GROUP_QUEUE_DO?: DurableObjectNamespace;
  EPISODE_WORKFLOW?: WorkflowBinding<EpisodeIngestionJobParams>;
  COMMUNITY_WORKFLOW?: WorkflowBinding<CommunityBuildJobParams>;
  AI?: WorkersAIBinding;

  // Optional auth token protecting /mcp and /api/*
  API_AUTH_TOKEN?: string;

  // Default namespace
  DEFAULT_GROUP_ID?: string;

  // OpenAI-compatible LLM settings
  OPENAI_API_KEY?: string;
  OPENAI_BASE_URL?: string;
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
