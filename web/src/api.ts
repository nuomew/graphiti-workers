/**
 * Typed REST API client for the Graphiti Workers Console.
 */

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
  workers_ai_quota?: WorkersAiQuotaDTO;
  workflows_enabled: boolean;
  auth_enabled: boolean;
  default_group_id: string;
  groups: string[];
  recipes: string[];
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
  llm_model: string;
  llm_small_model: string;
  llm_temperature: string;

  embedder_provider: 'openai' | 'workers_ai';
  workers_ai_bound?: boolean;
  embedding_base_url: string;
  has_embedding_api_key: boolean;
  embedding_api_key_hint: string | null;
  embedding_api_key_source?: 'env' | 'console' | 'none';
  embedding_model: string;
  embedding_dim: number;

  reranker_model: string;
  default_group_id: string;
  max_vector_scan_rows: number;

  has_api_auth_token: boolean;
  api_auth_token_source: 'env' | 'console' | 'none';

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
}

export interface PasscodeVerifyResponseDTO {
  ok: boolean;
  enabled: boolean;
  authenticated: boolean;
  remember_days: number;
  session_token: string | null;
  expires_at: string | null;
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

export interface LearningOverviewDTO {
  group_ids: string[];
  stats: {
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
  };
  skills: SkillDTO[];
  profile: UserProfileTraitDTO[];
  sessions: SessionDigestDTO[];
  pitfalls: PitfallDTO[];
  blueprints: DesignBlueprintDTO[];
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

async function apiFetch<T>(path: string, init: RequestInit = {}, token?: string): Promise<T> {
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
  const data = (await res.json().catch(() => ({}))) as { error?: string; code?: string } & T;
  if (!res.ok) {
    if (res.status === 401 && data.code === 'PASSCODE_REQUIRED') {
      clearStoredPasscodeSession();
      onPasscodeRequiredCallback?.('passcode');
    } else if (res.status === 401 && data.code === 'API_TOKEN_REQUIRED') {
      onPasscodeRequiredCallback?.('api_token');
    }
    throw new ApiError(data.error || `HTTP ${res.status} ${res.statusText}`, res.status, data.code);
  }
  return data;
}

export const api = {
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
  getConfig: (token?: string) => apiFetch<RuntimeConfigDTO>('/api/config', {}, token),
  saveConfig: (payload: Record<string, unknown>, token?: string) =>
    apiFetch<{ status: string; message: string; config: RuntimeConfigDTO }>(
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
  getOntology: (groupId: string, token?: string) =>
    apiFetch<OntologyConfigDTO>(`/api/ontology/${encodeURIComponent(groupId)}`, {}, token),
  saveOntology: (groupId: string, config: Omit<OntologyConfigDTO, 'group_id'>, token?: string) =>
    apiFetch<{ message: string; config: OntologyConfigDTO }>(
      `/api/ontology/${encodeURIComponent(groupId)}`,
      { method: 'PUT', body: JSON.stringify(config) },
      token,
    ),
  clearGroup: (groupIds: string[], token?: string) =>
    apiFetch<{ message: string }>(
      '/api/graph/clear',
      { method: 'POST', body: JSON.stringify({ group_ids: groupIds }) },
      token,
    ),
  getLearningOverview: (groupId: string, token?: string) =>
    apiFetch<LearningOverviewDTO>(
      `/api/learning/overview?group_id=${encodeURIComponent(groupId)}`,
      {},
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
};
