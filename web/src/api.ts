/**
 * Typed REST API client for the Graphiti Workers Console.
 */

import type { RemovalCounts } from '../../src/types/group-removal.js';
import type { AccountQuota as QuotaResponse } from '../../src/types/account-quota.js';
export type AccountQuota = QuotaResponse | { state: 'forbidden' };

export function quotaLabel(quota?: AccountQuota): string {
  if (!quota) return '读取中';
  if (quota.state === 'forbidden') return '无权限';
  if (quota.state === 'unconfigured') return '未授权';
  if (quota.state === 'failed') return '同步失败';
  return quota.remaining_percent.toLocaleString('en-US', { maximumFractionDigits: 1 }) + '%';
}

export interface WorkersAiQuotaDTO {
  enabled: boolean;
  ai_bound: boolean;
  model: string;
  utc_date: string;
  daily_limit_neurons: number;
  used_neurons: number;
  remaining_neurons: number;
  remaining_percent: number;
  used_tokens: number;
  calls: number;
  neurons_per_million_tokens: number;
  tracking_mode: 'worker-estimated';
}

export interface StatusPayload {
  status: 'ok' | 'error';
  service: string;
  upstream_parity: string;
  database: {
    provider: string;
    configured?: boolean;
    source?: string;
    connected: boolean;
    error: string | null;
  };
  llm_configured: boolean;
  llm_model: string | null;
  embedder_configured: boolean;
  embedder_model: string | null;
  image_gen_configured?: boolean;
  image_model?: string | null;
  image_api_base_url?: string;
  r2_bound?: boolean;
  workers_ai_quota?: WorkersAiQuotaDTO;
  workflows_enabled: boolean;
  auth_enabled: boolean;
  mcp_block_destructive?: boolean;
  default_group_id: string;
  groups: string[];
  recipes: string[];
}

export interface ScopedApiTokenDTO {
  id: string;
  label: string;
  token_hint: string | null;
  role: 'readonly' | 'readwrite';
  allowed_groups: string[];
  block_destructive: boolean;
  created_at: string;
}

export interface CreatedScopedTokenDTO {
  id: string;
  label: string;
  role: 'readonly' | 'readwrite';
  allowed_groups: string[];
  block_destructive: boolean;
  token: string;
}

export interface OAuthGrantDTO {
  id: string;
  client_id: string;
  client_name: string;
  app_label: string;
  scope: string;
  role: 'admin' | 'readonly';
  resource: string;
  access_expires_at: string;
  refresh_expires_at: string;
  created_at: string;
  last_used_at: string | null;
}

export interface R2FileDTO {
  r2_key: string;
  group_id: string;
  path: string;
  name: string;
  folder: string;
  content_type: string;
  size_bytes: number;
  etag: string | null;
  sha256: string | null;
  mtime_ms: number | null;
  uploaded_at: string | null;
  source: 'upload' | 'sync' | 'move' | 'r2';
}

export interface R2FilePartitionSummaryDTO {
  group_id: string;
  file_count: number;
  total_bytes: number;
  latest_uploaded_at: string | null;
}

export interface ListR2FilesResponseDTO {
  r2_bound: boolean;
  group_id: string;
  files: R2FileDTO[];
  truncated: boolean;
  cursor: string | null;
  total_bytes: number;
}

export interface RuntimeConfigDTO {
  database_source: 'hyperdrive' | 'console' | 'env' | 'none';
  database_configured: boolean;
  hyperdrive_bound: boolean;
  persistent_store_available: boolean;
  mysql_host: string;
  mysql_port: number;
  mysql_user: string;
  mysql_database: string;
  mysql_ssl: boolean;
  has_mysql_password: boolean;

  openai_base_url: string;
  has_openai_api_key: boolean;
  openai_api_key_hint: string | null;
  openai_api_key_source?: 'env' | 'console' | 'none';
  llm_provider: 'openai' | 'workers_ai';
  workers_llm_model: string;
  llm_model: string;
  llm_small_model: string;
  llm_temperature: string;

  embedder_provider: 'openai' | 'workers_ai';
  workers_ai_bound?: boolean;
  cf_analytics_source: 'console' | 'env' | 'none';
  embedding_base_url: string;
  has_embedding_api_key: boolean;
  embedding_api_key_hint: string | null;
  embedding_api_key_source?: 'env' | 'console' | 'none';
  embedding_model: string;
  embedding_dim: number;
  alternate_embedding?: { model: string; dim: number };

  reranker_model: string;
  default_group_id: string;
  max_vector_scan_rows: number;

  image_api_base_url?: string;
  has_image_api_key?: boolean;
  image_api_key_source?: 'env' | 'console' | 'none';
  image_api_key_hint?: string | null;
  image_model?: string;
  image_r2_public_base_url?: string;
  r2_bucket_bound?: boolean;

  has_api_auth_token: boolean;
  api_auth_token_source: 'env' | 'console' | 'none';
  mcp_block_destructive?: boolean;
  scoped_api_tokens?: ScopedApiTokenDTO[];

  has_console_passcode?: boolean;
  console_passcode_remember_days?: number;
  console_passcode_updated_at?: string | null;
  config_store_backend?: 'd1' | 'durable_object' | 'memory' | 'none';

  updated_at: string | null;
}

export interface PasscodeStatusDTO {
  enabled: boolean;
  authenticated: boolean;
  api_token_required?: boolean;
  remember_days: number;
  expires_at: string | null;
  updated_at: string | null;
  config_store_backend?: 'd1' | 'durable_object' | 'memory' | 'none';
  database_configured?: boolean;
}

export interface PasscodeVerifyResponseDTO {
  ok: boolean;
  enabled: boolean;
  authenticated: boolean;
  remember_days: number;
  session_token: string | null;
  expires_at: string | null;
  config_store_backend?: 'd1' | 'durable_object' | 'memory' | 'none';
  database_configured?: boolean;
  message?: string;
}

export interface PasscodeUpdateResponseDTO {
  status: string;
  enabled: boolean;
  remember_days: number;
  session_token: string | null;
  expires_at: string | null;
  config: RuntimeConfigDTO;
  message: string;
}

export interface StoredPasscodeSession {
  token: string;
  expiresAt: string;
  rememberDays: number;
}

export interface TestDbResponseDTO {
  connected: boolean;
  version: string | null;
  latency_ms: number;
  message?: string;
  error?: string;
}

export interface TestLlmResponseDTO {
  ok: boolean;
  llm: {
    ok: boolean;
    model: string;
    latency_ms: number;
    reply?: string;
    error?: string;
  };
  embedding: {
    ok: boolean;
    provider: 'openai' | 'workers_ai';
    model: string;
    latency_ms: number;
    actual_dim?: number;
    configured_dim: number;
    dim_mismatch?: boolean;
    error?: string;
  };
  message: string;
}

export interface TestImageConfigResponseDTO {
  ok: boolean;
  r2: {
    bound: boolean;
    ok: boolean;
    latency_ms: number;
    error?: string;
  };
  sophnet: {
    ok: boolean;
    base_url: string;
    model: string;
    has_api_key: boolean;
    error?: string;
  };
  public_url_mode: 'r2_public_domain' | 'worker_direct';
  message: string;
}

export interface UploadedReferenceImageDTO {
  status: string;
  r2_key: string;
  url: string;
  storage_backend: 'r2';
  url_mode: 'r2_public_domain' | 'worker_direct';
  content_type: string;
  size_bytes: number;
  group_id: string;
  created_at: string;
}

export interface GeneratedImageDTO {
  r2_key: string;
  url: string;
  content_type: string;
  size_bytes: number;
  size?: string | null;
  group_id: string;
  model: string | null;
  prompt: string | null;
  orig_prompt?: string | null;
  task_id: string | null;
  image_index?: number;
  created_at: string | null;
  storage_backend?: 'r2';
  url_mode?: 'r2_public_domain' | 'worker_direct';
}

export interface GenerateImageRequestDTO {
  prompt: string;
  mode?: 'text_to_image' | 'image_to_image';
  model?: string;
  negative_prompt?: string;
  reference_images?: string[];
  size?: string;
  n?: number;
  seed?: number;
  watermark?: boolean;
  prompt_extend?: boolean;
  group_id?: string;
  wait?: boolean;
}

export interface CheckImageTaskRequestDTO {
  task_id: string;
  group_id?: string;
  model?: string;
  prompt?: string;
  size?: string;
  generation_mode?: 'text_to_image' | 'image_to_image';
}

export interface GenerateImageResponseDTO {
  status: 'succeeded' | 'pending';
  provider: 'sophnet';
  api_mode: 'async_task' | 'volces_sync' | 'bailian_sync';
  generation_mode: 'text_to_image' | 'image_to_image';
  model: string;
  group_id: string;
  task_id: string | null;
  task_status: string;
  primary_url: string | null;
  primary_r2_key: string | null;
  images: GeneratedImageDTO[];
  archived_count: number;
  total_count: number;
  remaining_count: number;
  notes?: string[];
  message: string;
}

export interface ListImagesResponseDTO {
  r2_bound: boolean;
  images: GeneratedImageDTO[];
  truncated: boolean;
  cursor: string | null;
  message?: string;
}

export interface GraphNodeDTO {
  uuid: string;
  name: string;
  labels: string[];
  created_at: string | null;
  summary: string | null;
  group_id: string;
  attributes: Record<string, unknown>;
  score?: number | null;
}

export interface GraphEdgeDTO {
  uuid: string;
  group_id: string;
  source_node_uuid: string;
  target_node_uuid: string;
  name: string;
  fact: string;
  episodes: string[];
  created_at: string | null;
  valid_at: string | null;
  invalid_at: string | null;
  expired_at: string | null;
  reference_time: string | null;
  attributes: Record<string, unknown>;
  score?: number | null;
}

export interface GraphEpisodeDTO {
  uuid: string;
  name: string;
  content: string;
  created_at: string | null;
  valid_at: string | null;
  source: string;
  source_description: string;
  group_id: string;
  score?: number | null;
}

export interface GraphCommunityDTO {
  uuid: string;
  name: string;
  group_id: string;
  summary: string;
  created_at?: string;
  score?: number | null;
}

export interface GraphSagaDTO {
  uuid: string;
  name: string;
  group_id: string;
  summary: string;
  first_episode_uuid: string | null;
  last_episode_uuid: string | null;
  last_summarized_at: string | null;
  last_summarized_episode_valid_at: string | null;
  created_at: string;
}

export interface GraphSnapshotDTO {
  group_ids: string[];
  counts: {
    entities: number;
    edges: number;
    episodes: number;
    communities: number;
    sagas: number;
    invalidated_edges: number;
  };
  nodes: GraphNodeDTO[];
  edges: GraphEdgeDTO[];
  episodes: GraphEpisodeDTO[];
  communities: GraphCommunityDTO[];
  community_edges: Array<{
    uuid: string;
    source_node_uuid: string;
    target_node_uuid: string;
    group_id: string;
  }>;
  sagas: GraphSagaDTO[];
}

export interface JobDTO {
  job_id: string;
  group_id: string;
  job_type: string;
  status: 'queued' | 'running' | 'completed' | 'failed';
  workflow_instance_id: string | null;
  can_retry?: boolean;
  payload: Record<string, unknown>;
  result: Record<string, unknown> | null;
  error_message: string | null;
  created_at: string;
  started_at: string | null;
  completed_at: string | null;
}

export interface SearchResponseDTO {
  query: string;
  recipe: string;
  group_ids: string[];
  nodes: GraphNodeDTO[];
  facts: GraphEdgeDTO[];
  episodes: GraphEpisodeDTO[];
  communities: GraphCommunityDTO[];
}

export interface OntologyConfigDTO {
  group_id: string;
  entity_types: Array<{
    name: string;
    description: string;
    attributes?: Array<{ name: string; type: 'string' | 'number' | 'boolean'; description: string }>;
    identity_properties?: string[];
  }>;
  edge_types: Array<{
    name: string;
    description: string;
    attributes?: Array<{ name: string; type: 'string' | 'number' | 'boolean'; description: string }>;
  }>;
  edge_type_map: Array<{ source: string; target: string; edge_types: string[] }>;
}

export interface SkillVersionDTO {
  version: number;
  changelog: string;
  updated_at: string;
  content: string;
}

export interface SkillDTO {
  uuid: string;
  group_id: string;
  slug: string;
  name: string;
  description: string;
  triggers: string[];
  tags: string[];
  content?: string;
  version: number;
  changelog: string;
  status: 'active' | 'deprecated';
  use_count: number;
  success_count: number;
  failure_count: number;
  success_rate: number | null;
  last_used_at: string | null;
  created_at: string | null;
  updated_at: string | null;
  history?: SkillVersionDTO[];
  score?: number;
}

export interface UserProfileTraitDTO {
  uuid: string;
  group_id: string;
  category: 'preference' | 'constraint' | 'environment' | 'workflow' | 'persona' | 'fact';
  trait_key: string;
  trait_value: string;
  confidence: number;
  evidence_count: number;
  source_note: string;
  created_at: string | null;
  updated_at: string | null;
}

export interface SessionDigestDTO {
  uuid: string;
  group_id: string;
  session_id: string;
  title: string;
  summary: string;
  transcript_excerpt: string;
  key_decisions: string[];
  skills_used: string[];
  created_at: string | null;
  updated_at: string | null;
  score?: number;
}

export interface PitfallDTO {
  uuid: string;
  group_id: string;
  slug: string;
  title: string;
  severity: 'critical' | 'high' | 'medium';
  symptom: string;
  root_cause: string;
  anti_pattern: string;
  correct_pattern: string;
  verify_command: string;
  tags: string[];
  status: 'active' | 'resolved';
  hit_count: number;
  created_at: string | null;
  updated_at: string | null;
  score?: number;
}

export interface DesignBlueprintDTO {
  uuid: string;
  group_id: string;
  slug: string;
  title: string;
  context: string;
  options_considered: string;
  decision: string;
  guardrails: string;
  tags: string[];
  status: 'active' | 'superseded' | 'draft';
  superseded_by: string;
  version: number;
  created_at: string | null;
  updated_at: string | null;
  score?: number;
}

export interface LearningStatsDTO {
  total_skills: number;
  active_skills: number;
  profile_traits: number;
  session_digests: number;
  active_pitfalls: number;
  critical_pitfalls: number;
  active_blueprints: number;
  skills_needing_attention: Array<{
    uuid: string;
    group_id: string;
    slug: string;
    name: string;
    version: number;
    use_count: number;
    failure_count: number;
    success_rate: number;
  }>;
}

export interface LearningOverviewDTO {
  group_ids: string[];
  stats: LearningStatsDTO;
  skills_total?: number;
  skills: SkillDTO[];
  profile: UserProfileTraitDTO[];
  sessions: SessionDigestDTO[];
  pitfalls: PitfallDTO[];
  blueprints: DesignBlueprintDTO[];
}

export interface ConsoleBootstrapDTO {
  status: StatusPayload;
  snapshot: GraphSnapshotDTO;
  learning_stats: LearningStatsDTO;
}

export interface EntityMergeResultDTO {
  target_uuid: string;
  removed_uuid: string;
  group_id: string;
  moved_edges: number;
  deduplicated_edges: number;
  dropped_self_loops: number;
  moved_mentions: number;
  moved_communities: number;
}

export interface MemoryHealthReportDTO {
  group_ids: string[];
  stale_days: number;
  orphan_nodes: Array<{
    uuid: string;
    group_id: string;
    name: string;
    created_at: string;
  }>;
  invalidated_edges: Array<{
    uuid: string;
    group_id: string;
    name: string;
    fact: string;
    invalid_at: string | null;
    expired_at?: string | null;
  }>;
  low_success_skills: Array<{
    uuid: string;
    group_id: string;
    slug: string;
    name: string;
    version: number;
    use_count: number;
    failure_count: number;
    success_rate: number;
  }>;
  stale_skills: Array<{
    uuid: string;
    group_id: string;
    slug: string;
    name: string;
    version: number;
    use_count: number;
    last_used_at: string | null;
    updated_at: string;
  }>;
  counts: {
    orphan_nodes: number;
    invalidated_edges: number;
    low_success_skills: number;
    stale_skills: number;
  };
}

export interface BackupImportSummaryDTO {
  mode: 'merge' | 'replace_groups';
  affected_groups: string[];
  imported: Record<string, number>;
  note: string;
}

const TOKEN_STORAGE_KEY = 'graphiti_console_token';
const PASSCODE_SESSION_STORAGE_KEY = 'graphiti_console_passcode_session';
const PASSCODE_SESSION_HEADER = 'X-Console-Passcode-Session';

export class ApiError extends Error {
  readonly status: number;
  readonly code?: string;

  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

let onPasscodeRequiredCallback: ((mode: 'passcode' | 'api_token') => void) | null = null;

export function setPasscodeRequiredHandler(
  handler: ((mode: 'passcode' | 'api_token') => void) | null,
): void {
  onPasscodeRequiredCallback = handler;
}

export function loadStoredToken(): string {
  try {
    return localStorage.getItem(TOKEN_STORAGE_KEY) ?? '';
  } catch {
    return '';
  }
}

export function saveStoredToken(token: string): void {
  try {
    if (token.trim()) localStorage.setItem(TOKEN_STORAGE_KEY, token.trim());
    else localStorage.removeItem(TOKEN_STORAGE_KEY);
  } catch {
    // Ignore storage errors in private contexts
  }
}

/**
 * Local-only browser storage for the 1-30 day console passcode exemption token.
 * Clearing browser cache/site data or switching computers removes this entry
 * and forces fresh passcode verification.
 */
export function loadStoredPasscodeSession(): StoredPasscodeSession | null {
  try {
    const raw = localStorage.getItem(PASSCODE_SESSION_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredPasscodeSession>;
    if (
      typeof parsed.token !== 'string' ||
      !parsed.token.trim() ||
      typeof parsed.expiresAt !== 'string'
    ) {
      localStorage.removeItem(PASSCODE_SESSION_STORAGE_KEY);
      return null;
    }
    const expMs = Date.parse(parsed.expiresAt);
    if (!Number.isFinite(expMs) || expMs <= Date.now()) {
      localStorage.removeItem(PASSCODE_SESSION_STORAGE_KEY);
      return null;
    }
    return {
      token: parsed.token.trim(),
      expiresAt: parsed.expiresAt,
      rememberDays:
        typeof parsed.rememberDays === 'number' && Number.isFinite(parsed.rememberDays)
          ? parsed.rememberDays
          : 7,
    };
  } catch {
    return null;
  }
}

export function saveStoredPasscodeSession(session: StoredPasscodeSession | null): void {
  try {
    if (session && session.token.trim()) {
      localStorage.setItem(
        PASSCODE_SESSION_STORAGE_KEY,
        JSON.stringify({
          token: session.token.trim(),
          expiresAt: session.expiresAt,
          rememberDays: session.rememberDays,
        }),
      );
    } else {
      localStorage.removeItem(PASSCODE_SESSION_STORAGE_KEY);
    }
  } catch {
    // Ignore storage errors in private contexts
  }
}

export function clearStoredPasscodeSession(): void {
  saveStoredPasscodeSession(null);
}

async function apiFetchRaw(path: string, init: RequestInit = {}, token?: string): Promise<Response> {
  const headers = new Headers(init.headers);
  if (init.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  const activeToken = token && token.trim().length > 0 ? token.trim() : loadStoredToken();
  if (activeToken) {
    headers.set('Authorization', `Bearer ${activeToken}`);
  }
  const passcodeSession = loadStoredPasscodeSession();
  if (passcodeSession?.token && !headers.has(PASSCODE_SESSION_HEADER)) {
    headers.set(PASSCODE_SESSION_HEADER, passcodeSession.token);
  }
  const res = await fetch(path, { credentials: 'same-origin', ...init, headers });
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as {
      error?: string;
      code?: string;
      details?: Array<{ path?: string; message?: string }>;
    };
    if (res.status === 401 && data.code === 'PASSCODE_REQUIRED') {
      clearStoredPasscodeSession();
      onPasscodeRequiredCallback?.('passcode');
    } else if (res.status === 401 && data.code === 'API_TOKEN_REQUIRED') {
      onPasscodeRequiredCallback?.('api_token');
    }
    const detailMsg = data.details?.[0]?.message;
    const baseMsg = data.error || `HTTP ${res.status} ${res.statusText}`;
    throw new ApiError(
      detailMsg && !baseMsg.includes(detailMsg) ? `${baseMsg}：${detailMsg}` : baseMsg,
      res.status,
      data.code,
    );
  }
  return res;
}

async function apiFetch<T>(path: string, init: RequestInit = {}, token?: string): Promise<T> {
  const res = await apiFetchRaw(path, init, token);
  return (await res.json().catch(() => ({}))) as T;
}

export const api = {
  getAccountQuota: (token?: string) => apiFetch<AccountQuota>('/api/account-quota', {}, token),
  getPasscodeStatus: (token?: string) => apiFetch<PasscodeStatusDTO>('/api/passcode/status', {}, token),
  verifyPasscode: (passcode: string, token?: string) =>
    apiFetch<PasscodeVerifyResponseDTO>(
      '/api/passcode/verify',
      { method: 'POST', body: JSON.stringify({ passcode }) },
      token,
    ),
  logoutPasscode: (token?: string) =>
    apiFetch<{ ok: boolean; message: string }>(
      '/api/passcode/logout',
      { method: 'POST' },
      token,
    ),
  updatePasscode: (
    payload: { passcode?: string; remember_days?: number; clear_passcode?: boolean },
    token?: string,
  ) =>
    apiFetch<PasscodeUpdateResponseDTO>(
      '/api/passcode',
      { method: 'PUT', body: JSON.stringify(payload) },
      token,
    ),
  getStatus: (token?: string) => apiFetch<StatusPayload>('/api/status', {}, token),
  getBootstrap: (
    groupId: string,
    options?: { limit?: number; episode_limit?: number; include_global?: boolean; token?: string },
  ) => {
    const qs = new URLSearchParams({ group_id: groupId });
    if (options?.limit !== undefined) qs.set('limit', String(options.limit));
    if (options?.episode_limit !== undefined) qs.set('episode_limit', String(options.episode_limit));
    if (options?.include_global === false) qs.set('include_global', 'false');
    return apiFetch<ConsoleBootstrapDTO>(`/api/bootstrap?${qs.toString()}`, {}, options?.token);
  },
  getConfig: (token?: string) => apiFetch<RuntimeConfigDTO>('/api/config', {}, token),
  saveConfig: (payload: Record<string, unknown>, token?: string) =>
    apiFetch<{
      status: string;
      message: string;
      config: RuntimeConfigDTO;
      created_scoped_token?: CreatedScopedTokenDTO;
    }>(
      '/api/config',
      { method: 'PUT', body: JSON.stringify(payload) },
      token,
    ),
  testDb: (payload: Record<string, unknown>, token?: string) =>
    apiFetch<TestDbResponseDTO>(
      '/api/config/test-db',
      { method: 'POST', body: JSON.stringify(payload) },
      token,
    ),
  testLlm: (payload: Record<string, unknown>, token?: string) =>
    apiFetch<TestLlmResponseDTO>(
      '/api/config/test-llm',
      { method: 'POST', body: JSON.stringify(payload) },
      token,
    ),
  testImageConfig: (payload: Record<string, unknown>, token?: string) =>
    apiFetch<TestImageConfigResponseDTO>(
      '/api/config/test-image',
      { method: 'POST', body: JSON.stringify(payload) },
      token,
    ),
  listImages: (groupId?: string, limit = 24, cursor?: string, token?: string) => {
    const qs = new URLSearchParams({ limit: String(limit) });
    if (groupId && groupId !== '__all__') qs.set('group_id', groupId);
    if (cursor) qs.set('cursor', cursor);
    return apiFetch<ListImagesResponseDTO>(`/api/images?${qs.toString()}`, {}, token);
  },
  uploadReferenceImage: (file: File | Blob, groupId?: string, token?: string) => {
    const qs = groupId ? `?group_id=${encodeURIComponent(groupId)}` : '';
    const contentType = file.type && file.type.startsWith('image/') ? file.type : 'application/octet-stream';
    return apiFetch<UploadedReferenceImageDTO>(
      `/api/images/reference${qs}`,
      {
        method: 'POST',
        headers: { 'Content-Type': contentType },
        body: file,
      },
      token,
    );
  },
  generateImage: (payload: GenerateImageRequestDTO, token?: string) =>
    apiFetch<GenerateImageResponseDTO>(
      '/api/images/generate',
      { method: 'POST', body: JSON.stringify(payload) },
      token,
    ),
  checkImageTask: (payload: CheckImageTaskRequestDTO, token?: string) =>
    apiFetch<GenerateImageResponseDTO>(
      '/api/images/task',
      { method: 'POST', body: JSON.stringify(payload) },
      token,
    ),
  deleteImage: (key: string, token?: string) =>
    apiFetch<{ status: string; deleted: boolean; key: string; group_id: string; message: string }>(
      `/api/images?key=${encodeURIComponent(key)}`,
      { method: 'DELETE' },
      token,
    ),
  initSchema: (token?: string) =>
    apiFetch<{ status: string; message: string; provider: string }>(
      '/api/init-schema',
      { method: 'POST' },
      token,
    ),
  getGraph: (groupId: string, limit = 200, token?: string) =>
    apiFetch<GraphSnapshotDTO>(
      `/api/graph?group_id=${encodeURIComponent(groupId)}&limit=${limit}`,
      {},
      token,
    ),
  search: (payload: Record<string, unknown>, token?: string) =>
    apiFetch<SearchResponseDTO>(
      '/api/search',
      { method: 'POST', body: JSON.stringify(payload) },
      token,
    ),
  ingestEpisode: (payload: Record<string, unknown>, token?: string) =>
    apiFetch<Record<string, unknown>>(
      '/api/episodes',
      { method: 'POST', body: JSON.stringify(payload) },
      token,
    ),
  addTriplet: (payload: Record<string, unknown>, token?: string) =>
    apiFetch<Record<string, unknown>>(
      '/api/triplets',
      { method: 'POST', body: JSON.stringify(payload) },
      token,
    ),
  deleteEdge: (uuid: string, groupId?: string, token?: string) =>
    apiFetch<{ message: string }>(
      `/api/edges/${encodeURIComponent(uuid)}${groupId ? `?group_id=${encodeURIComponent(groupId)}` : ''}`,
      { method: 'DELETE' },
      token,
    ),
  deleteNode: (uuid: string, groupId?: string, token?: string) =>
    apiFetch<{ message: string; uuid: string }>(
      `/api/nodes/${encodeURIComponent(uuid)}${groupId ? `?group_id=${encodeURIComponent(groupId)}` : ''}`,
      { method: 'DELETE' },
      token,
    ),
  updateNode: (
    uuid: string,
    payload: {
      name?: string;
      summary?: string;
      labels?: string[];
      attributes?: Record<string, unknown>;
    },
    token?: string,
  ) =>
    apiFetch<{ message: string; node: GraphNodeDTO }>(
      `/api/nodes/${encodeURIComponent(uuid)}`,
      { method: 'PUT', body: JSON.stringify(payload) },
      token,
    ),
  mergeNodes: (
    payload: {
      source_uuid: string;
      target_uuid: string;
      group_id?: string;
      merge_summary?: boolean;
    },
    token?: string,
  ) =>
    apiFetch<{ message: string; result: EntityMergeResultDTO; target_node: GraphNodeDTO | null }>(
      '/api/nodes/merge',
      { method: 'POST', body: JSON.stringify(payload) },
      token,
    ),
  reindexVectors: (
    payload: { group_ids?: string[]; batch_size?: number } = {},
    token?: string,
  ) =>
    apiFetch<{
      expected_dim: number;
      updated_count: number;
      remaining_missing: number;
      remaining_mismatched: number;
      message: string;
    }>('/api/vectors/reindex', { method: 'POST', body: JSON.stringify(payload) }, token),
  deleteEpisode: (uuid: string, groupId?: string, token?: string) =>
    apiFetch<{ message: string }>(
      `/api/episodes/${encodeURIComponent(uuid)}${groupId ? `?group_id=${encodeURIComponent(groupId)}` : ''}`,
      { method: 'DELETE' },
      token,
    ),
  buildCommunities: (groupIds: string[], asyncMode = false, token?: string) =>
    apiFetch<Record<string, unknown>>(
      '/api/communities/build',
      { method: 'POST', body: JSON.stringify({ group_ids: groupIds, async: asyncMode }) },
      token,
    ),
  summarizeSaga: (sagaName: string, groupId: string, token?: string) =>
    apiFetch<Record<string, unknown>>(
      '/api/sagas/summarize',
      { method: 'POST', body: JSON.stringify({ saga_name: sagaName, group_id: groupId }) },
      token,
    ),
  listJobs: (groupId?: string, token?: string) =>
    apiFetch<{ jobs: JobDTO[]; do_queue_state: unknown }>(
      `/api/jobs${groupId && groupId !== '__all__' ? `?group_id=${encodeURIComponent(groupId)}` : ''}`,
      {},
      token,
    ),
  resetJobs: (groupId: string, token?: string) =>
    apiFetch<{ ok: boolean; group_id: string; aborted_jobs: number; message: string }>(
      '/api/jobs/reset',
      { method: 'POST', body: JSON.stringify({ group_id: groupId }) },
      token,
    ),
  retryJob: (jobId: string, token?: string) =>
    apiFetch<{
      mode: string;
      job_id: string;
      retried_from_job_id: string;
      workflow_instance_id: string | null;
      message: string;
    }>(`/api/jobs/${encodeURIComponent(jobId)}/retry`, { method: 'POST' }, token),
  getOntology: (groupId: string, token?: string) =>
    apiFetch<OntologyConfigDTO>(`/api/ontology/${encodeURIComponent(groupId)}`, {}, token),
  saveOntology: (groupId: string, config: Omit<OntologyConfigDTO, 'group_id'>, token?: string) =>
    apiFetch<{ message: string; config: OntologyConfigDTO }>(
      `/api/ontology/${encodeURIComponent(groupId)}`,
      { method: 'PUT', body: JSON.stringify(config) },
      token,
    ),
  previewGroupRemoval: (group_id: string) =>
    apiFetch<{ group_id: string; counts: RemovalCounts }>('/api/groups/removal', {
      method: 'POST', body: JSON.stringify({ group_id }),
    }),
  removeGroup: (group_id: string, confirm: string, counts: RemovalCounts) =>
    apiFetch<{ group_id: string; deleted: true }>('/api/groups/removal', {
      method: 'DELETE', body: JSON.stringify({ group_id, confirm, counts }),
    }),
  clearGroup: (groupIds: string[], token?: string) =>
    apiFetch<{ message: string }>(
      '/api/graph/clear',
      { method: 'POST', body: JSON.stringify({ group_ids: groupIds }) },
      token,
    ),
  getLearningOverview: (
    groupId: string,
    tokenOrOpts?:
      | string
      | { skills_limit?: number; skills_offset?: number; include_history?: boolean; token?: string },
  ) => {
    const qs = new URLSearchParams({ group_id: groupId });
    let token: string | undefined;
    if (typeof tokenOrOpts === 'string') {
      token = tokenOrOpts;
    } else if (tokenOrOpts) {
      if (tokenOrOpts.skills_limit) qs.set('skills_limit', String(tokenOrOpts.skills_limit));
      if (tokenOrOpts.skills_offset) qs.set('skills_offset', String(tokenOrOpts.skills_offset));
      if (tokenOrOpts.include_history === false) qs.set('include_history', 'false');
      token = tokenOrOpts.token;
    }
    return apiFetch<LearningOverviewDTO>(`/api/learning/overview?${qs.toString()}`, {}, token);
  },
  getSkillDetail: (uuid: string, token?: string) =>
    apiFetch<{ skill: SkillDTO }>(`/api/learning/skills/${encodeURIComponent(uuid)}`, {}, token),
  rollbackSkill: (uuid: string, targetVersion: number, changelog?: string, token?: string) =>
    apiFetch<{ message: string; rolled_back_to_version: number; skill: SkillDTO }>(
      `/api/learning/skills/${encodeURIComponent(uuid)}/rollback`,
      { method: 'POST', body: JSON.stringify({ target_version: targetVersion, changelog }) },
      token,
    ),
  upsertSkill: (payload: Record<string, unknown>, token?: string) =>
    apiFetch<{ created: boolean; message: string; skill: SkillDTO }>(
      '/api/learning/skills',
      { method: 'POST', body: JSON.stringify(payload) },
      token,
    ),
  recordSkillFeedback: (
    uuid: string,
    outcome: 'success' | 'failure' | 'needs_update',
    note?: string,
    token?: string,
  ) =>
    apiFetch<{ message: string; skill: SkillDTO; nudge: string | null }>(
      `/api/learning/skills/${encodeURIComponent(uuid)}/feedback`,
      { method: 'POST', body: JSON.stringify({ outcome, note }) },
      token,
    ),
  deleteSkill: (uuid: string, token?: string) =>
    apiFetch<{ message: string }>(
      `/api/learning/skills/${encodeURIComponent(uuid)}`,
      { method: 'DELETE' },
      token,
    ),
  upsertProfileTrait: (payload: Record<string, unknown>, token?: string) =>
    apiFetch<{ created: boolean; message: string; trait: UserProfileTraitDTO }>(
      '/api/learning/profile',
      { method: 'PUT', body: JSON.stringify(payload) },
      token,
    ),
  deleteProfileTrait: (uuid: string, token?: string) =>
    apiFetch<{ message: string }>(
      `/api/learning/profile/${encodeURIComponent(uuid)}`,
      { method: 'DELETE' },
      token,
    ),
  saveSessionDigest: (payload: Record<string, unknown>, token?: string) =>
    apiFetch<{ created: boolean; message: string; session: SessionDigestDTO }>(
      '/api/learning/sessions',
      { method: 'POST', body: JSON.stringify(payload) },
      token,
    ),
  searchSessions: (query: string, groupId: string, token?: string) =>
    apiFetch<{ query: string; sessions: SessionDigestDTO[] }>(
      `/api/learning/sessions/search?q=${encodeURIComponent(query)}&group_id=${encodeURIComponent(groupId)}`,
      {},
      token,
    ),
  deleteSessionDigest: (uuid: string, token?: string) =>
    apiFetch<{ message: string }>(
      `/api/learning/sessions/${encodeURIComponent(uuid)}`,
      { method: 'DELETE' },
      token,
    ),
  upsertPitfall: (payload: Record<string, unknown>, token?: string) =>
    apiFetch<{ created: boolean; message: string; pitfall: PitfallDTO }>(
      '/api/learning/pitfalls',
      { method: 'POST', body: JSON.stringify(payload) },
      token,
    ),
  deletePitfall: (uuid: string, token?: string) =>
    apiFetch<{ message: string }>(
      `/api/learning/pitfalls/${encodeURIComponent(uuid)}`,
      { method: 'DELETE' },
      token,
    ),
  upsertBlueprint: (payload: Record<string, unknown>, token?: string) =>
    apiFetch<{ created: boolean; message: string; blueprint: DesignBlueprintDTO }>(
      '/api/learning/blueprints',
      { method: 'POST', body: JSON.stringify(payload) },
      token,
    ),
  deleteBlueprint: (uuid: string, token?: string) =>
    apiFetch<{ message: string }>(
      `/api/learning/blueprints/${encodeURIComponent(uuid)}`,
      { method: 'DELETE' },
      token,
    ),
  recallGuardrails: (
    payload: { task: string; group_id?: string; tags?: string[]; limit?: number },
    token?: string,
  ) =>
    apiFetch<{
      group_ids: string[];
      warnings: string[];
      pitfalls: PitfallDTO[];
      blueprints: DesignBlueprintDTO[];
      skills: SkillDTO[];
      profile_traits: UserProfileTraitDTO[];
    }>('/api/learning/guardrails/recall', { method: 'POST', body: JSON.stringify(payload) }, token),
  exportBackup: (groupId?: string, token?: string) =>
    apiFetch<Record<string, unknown>>(
      `/api/backup/export${groupId && groupId !== '__all__' ? `?group_id=${encodeURIComponent(groupId)}` : ''}`,
      {},
      token,
    ),
  importBackup: (
    backup: unknown,
    mode: 'merge' | 'replace_groups' = 'merge',
    token?: string,
  ) =>
    apiFetch<{ status: string; message: string; summary: BackupImportSummaryDTO }>(
      '/api/backup/import',
      { method: 'POST', body: JSON.stringify({ backup, mode }) },
      token,
    ),
  getHealthAudit: (groupId?: string, staleDays = 90, token?: string) => {
    const qs = new URLSearchParams({ stale_days: String(staleDays) });
    if (groupId && groupId !== '__all__') qs.set('group_id', groupId);
    return apiFetch<MemoryHealthReportDTO>(`/api/health-audit?${qs.toString()}`, {}, token);
  },
  cleanupHealthAudit: (
    action: 'delete_orphan_nodes' | 'delete_invalidated_edges' | 'deprecate_skills',
    uuids: string[],
    token?: string,
  ) =>
    apiFetch<{ action: string; affected_count: number; message: string }>(
      '/api/health-audit/cleanup',
      { method: 'POST', body: JSON.stringify({ action, uuids }) },
      token,
    ),
  listOAuthGrants: (token?: string) =>
    apiFetch<{ grants: OAuthGrantDTO[] }>('/api/oauth/grants', {}, token),
  revokeOAuthGrant: (id: string, token?: string) =>
    apiFetch<{ status: string; revoked: boolean }>(
      `/api/oauth/grants/${encodeURIComponent(id)}`,
      { method: 'DELETE' },
      token,
    ),
  listFilePartitions: (token?: string) =>
    apiFetch<{ r2_bound: boolean; partitions: R2FilePartitionSummaryDTO[] }>(
      '/api/files/partitions',
      {},
      token,
    ),
  listFiles: (
    groupId: string,
    opts?: { prefix?: string; limit?: number; cursor?: string; all?: boolean },
    token?: string,
  ) => {
    const qs = new URLSearchParams({ group_id: groupId });
    if (opts?.prefix) qs.set('prefix', opts.prefix);
    if (opts?.limit) qs.set('limit', String(opts.limit));
    if (opts?.cursor) qs.set('cursor', opts.cursor);
    if (opts?.all) qs.set('all', '1');
    return apiFetch<ListR2FilesResponseDTO>(`/api/files?${qs.toString()}`, {}, token);
  },
  uploadFile: (
    groupId: string,
    path: string,
    file: File | Blob,
    opts?: { sha256?: string; mtimeMs?: number; source?: 'upload' | 'sync' },
    token?: string,
  ) => {
    const qs = new URLSearchParams({ group_id: groupId, path });
    if (opts?.source) qs.set('source', opts.source);
    const headers: Record<string, string> = {
      'Content-Type': file.type || 'application/octet-stream',
    };
    if (opts?.sha256) headers['X-File-Sha256'] = opts.sha256;
    if (opts?.mtimeMs && Number.isFinite(opts.mtimeMs)) {
      headers['X-File-Mtime'] = String(Math.floor(opts.mtimeMs));
    }
    return apiFetch<{ status: string; file: R2FileDTO }>(
      `/api/files/upload?${qs.toString()}`,
      { method: 'PUT', headers, body: file },
      token,
    );
  },
  fetchFileContent: async (
    groupId: string,
    path: string,
    download = false,
    token?: string,
  ): Promise<{ blob: Blob; contentType: string }> => {
    const qs = new URLSearchParams({ group_id: groupId, path });
    if (download) qs.set('download', '1');
    const res = await apiFetchRaw(`/api/files/content?${qs.toString()}`, {}, token);
    const blob = await res.blob();
    return {
      blob,
      contentType: res.headers.get('content-type') || blob.type || 'application/octet-stream',
    };
  },
  moveFile: (
    payload: { group_id: string; from_path: string; to_path: string; overwrite?: boolean },
    token?: string,
  ) =>
    apiFetch<{ status: string; file: R2FileDTO }>(
      '/api/files/move',
      { method: 'POST', body: JSON.stringify(payload) },
      token,
    ),
  deleteFiles: (groupId: string, paths: string[], token?: string) =>
    apiFetch<{ status: string; group_id: string; deleted: string[]; count: number }>(
      '/api/files',
      { method: 'DELETE', body: JSON.stringify({ group_id: groupId, paths }) },
      token,
    ),
};
