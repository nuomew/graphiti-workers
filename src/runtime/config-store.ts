/**
 * Persistent runtime configuration store backed by the existing SQLite
 * Durable Object (`GroupSerialQueueDO`, singleton id `__runtime_config__`).
 *
 * Allows configuring MySQL 5.7 credentials, OpenAI-compatible LLM/Embedding
 * providers, and optional API_AUTH_TOKEN directly from the Web Console without
 * leaking plaintext secrets back to clients or logs.
 */

import { z } from 'zod';
import { WORKERS_EMBEDDINGS, WORKERS_LLM_MODELS } from '../types/ai-models.js';
import {
  type D1DatabaseLike,
  DEFAULT_SOPHNET_IMAGE_BASE_URL,
  DEFAULT_SOPHNET_IMAGE_MODEL,
  type Env,
} from '../types/env.js';
import { validateGroupIds } from '../types/graph.js';
import type { CfSqlStorageLike } from './group-queue.js';
import {
  clampPasscodeRememberDays,
  DEFAULT_PASSCODE_REMEMBER_DAYS,
  MAX_PASSCODE_REMEMBER_DAYS,
  MIN_PASSCODE_REMEMBER_DAYS,
} from './passcode.js';

export const RUNTIME_CONFIG_DO_NAME = '__runtime_config__';
const SINGLETON_ROW_KEY = 'global';
export const MAX_SCOPED_API_TOKENS = 20;

export type ScopedApiTokenRole = 'readonly' | 'readwrite';

export interface ScopedApiTokenEntry {
  id: string;
  label: string;
  token: string;
  role: ScopedApiTokenRole;
  allowed_groups: string[];
  block_destructive?: boolean;
  created_at: string;
}

export interface PublicScopedApiTokenDTO {
  id: string;
  label: string;
  token_hint: string | null;
  role: ScopedApiTokenRole;
  allowed_groups: string[];
  block_destructive: boolean;
  created_at: string;
}

export function generateScopedApiToken(): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  let hex = '';
  for (const b of bytes) {
    hex += b.toString(16).padStart(2, '0');
  }
  return `gw_tok_${hex}`;
}

export interface StoredRuntimeConfig {
  cf_analytics?: { account_id: string; token: string };
  mysql_host?: string;
  mysql_port?: number;
  mysql_user?: string;
  mysql_password?: string;
  mysql_database?: string;
  mysql_ssl?: boolean;

  openai_base_url?: string;
  openai_api_key?: string;
  llm_provider?: 'openai' | 'workers_ai';
  workers_llm_model?: (typeof WORKERS_LLM_MODELS)[number];
  llm_model?: string;
  llm_small_model?: string;
  llm_temperature?: string;

  embedder_provider?: 'openai' | 'workers_ai';
  embedding_base_url?: string;
  embedding_api_key?: string;
  embedding_model?: string;
  embedding_dim?: number;
  alternate_embedding?: { model: string; dim: number };

  reranker_model?: string;
  default_group_id?: string;
  max_vector_scan_rows?: number;

  image_api_base_url?: string;
  image_api_key?: string;
  image_model?: string;
  image_r2_public_base_url?: string;

  api_auth_token?: string;
  mcp_block_destructive?: boolean;
  scoped_api_tokens?: ScopedApiTokenEntry[];

  // Console-only access passcode (never echoed; does not affect /mcp)
  console_passcode_hash?: string;
  console_passcode_salt?: string;
  console_passcode_secret?: string;
  console_passcode_remember_days?: number;
  console_passcode_updated_at?: string;
  console_passcode_reset_applied?: string;

  updated_at?: string;
}

const ScopedApiTokenEntrySchema = z.object({
  id: z.string().trim().min(1).max(64),
  label: z.string().trim().min(1).max(128),
  token: z.string().trim().min(8).max(512),
  role: z.enum(['readonly', 'readwrite']),
  allowed_groups: z.array(z.string().trim().min(1).max(128)).max(50).default([]),
  block_destructive: z.boolean().optional(),
  created_at: z.string().max(64),
});

export const AddScopedTokenInputSchema = z.object({
  id: z.string().trim().min(1).max(64).optional(),
  label: z.string().trim().min(1, '令牌备注名称不能为空').max(128),
  role: z.enum(['readonly', 'readwrite']).default('readonly'),
  allowed_groups: z.array(z.string().trim().min(1).max(128)).max(50).optional().default([]),
  block_destructive: z.boolean().optional(),
  token: z
    .string()
    .trim()
    .regex(/^gw_tok_[A-Za-z0-9_-]{24,}$/, '自定义作用域令牌必须以 gw_tok_ 开头且至少 31 个字符')
    .max(512)
    .optional(),
});

const OptionalHttpUrlSchema = z
  .string()
  .max(512)
  .refine(
    (raw) => {
      const trimmed = raw.trim();
      if (!trimmed) return true;
      try {
        const u = new URL(trimmed);
        return (u.protocol === 'https:' || u.protocol === 'http:') && !u.username && !u.password;
      } catch {
        return false;
      }
    },
    { message: 'URL 仅支持不含内联凭据的 http(s):// 地址' },
  );

export const analyticsCredentials = z.object({
  account_id: z.string().trim().regex(/^[a-f0-9]{32}$/i),
  token: z.string().trim().min(1).max(512).regex(/^\S+$/),
}).strict();

export const RuntimeConfigPatchSchema = z.object({
  cf_analytics: analyticsCredentials.nullable().optional(),
  // Optional shorthand URI; if provided, parsed into host/port/user/password/database/ssl
  mysql_uri: z.string().max(2048).optional(),
  mysql_host: z.string().max(255).optional(),
  mysql_port: z.coerce.number().int().min(1).max(65535).optional(),
  mysql_user: z.string().max(128).optional(),
  mysql_password: z.string().max(512).optional(),
  clear_mysql_password: z.boolean().optional(),
  mysql_database: z.string().max(128).optional(),
  mysql_ssl: z.boolean().optional(),
  clear_mysql_config: z.boolean().optional(),

  openai_base_url: z.string().max(512).optional(),
  openai_api_key: z.string().max(512).optional(),
  clear_openai_api_key: z.boolean().optional(),
  llm_provider: z.enum(['openai', 'workers_ai']).optional(),
  workers_llm_model: z.enum(WORKERS_LLM_MODELS).optional(),
  llm_model: z.string().max(128).optional(),
  llm_small_model: z.string().max(128).optional(),
  llm_temperature: z.string().max(16).optional(),

  embedder_provider: z.enum(['openai', 'workers_ai']).optional(),
  embedding_base_url: z.string().max(512).optional(),
  embedding_api_key: z.string().max(512).optional(),
  clear_embedding_api_key: z.boolean().optional(),
  embedding_model: z.string().max(128).optional(),
  embedding_dim: z.coerce.number().int().min(1).max(8192).optional(),

  reranker_model: z.string().max(128).optional(),
  default_group_id: z.string().max(128).optional(),
  max_vector_scan_rows: z.coerce.number().int().min(100).max(100000).optional(),

  image_api_base_url: OptionalHttpUrlSchema.optional(),
  image_api_key: z.string().max(512).optional(),
  clear_image_api_key: z.boolean().optional(),
  image_model: z.string().max(128).optional(),
  image_r2_public_base_url: OptionalHttpUrlSchema.optional(),

  api_auth_token: z.string().max(512).optional(),
  clear_api_auth_token: z.boolean().optional(),
  mcp_block_destructive: z.boolean().optional(),
  add_scoped_token: AddScopedTokenInputSchema.optional(),
  revoke_scoped_token_id: z.string().min(1).max(64).optional(),
});

export type RuntimeConfigPatch = z.infer<typeof RuntimeConfigPatchSchema>;

export const StoredRuntimeConfigSnapshotSchema = z.object({
  cf_analytics: analyticsCredentials.optional(),
  mysql_host: z.string().max(255).optional(),
  mysql_port: z.number().int().min(1).max(65535).optional(),
  mysql_user: z.string().max(128).optional(),
  mysql_password: z.string().max(512).optional(),
  mysql_database: z.string().max(128).optional(),
  mysql_ssl: z.boolean().optional(),
  openai_base_url: z.string().max(512).optional(),
  openai_api_key: z.string().max(512).optional(),
  llm_provider: z.enum(['openai', 'workers_ai']).optional(),
  workers_llm_model: z.enum(WORKERS_LLM_MODELS).optional(),
  llm_model: z.string().max(128).optional(),
  llm_small_model: z.string().max(128).optional(),
  llm_temperature: z.string().max(16).optional(),
  embedder_provider: z.enum(['openai', 'workers_ai']).optional(),
  embedding_base_url: z.string().max(512).optional(),
  embedding_api_key: z.string().max(512).optional(),
  embedding_model: z.string().max(128).optional(),
  embedding_dim: z.number().int().min(1).max(8192).optional(),
  alternate_embedding: z.object({
    model: z.string().max(128), dim: z.number().int().min(1).max(8192),
  }).optional(),
  reranker_model: z.string().max(128).optional(),
  default_group_id: z.string().max(128).optional(),
  max_vector_scan_rows: z.number().int().min(100).max(100000).optional(),
  image_api_base_url: z.string().max(512).optional(),
  image_api_key: z.string().max(512).optional(),
  image_model: z.string().max(128).optional(),
  image_r2_public_base_url: z.string().max(512).optional(),
  api_auth_token: z.string().max(512).optional(),
  mcp_block_destructive: z.boolean().optional(),
  scoped_api_tokens: z.array(ScopedApiTokenEntrySchema).max(MAX_SCOPED_API_TOKENS).optional(),
  console_passcode_hash: z.string().max(256).optional(),
  console_passcode_salt: z.string().max(128).optional(),
  console_passcode_secret: z.string().max(256).optional(),
  console_passcode_remember_days: z.number().int().optional(),
  console_passcode_updated_at: z.string().max(64).optional(),
  console_passcode_reset_applied: z.string().max(128).optional(),
  updated_at: z.string().max(64).optional(),
});

/**
 * Internal-only patch schema used when persisting derived console passcode
 * hashes/salts/HMAC secrets into the Durable Object store. Never accepted
 * directly from unverified external `/api/config` payloads.
 */
export const PasscodeConfigPatchSchema = z.object({
  console_passcode_hash: z.string().min(1).max(256).optional(),
  console_passcode_salt: z.string().min(1).max(128).optional(),
  console_passcode_secret: z.string().min(1).max(256).optional(),
  console_passcode_remember_days: z.coerce
    .number()
    .int()
    .min(MIN_PASSCODE_REMEMBER_DAYS)
    .max(MAX_PASSCODE_REMEMBER_DAYS)
    .optional(),
  clear_console_passcode: z.boolean().optional(),
  clear_api_auth_tokens: z.boolean().optional(),
  console_passcode_reset_applied: z.string().min(1).max(128).optional(),
});

export type PasscodeConfigPatch = z.infer<typeof PasscodeConfigPatchSchema>;

export function mergeStoredPasscodeConfig(
  current: StoredRuntimeConfig,
  patch: PasscodeConfigPatch,
): StoredRuntimeConfig {
  const next: StoredRuntimeConfig = { ...current };
  const nowIso = new Date().toISOString();

  if (patch.clear_console_passcode) {
    delete next.console_passcode_hash;
    delete next.console_passcode_salt;
    delete next.console_passcode_secret;
    next.console_passcode_updated_at = nowIso;
  } else {
    let passcodeChanged = false;
    if (patch.console_passcode_hash) {
      next.console_passcode_hash = patch.console_passcode_hash;
      passcodeChanged = true;
    }
    if (patch.console_passcode_salt) {
      next.console_passcode_salt = patch.console_passcode_salt;
      passcodeChanged = true;
    }
    if (patch.console_passcode_secret) {
      next.console_passcode_secret = patch.console_passcode_secret;
      passcodeChanged = true;
    }
    if (patch.console_passcode_remember_days !== undefined) {
      next.console_passcode_remember_days = clampPasscodeRememberDays(
        patch.console_passcode_remember_days,
      );
      passcodeChanged = true;
    }
    if (passcodeChanged) {
      next.console_passcode_updated_at = nowIso;
    }
  }

  if (patch.clear_api_auth_tokens) {
    delete next.api_auth_token;
    delete next.scoped_api_tokens;
  }

  if (patch.console_passcode_reset_applied) {
    next.console_passcode_reset_applied = patch.console_passcode_reset_applied;
  }

  next.updated_at = nowIso;
  return next;
}

export interface ParsedMysqlUri {
  host: string;
  port: number;
  user: string;
  password: string;
  database: string;
  ssl: boolean;
}

export function parseMysqlUri(raw: string): ParsedMysqlUri {
  const trimmed = raw.trim();
  if (!/^mysql2?:\/\//i.test(trimmed)) {
    throw new Error('MySQL 连接串必须以 mysql:// 开头');
  }
  const normalized = trimmed.replace(/^mysql2?:\/\//i, 'http://');
  let url: URL;
  try {
    url = new URL(normalized);
  } catch {
    throw new Error('MySQL 连接串格式无效，请检查主机、端口或特殊字符编码');
  }

  const host = url.hostname.trim();
  if (!host) {
    throw new Error('MySQL 连接串缺少主机地址 (host)');
  }
  const port = url.port ? Number.parseInt(url.port, 10) : 3306;
  if (!Number.isFinite(port) || port < 1 || port > 65535) {
    throw new Error('MySQL 端口号无效（应为 1-65535）');
  }

  const database = decodeURIComponent(url.pathname.replace(/^\/+/, ''));
  const user = decodeURIComponent(url.username);
  const password = decodeURIComponent(url.password);
  const sslParam = (
    url.searchParams.get('ssl') ??
    url.searchParams.get('ssl-mode') ??
    url.searchParams.get('sslmode') ??
    ''
  ).toLowerCase();
  const ssl =
    sslParam === 'true' ||
    sslParam === '1' ||
    sslParam === 'required' ||
    sslParam === 'require' ||
    sslParam === 'verify_ca' ||
    sslParam === 'verify_identity';

  return { host, port, user, password, database, ssl };
}

export function buildMysqlUriFromParts(parts: {
  host: string;
  port?: number;
  user?: string;
  password?: string;
  database?: string;
  ssl?: boolean;
}): string {
  const host = parts.host.trim();
  const port = parts.port && parts.port > 0 ? parts.port : 3306;
  const user = encodeURIComponent(parts.user ?? '');
  const password = encodeURIComponent(parts.password ?? '');
  const auth = user ? (password ? `${user}:${password}@` : `${user}@`) : '';
  const db = parts.database?.trim() ? `/${encodeURIComponent(parts.database.trim())}` : '';
  const query = parts.ssl ? '?ssl=true' : '';
  const hostFormatted = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  return `mysql://${auth}${hostFormatted}:${port}${db}${query}`;
}

/**
 * Redact inline credentials from any error message before returning to clients.
 */
export function redactErrorSecrets(message: string): string {
  return message
    .replace(/(mysql2?:\/\/[^:\s/]+:)([^@\s]+)(@)/gi, '$1****$3')
    .replace(/(password\s*[:=]\s*)([^\s,;]+)/gi, '$1****')
    .replace(/(x-api-key\s*[:=]\s*)([^\s,;]+)/gi, '$1****')
    .replace(/(api[_-]?key\s*[:=]\s*)([^\s,;]+)/gi, '$1****')
    .replace(/(Bearer\s+)([^\s,;]+)/gi, '$1****')
    .replace(/\b(sk-[A-Za-z0-9_-]{4})[A-Za-z0-9_-]+/g, '$1****')
    .replace(/\b(gw_tok_[A-Za-z0-9_-]{4})[A-Za-z0-9_-]+/g, '$1****');
}

export function maskSecretHint(secret: string | undefined): string | null {
  if (!secret || secret.length === 0) return null;
  if (secret.length <= 4) return '••••';
  return `••••${secret.slice(-4)}`;
}

function normalizeOptionalHttpUrl(raw: string, fieldLabel: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`${fieldLabel} 格式无效，请填写有效的 http(s):// 地址`);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`${fieldLabel} 仅支持 https:// 或 http:// 协议`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`${fieldLabel} 不得包含内联用户名或密码`);
  }
  return trimmed;
}

export function mergeStoredConfig(
  current: StoredRuntimeConfig,
  patch: RuntimeConfigPatch,
): StoredRuntimeConfig {
  const next: StoredRuntimeConfig = { ...current };

  if (patch.cf_analytics === null) delete next.cf_analytics;
  else if (patch.cf_analytics) next.cf_analytics = patch.cf_analytics;

  const clearingMysqlOnly =
    Boolean(patch.clear_mysql_config) && !patch.mysql_uri?.trim() && !patch.mysql_host?.trim();
  if (patch.clear_mysql_config) {
    delete next.mysql_host;
    delete next.mysql_port;
    delete next.mysql_user;
    delete next.mysql_password;
    delete next.mysql_database;
    delete next.mysql_ssl;
  }

  if (!clearingMysqlOnly) {
    if (patch.mysql_uri && patch.mysql_uri.trim().length > 0) {
      const parsed = parseMysqlUri(patch.mysql_uri);
      next.mysql_host = parsed.host;
      next.mysql_port = parsed.port;
      if (parsed.user) next.mysql_user = parsed.user;
      if (parsed.password) next.mysql_password = parsed.password;
      if (parsed.database) next.mysql_database = parsed.database;
      next.mysql_ssl = parsed.ssl;
    }

    if (patch.mysql_host !== undefined) {
      const v = patch.mysql_host.trim();
      if (v) next.mysql_host = v;
      else delete next.mysql_host;
    }
    if (patch.mysql_port !== undefined) next.mysql_port = patch.mysql_port;
    if (patch.mysql_user !== undefined) {
      const v = patch.mysql_user.trim();
      if (v) next.mysql_user = v;
      else delete next.mysql_user;
    }
    if (patch.clear_mysql_password) {
      delete next.mysql_password;
    } else if (patch.mysql_password !== undefined && patch.mysql_password.length > 0) {
      next.mysql_password = patch.mysql_password;
    }
    if (patch.mysql_database !== undefined) {
      const v = patch.mysql_database.trim();
      if (v) next.mysql_database = v;
      else delete next.mysql_database;
    }
    if (patch.mysql_ssl !== undefined) next.mysql_ssl = patch.mysql_ssl;
  }

  if (patch.openai_base_url !== undefined) {
    const v = patch.openai_base_url.trim();
    if (v) next.openai_base_url = v;
    else delete next.openai_base_url;
  }
  if (patch.clear_openai_api_key) {
    delete next.openai_api_key;
  } else if (patch.openai_api_key !== undefined && patch.openai_api_key.trim().length > 0) {
    next.openai_api_key = patch.openai_api_key.trim();
  }
  if (patch.llm_provider !== undefined) next.llm_provider = patch.llm_provider;
  if (patch.workers_llm_model !== undefined) next.workers_llm_model = patch.workers_llm_model;
  if (patch.llm_model !== undefined) {
    const v = patch.llm_model.trim();
    if (v) next.llm_model = v;
    else delete next.llm_model;
  }
  if (patch.llm_small_model !== undefined) {
    const v = patch.llm_small_model.trim();
    if (v) next.llm_small_model = v;
    else delete next.llm_small_model;
  }
  if (patch.llm_temperature !== undefined) {
    const v = patch.llm_temperature.trim();
    if (v) next.llm_temperature = v;
    else delete next.llm_temperature;
  }

  if (patch.embedder_provider !== undefined && patch.embedder_provider !== (current.embedder_provider ?? 'openai')) {
    // Swap only the model and dimension. Credentials stay with the OpenAI endpoint.
    const alternate = current.alternate_embedding;
    next.alternate_embedding = current.embedding_model && current.embedding_dim
      ? { model: current.embedding_model, dim: current.embedding_dim } : undefined;
    next.embedding_model = alternate?.model;
    next.embedding_dim = alternate?.dim;
  }
  if (patch.embedder_provider !== undefined) next.embedder_provider = patch.embedder_provider;
  if (patch.embedding_base_url !== undefined) {
    const v = patch.embedding_base_url.trim();
    if (v) next.embedding_base_url = v;
    else delete next.embedding_base_url;
  }
  if (patch.clear_embedding_api_key) {
    delete next.embedding_api_key;
  } else if (patch.embedding_api_key !== undefined && patch.embedding_api_key.trim().length > 0) {
    next.embedding_api_key = patch.embedding_api_key.trim();
  }
  if (patch.embedding_model !== undefined) {
    const v = patch.embedding_model.trim();
    if (v) next.embedding_model = v;
    else delete next.embedding_model;
  }
  if (patch.embedding_dim !== undefined) next.embedding_dim = patch.embedding_dim;

  if (patch.reranker_model !== undefined) {
    const v = patch.reranker_model.trim();
    if (v) next.reranker_model = v;
    else delete next.reranker_model;
  }
  if (patch.default_group_id !== undefined) {
    const v = patch.default_group_id.trim();
    if (v) next.default_group_id = v;
    else delete next.default_group_id;
  }
  if (patch.max_vector_scan_rows !== undefined) {
    next.max_vector_scan_rows = patch.max_vector_scan_rows;
  }

  if (patch.image_api_base_url !== undefined) {
    const v = normalizeOptionalHttpUrl(patch.image_api_base_url, '生图 API Base URL');
    if (v) next.image_api_base_url = v;
    else delete next.image_api_base_url;
  }
  if (patch.clear_image_api_key) {
    delete next.image_api_key;
  } else if (patch.image_api_key !== undefined && patch.image_api_key.trim().length > 0) {
    next.image_api_key = patch.image_api_key.trim();
  }
  if (patch.image_model !== undefined) {
    const v = patch.image_model.trim();
    if (v) next.image_model = v;
    else delete next.image_model;
  }
  if (patch.image_r2_public_base_url !== undefined) {
    const v = normalizeOptionalHttpUrl(patch.image_r2_public_base_url, 'R2 公开访问域名');
    if (v) next.image_r2_public_base_url = v;
    else delete next.image_r2_public_base_url;
  }

  if (patch.clear_api_auth_token) {
    delete next.api_auth_token;
  } else if (patch.api_auth_token !== undefined && patch.api_auth_token.trim().length > 0) {
    next.api_auth_token = patch.api_auth_token.trim();
  }

  if (patch.mcp_block_destructive !== undefined) {
    next.mcp_block_destructive = Boolean(patch.mcp_block_destructive);
  }

  if (patch.revoke_scoped_token_id) {
    const targetId = patch.revoke_scoped_token_id.trim();
    const filtered = (next.scoped_api_tokens ?? []).filter((t) => t.id !== targetId);
    if (filtered.length > 0) next.scoped_api_tokens = filtered;
    else delete next.scoped_api_tokens;
  }

  if (patch.add_scoped_token) {
    const existingList = [...(next.scoped_api_tokens ?? [])];
    if (existingList.length >= MAX_SCOPED_API_TOKENS) {
      throw new Error(`作用域令牌数量已达上限（最多 ${MAX_SCOPED_API_TOKENS} 个），请先吊销不再使用的令牌`);
    }
    const cleanGroups = Array.from(
      new Set(
        (patch.add_scoped_token.allowed_groups ?? [])
          .map((g) => g.trim())
          .filter((g) => g.length > 0),
      ),
    );
    validateGroupIds(cleanGroups);
    const idValue = patch.add_scoped_token.id?.trim() || crypto.randomUUID();
    const labelValue = patch.add_scoped_token.label.trim().slice(0, 128);
    if (!labelValue) {
      throw new Error('令牌备注名称不能为空');
    }
    const tokenValue = patch.add_scoped_token.token?.trim() || generateScopedApiToken();
    if (tokenValue.length < 12) {
      throw new Error('作用域令牌长度不能少于 12 个字符');
    }
    if (next.api_auth_token && tokenValue === next.api_auth_token) {
      throw new Error('作用域令牌不得与主 API_AUTH_TOKEN 相同');
    }
    if (existingList.some((t) => t.id === idValue)) {
      throw new Error(`作用域令牌 ID '${idValue}' 已存在`);
    }
    if (existingList.some((t) => t.token === tokenValue)) {
      throw new Error('作用域令牌值已存在，请重新生成');
    }
    const entry: ScopedApiTokenEntry = {
      id: idValue,
      label: labelValue,
      token: tokenValue,
      role: patch.add_scoped_token.role === 'readwrite' ? 'readwrite' : 'readonly',
      allowed_groups: cleanGroups,
      block_destructive:
        patch.add_scoped_token.role === 'readonly'
          ? true
          : Boolean(patch.add_scoped_token.block_destructive),
      created_at: new Date().toISOString(),
    };
    existingList.push(entry);
    next.scoped_api_tokens = existingList;
  }

  next.updated_at = new Date().toISOString();
  // Pre-validate against DO snapshot schema before persisting to D1 so D1 and DO can never drift out of sync
  StoredRuntimeConfigSnapshotSchema.parse(next);
  return next;
}

export const WORKERS_AI_DAILY_FREE_NEURONS = 10_000;

const WORKERS_AI_NEURONS_PER_MILLION_TOKENS: Record<string, number> = {
  '@cf/baai/bge-m3': 1075,
  '@cf/baai/bge-small-en-v1.5': 1841,
  '@cf/baai/bge-base-en-v1.5': 6058,
  '@cf/baai/bge-large-en-v1.5': 18582,
};

export function getNeuronsPerMillionTokens(model: string): number {
  return WORKERS_AI_NEURONS_PER_MILLION_TOKENS[model.trim().toLowerCase()] ?? 1075;
}

export function getCurrentUtcDate(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}

/**
 * Estimate input tokens for embedding texts (CJK ~1.35 tokens/char, Latin/ASCII ~0.28 tokens/char).
 */
export function estimateEmbeddingInputTokens(texts: string[]): number {
  let total = 0;
  for (const raw of texts) {
    const s = raw.trim();
    if (!s) continue;
    let cjk = 0;
    let other = 0;
    for (const ch of s) {
      const cp = ch.codePointAt(0) ?? 0;
      if (
        (cp >= 0x4e00 && cp <= 0x9fff) ||
        (cp >= 0x3400 && cp <= 0x4dbf) ||
        (cp >= 0x3040 && cp <= 0x30ff) ||
        (cp >= 0xac00 && cp <= 0xd7af)
      ) {
        cjk++;
      } else {
        other++;
      }
    }
    total += Math.max(1, Math.ceil(cjk * 1.35 + other * 0.28));
  }
  return Math.max(1, total);
}

export interface WorkersAiDailyUsageRecord {
  utc_date: string;
  calls: number;
  input_tokens: number;
  neurons_used: number;
  updated_at: string | null;
}

export interface WorkersAiQuotaSnapshot {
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

export const AiUsageDeltaSchema = z.object({
  utc_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  calls: z.number().int().min(0).max(10000),
  input_tokens: z.number().int().min(0).max(10_000_000),
  neurons_used: z.number().min(0).max(1_000_000),
});

export const PASSCODE_MAX_ATTEMPTS = 5;
export const PASSCODE_WINDOW_MS = 15 * 60_000;
export const PASSCODE_LOCK_MS = 5 * 60_000;

export interface PasscodeRateLimitStatus {
  allowed: boolean;
  remainingAttempts: number;
  retryAfterSeconds: number;
}

export const PasscodeRateLimitRequestSchema = z.object({
  action: z.enum(['check', 'fail', 'reset']),
  key: z.string().min(1).max(256),
  maxAttempts: z.number().int().min(1).max(200).optional(),
});

interface RateLimitRowState {
  failures: number;
  window_started_at: number;
  locked_until: number;
}

function stepRateLimitState(
  prev: RateLimitRowState | null,
  action: 'check' | 'fail' | 'reset',
  nowMs: number,
  maxAttempts: number = PASSCODE_MAX_ATTEMPTS,
): { next: RateLimitRowState | null; status: PasscodeRateLimitStatus } {
  if (action === 'reset') {
    return {
      next: null,
      status: { allowed: true, remainingAttempts: maxAttempts, retryAfterSeconds: 0 },
    };
  }

  let current = prev;
  if (current && current.locked_until > nowMs) {
    return {
      next: current,
      status: {
        allowed: false,
        remainingAttempts: 0,
        retryAfterSeconds: Math.max(1, Math.ceil((current.locked_until - nowMs) / 1000)),
      },
    };
  }

  if (current && (current.locked_until > 0 || nowMs - current.window_started_at > PASSCODE_WINDOW_MS)) {
    current = null;
  }

  if (action === 'check') {
    const failures = current?.failures ?? 0;
    return {
      next: current,
      status: {
        allowed: true,
        remainingAttempts: Math.max(0, maxAttempts - failures),
        retryAfterSeconds: 0,
      },
    };
  }

  const nextFailures = (current?.failures ?? 0) + 1;
  const windowStartedAt = current?.window_started_at ?? nowMs;
  const lockedUntil = nextFailures >= maxAttempts ? nowMs + PASSCODE_LOCK_MS : 0;
  const next: RateLimitRowState = {
    failures: nextFailures,
    window_started_at: windowStartedAt,
    locked_until: lockedUntil,
  };
  const allowed = lockedUntil === 0;
  return {
    next,
    status: {
      allowed,
      remainingAttempts: Math.max(0, maxAttempts - nextFailures),
      retryAfterSeconds: allowed ? 0 : Math.ceil(PASSCODE_LOCK_MS / 1000),
    },
  };
}

export interface RuntimeConfigStore {
  get(): Promise<StoredRuntimeConfig>;
  save(patch: RuntimeConfigPatch): Promise<StoredRuntimeConfig>;
  replaceSnapshot?(snapshot: StoredRuntimeConfig): Promise<StoredRuntimeConfig>;
  savePasscode?(patch: PasscodeConfigPatch): Promise<StoredRuntimeConfig>;
  getAiUsage?(utcDate: string): Promise<WorkersAiDailyUsageRecord>;
  recordAiUsage?(delta: {
    utc_date: string;
    calls: number;
    input_tokens: number;
    neurons_used: number;
  }): Promise<WorkersAiDailyUsageRecord>;
  handlePasscodeRateLimit?(
    action: 'check' | 'fail' | 'reset',
    key: string,
    maxAttempts?: number,
  ): Promise<PasscodeRateLimitStatus>;
}

/**
 * SQLite Durable Object backing store for runtime configuration & daily Workers AI usage.
 */
export class DurableObjectSqlConfigStore {
  private readonly sql: CfSqlStorageLike;

  constructor(sql: CfSqlStorageLike) {
    this.sql = sql;
    this.init();
  }

  init(): void {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS runtime_config (
        config_key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )
    `);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS workers_ai_daily_usage (
        utc_date TEXT PRIMARY KEY,
        calls INTEGER NOT NULL DEFAULT 0,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        neurons_used REAL NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      )
    `);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS passcode_rate_limits (
        rate_key TEXT PRIMARY KEY,
        failures INTEGER NOT NULL DEFAULT 0,
        window_started_at INTEGER NOT NULL,
        locked_until INTEGER NOT NULL DEFAULT 0
      )
    `);
  }

  getSync(): StoredRuntimeConfig {
    const rows = this.sql
      .exec(`SELECT value_json FROM runtime_config WHERE config_key = ?`, SINGLETON_ROW_KEY)
      .toArray();
    const raw = rows[0]?.value_json;
    if (typeof raw !== 'string') return {};
    try {
      return JSON.parse(raw) as StoredRuntimeConfig;
    } catch {
      return {};
    }
  }

  saveSync(patch: RuntimeConfigPatch): StoredRuntimeConfig {
    const current = this.getSync();
    const next = mergeStoredConfig(current, patch);
    const updatedAt = next.updated_at ?? new Date().toISOString();
    this.sql.exec(
      `INSERT INTO runtime_config (config_key, value_json, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(config_key) DO UPDATE SET
         value_json = excluded.value_json,
         updated_at = excluded.updated_at`,
      SINGLETON_ROW_KEY,
      JSON.stringify(next),
      updatedAt,
    );
    return next;
  }

  replaceSnapshotSync(snapshot: StoredRuntimeConfig): StoredRuntimeConfig {
    const current = this.getSync();
    if (
      current.updated_at &&
      snapshot.updated_at &&
      snapshot.updated_at < current.updated_at
    ) {
      return current;
    }
    const updatedAt = snapshot.updated_at ?? new Date().toISOString();
    const persisted = { ...snapshot, updated_at: updatedAt };
    this.sql.exec(
      `INSERT INTO runtime_config (config_key, value_json, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(config_key) DO UPDATE SET
         value_json = excluded.value_json,
         updated_at = excluded.updated_at`,
      SINGLETON_ROW_KEY,
      JSON.stringify(persisted),
      updatedAt,
    );
    return persisted;
  }

  savePasscodeSync(patch: PasscodeConfigPatch): StoredRuntimeConfig {
    const current = this.getSync();
    const next = mergeStoredPasscodeConfig(current, patch);
    const updatedAt = next.updated_at ?? new Date().toISOString();
    this.sql.exec(
      `INSERT INTO runtime_config (config_key, value_json, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(config_key) DO UPDATE SET
         value_json = excluded.value_json,
         updated_at = excluded.updated_at`,
      SINGLETON_ROW_KEY,
      JSON.stringify(next),
      updatedAt,
    );
    return next;
  }

  getAiUsageSync(utcDate: string): WorkersAiDailyUsageRecord {
    const rows = this.sql
      .exec(
        `SELECT utc_date, calls, input_tokens, neurons_used, updated_at
         FROM workers_ai_daily_usage WHERE utc_date = ?`,
        utcDate,
      )
      .toArray();
    const row = rows[0];
    if (!row) {
      return { utc_date: utcDate, calls: 0, input_tokens: 0, neurons_used: 0, updated_at: null };
    }
    return {
      utc_date: String(row.utc_date),
      calls: Number(row.calls ?? 0),
      input_tokens: Number(row.input_tokens ?? 0),
      neurons_used: Number(row.neurons_used ?? 0),
      updated_at: row.updated_at ? String(row.updated_at) : null,
    };
  }

  recordAiUsageSync(delta: {
    utc_date: string;
    calls: number;
    input_tokens: number;
    neurons_used: number;
  }): WorkersAiDailyUsageRecord {
    const now = new Date().toISOString();
    this.sql.exec(
      `INSERT INTO workers_ai_daily_usage (utc_date, calls, input_tokens, neurons_used, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(utc_date) DO UPDATE SET
         calls = calls + excluded.calls,
         input_tokens = input_tokens + excluded.input_tokens,
         neurons_used = neurons_used + excluded.neurons_used,
         updated_at = excluded.updated_at`,
      delta.utc_date,
      delta.calls,
      delta.input_tokens,
      delta.neurons_used,
      now,
    );
    return this.getAiUsageSync(delta.utc_date);
  }

  handlePasscodeRateLimitSync(
    action: 'check' | 'fail' | 'reset',
    key: string,
    maxAttempts: number = PASSCODE_MAX_ATTEMPTS,
    nowMs: number = Date.now(),
  ): PasscodeRateLimitStatus {
    const rows = this.sql
      .exec(
        `SELECT failures, window_started_at, locked_until FROM passcode_rate_limits WHERE rate_key = ?`,
        key,
      )
      .toArray();
    const row = rows[0];
    const prev: RateLimitRowState | null = row
      ? {
          failures: Number(row.failures ?? 0),
          window_started_at: Number(row.window_started_at ?? nowMs),
          locked_until: Number(row.locked_until ?? 0),
        }
      : null;

    const { next, status } = stepRateLimitState(prev, action, nowMs, maxAttempts);
    if (!next) {
      if (prev) {
        this.sql.exec(`DELETE FROM passcode_rate_limits WHERE rate_key = ?`, key);
      }
    } else {
      this.sql.exec(
        `INSERT INTO passcode_rate_limits (rate_key, failures, window_started_at, locked_until)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(rate_key) DO UPDATE SET
           failures = excluded.failures,
           window_started_at = excluded.window_started_at,
           locked_until = excluded.locked_until`,
        key,
        next.failures,
        next.window_started_at,
        next.locked_until,
      );
    }
    return status;
  }
}

/**
 * In-memory runtime config store for Vitest tests.
 */
export class InMemoryRuntimeConfigStore implements RuntimeConfigStore {
  private config: StoredRuntimeConfig = {};
  private aiUsage = new Map<string, WorkersAiDailyUsageRecord>();
  private passcodeLimits = new Map<string, RateLimitRowState>();

  async get(): Promise<StoredRuntimeConfig> {
    return { ...this.config };
  }

  async save(patch: RuntimeConfigPatch): Promise<StoredRuntimeConfig> {
    this.config = mergeStoredConfig(this.config, patch);
    return { ...this.config };
  }

  async savePasscode(patch: PasscodeConfigPatch): Promise<StoredRuntimeConfig> {
    this.config = mergeStoredPasscodeConfig(this.config, patch);
    return { ...this.config };
  }

  async getAiUsage(utcDate: string): Promise<WorkersAiDailyUsageRecord> {
    return (
      this.aiUsage.get(utcDate) ?? {
        utc_date: utcDate,
        calls: 0,
        input_tokens: 0,
        neurons_used: 0,
        updated_at: null,
      }
    );
  }

  async recordAiUsage(delta: {
    utc_date: string;
    calls: number;
    input_tokens: number;
    neurons_used: number;
  }): Promise<WorkersAiDailyUsageRecord> {
    const prev = await this.getAiUsage(delta.utc_date);
    const next: WorkersAiDailyUsageRecord = {
      utc_date: delta.utc_date,
      calls: prev.calls + delta.calls,
      input_tokens: prev.input_tokens + delta.input_tokens,
      neurons_used: prev.neurons_used + delta.neurons_used,
      updated_at: new Date().toISOString(),
    };
    this.aiUsage.set(delta.utc_date, next);
    return next;
  }

  async handlePasscodeRateLimit(
    action: 'check' | 'fail' | 'reset',
    key: string,
    maxAttempts: number = PASSCODE_MAX_ATTEMPTS,
    nowMs: number = Date.now(),
  ): Promise<PasscodeRateLimitStatus> {
    const prev = this.passcodeLimits.get(key) ?? null;
    const { next, status } = stepRateLimitState(prev, action, nowMs, maxAttempts);
    if (!next) {
      this.passcodeLimits.delete(key);
    } else {
      this.passcodeLimits.set(key, next);
    }
    return status;
  }
}

const fallbackPasscodeLimits = new Map<string, RateLimitRowState>();
const MAX_FALLBACK_RATE_KEYS = 500;

async function runPasscodeRateLimitAction(
  env: Env,
  action: 'check' | 'fail' | 'reset',
  key: string,
  maxAttempts: number = PASSCODE_MAX_ATTEMPTS,
  overrideStore?: RuntimeConfigStore,
): Promise<PasscodeRateLimitStatus> {
  const safeKey = key.trim().slice(0, 256) || 'global';
  if (overrideStore?.handlePasscodeRateLimit) {
    return overrideStore.handlePasscodeRateLimit(action, safeKey, maxAttempts);
  }

  if (env.GROUP_QUEUE_DO) {
    try {
      const stub = env.GROUP_QUEUE_DO.get(env.GROUP_QUEUE_DO.idFromName(RUNTIME_CONFIG_DO_NAME));
      const res = await stub.fetch('https://runtime-config.internal/passcode-rate-limit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, key: safeKey, maxAttempts }),
      });
      if (res.ok) {
        return (await res.json()) as PasscodeRateLimitStatus;
      }
    } catch (err) {
      console.warn('[config-store] DO passcode rate-limit check failed, falling back:', err);
    }
  }

  const nowMs = Date.now();
  if (fallbackPasscodeLimits.size >= MAX_FALLBACK_RATE_KEYS) {
    for (const [k, v] of fallbackPasscodeLimits.entries()) {
      if (v.locked_until <= nowMs && nowMs - v.window_started_at > PASSCODE_WINDOW_MS) {
        fallbackPasscodeLimits.delete(k);
      }
    }
    // Enforce strict hard ceiling against distributed key flooding within a single active window
    for (const k of fallbackPasscodeLimits.keys()) {
      if (fallbackPasscodeLimits.size < MAX_FALLBACK_RATE_KEYS) break;
      if (k === '__global_passcode__') continue;
      fallbackPasscodeLimits.delete(k);
    }
  }
  const prev = fallbackPasscodeLimits.get(safeKey) ?? null;
  const { next, status } = stepRateLimitState(prev, action, nowMs, maxAttempts);
  if (!next) {
    fallbackPasscodeLimits.delete(safeKey);
  } else {
    fallbackPasscodeLimits.set(safeKey, next);
  }
  return status;
}

export async function checkPasscodeRateLimit(
  env: Env,
  key: string,
  overrideStore?: RuntimeConfigStore,
  maxAttempts?: number,
): Promise<PasscodeRateLimitStatus> {
  return runPasscodeRateLimitAction(env, 'check', key, maxAttempts ?? PASSCODE_MAX_ATTEMPTS, overrideStore);
}

export async function recordPasscodeFailure(
  env: Env,
  key: string,
  overrideStore?: RuntimeConfigStore,
  maxAttempts?: number,
): Promise<PasscodeRateLimitStatus> {
  return runPasscodeRateLimitAction(env, 'fail', key, maxAttempts ?? PASSCODE_MAX_ATTEMPTS, overrideStore);
}

export async function clearPasscodeRateLimit(
  env: Env,
  key: string,
  overrideStore?: RuntimeConfigStore,
): Promise<void> {
  await runPasscodeRateLimitAction(env, 'reset', key, PASSCODE_MAX_ATTEMPTS, overrideStore);
}

export async function recordWorkersAiUsage(
  env: Env,
  model: string,
  texts: string[],
  overrideStore?: RuntimeConfigStore,
): Promise<void> {
  if (texts.length === 0) return;
  const utcDate = getCurrentUtcDate();
  const inputTokens = estimateEmbeddingInputTokens(texts);
  const rate = getNeuronsPerMillionTokens(model);
  const neuronsUsed = (inputTokens / 1_000_000) * rate;
  const delta = {
    utc_date: utcDate,
    calls: 1,
    input_tokens: inputTokens,
    neurons_used: neuronsUsed,
  };

  try {
    if (overrideStore?.recordAiUsage) {
      await overrideStore.recordAiUsage(delta);
      return;
    }
    if (!env.GROUP_QUEUE_DO) return;
    const stub = env.GROUP_QUEUE_DO.get(env.GROUP_QUEUE_DO.idFromName(RUNTIME_CONFIG_DO_NAME));
    await stub.fetch('https://runtime-config.internal/ai-usage', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(delta),
    });
  } catch {
    // Telemetry metering must never fail primary embedding requests
  }
}

export async function getWorkersAiQuotaSnapshot(
  env: Env,
  overrideStore?: RuntimeConfigStore,
): Promise<WorkersAiQuotaSnapshot> {
  const utcDate = getCurrentUtcDate();
  const enabled = env.EMBEDDER_PROVIDER === 'workers_ai' && Boolean(env.AI);
  const model =
    env.EMBEDDER_PROVIDER === 'workers_ai'
      ? env.EMBEDDING_MODEL?.trim() || '@cf/baai/bge-m3'
      : '@cf/baai/bge-m3';
  const rate = getNeuronsPerMillionTokens(model);

  let record: WorkersAiDailyUsageRecord = {
    utc_date: utcDate,
    calls: 0,
    input_tokens: 0,
    neurons_used: 0,
    updated_at: null,
  };
  try {
    if (overrideStore?.getAiUsage) {
      record = await overrideStore.getAiUsage(utcDate);
    } else if (env.GROUP_QUEUE_DO) {
      const stub = env.GROUP_QUEUE_DO.get(env.GROUP_QUEUE_DO.idFromName(RUNTIME_CONFIG_DO_NAME));
      const res = await stub.fetch(
        `https://runtime-config.internal/ai-usage?date=${encodeURIComponent(utcDate)}`,
      );
      if (res.ok) {
        const data = (await res.json()) as { usage?: WorkersAiDailyUsageRecord };
        if (data.usage) record = data.usage;
      }
    }
  } catch {
    // Fallback to zeroed snapshot if DO unreachable
  }

  const usedNeurons = Math.round(record.neurons_used * 100) / 100;
  const remainingNeurons = Math.max(
    0,
    Math.round((WORKERS_AI_DAILY_FREE_NEURONS - record.neurons_used) * 100) / 100,
  );
  const rawPct = ((WORKERS_AI_DAILY_FREE_NEURONS - record.neurons_used) / WORKERS_AI_DAILY_FREE_NEURONS) * 100;
  const remainingPercent = Math.max(0, Math.min(100, Math.round(rawPct * 10) / 10));

  return {
    enabled,
    ai_bound: Boolean(env.AI),
    model,
    utc_date: utcDate,
    daily_limit_neurons: WORKERS_AI_DAILY_FREE_NEURONS,
    used_neurons: usedNeurons,
    remaining_neurons: remainingNeurons,
    remaining_percent: remainingPercent,
    used_tokens: record.input_tokens,
    calls: record.calls,
    neurons_per_million_tokens: rate,
    tracking_mode: 'worker-estimated',
  };
}

export interface EffectiveEnvResolution {
  env: Env;
  stored: StoredRuntimeConfig;
  databaseSource: 'hyperdrive' | 'console' | 'env' | 'none';
  openaiApiKeySource: 'env' | 'console' | 'none';
  embeddingApiKeySource: 'env' | 'console' | 'none';
  imageApiKeySource: 'env' | 'console' | 'none';
  apiAuthTokenSource: 'env' | 'console' | 'none';
  configStoreBackend: 'd1' | 'durable_object' | 'memory' | 'none';
  persistentStoreAvailable: boolean;
}

const d1Initialized = new WeakSet<D1DatabaseLike>();

async function ensureD1ConfigTable(db: D1DatabaseLike): Promise<void> {
  if (d1Initialized.has(db)) return;
  // Use prepared DDL instead of D1 `exec()`, because Cloudflare D1 `exec()` splits SQL
  // by newline and fails with `D1_EXEC_ERROR: incomplete input: SQLITE_ERROR` on multi-line DDL.
  await db
    .prepare(
      'CREATE TABLE IF NOT EXISTS runtime_config (config_key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at TEXT NOT NULL)',
    )
    .run();
  d1Initialized.add(db);
}

function isD1MissingTableError(err: unknown): boolean {
  let cur: unknown = err;
  for (let depth = 0; depth < 3 && cur; depth++) {
    const msg =
      cur instanceof Error
        ? cur.message
        : typeof cur === 'object' && cur !== null && typeof (cur as { message?: unknown }).message === 'string'
          ? String((cur as { message: string }).message)
          : String(cur);
    if (/no such table/i.test(msg)) return true;
    cur = typeof cur === 'object' && cur !== null ? (cur as { cause?: unknown }).cause : undefined;
  }
  return false;
}

async function readD1RuntimeConfig(db: D1DatabaseLike): Promise<StoredRuntimeConfig | null> {
  const runSelect = () =>
    db
      .prepare(`SELECT value_json FROM runtime_config WHERE config_key = ?`)
      .bind(SINGLETON_ROW_KEY)
      .first<{ value_json?: string }>();

  let row: { value_json?: string } | null;
  try {
    // Query directly first to avoid paying a cold-start DDL write RTT on every fresh Worker isolate
    row = await runSelect();
    d1Initialized.add(db);
  } catch (err) {
    if (!isD1MissingTableError(err)) throw err;
    // Evict stale WeakSet entry so the same isolate still self-heals if the D1 table was dropped/recreated
    d1Initialized.delete(db);
    await ensureD1ConfigTable(db);
    row = await runSelect();
  }
  if (!row || typeof row.value_json !== 'string') return null;
  try {
    return JSON.parse(row.value_json) as StoredRuntimeConfig;
  } catch {
    return null;
  }
}

async function writeD1RuntimeConfig(
  db: D1DatabaseLike,
  config: StoredRuntimeConfig,
): Promise<StoredRuntimeConfig> {
  await ensureD1ConfigTable(db);
  const updatedAt = config.updated_at ?? new Date().toISOString();
  await db
    .prepare(
      `INSERT INTO runtime_config (config_key, value_json, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(config_key) DO UPDATE SET
         value_json = excluded.value_json,
         updated_at = excluded.updated_at`,
    )
    .bind(SINGLETON_ROW_KEY, JSON.stringify(config), updatedAt)
    .run();
  return config;
}

async function readDoRuntimeConfig(
  env: Env,
): Promise<{ stored: StoredRuntimeConfig; available: boolean }> {
  if (!env.GROUP_QUEUE_DO) return { stored: {}, available: false };
  try {
    const stub = env.GROUP_QUEUE_DO.get(env.GROUP_QUEUE_DO.idFromName(RUNTIME_CONFIG_DO_NAME));
    const res = await stub.fetch('https://runtime-config.internal/runtime-config');
    if (!res.ok) return { stored: {}, available: true };
    const data = (await res.json()) as { config?: StoredRuntimeConfig };
    return { stored: data.config ?? {}, available: true };
  } catch {
    return { stored: {}, available: false };
  }
}

async function syncDoSnapshotWithRetry(
  env: Env,
  snapshot: StoredRuntimeConfig,
): Promise<void> {
  if (!env.GROUP_QUEUE_DO) return;
  const stub = env.GROUP_QUEUE_DO.get(env.GROUP_QUEUE_DO.idFromName(RUNTIME_CONFIG_DO_NAME));
  let lastErr: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await stub.fetch('https://runtime-config.internal/runtime-config-snapshot', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(snapshot),
      });
      if (res.ok) return;
      lastErr = new Error(`DO mirror HTTP ${res.status}`);
    } catch (err) {
      lastErr = err;
    }
  }
  console.warn('[config-store] Failed to sync full runtime config snapshot to DO mirror after retry:', lastErr);
}

export async function readRuntimeConfig(
  env: Env,
  overrideStore?: RuntimeConfigStore,
): Promise<{
  stored: StoredRuntimeConfig;
  persistentStoreAvailable: boolean;
  configStoreBackend: EffectiveEnvResolution['configStoreBackend'];
}> {
  if (overrideStore) {
    return {
      stored: await overrideStore.get(),
      persistentStoreAvailable: true,
      configStoreBackend: 'memory',
    };
  }

  // Prefer Cloudflare D1 (`CONFIG_DB`) when bound; auto-migrate legacy DO config on first read
  if (env.CONFIG_DB) {
    try {
      const fromD1 = await readD1RuntimeConfig(env.CONFIG_DB);
      if (fromD1 !== null) {
        return { stored: fromD1, persistentStoreAvailable: true, configStoreBackend: 'd1' };
      }
      const fromDo = await readDoRuntimeConfig(env);
      if (Object.keys(fromDo.stored).length > 0) {
        try {
          await writeD1RuntimeConfig(env.CONFIG_DB, fromDo.stored);
        } catch (err) {
          console.warn('[config-store] Failed to migrate legacy DO config into D1:', err);
        }
        return { stored: fromDo.stored, persistentStoreAvailable: true, configStoreBackend: 'd1' };
      }
      return { stored: {}, persistentStoreAvailable: true, configStoreBackend: 'd1' };
    } catch (err) {
      console.warn('[config-store] D1 read failed, falling back to DO SQLite mirror:', err);
    }
  }

  const fromDo = await readDoRuntimeConfig(env);
  return {
    stored: fromDo.stored,
    persistentStoreAvailable: fromDo.available,
    configStoreBackend: fromDo.available ? 'durable_object' : 'none',
  };
}

export async function saveRuntimeConfig(
  env: Env,
  patch: RuntimeConfigPatch,
  overrideStore?: RuntimeConfigStore,
): Promise<StoredRuntimeConfig> {
  if (overrideStore) {
    return overrideStore.save(patch);
  }
  if (env.CONFIG_DB) {
    const current = (await readD1RuntimeConfig(env.CONFIG_DB)) ?? (await readDoRuntimeConfig(env)).stored;
    const next = mergeStoredConfig(current, patch);
    await writeD1RuntimeConfig(env.CONFIG_DB, next);
    await syncDoSnapshotWithRetry(env, next);
    return next;
  }
  if (!env.GROUP_QUEUE_DO) {
    throw new Error(
      '当前 Worker 未挂载 CONFIG_DB (D1) 或 GROUP_QUEUE_DO (Durable Object)，无法在控制台持久化配置，请检查 wrangler.jsonc 绑定。',
    );
  }
  const stub = env.GROUP_QUEUE_DO.get(env.GROUP_QUEUE_DO.idFromName(RUNTIME_CONFIG_DO_NAME));
  const res = await stub.fetch('https://runtime-config.internal/runtime-config', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  });
  const data = (await res.json().catch(() => ({}))) as {
    config?: StoredRuntimeConfig;
    error?: string;
  };
  if (!res.ok) {
    throw new Error(data.error || `保存运行时配置失败 (HTTP ${res.status})`);
  }
  return data.config ?? {};
}

export async function savePasscodeConfig(
  env: Env,
  patch: PasscodeConfigPatch,
  overrideStore?: RuntimeConfigStore,
): Promise<StoredRuntimeConfig> {
  if (overrideStore?.savePasscode) {
    return overrideStore.savePasscode(patch);
  }
  if (env.CONFIG_DB) {
    const current = (await readD1RuntimeConfig(env.CONFIG_DB)) ?? (await readDoRuntimeConfig(env)).stored;
    const next = mergeStoredPasscodeConfig(current, patch);
    await writeD1RuntimeConfig(env.CONFIG_DB, next);
    await syncDoSnapshotWithRetry(env, next);
    return next;
  }
  if (!env.GROUP_QUEUE_DO) {
    throw new Error(
      '当前 Worker 未挂载 CONFIG_DB (D1) 或 GROUP_QUEUE_DO (Durable Object)，无法持久化访问口令，请检查 wrangler.jsonc 绑定。',
    );
  }
  const stub = env.GROUP_QUEUE_DO.get(env.GROUP_QUEUE_DO.idFromName(RUNTIME_CONFIG_DO_NAME));
  const res = await stub.fetch('https://runtime-config.internal/passcode-config', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  });
  const data = (await res.json().catch(() => ({}))) as {
    config?: StoredRuntimeConfig;
    error?: string;
  };
  if (!res.ok) {
    throw new Error(data.error || `保存访问口令配置失败 (HTTP ${res.status})`);
  }
  return data.config ?? {};
}

export function mergeRuntimeConfigWithEnv(
  baseEnv: Env,
  stored: StoredRuntimeConfig,
  persistentStoreAvailable: boolean,
  configStoreBackend: EffectiveEnvResolution['configStoreBackend'] = persistentStoreAvailable
    ? 'durable_object'
    : 'none',
): EffectiveEnvResolution {
  const effective: Env = { ...baseEnv };
  if (stored.cf_analytics) {
    effective.CF_ACCOUNT_ID = stored.cf_analytics.account_id;
    effective.CF_ANALYTICS_TOKEN = stored.cf_analytics.token;
  }

  // Console-configured MySQL overrides MYSQL_URI secret, while Hyperdrive binding remains top priority if attached
  const hasConsoleMysql = Boolean(stored.mysql_host?.trim());
  let databaseSource: EffectiveEnvResolution['databaseSource'] = 'none';
  if (baseEnv.HYPERDRIVE?.connectionString) {
    databaseSource = 'hyperdrive';
  } else if (hasConsoleMysql) {
    effective.MYSQL_URI = buildMysqlUriFromParts({
      host: stored.mysql_host!,
      port: stored.mysql_port ?? 3306,
      user: stored.mysql_user,
      password: stored.mysql_password,
      database: stored.mysql_database,
      ssl: stored.mysql_ssl,
    });
    databaseSource = 'console';
  } else if (baseEnv.MYSQL_URI?.trim()) {
    databaseSource = 'env';
  }

  if (stored.openai_base_url) effective.OPENAI_BASE_URL = stored.openai_base_url;
  const openaiApiKeySource: EffectiveEnvResolution['openaiApiKeySource'] = stored.openai_api_key?.trim()
    ? 'console'
    : baseEnv.OPENAI_API_KEY?.trim()
      ? 'env'
      : 'none';
  if (stored.openai_api_key) effective.OPENAI_API_KEY = stored.openai_api_key;
  if (stored.llm_model) effective.LLM_MODEL = stored.llm_model;
  if (stored.llm_small_model) effective.LLM_SMALL_MODEL = stored.llm_small_model;
  if (stored.llm_temperature) effective.LLM_TEMPERATURE = stored.llm_temperature;

  if (stored.embedder_provider) effective.EMBEDDER_PROVIDER = stored.embedder_provider;
  if (stored.embedding_base_url) effective.EMBEDDING_BASE_URL = stored.embedding_base_url;
  const embeddingApiKeySource: EffectiveEnvResolution['embeddingApiKeySource'] =
    stored.embedding_api_key?.trim()
      ? 'console'
      : baseEnv.EMBEDDING_API_KEY?.trim()
        ? 'env'
        : 'none';
  if (stored.embedding_api_key) effective.EMBEDDING_API_KEY = stored.embedding_api_key;
  if (stored.embedding_model) effective.EMBEDDING_MODEL = stored.embedding_model;
  if (stored.embedding_dim !== undefined) effective.EMBEDDING_DIM = String(stored.embedding_dim);

  // Shipped Wrangler defaults include OpenAI model names even on an empty install.
  const freshLlm = effective.AI && !effective.OPENAI_API_KEY?.trim() &&
    !stored.llm_model && !stored.llm_small_model && !stored.openai_base_url;
  effective.LLM_PROVIDER = stored.llm_provider ?? baseEnv.LLM_PROVIDER ?? (freshLlm ? 'workers_ai' : 'openai');
  effective.WORKERS_LLM_MODEL = stored.workers_llm_model ?? baseEnv.WORKERS_LLM_MODEL ?? WORKERS_LLM_MODELS[0];
  if (effective.AI && !stored.embedder_provider && !stored.embedding_model && !stored.embedding_dim &&
      !stored.embedding_base_url && !effective.EMBEDDING_API_KEY?.trim() && !effective.OPENAI_API_KEY?.trim() &&
      (!baseEnv.EMBEDDING_MODEL || baseEnv.EMBEDDING_MODEL === 'text-embedding-3-small')) {
    effective.EMBEDDER_PROVIDER = 'workers_ai';
  }
  if (effective.EMBEDDER_PROVIDER === 'workers_ai') {
    if (!stored.embedding_model && !effective.EMBEDDING_MODEL?.startsWith('@')) {
      effective.EMBEDDING_MODEL = WORKERS_EMBEDDINGS[0].model;
    }
    const preset = WORKERS_EMBEDDINGS.find((item) => item.model === effective.EMBEDDING_MODEL);
    if (preset) effective.EMBEDDING_DIM = String(preset.dim);
  }

  if (stored.reranker_model) effective.RERANKER_MODEL = stored.reranker_model;
  if (stored.default_group_id) effective.DEFAULT_GROUP_ID = stored.default_group_id;
  if (stored.max_vector_scan_rows !== undefined) {
    effective.MAX_VECTOR_SCAN_ROWS = String(stored.max_vector_scan_rows);
  }

  if (stored.image_api_base_url) effective.IMAGE_API_BASE_URL = stored.image_api_base_url;
  const imageApiKeySource: EffectiveEnvResolution['imageApiKeySource'] = stored.image_api_key?.trim()
    ? 'console'
    : baseEnv.IMAGE_API_KEY?.trim()
      ? 'env'
      : 'none';
  if (stored.image_api_key) effective.IMAGE_API_KEY = stored.image_api_key;
  if (stored.image_model) effective.IMAGE_MODEL = stored.image_model;
  if (stored.image_r2_public_base_url) {
    effective.IMAGE_R2_PUBLIC_BASE_URL = stored.image_r2_public_base_url;
  }

  // Env API_AUTH_TOKEN stays authoritative if set; console token takes effect otherwise
  let apiAuthTokenSource: EffectiveEnvResolution['apiAuthTokenSource'] = 'none';
  if (baseEnv.API_AUTH_TOKEN?.trim()) {
    apiAuthTokenSource = 'env';
  } else if (stored.api_auth_token?.trim()) {
    effective.API_AUTH_TOKEN = stored.api_auth_token.trim();
    apiAuthTokenSource = 'console';
  }

  return {
    env: effective,
    stored,
    databaseSource,
    openaiApiKeySource,
    embeddingApiKeySource,
    imageApiKeySource,
    apiAuthTokenSource,
    configStoreBackend,
    persistentStoreAvailable,
  };
}

export async function resolveEffectiveEnv(
  baseEnv: Env,
  overrideStore?: RuntimeConfigStore,
): Promise<EffectiveEnvResolution> {
  let { stored, persistentStoreAvailable, configStoreBackend } = await readRuntimeConfig(
    baseEnv,
    overrideStore,
  );
  const resetToken = baseEnv.CONSOLE_PASSCODE_RESET_TOKEN?.trim().slice(0, 128);
  if (resetToken && stored.console_passcode_reset_applied !== resetToken) {
    const hasStoredPasscode = Boolean(
      stored.console_passcode_hash ||
        stored.console_passcode_salt ||
        stored.console_passcode_secret,
    );
    const hasStoredApiTokens = Boolean(
      stored.api_auth_token?.trim() || (stored.scoped_api_tokens?.length ?? 0) > 0,
    );
    const patch: PasscodeConfigPatch = {
      ...(hasStoredPasscode ? { clear_console_passcode: true } : {}),
      ...(hasStoredApiTokens ? { clear_api_auth_tokens: true } : {}),
      console_passcode_reset_applied: resetToken,
    };
    if (persistentStoreAvailable) {
      try {
        stored = await savePasscodeConfig(baseEnv, patch, overrideStore);
      } catch (err) {
        console.warn('[config-store] Failed to persist one-shot console auth reset:', err);
        stored = mergeStoredPasscodeConfig(stored, patch);
      }
    } else {
      stored = mergeStoredPasscodeConfig(stored, patch);
    }
  }
  return mergeRuntimeConfigWithEnv(baseEnv, stored, persistentStoreAvailable, configStoreBackend);
}

export interface PublicRuntimeConfigDTO {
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
  cf_analytics_source: 'console' | 'env' | 'none';
  openai_api_key_source: 'env' | 'console' | 'none';
  openai_api_key_hint: string | null;
  llm_provider: 'openai' | 'workers_ai';
  workers_llm_model: string;
  llm_model: string;
  llm_small_model: string;
  llm_temperature: string;

  embedder_provider: 'openai' | 'workers_ai';
  workers_ai_bound: boolean;
  embedding_base_url: string;
  has_embedding_api_key: boolean;
  embedding_api_key_source: 'env' | 'console' | 'none';
  embedding_api_key_hint: string | null;
  embedding_model: string;
  embedding_dim: number;
  alternate_embedding?: { model: string; dim: number };

  reranker_model: string;
  default_group_id: string;
  max_vector_scan_rows: number;

  image_api_base_url: string;
  has_image_api_key: boolean;
  image_api_key_source: 'env' | 'console' | 'none';
  image_api_key_hint: string | null;
  image_model: string;
  image_r2_public_base_url: string;
  r2_bucket_bound: boolean;

  has_api_auth_token: boolean;
  api_auth_token_source: 'env' | 'console' | 'none';
  mcp_block_destructive: boolean;
  scoped_api_tokens: PublicScopedApiTokenDTO[];

  has_console_passcode: boolean;
  console_passcode_remember_days: number;
  console_passcode_updated_at: string | null;
  config_store_backend: 'd1' | 'durable_object' | 'memory' | 'none';

  updated_at: string | null;
}

export function toPublicRuntimeConfig(res: EffectiveEnvResolution): PublicRuntimeConfigDTO {
  let host = res.stored.mysql_host ?? '';
  let port = res.stored.mysql_port ?? 3306;
  let user = res.stored.mysql_user ?? '';
  let database = res.stored.mysql_database ?? '';
  let ssl = Boolean(res.stored.mysql_ssl);
  let hasMysqlPassword = Boolean(res.stored.mysql_password);

  if (!host && res.env.MYSQL_URI) {
    try {
      const parsed = parseMysqlUri(res.env.MYSQL_URI);
      host = parsed.host;
      port = parsed.port;
      user = parsed.user;
      database = parsed.database;
      ssl = parsed.ssl;
      hasMysqlPassword = Boolean(parsed.password);
    } catch {
      // Ignore unparseable env URI; never return raw URI
    }
  }

  return {
    database_source: res.databaseSource,
    database_configured: res.databaseSource !== 'none',
    hyperdrive_bound: Boolean(res.env.HYPERDRIVE?.connectionString),
    persistent_store_available: res.persistentStoreAvailable,
    mysql_host: host,
    mysql_port: port,
    mysql_user: user,
    mysql_database: database,
    mysql_ssl: ssl,
    has_mysql_password: hasMysqlPassword,

    openai_base_url: res.env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1',
    has_openai_api_key: Boolean(res.env.OPENAI_API_KEY?.trim()),
    cf_analytics_source: res.stored.cf_analytics ? 'console' :
      res.env.CF_ACCOUNT_ID && res.env.CF_ANALYTICS_TOKEN ? 'env' : 'none',
    openai_api_key_source: res.openaiApiKeySource,
    openai_api_key_hint: maskSecretHint(res.env.OPENAI_API_KEY?.trim()),
    llm_provider: res.env.LLM_PROVIDER ?? 'openai',
    workers_llm_model: res.env.WORKERS_LLM_MODEL ?? WORKERS_LLM_MODELS[0],
    llm_model: res.env.LLM_MODEL ?? 'gpt-4.1-mini',
    llm_small_model: res.env.LLM_SMALL_MODEL ?? 'gpt-4.1-nano',
    llm_temperature: res.env.LLM_TEMPERATURE ?? '0.1',

    embedder_provider: res.env.EMBEDDER_PROVIDER === 'workers_ai' ? 'workers_ai' : 'openai',
    workers_ai_bound: Boolean(res.env.AI),
    embedding_base_url: res.env.EMBEDDING_BASE_URL ?? '',
    has_embedding_api_key: Boolean(res.env.EMBEDDING_API_KEY?.trim()),
    embedding_api_key_source: res.embeddingApiKeySource,
    embedding_api_key_hint: maskSecretHint(res.env.EMBEDDING_API_KEY?.trim()),
    embedding_model: res.env.EMBEDDING_MODEL ?? 'text-embedding-3-small',
    embedding_dim: Number.parseInt(res.env.EMBEDDING_DIM ?? '1536', 10) || 1536,
    alternate_embedding: res.stored.alternate_embedding,

    reranker_model: res.env.RERANKER_MODEL ?? '',
    default_group_id: res.env.DEFAULT_GROUP_ID ?? 'main',
    max_vector_scan_rows: Number.parseInt(res.env.MAX_VECTOR_SCAN_ROWS ?? '5000', 10) || 5000,

    image_api_base_url: res.env.IMAGE_API_BASE_URL ?? DEFAULT_SOPHNET_IMAGE_BASE_URL,
    has_image_api_key: Boolean(res.env.IMAGE_API_KEY?.trim()),
    image_api_key_source: res.imageApiKeySource,
    image_api_key_hint: maskSecretHint(res.env.IMAGE_API_KEY?.trim()),
    image_model: res.env.IMAGE_MODEL ?? DEFAULT_SOPHNET_IMAGE_MODEL,
    image_r2_public_base_url: res.env.IMAGE_R2_PUBLIC_BASE_URL ?? '',
    r2_bucket_bound: Boolean(res.env.IMAGE_BUCKET),

    has_api_auth_token: Boolean(res.env.API_AUTH_TOKEN?.trim()),
    api_auth_token_source: res.apiAuthTokenSource,
    mcp_block_destructive: Boolean(res.stored.mcp_block_destructive),
    scoped_api_tokens: (res.stored.scoped_api_tokens ?? []).map((entry) => ({
      id: entry.id,
      label: entry.label,
      token_hint: maskSecretHint(entry.token),
      role: entry.role,
      allowed_groups: [...entry.allowed_groups],
      block_destructive: entry.role === 'readonly' || Boolean(entry.block_destructive),
      created_at: entry.created_at,
    })),

    has_console_passcode: Boolean(
      res.stored.console_passcode_hash &&
        res.stored.console_passcode_salt &&
        res.stored.console_passcode_secret,
    ),
    console_passcode_remember_days: clampPasscodeRememberDays(
      res.stored.console_passcode_remember_days,
      DEFAULT_PASSCODE_REMEMBER_DAYS,
    ),
    console_passcode_updated_at: res.stored.console_passcode_updated_at ?? null,
    config_store_backend: res.configStoreBackend,

    updated_at: res.stored.updated_at ?? null,
  };
}
