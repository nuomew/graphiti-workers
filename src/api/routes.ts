/**
 * Hono REST API (`/api/*`) powering the Graphiti Workers Web Management &
 * Knowledge Graph Visualization Console.
 */

import { type Context, Hono } from 'hono';
import { z } from 'zod';
import { accountQuota, queryAccountQuota } from '../runtime/account-quota.js';
import { RemovalCountsSchema } from '../types/group-removal.js';
import { createLLMClientFromEnv, hasLLM } from '../llm/openai-llm.js';
import { hasEmbedder } from '../llm/embedder.js';
import { WORKERS_LLM_MODELS, WORKERS_EMBEDDINGS } from '../types/ai-models.js';
import { exportBackupSnapshot, importBackupSnapshot } from '../core/backup.js';
import {
  assertSafeExternalUrl,
  CANONICAL_R2_GROUP_RE,
  checkSophNetImageTask,
  deleteGeneratedImageInR2,
  generateImageToR2,
  listGeneratedImagesInR2,
  MAX_REFERENCE_DATA_URI_CHARS,
  MAX_REFERENCE_UPLOAD_BYTES,
  sanitizeSecretError,
  uploadReferenceImageToR2,
} from '../core/image-gen.js';
import {
  buildContentDispositionHeader,
  deleteR2Files,
  getR2FileObject,
  isSafeInlinePreviewMime,
  listR2FilePartitions,
  listR2FilesInGroup,
  MAX_R2_DELETE_BATCH,
  MAX_R2_FILE_BYTES,
  moveR2File,
  uploadR2File,
  validateR2FileGroupId,
} from '../core/r2-files.js';
import {
  buildBlueprintSearchDocument,
  buildFeedbackNudge,
  buildGuardrailWarnings,
  buildPitfallSearchDocument,
  buildSkillSearchDocument,
  GLOBAL_LEARNING_GROUP,
  resolveLearningGroupIds,
} from '../core/learning.js';
import { cloneRecipe, SEARCH_RECIPES } from '../core/search.js';
import { buildFactSearchFilters, coerceGroupIds, parseIsoTimestamp } from '../core/temporal.js';
import { isMysqlMissingTableError, MySQL57GraphDriver } from '../driver/mysql57.js';
import {
  type AuthCheckResult,
  isGroupAllowed,
  resolveScopedGroupFilter,
  verifyRequestAuth,
} from '../runtime/auth.js';
import {
  checkPasscodeRateLimit,
  clearPasscodeRateLimit,
  type EffectiveEnvResolution,
  generateScopedApiToken,
  getWorkersAiQuotaSnapshot,
  parseMysqlUri,
  recordPasscodeFailure,
  recordWorkersAiUsage,
  redactErrorSecrets,
  resolveEffectiveEnv,
  RuntimeConfigPatchSchema,
  savePasscodeConfig,
  saveRuntimeConfig,
  toPublicRuntimeConfig,
} from '../runtime/config-store.js';
import { type McpOAuthStore, resolveMcpOAuthStore } from '../runtime/oauth.js';
import {
  buildPasscodeClearCookieHeader,
  buildPasscodeSetCookieHeader,
  clampPasscodeRememberDays,
  DEFAULT_PASSCODE_REMEMBER_DAYS,
  extractPasscodeSessionCookie,
  extractPasscodeSessionToken,
  generatePasscodeSecret,
  hashConsolePasscode,
  issuePasscodeSessionToken,
  MAX_PASSCODE_REMEMBER_DAYS,
  MIN_PASSCODE_REMEMBER_DAYS,
  verifyConsolePasscode,
  verifyPasscodeSessionToken,
} from '../runtime/passcode.js';
import type { RequestServiceContext, ServiceOverrides } from '../runtime/service.js';
import {
  DEFAULT_SOPHNET_IMAGE_BASE_URL,
  DEFAULT_SOPHNET_IMAGE_MODEL,
  type Env,
  getDefaultGroupId,
  getImageApiBaseUrl,
  getImageModel,
} from '../types/env.js';
import type {
  BlueprintStatus,
  EntityEdge,
  EntityNode,
  EpisodeType,
  OntologyConfig,
  PitfallSeverity,
  PitfallStatus,
  ProfileCategory,
  SearchFilters,
} from '../types/graph.js';
import { validateNodeLabels } from '../types/graph.js';
import {
  formatBlueprintResult,
  formatEpisodeResult,
  formatFactResult,
  formatPitfallResult,
  formatProfileTraitResult,
  formatSessionDigestResult,
  formatSkillResult,
  toEdgeResult,
  toNodeResult,
} from '../types/mcp.js';

export interface ApiAppEnv {
  Bindings: Env;
  Variables: {
    resolvedEnv: EffectiveEnvResolution;
    service: RequestServiceContext | null;
    auth: AuthCheckResult;
  };
}

const IngestEpisodeBodySchema = z.object({
  name: z.string().min(1).max(191),
  episode_body: z.string().min(1).max(262144),
  group_id: z.string().max(128).optional(),
  source: z.enum(['text', 'json', 'message', 'fact_triple']).optional().default('text'),
  source_description: z.string().optional().default(''),
  uuid: z.string().uuid().optional(),
  reference_time: z.string().optional(),
  excluded_entity_types: z.array(z.string()).optional(),
  custom_extraction_instructions: z.string().optional(),
  previous_episode_uuids: z.array(z.string()).optional(),
  update_communities: z.boolean().optional().default(false),
  strict_edge_types: z.boolean().optional().default(false),
  saga: z.string().optional(),
  saga_previous_episode_uuid: z.string().optional(),
  sync: z.boolean().optional().default(false),
});

const AddTripletBodySchema = z.object({
  source_node_name: z.string().min(1),
  edge_name: z.string().min(1),
  fact: z.string().min(1),
  target_node_name: z.string().min(1),
  group_id: z.string().max(128).optional(),
  source_node_uuid: z.string().optional(),
  target_node_uuid: z.string().optional(),
  source_labels: z.array(z.string()).optional(),
  target_labels: z.array(z.string()).optional(),
  valid_at: z.string().optional(),
  invalid_at: z.string().optional(),
});

const SearchBodySchema = z.object({
  query: z.string().min(1),
  recipe: z.string().optional().default('COMBINED_HYBRID_SEARCH_RRF'),
  group_ids: z.union([z.string(), z.array(z.string())]).optional(),
  limit: z.number().int().min(1).max(100).optional().default(15),
  center_node_uuid: z.string().optional(),
  node_labels: z.array(z.string()).optional(),
  edge_types: z.array(z.string()).optional(),
  valid_at_after: z.string().optional(),
  valid_at_before: z.string().optional(),
  invalid_at_after: z.string().optional(),
  invalid_at_before: z.string().optional(),
});

const OntologyAttributeSchema = z.object({
  name: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/),
  type: z.enum(['string', 'number', 'boolean']),
  description: z.string(),
});

const OntologyConfigSchema = z.object({
  entity_types: z
    .array(
      z.object({
        name: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/),
        description: z.string(),
        attributes: z.array(OntologyAttributeSchema).optional(),
        identity_properties: z.array(z.string()).optional(),
      }),
    )
    .default([]),
  edge_types: z
    .array(
      z.object({
        name: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/),
        description: z.string(),
        attributes: z.array(OntologyAttributeSchema).optional(),
      }),
    )
    .default([]),
  edge_type_map: z
    .array(
      z.object({
        source: z.string(),
        target: z.string(),
        edge_types: z.array(z.string()),
      }),
    )
    .default([]),
});

const TestDbBodySchema = z.object({
  mysql_uri: z.string().max(2048).optional(),
  mysql_host: z.string().max(255).optional(),
  mysql_port: z.coerce.number().int().min(1).max(65535).optional(),
  mysql_user: z.string().max(128).optional(),
  mysql_password: z.string().max(512).optional(),
  mysql_database: z.string().max(128).optional(),
  mysql_ssl: z.boolean().optional(),
});

const TestLlmBodySchema = z.object({
  openai_base_url: z.string().max(512).optional(),
  openai_api_key: z.string().max(512).optional(),
  llm_provider: z.enum(['openai', 'workers_ai']).optional(),
  workers_llm_model: z.enum(WORKERS_LLM_MODELS).optional(),
  llm_model: z.string().max(128).optional(),
  embedder_provider: z.enum(['openai', 'workers_ai']).optional(),
  embedding_base_url: z.string().max(512).optional(),
  embedding_api_key: z.string().max(512).optional(),
  embedding_model: z.string().max(128).optional(),
  embedding_dim: z.coerce.number().int().min(1).max(8192).optional(),
});

const TestImageConfigBodySchema = z.object({
  image_api_base_url: z.string().max(512).optional(),
  image_api_key: z.string().max(512).optional(),
  image_model: z.string().max(128).optional(),
  image_r2_public_base_url: z.string().max(512).optional(),
});

const GenerateImageApiBodySchema = z.object({
  prompt: z.string().trim().min(1, '请填写生图提示词').max(4000),
  mode: z.enum(['auto', 'text_to_image', 'image_to_image']).optional().default('auto'),
  model: z.string().trim().max(128).optional(),
  negative_prompt: z.string().trim().max(2000).optional(),
  reference_images: z.array(z.string().min(1).max(MAX_REFERENCE_DATA_URI_CHARS)).max(3).optional(),
  size: z.string().trim().max(32).optional(),
  n: z.coerce.number().int().min(1).max(4).optional(),
  seed: z.coerce.number().int().min(0).max(2_147_483_647).optional(),
  prompt_extend: z.boolean().optional(),
  watermark: z.boolean().optional().default(false),
  save_to_jpeg: z.boolean().optional(),
  output_format: z.enum(['png', 'jpeg', 'webp']).optional(),
  api_mode: z.enum(['auto', 'async_task', 'volces_sync', 'bailian_sync']).optional().default('auto'),
  group_id: z
    .string()
    .trim()
    .regex(CANONICAL_R2_GROUP_RE, 'R2 分区名仅允许小写字母、数字、下划线和短横线（1-64 字符）')
    .optional(),
  // Default false so async models stay strictly within Workers Free 10ms CPU via stepped multi-requests
  wait: z.boolean().optional().default(false),
});

const CheckImageTaskApiBodySchema = z.object({
  task_id: z.string().trim().min(1).max(128),
  group_id: z
    .string()
    .trim()
    .regex(CANONICAL_R2_GROUP_RE, 'R2 分区名仅允许小写字母、数字、下划线和短横线（1-64 字符）')
    .optional(),
  model: z.string().trim().max(128).optional(),
  prompt: z.string().trim().max(4000).optional(),
  size: z.string().trim().max(32).optional(),
  generation_mode: z.enum(['text_to_image', 'image_to_image']).optional(),
});

const MoveR2FileBodySchema = z.object({
  group_id: z.string().trim().min(1).max(128),
  from_path: z.string().trim().min(1).max(1024),
  to_path: z.string().trim().min(1).max(1024),
  overwrite: z.boolean().optional().default(false),
});

const DeleteR2FilesBodySchema = z.object({
  group_id: z.string().trim().min(1).max(128),
  paths: z.array(z.string().trim().min(1).max(1024)).min(1).max(MAX_R2_DELETE_BATCH),
});

const VerifyPasscodeBodySchema = z.object({
  passcode: z.string().min(1).max(128),
});

const UpdatePasscodeBodySchema = z.object({
  passcode: z.string().max(128).optional(),
  remember_days: z.coerce
    .number()
    .int()
    .min(MIN_PASSCODE_REMEMBER_DAYS)
    .max(MAX_PASSCODE_REMEMBER_DAYS)
    .optional(),
  clear_passcode: z.boolean().optional(),
});

function requireService(c: Context<ApiAppEnv>): RequestServiceContext | null {
  return c.get('service');
}

function forbiddenGroupResponse(c: Context<ApiAppEnv>, denied: string[]) {
  return c.json(
    {
      error: `当前令牌无权访问分区：${denied.join(', ')}`,
      code: 'GROUP_SCOPE_FORBIDDEN',
    },
    403,
  );
}

function requireAdmin(c: Context<ApiAppEnv>) {
  const auth = c.get('auth');
  if (auth && auth.role !== 'admin') {
    return c.json(
      { error: '当前作用域令牌无权访问管理员接口', code: 'TOKEN_FORBIDDEN' },
      403,
    );
  }
  return null;
}

function requireNonDestructive(c: Context<ApiAppEnv>) {
  const auth = c.get('auth');
  if (auth?.blockDestructive) {
    return c.json(
      { error: '当前令牌已启用破坏性操作保护，禁止执行删除、合并或清理操作', code: 'DESTRUCTIVE_BLOCKED' },
      403,
    );
  }
  return null;
}

function ensureGroupAccess(c: Context<ApiAppEnv>, groupId: string) {
  const auth = c.get('auth');
  if (!isGroupAllowed(groupId, auth)) {
    return forbiddenGroupResponse(c, [groupId]);
  }
  return null;
}

function resolveApiReadGroups(
  c: Context<ApiAppEnv>,
  explicitGroups: string[] | null,
): { groups: string[] | null } | { response: Response } {
  const auth = c.get('auth');
  const { groups, denied } = resolveScopedGroupFilter(explicitGroups, auth);
  if (denied.length > 0) {
    return { response: forbiddenGroupResponse(c, denied) };
  }
  return { groups };
}

function dbNotConfiguredResponse(c: Context<ApiAppEnv>) {
  return c.json(
    {
      error:
        '尚未配置 MySQL 5.7 数据库连接。请先在右侧「配置」页签填写 MySQL 主机、端口、用户名、密码与数据库名并保存。',
    },
    503,
  );
}

export function createApiRouter(
  overrides?: ServiceOverrides,
  getOAuthStore: (env: Env) => McpOAuthStore | null = (env) =>
    resolveMcpOAuthStore(env, overrides?.oauthStore),
): Hono<ApiAppEnv> {
  const api = new Hono<ApiAppEnv>();
  const passcodeLocks = new Map<string, Promise<unknown>>();
  const withKeyLock = async <T>(key: string, fn: () => Promise<T>): Promise<T> => {
    const prev = passcodeLocks.get(key) ?? Promise.resolve();
    const run = prev.catch(() => undefined).then(fn);
    passcodeLocks.set(key, run);
    try {
      return await run;
    } finally {
      if (passcodeLocks.get(key) === run) {
        passcodeLocks.delete(key);
      }
    }
  };

  // ---------------------------------------------------------------------------
  // Runtime configuration endpoints (always available even before DB setup)
  // ---------------------------------------------------------------------------

  api.get('/oauth/grants', async (c) => {
    const adminDenied = requireAdmin(c);
    if (adminDenied) return adminDenied;
    c.header('Cache-Control', 'no-store, private');
    const store = getOAuthStore(c.env);
    if (!store) {
      return c.json({ grants: [] });
    }
    const grants = await store.listActiveTokens();
    return c.json({ grants });
  });

  api.delete('/oauth/grants/:id', async (c) => {
    const adminDenied = requireAdmin(c);
    if (adminDenied) return adminDenied;
    c.header('Cache-Control', 'no-store, private');
    const id = c.req.param('id').trim();
    if (!id) {
      return c.json({ error: '缺少授权记录 ID' }, 400);
    }
    const store = getOAuthStore(c.env);
    if (!store) {
      return c.json({ status: 'ok', revoked: false });
    }
    const revoked = await store.revokeTokenById(id);
    return c.json({ status: 'ok', revoked });
  });

  api.get('/account-quota', async (c) => {
    c.header('Cache-Control', 'no-store, private');
    const auth = c.get('auth');
    const { env } = c.get('resolvedEnv');
    if (auth?.role !== 'admin' || (auth.principal !== 'console-passcode' && !env.API_AUTH_TOKEN?.trim())) {
      return c.json({ error: '请使用管理员身份查看账户用量' }, 403);
    }
    return c.json(await accountQuota(env, 'read'));
  });

  // Read sanitized runtime configuration (never returns plaintext secrets)
  api.get('/config', (c) => {
    const adminDenied = requireAdmin(c);
    if (adminDenied) return adminDenied;
    c.header('Cache-Control', 'no-store, private');
    const resolved = c.get('resolvedEnv');
    return c.json(toPublicRuntimeConfig(resolved));
  });

  // Persist database / LLM / embedding / auth settings into D1 / Durable Object SQLite
  api.put('/config', async (c) => {
    const adminDenied = requireAdmin(c);
    if (adminDenied) return adminDenied;
    c.header('Cache-Control', 'no-store, private');
    const resolved = c.get('resolvedEnv');
    const patch = RuntimeConfigPatchSchema.parse(await c.req.json());
    if (patch.cf_analytics !== undefined) {
      const origin = c.req.header('Origin');
      if ((origin && origin !== new URL(c.req.url).origin) ||
          (c.get('auth')?.principal !== 'console-passcode' && !resolved.env.API_AUTH_TOKEN?.trim())) {
        return c.json({ error: '请使用管理员身份配置账户用量' }, 403);
      }
      if (patch.cf_analytics && (await queryAccountQuota(patch.cf_analytics)).state !== 'ready') {
        return c.json({ error: '账户用量验证失败，请检查账户 ID、账户分析读取权限或稍后重试' }, 400);
      }
    }
    if (!resolved.env.AI && (patch.llm_provider === 'workers_ai' || patch.embedder_provider === 'workers_ai')) {
      return c.json({ error: '当前 Worker 未绑定 Workers AI' }, 400);
    }
    let createdScopedToken:
      | {
          id: string;
          label: string;
          role: 'readonly' | 'readwrite';
          allowed_groups: string[];
          block_destructive: boolean;
          token: string;
        }
      | null = null;

    const existingScoped = resolved.stored.scoped_api_tokens ?? [];
    const remainingAfterRevoke = patch.revoke_scoped_token_id
      ? existingScoped.filter((t) => t.id !== patch.revoke_scoped_token_id!.trim())
      : existingScoped;
    const remainingScopedCount = remainingAfterRevoke.length + (patch.add_scoped_token ? 1 : 0);
    const hasPrimaryTokenAfter = Boolean(
      c.env.API_AUTH_TOKEN?.trim() ||
        (!patch.clear_api_auth_token &&
          (patch.api_auth_token?.trim() || resolved.stored.api_auth_token?.trim())),
    );
    const hasPasscode = Boolean(
      resolved.stored.console_passcode_hash &&
        resolved.stored.console_passcode_salt &&
        resolved.stored.console_passcode_secret,
    );
    if (remainingScopedCount > 0 && !hasPrimaryTokenAfter && !hasPasscode) {
      return c.json(
        {
          error:
            '存在作用域子令牌时必须保留主 API_AUTH_TOKEN 或控制台访问口令，请先设置主凭据/口令或吊销全部子令牌，避免管理员永久自锁。',
          code: 'ADMIN_CREDENTIAL_REQUIRED',
        },
        400,
      );
    }

    if (patch.add_scoped_token) {
      const id = patch.add_scoped_token.id?.trim() || crypto.randomUUID();
      const token = patch.add_scoped_token.token?.trim() || generateScopedApiToken();
      if (c.env.API_AUTH_TOKEN?.trim() && token === c.env.API_AUTH_TOKEN.trim()) {
        return c.json({ error: '作用域令牌不得与主 API_AUTH_TOKEN 相同' }, 400);
      }
      const cleanGroups = Array.from(
        new Set(
          (patch.add_scoped_token.allowed_groups ?? [])
            .map((g) => g.trim())
            .filter((g) => g.length > 0),
        ),
      );
      patch.add_scoped_token = {
        ...patch.add_scoped_token,
        id,
        token,
        allowed_groups: cleanGroups,
      };
      createdScopedToken = {
        id,
        label: patch.add_scoped_token.label.trim().slice(0, 128),
        role: patch.add_scoped_token.role,
        allowed_groups: cleanGroups,
        block_destructive:
          patch.add_scoped_token.role === 'readonly' ||
          Boolean(patch.add_scoped_token.block_destructive),
        token,
      };
    }

    await saveRuntimeConfig(c.env, patch, overrides?.configStore);
    const refreshed = await resolveEffectiveEnv(c.env, overrides?.configStore);
    return c.json({
      status: 'ok',
      message: createdScopedToken
        ? `作用域令牌「${createdScopedToken.label}」已生成，请立即复制保存（此后不再显示明文）`
        : '配置已安全保存并立即生效',
      config: toPublicRuntimeConfig(refreshed),
      ...(createdScopedToken ? { created_scoped_token: createdScopedToken } : {}),
    });
  });

  // ---------------------------------------------------------------------------
  // Console access passcode endpoints (local-only 1-30 day exemption tokens)
  // ---------------------------------------------------------------------------

  // Check whether passcode lock is enabled and whether the caller's local session is valid
  api.get('/passcode/status', async (c) => {
    c.header('Cache-Control', 'no-store, private');
    const resolved = c.get('resolvedEnv');
    const enabled = Boolean(
      resolved.stored.console_passcode_hash &&
        resolved.stored.console_passcode_salt &&
        resolved.stored.console_passcode_secret,
    );
    const rememberDays = clampPasscodeRememberDays(
      resolved.stored.console_passcode_remember_days,
      DEFAULT_PASSCODE_REMEMBER_DAYS,
    );
    const apiTokenRequired =
      Boolean(resolved.env.API_AUTH_TOKEN?.trim()) ||
      Boolean(resolved.stored.scoped_api_tokens?.length);

    const databaseConfigured = Boolean(overrides?.driver || resolved.databaseSource !== 'none');

    if (!enabled) {
      const apiTokenValid =
        !apiTokenRequired ||
        verifyRequestAuth(c.req.raw, resolved.env, resolved.stored, 'api').authorized;
      return c.json({
        enabled: false,
        authenticated: apiTokenValid,
        api_token_required: apiTokenRequired,
        remember_days: rememberDays,
        expires_at: null,
        updated_at: resolved.stored.console_passcode_updated_at ?? null,
        config_store_backend: resolved.configStoreBackend,
        ...(apiTokenValid ? { database_configured: databaseConfigured } : {}),
      });
    }

    const token = extractPasscodeSessionToken(c.req.raw);
    const verified = await verifyPasscodeSessionToken(
      token,
      resolved.stored.console_passcode_secret,
    );
    if (!verified.valid && extractPasscodeSessionCookie(c.req.raw)) {
      c.header('Set-Cookie', buildPasscodeClearCookieHeader(c.req.raw));
    }
    return c.json({
      enabled: true,
      authenticated: verified.valid,
      api_token_required: apiTokenRequired,
      remember_days: rememberDays,
      expires_at: verified.valid ? verified.expiresAt : null,
      updated_at: resolved.stored.console_passcode_updated_at ?? null,
      config_store_backend: resolved.configStoreBackend,
      ...(verified.valid ? { database_configured: databaseConfigured } : {}),
    });
  });

  // Verify passcode and issue a signed local-only HttpOnly Cookie + token (1-30 days)
  api.post('/passcode/verify', async (c) => {
    c.header('Cache-Control', 'no-store, private');
    const resolved = c.get('resolvedEnv');
    const body = VerifyPasscodeBodySchema.parse(await c.req.json());
    const hash = resolved.stored.console_passcode_hash;
    const salt = resolved.stored.console_passcode_salt;
    const secret = resolved.stored.console_passcode_secret;
    const rememberDays = clampPasscodeRememberDays(
      resolved.stored.console_passcode_remember_days,
      DEFAULT_PASSCODE_REMEMBER_DAYS,
    );

    const databaseConfigured = Boolean(overrides?.driver || resolved.databaseSource !== 'none');
    if (!hash || !salt || !secret) {
      const tokenRequired = Boolean(
        resolved.env.API_AUTH_TOKEN?.trim() || resolved.stored.scoped_api_tokens?.length,
      );
      const tokenAuthorized =
        !tokenRequired ||
        verifyRequestAuth(c.req.raw, resolved.env, resolved.stored, 'api').authorized;
      return c.json({
        ok: true,
        enabled: false,
        authenticated: tokenAuthorized,
        remember_days: rememberDays,
        session_token: null,
        expires_at: null,
        ...(tokenAuthorized
          ? {
              config_store_backend: resolved.configStoreBackend,
              database_configured: databaseConfigured,
            }
          : {}),
      });
    }

    // Only trust edge-injected cf-connecting-ip (never trust spoofable client x-forwarded-for), plus a global ceiling
    const clientIp = c.req.header('cf-connecting-ip')?.trim() || 'no-cf-ip';
    const GLOBAL_PASSCODE_KEY = '__global_passcode__';
    const GLOBAL_PASSCODE_MAX = 25;

    return withKeyLock(clientIp, async () => {
      const [ipCheck, globalCheck] = await Promise.all([
        checkPasscodeRateLimit(c.env, clientIp, overrides?.configStore, 5),
        checkPasscodeRateLimit(c.env, GLOBAL_PASSCODE_KEY, overrides?.configStore, GLOBAL_PASSCODE_MAX),
      ]);
      const blocked = !ipCheck.allowed ? ipCheck : !globalCheck.allowed ? globalCheck : null;
      if (blocked) {
        c.header('Retry-After', String(blocked.retryAfterSeconds));
        return c.json(
          {
            error: `口令尝试次数过多，请 ${blocked.retryAfterSeconds} 秒后再试`,
            code: 'PASSCODE_RATE_LIMITED',
            retry_after_seconds: blocked.retryAfterSeconds,
          },
          429,
        );
      }

      const candidate = body.passcode.trim();
      const matched = await verifyConsolePasscode(candidate, hash, salt);
      if (!matched) {
        const [ipFail, globalFail] = await Promise.all([
          recordPasscodeFailure(c.env, clientIp, overrides?.configStore, 5),
          recordPasscodeFailure(c.env, GLOBAL_PASSCODE_KEY, overrides?.configStore, GLOBAL_PASSCODE_MAX),
        ]);
        const failLock = !ipFail.allowed ? ipFail : !globalFail.allowed ? globalFail : null;
        if (failLock) {
          c.header('Retry-After', String(failLock.retryAfterSeconds));
          return c.json(
            {
              error: `连续错误次数过多，已暂时锁定 ${failLock.retryAfterSeconds} 秒`,
              code: 'PASSCODE_RATE_LIMITED',
              retry_after_seconds: failLock.retryAfterSeconds,
              remaining_attempts: 0,
            },
            429,
          );
        }
        return c.json(
          {
            error: `访问口令错误（还可尝试 ${ipFail.remainingAttempts} 次）`,
            code: 'PASSCODE_INVALID',
            remaining_attempts: ipFail.remainingAttempts,
          },
          401,
        );
      }

      await clearPasscodeRateLimit(c.env, clientIp, overrides?.configStore);
      const issued = await issuePasscodeSessionToken(secret, rememberDays);
      c.header(
        'Set-Cookie',
        buildPasscodeSetCookieHeader(c.req.raw, issued.token, issued.rememberDays),
      );
      return c.json({
        ok: true,
        enabled: true,
        authenticated: true,
        remember_days: issued.rememberDays,
        session_token: issued.token,
        expires_at: issued.expiresAt,
        config_store_backend: resolved.configStoreBackend,
        database_configured: databaseConfigured,
        message: `验证通过，本机 ${issued.rememberDays} 天内免验证（仅保留本地）`,
      });
    });
  });

  // Immediately clear the current browser's local-only HttpOnly passcode cookie
  api.post('/passcode/logout', (c) => {
    c.header('Cache-Control', 'no-store, private');
    c.header('Set-Cookie', buildPasscodeClearCookieHeader(c.req.raw));
    return c.json({ ok: true, message: '已清除本机免验证凭证，控制台已锁定' });
  });

  // Create, rotate, adjust remember window (1-30 days), or disable console passcode
  api.put('/passcode', async (c) => {
    const adminDenied = requireAdmin(c);
    if (adminDenied) return adminDenied;
    c.header('Cache-Control', 'no-store, private');
    const resolved = c.get('resolvedEnv');
    const body = UpdatePasscodeBodySchema.parse(await c.req.json());
    const currentEnabled = Boolean(
      resolved.stored.console_passcode_hash &&
        resolved.stored.console_passcode_salt &&
        resolved.stored.console_passcode_secret,
    );
    const rememberDays = clampPasscodeRememberDays(
      body.remember_days ?? resolved.stored.console_passcode_remember_days,
      DEFAULT_PASSCODE_REMEMBER_DAYS,
    );

    if (body.clear_passcode) {
      const hasScoped = (resolved.stored.scoped_api_tokens?.length ?? 0) > 0;
      const hasPrimaryToken = Boolean(
        c.env.API_AUTH_TOKEN?.trim() || resolved.stored.api_auth_token?.trim(),
      );
      if (hasScoped && !hasPrimaryToken) {
        return c.json(
          {
            error:
              '当前仍存在作用域子令牌且未配置主 API_AUTH_TOKEN，请先吊销全部子令牌或配置主令牌后再关闭访问口令，避免管理员永久自锁。',
            code: 'ADMIN_CREDENTIAL_REQUIRED',
          },
          400,
        );
      }
      await savePasscodeConfig(
        c.env,
        { clear_console_passcode: true },
        overrides?.configStore,
      );
      const refreshed = await resolveEffectiveEnv(c.env, overrides?.configStore);
      c.header('Set-Cookie', buildPasscodeClearCookieHeader(c.req.raw));
      return c.json({
        status: 'ok',
        enabled: false,
        remember_days: rememberDays,
        session_token: null,
        expires_at: null,
        config: toPublicRuntimeConfig(refreshed),
        message: '已关闭控制台访问口令保护',
      });
    }

    const nextPasscode = body.passcode?.trim() ?? '';

    if (nextPasscode.length > 0) {
      const { hash, salt } = await hashConsolePasscode(nextPasscode);
      // Rotating the HMAC secret immediately revokes old local sessions on other machines
      const nextSecret = generatePasscodeSecret();
      await savePasscodeConfig(
        c.env,
        {
          console_passcode_hash: hash,
          console_passcode_salt: salt,
          console_passcode_secret: nextSecret,
          console_passcode_remember_days: rememberDays,
        },
        overrides?.configStore,
      );
      const refreshed = await resolveEffectiveEnv(c.env, overrides?.configStore);
      const issued = await issuePasscodeSessionToken(nextSecret, rememberDays);
      c.header(
        'Set-Cookie',
        buildPasscodeSetCookieHeader(c.req.raw, issued.token, issued.rememberDays),
      );
      return c.json({
        status: 'ok',
        enabled: true,
        remember_days: issued.rememberDays,
        session_token: issued.token,
        expires_at: issued.expiresAt,
        config: toPublicRuntimeConfig(refreshed),
        message: `访问口令已生效，本机已开启 ${issued.rememberDays} 天免验证（清理缓存或换电脑将重新验证）`,
      });
    }

    if (!currentEnabled || !resolved.stored.console_passcode_secret) {
      return c.json({ error: '请先输入要设置的访问口令' }, 400);
    }

    await savePasscodeConfig(
      c.env,
      { console_passcode_remember_days: rememberDays },
      overrides?.configStore,
    );
    const refreshed = await resolveEffectiveEnv(c.env, overrides?.configStore);
    const issued = await issuePasscodeSessionToken(
      resolved.stored.console_passcode_secret,
      rememberDays,
    );
    c.header(
      'Set-Cookie',
      buildPasscodeSetCookieHeader(c.req.raw, issued.token, issued.rememberDays),
    );
    return c.json({
      status: 'ok',
      enabled: true,
      remember_days: issued.rememberDays,
      session_token: issued.token,
      expires_at: issued.expiresAt,
      config: toPublicRuntimeConfig(refreshed),
      message: `免验证时长已更新为 ${issued.rememberDays} 天并已刷新本机凭证`,
    });
  });

  // Test MySQL 5.7 connectivity using submitted form inputs (or currently saved config)
  api.post('/config/test-db', async (c) => {
    const adminDenied = requireAdmin(c);
    if (adminDenied) return adminDenied;
    const resolved = c.get('resolvedEnv');
    const rawBody = (await c.req.json().catch(() => ({}))) as unknown;
    const body = TestDbBodySchema.parse(rawBody);

    if (overrides?.driver) {
      const start = Date.now();
      const ok = await overrides.driver.ping();
      return c.json({
        connected: ok,
        version: 'mysql-5.7-test-double',
        latency_ms: Date.now() - start,
        message: ok ? '数据库连接测试成功' : '数据库连接失败',
      });
    }

    let testDriver: MySQL57GraphDriver | null = null;
    try {
      if (body.mysql_uri && body.mysql_uri.trim().length > 0) {
        const parsed = parseMysqlUri(body.mysql_uri);
        testDriver = new MySQL57GraphDriver({
          host: parsed.host,
          port: parsed.port,
          user: parsed.user,
          password: parsed.password,
          database: parsed.database,
          ssl: parsed.ssl,
        });
      } else if (body.mysql_host && body.mysql_host.trim().length > 0) {
        // Fallback to stored password if user left password field blank while testing
        const password =
          body.mysql_password && body.mysql_password.length > 0
            ? body.mysql_password
            : resolved.stored.mysql_password ??
              (resolved.env.MYSQL_URI
                ? (() => {
                    try {
                      return parseMysqlUri(resolved.env.MYSQL_URI!).password;
                    } catch {
                      return '';
                    }
                  })()
                : '');
        testDriver = new MySQL57GraphDriver({
          host: body.mysql_host.trim(),
          port: body.mysql_port ?? resolved.stored.mysql_port ?? 3306,
          user: body.mysql_user?.trim() ?? resolved.stored.mysql_user ?? '',
          password,
          database: body.mysql_database?.trim() ?? resolved.stored.mysql_database ?? '',
          ssl: body.mysql_ssl ?? Boolean(resolved.stored.mysql_ssl),
        });
      } else if (resolved.env.HYPERDRIVE?.connectionString) {
        testDriver = new MySQL57GraphDriver({
          connectionString: resolved.env.HYPERDRIVE.connectionString,
        });
      } else if (resolved.env.MYSQL_URI?.trim()) {
        testDriver = new MySQL57GraphDriver({
          connectionString: resolved.env.MYSQL_URI.trim(),
        });
      } else {
        return c.json(
          {
            connected: false,
            version: null,
            latency_ms: 0,
            error: '请先填写 MySQL 主机地址或完整的 mysql:// 连接串',
          },
          400,
        );
      }

      const probe = await testDriver.probeConnection();
      return c.json({
        connected: probe.connected,
        version: probe.version,
        latency_ms: probe.latencyMs,
        message: probe.connected
          ? `连接成功（MySQL ${probe.version ?? '5.7'}，延迟 ${probe.latencyMs} ms）`
          : '数据库未响应',
      });
    } catch (err) {
      const msg = redactErrorSecrets(err instanceof Error ? err.message : String(err));
      return c.json(
        {
          connected: false,
          version: null,
          latency_ms: 0,
          error: `连接失败：${msg}`,
        },
        400,
      );
    } finally {
      if (testDriver) {
        await testDriver.close().catch(() => {});
      }
    }
  });

  // Test LLM chat completion & embedding provider connectivity using submitted or saved config
  api.post('/config/test-llm', async (c) => {
    const adminDenied = requireAdmin(c);
    if (adminDenied) return adminDenied;
    const resolved = c.get('resolvedEnv');
    const rawBody = (await c.req.json().catch(() => ({}))) as unknown;
    const body = TestLlmBodySchema.parse(rawBody);

    const baseUrl = (
      body.openai_base_url?.trim() ||
      resolved.env.OPENAI_BASE_URL?.trim() ||
      'https://api.openai.com/v1'
    ).replace(/\/+$/, '');
    const apiKey = body.openai_api_key?.trim() || resolved.env.OPENAI_API_KEY?.trim() || '';
    const useWorkers = (body.llm_provider ?? (body.llm_model || body.openai_api_key ? 'openai' : resolved.env.LLM_PROVIDER)) === 'workers_ai';
    const llmModel = useWorkers
      ? body.workers_llm_model ?? resolved.env.WORKERS_LLM_MODEL ?? WORKERS_LLM_MODELS[0]
      : body.llm_model?.trim() || resolved.env.LLM_MODEL?.trim() || 'gpt-4.1-mini';

    const embedderProvider =
      body.embedder_provider ??
      (resolved.env.EMBEDDER_PROVIDER === 'workers_ai' ? 'workers_ai' : 'openai');
    const embeddingBaseUrl = (
      body.embedding_base_url?.trim() ||
      resolved.env.EMBEDDING_BASE_URL?.trim() ||
      baseUrl
    ).replace(/\/+$/, '');
    const embeddingApiKey =
      body.embedding_api_key?.trim() ||
      resolved.env.EMBEDDING_API_KEY?.trim() ||
      apiKey;
    const sameProvider = embedderProvider === (resolved.env.EMBEDDER_PROVIDER ?? 'openai');
    const embeddingModel = body.embedding_model?.trim() ||
      (sameProvider && resolved.env.EMBEDDING_MODEL?.trim()) ||
      (embedderProvider === 'workers_ai' ? WORKERS_EMBEDDINGS[0].model : 'text-embedding-3-small');
    const configuredDim =
      body.embedding_dim ??
      (embedderProvider === 'workers_ai' ? WORKERS_EMBEDDINGS.find(p => p.model === embeddingModel)?.dim : undefined) ??
      (Number.parseInt(resolved.env.EMBEDDING_DIM ?? '1536', 10) || 1536);

    // 1. Test Chat LLM endpoint
    const llmProbe = await (async (): Promise<{
      ok: boolean;
      model: string;
      latency_ms: number;
      reply?: string;
      error?: string;
    }> => {
      if (useWorkers) {
        const start = Date.now();
        try {
          const client = createLLMClientFromEnv({
            AI: resolved.env.AI, LLM_PROVIDER: 'workers_ai', WORKERS_LLM_MODEL: llmModel,
          }, 0);
          const reply = await client.generateJson({
            messages: [{ role: 'user', content: 'Return {"reply":"OK"}' }],
            schema: z.object({ reply: z.literal('OK') }), schemaName: 'probe', maxTokens: 256,
          });
          return { ok: true, model: llmModel, latency_ms: Date.now() - start, reply: reply.reply };
        } catch (err) {
          return { ok: false, model: llmModel, latency_ms: Date.now() - start,
            error: redactErrorSecrets(err instanceof Error ? err.message : String(err)) };
        }
      }
      if (!apiKey) {
        return {
          ok: false,
          model: llmModel,
          latency_ms: 0,
          error: '尚未填写 API Key（请填写后测试，或先保存密钥）',
        };
      }
      const start = Date.now();
      try {
        const res = await fetch(`${baseUrl}/chat/completions`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify({
            model: llmModel,
            messages: [{ role: 'user', content: 'Reply with OK' }],
            max_tokens: 16,
            temperature: 0,
          }),
          signal: AbortSignal.timeout(15000),
        });
        const latencyMs = Date.now() - start;
        const data = (await res.json().catch(() => ({}))) as {
          choices?: Array<{ message?: { content?: string | null } }>;
          error?: { message?: string };
        };
        if (!res.ok) {
          const detail = data.error?.message || res.statusText || '请求被拒绝';
          return {
            ok: false,
            model: llmModel,
            latency_ms: latencyMs,
            error: redactErrorSecrets(`HTTP ${res.status}: ${detail}`),
          };
        }
        const reply = data.choices?.[0]?.message?.content?.trim();
        if (reply === undefined) {
          return {
            ok: false,
            model: llmModel,
            latency_ms: latencyMs,
            error: '接口返回成功但缺少 choices[0].message.content 字段，请核对 Base URL 与兼容协议',
          };
        }
        return {
          ok: true,
          model: llmModel,
          latency_ms: latencyMs,
          reply: reply.slice(0, 60),
        };
      } catch (err) {
        return {
          ok: false,
          model: llmModel,
          latency_ms: Date.now() - start,
          error: redactErrorSecrets(err instanceof Error ? err.message : String(err)),
        };
      }
    })();

    // 2. Test Embedding endpoint
    const embeddingProbe = await (async (): Promise<{
      ok: boolean;
      provider: 'openai' | 'workers_ai';
      model: string;
      latency_ms: number;
      actual_dim?: number;
      configured_dim: number;
      dim_mismatch?: boolean;
      error?: string;
    }> => {
      const start = Date.now();
      if (embedderProvider === 'workers_ai') {
        if (!resolved.env.AI) {
          return {
            ok: false,
            provider: 'workers_ai',
            model: embeddingModel,
            latency_ms: 0,
            configured_dim: configuredDim,
            error: '当前 Worker 未绑定 Workers AI（需在 wrangler.jsonc 配置 ai 绑定）',
          };
        }
        try {
          const out = await resolved.env.AI.run(embeddingModel, { text: ['ping'] });
          const vec = out.data?.[0];
          const latencyMs = Date.now() - start;
          if (!Array.isArray(vec) || vec.length === 0) {
            return {
              ok: false,
              provider: 'workers_ai',
              model: embeddingModel,
              latency_ms: latencyMs,
              configured_dim: configuredDim,
              error: 'Workers AI 未返回有效向量数据',
            };
          }
          await recordWorkersAiUsage(
            resolved.env,
            embeddingModel,
            ['ping'],
            overrides?.configStore,
          );
          return {
            ok: true,
            provider: 'workers_ai',
            model: embeddingModel,
            latency_ms: latencyMs,
            actual_dim: vec.length,
            configured_dim: configuredDim,
            dim_mismatch: vec.length !== configuredDim,
          };
        } catch (err) {
          return {
            ok: false,
            provider: 'workers_ai',
            model: embeddingModel,
            latency_ms: Date.now() - start,
            configured_dim: configuredDim,
            error: redactErrorSecrets(err instanceof Error ? err.message : String(err)),
          };
        }
      }

      if (!embeddingApiKey) {
        return {
          ok: false,
          provider: 'openai',
          model: embeddingModel,
          latency_ms: 0,
          configured_dim: configuredDim,
          error: '尚未填写向量模型 API Key（留空将复用上方 API Key）',
        };
      }
      try {
        const res = await fetch(`${embeddingBaseUrl}/embeddings`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${embeddingApiKey}`,
          },
          body: JSON.stringify({
            model: embeddingModel,
            input: ['ping'],
          }),
          signal: AbortSignal.timeout(15000),
        });
        const latencyMs = Date.now() - start;
        const data = (await res.json().catch(() => ({}))) as {
          data?: Array<{ embedding?: number[] }>;
          error?: { message?: string };
        };
        if (!res.ok) {
          const detail = data.error?.message || res.statusText || '请求被拒绝';
          return {
            ok: false,
            provider: 'openai',
            model: embeddingModel,
            latency_ms: latencyMs,
            configured_dim: configuredDim,
            error: redactErrorSecrets(`HTTP ${res.status}: ${detail}`),
          };
        }
        const vec = data.data?.[0]?.embedding;
        if (!Array.isArray(vec) || vec.length === 0) {
          return {
            ok: false,
            provider: 'openai',
            model: embeddingModel,
            latency_ms: latencyMs,
            configured_dim: configuredDim,
            error: '接口返回成功但缺少 data[0].embedding 向量数组',
          };
        }
        return {
          ok: true,
          provider: 'openai',
          model: embeddingModel,
          latency_ms: latencyMs,
          actual_dim: vec.length,
          configured_dim: configuredDim,
          dim_mismatch: vec.length !== configuredDim,
        };
      } catch (err) {
        return {
          ok: false,
          provider: 'openai',
          model: embeddingModel,
          latency_ms: Date.now() - start,
          configured_dim: configuredDim,
          error: redactErrorSecrets(err instanceof Error ? err.message : String(err)),
        };
      }
    })();

    const allOk = llmProbe.ok && embeddingProbe.ok;
    const parts: string[] = [];
    parts.push(
      llmProbe.ok
        ? `对话模型 [${llmProbe.model}] 正常（${llmProbe.latency_ms} ms）`
        : `对话模型 [${llmProbe.model}] 失败：${llmProbe.error}`,
    );
    parts.push(
      embeddingProbe.ok
        ? `向量模型 [${embeddingProbe.model}] 正常（实际维度 ${embeddingProbe.actual_dim}，${embeddingProbe.latency_ms} ms${
            embeddingProbe.dim_mismatch
              ? `；注意：与当前填写的 ${embeddingProbe.configured_dim} 不一致`
              : ''
          }）`
        : `向量模型 [${embeddingProbe.model}] 失败：${embeddingProbe.error}`,
    );

    return c.json({
      ok: allOk,
      llm: llmProbe,
      embedding: embeddingProbe,
      message: parts.join(' ｜ '),
    });
  });

  // Validate SophNet image API configuration & live Cloudflare R2 bucket binding (zero-cost probe)
  api.post('/config/test-image', async (c) => {
    const adminDenied = requireAdmin(c);
    if (adminDenied) return adminDenied;
    c.header('Cache-Control', 'no-store, private');
    const resolved = c.get('resolvedEnv');
    const rawBody = (await c.req.json().catch(() => ({}))) as unknown;
    const body = TestImageConfigBodySchema.parse(rawBody);

    const baseUrl = (
      body.image_api_base_url?.trim() ||
      resolved.env.IMAGE_API_BASE_URL?.trim() ||
      DEFAULT_SOPHNET_IMAGE_BASE_URL
    ).replace(/\/+$/, '');
    const apiKey = body.image_api_key?.trim() || resolved.env.IMAGE_API_KEY?.trim() || '';
    const model = body.image_model?.trim() || getImageModel(resolved.env) || DEFAULT_SOPHNET_IMAGE_MODEL;
    const publicBaseUrl = (
      body.image_r2_public_base_url !== undefined
        ? body.image_r2_public_base_url.trim()
        : resolved.env.IMAGE_R2_PUBLIC_BASE_URL?.trim() || ''
    ).replace(/\/+$/, '');

    const r2Probe = await (async (): Promise<{
      bound: boolean;
      ok: boolean;
      latency_ms: number;
      error?: string;
    }> => {
      if (!resolved.env.IMAGE_BUCKET) {
        return {
          bound: false,
          ok: false,
          latency_ms: 0,
          error:
            '尚未绑定 R2 存储桶 (IMAGE_BUCKET)。请确认已在 Cloudflare 开通 R2 并通过 wrangler.jsonc r2_buckets 自动部署，或在 Worker 的「Settings → Bindings」手动绑定为 IMAGE_BUCKET',
        };
      }
      const start = Date.now();
      try {
        await resolved.env.IMAGE_BUCKET.list({ prefix: 'generated/', limit: 1 });
        return {
          bound: true,
          ok: true,
          latency_ms: Date.now() - start,
        };
      } catch (err) {
        return {
          bound: true,
          ok: false,
          latency_ms: Date.now() - start,
          error: sanitizeSecretError(err, apiKey),
        };
      }
    })();

    let baseUrlError: string | undefined;
    let safeEchoBaseUrl = '';
    try {
      const parsedBase = assertSafeExternalUrl(baseUrl, Boolean(overrides?.allowInsecureImageUrl));
      safeEchoBaseUrl = `${parsedBase.origin}${parsedBase.pathname.replace(/\/+$/, '')}`;
    } catch (err) {
      baseUrlError = sanitizeSecretError(err, apiKey);
      safeEchoBaseUrl = '(invalid URL)';
    }

    let publicUrlError: string | undefined;
    if (publicBaseUrl) {
      try {
        const parsed = new URL(publicBaseUrl);
        if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
          publicUrlError = 'R2 公开访问域名必须以 https:// 或 http:// 开头';
        } else if (parsed.username || parsed.password) {
          publicUrlError = 'R2 公开访问域名不得包含内联用户名或密码';
        }
      } catch {
        publicUrlError = 'R2 公开访问域名格式无效';
      }
    }

    const sophnetOk = Boolean(apiKey) && !baseUrlError && !publicUrlError;
    const sophnetError = !apiKey
      ? '尚未填写 SophNet API Key（请填写后测试，或先保存密钥）'
      : baseUrlError || publicUrlError;

    const allOk = r2Probe.ok && sophnetOk;
    const parts: string[] = [
      r2Probe.ok
        ? `R2 存储桶 [IMAGE_BUCKET] 正常（${r2Probe.latency_ms} ms）`
        : r2Probe.bound
          ? `R2 存储桶异常：${r2Probe.error}`
          : `R2 未绑定：${r2Probe.error}`,
      sophnetOk
        ? `SophNet 生图配置 [${model}] 就绪（不消耗生图额度）`
        : `SophNet 生图配置未就绪：${sophnetError}`,
    ];

    return c.json({
      ok: allOk,
      r2: r2Probe,
      sophnet: {
        ok: sophnetOk,
        base_url: safeEchoBaseUrl,
        model,
        has_api_key: Boolean(apiKey),
        ...(sophnetError ? { error: sophnetError } : {}),
      },
      public_url_mode: publicBaseUrl ? 'r2_public_domain' : 'worker_direct',
      message: parts.join(' ｜ '),
    });
  });

  // ---------------------------------------------------------------------------
  // SophNet AI Image Generation & Cloudflare R2 Gallery endpoints
  // (Works independently of MySQL DB setup)
  // ---------------------------------------------------------------------------

  const extractOrigin = (reqUrl: string): string | undefined => {
    try {
      return new URL(reqUrl).origin;
    } catch {
      return undefined;
    }
  };

  api.get('/images', async (c) => {
    const resolved = c.get('resolvedEnv');
    const auth = c.get('auth');
    const rawGroup = c.req.query('group_id')?.trim() || '';
    const requestedGroup = rawGroup && rawGroup !== '__all__' ? rawGroup : null;
    if (requestedGroup) {
      const denied = ensureGroupAccess(c, requestedGroup);
      if (denied) return denied;
    }
    const limit = Math.min(100, Math.max(1, Number.parseInt(c.req.query('limit') ?? '24', 10) || 24));
    const cursor = c.req.query('cursor')?.trim() || undefined;

    if (!resolved.env.IMAGE_BUCKET) {
      return c.json({
        r2_bound: false,
        images: [],
        truncated: false,
        cursor: null,
        message:
          '尚未挂载 R2 桶绑定 (IMAGE_BUCKET)。请确认已开通 Cloudflare R2 并通过 wrangler.jsonc 自动部署，或在 Dashboard 的「Settings → Bindings」绑定为 IMAGE_BUCKET',
      });
    }

    try {
      const result = await listGeneratedImagesInR2({
        groupId: requestedGroup,
        allowedGroups: auth?.allowedGroups ?? null,
        limit,
        cursor,
        options: {
          env: resolved.env,
          requestOrigin: extractOrigin(c.req.url),
        },
      });
      return c.json({
        r2_bound: true,
        images: result.images,
        truncated: result.truncated,
        cursor: result.cursor,
      });
    } catch (err) {
      const msg = sanitizeSecretError(err, resolved.env.IMAGE_API_KEY);
      const status = msg.startsWith('Permission denied:') ? 403 : 400;
      return c.json({ error: msg }, status);
    }
  });

  // Step 1 of Workers-Free-10ms-safe I2I workflow: upload 1 raw binary reference image directly to R2
  // (`references/{group}/...`) with zero base64/JSON CPU overhead and return its permanent Worker URL.
  const ALLOWED_REF_UPLOAD_CONTENT_TYPES = new Set([
    'image/png',
    'image/jpeg',
    'image/jpg',
    'image/webp',
    'image/gif',
    'application/octet-stream',
  ]);
  api.post('/images/reference', async (c) => {
    const resolved = c.get('resolvedEnv');
    const auth = c.get('auth');
    const rawGroup = c.req.query('group_id')?.trim();
    const targetGroup =
      rawGroup ||
      (auth?.allowedGroups?.length === 1 ? auth.allowedGroups[0]! : getDefaultGroupId(resolved.env));
    if (!CANONICAL_R2_GROUP_RE.test(targetGroup)) {
      return c.json(
        { error: 'R2 分区名仅允许小写字母、数字、下划线和短横线（1-64 字符）' },
        400,
      );
    }
    const denied = ensureGroupAccess(c, targetGroup);
    if (denied) return denied;

    if (!resolved.env.IMAGE_BUCKET) {
      return c.json(
        {
          error:
            '当前 Worker 尚未绑定 R2 存储桶 (IMAGE_BUCKET)。请确认已开通 Cloudflare R2 并在 wrangler.jsonc 或 Dashboard 中绑定 IMAGE_BUCKET',
        },
        503,
      );
    }

    const declaredMime = (c.req.header('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
    if (declaredMime && !ALLOWED_REF_UPLOAD_CONTENT_TYPES.has(declaredMime)) {
      return c.json(
        { error: '仅支持上传 PNG、JPEG、WebP 或 GIF 原始图片流作为参考图' },
        415,
      );
    }

    const contentEncoding = (c.req.header('content-encoding') ?? '').trim().toLowerCase();
    const rawContentLengthHeader = c.req.header('content-length');
    const contentLengthHeader =
      contentEncoding && contentEncoding !== 'identity' ? null : rawContentLengthHeader;
    if (contentLengthHeader) {
      const declaredBytes = Number.parseInt(contentLengthHeader, 10);
      if (Number.isFinite(declaredBytes) && declaredBytes > MAX_REFERENCE_UPLOAD_BYTES) {
        return c.json(
          { error: `参考图大小超过上限（单张最大 ${Math.round(MAX_REFERENCE_UPLOAD_BYTES / 1024 / 1024)} MiB）` },
          413,
        );
      }
    }

    try {
      const uploaded = await uploadReferenceImageToR2({
        body: c.req.raw.body,
        fallbackArrayBuffer: () => c.req.raw.arrayBuffer(),
        contentLengthHeader,
        groupId: targetGroup,
        options: {
          env: resolved.env,
          requestOrigin: extractOrigin(c.req.url),
        },
      });
      return c.json({
        status: 'ok',
        ...uploaded,
      });
    } catch (err) {
      const msg = sanitizeSecretError(err, resolved.env.IMAGE_API_KEY);
      const status = msg.includes('safety limit') ? 413 : 400;
      return c.json({ error: msg }, status);
    }
  });

  api.post('/images/generate', async (c) => {
    const resolved = c.get('resolvedEnv');
    const auth = c.get('auth');
    const contentLengthHeader = c.req.header('content-length');
    if (contentLengthHeader) {
      const declaredBytes = Number.parseInt(contentLengthHeader, 10);
      if (Number.isFinite(declaredBytes) && declaredBytes > 1_200_000) {
        return c.json(
          {
            error:
              '生图 JSON 请求体超过 Workers 免费版 10ms CPU 限制（1.2 MB）；请先调用 POST /api/images/reference 上传参考图换取 HTTPS 直链',
          },
          413,
        );
      }
    }
    let rawJson: unknown;
    try {
      rawJson = await c.req.json();
    } catch {
      return c.json({ error: '请求体必须为合法 JSON' }, 400);
    }
    const body = GenerateImageApiBodySchema.parse(rawJson);
    const targetGroup =
      body.group_id?.trim() ||
      (auth?.allowedGroups?.length === 1 ? auth.allowedGroups[0]! : getDefaultGroupId(resolved.env));
    const denied = ensureGroupAccess(c, targetGroup);
    if (denied) return denied;

    try {
      const outcome = await generateImageToR2(
        {
          prompt: body.prompt,
          mode: body.mode,
          model: body.model,
          negative_prompt: body.negative_prompt,
          reference_images: body.reference_images,
          size: body.size,
          n: body.n,
          seed: body.seed,
          prompt_extend: body.prompt_extend,
          watermark: body.watermark,
          save_to_jpeg: body.save_to_jpeg,
          output_format: body.output_format,
          api_mode: body.api_mode,
          group_id: targetGroup,
          wait: body.wait,
        },
        {
          env: resolved.env,
          requestOrigin: extractOrigin(c.req.url),
          fetchImpl: overrides?.imageFetch,
          sleepImpl: overrides?.imageSleep,
          allowInsecureDownloadUrl: overrides?.allowInsecureImageUrl,
        },
      );
      return c.json(outcome);
    } catch (err) {
      return c.json(
        { error: sanitizeSecretError(err, resolved.env.IMAGE_API_KEY) },
        400,
      );
    }
  });

  api.post('/images/task', async (c) => {
    const resolved = c.get('resolvedEnv');
    const auth = c.get('auth');
    const body = CheckImageTaskApiBodySchema.parse(await c.req.json());
    const targetGroup =
      body.group_id?.trim() ||
      (auth?.allowedGroups?.length === 1 ? auth.allowedGroups[0]! : getDefaultGroupId(resolved.env));
    const denied = ensureGroupAccess(c, targetGroup);
    if (denied) return denied;

    try {
      const outcome = await checkSophNetImageTask(
        {
          task_id: body.task_id,
          group_id: targetGroup,
          model: body.model,
          prompt: body.prompt,
          size: body.size,
          generation_mode: body.generation_mode,
        },
        {
          env: resolved.env,
          requestOrigin: extractOrigin(c.req.url),
          fetchImpl: overrides?.imageFetch,
          sleepImpl: overrides?.imageSleep,
          allowInsecureDownloadUrl: overrides?.allowInsecureImageUrl,
        },
      );
      return c.json(outcome);
    } catch (err) {
      return c.json(
        { error: sanitizeSecretError(err, resolved.env.IMAGE_API_KEY) },
        400,
      );
    }
  });

  api.delete('/images', async (c) => {
    const destructiveDenied = requireNonDestructive(c);
    if (destructiveDenied) return destructiveDenied;
    const resolved = c.get('resolvedEnv');
    const auth = c.get('auth');
    let key = c.req.query('key')?.trim() || '';
    if (!key) {
      const body = (await c.req.json().catch(() => ({}))) as { key?: unknown };
      if (typeof body.key === 'string') key = body.key.trim();
    }
    if (!key) {
      return c.json({ error: '缺少要删除的 R2 图片 key' }, 400);
    }
    try {
      const result = await deleteGeneratedImageInR2({
        key,
        env: resolved.env,
        allowedGroups: auth?.allowedGroups ?? null,
      });
      return c.json({
        status: 'ok',
        ...result,
        message: '已从 Cloudflare R2 删除该图片',
      });
    } catch (err) {
      const msg = sanitizeSecretError(err, resolved.env.IMAGE_API_KEY);
      const status = msg.startsWith('Permission denied:') ? 403 : 400;
      return c.json({ error: msg }, status);
    }
  });

  // ---------------------------------------------------------------------------
  // Per-memory-partition Cloudflare R2 file vault (`/api/files/*`)
  // ---------------------------------------------------------------------------

  api.get('/files/partitions', async (c) => {
    const resolved = c.get('resolvedEnv');
    const auth = c.get('auth');
    c.header('Cache-Control', 'no-store, private');
    if (!resolved.env.IMAGE_BUCKET) {
      return c.json({ r2_bound: false, partitions: [] });
    }
    try {
      const partitions = await listR2FilePartitions({
        env: resolved.env,
        allowedGroups: auth?.allowedGroups ?? null,
      });
      return c.json({ r2_bound: true, partitions });
    } catch (err) {
      return c.json({ error: sanitizeSecretError(err, resolved.env.IMAGE_API_KEY) }, 500);
    }
  });

  api.get('/files', async (c) => {
    const resolved = c.get('resolvedEnv');
    const auth = c.get('auth');
    c.header('Cache-Control', 'no-store, private');
    const rawGroup =
      c.req.query('group_id')?.trim() ||
      (auth?.allowedGroups?.length === 1 ? auth.allowedGroups[0]! : getDefaultGroupId(resolved.env));
    let groupId: string;
    try {
      groupId = validateR2FileGroupId(rawGroup);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : '非法的记忆分区名' }, 400);
    }
    const denied = ensureGroupAccess(c, groupId);
    if (denied) return denied;

    if (!resolved.env.IMAGE_BUCKET) {
      return c.json({
        r2_bound: false,
        group_id: groupId,
        files: [],
        truncated: false,
        cursor: null,
        total_bytes: 0,
      });
    }

    const prefix = c.req.query('prefix') ?? null;
    const allFlag = c.req.query('all');
    const all = allFlag === '1' || allFlag === 'true';
    const limit = Math.min(
      1000,
      Math.max(1, Number.parseInt(c.req.query('limit') ?? '200', 10) || 200),
    );
    const cursor = c.req.query('cursor')?.trim() || undefined;

    try {
      const result = await listR2FilesInGroup({
        env: resolved.env,
        groupId,
        prefix,
        allowedGroups: auth?.allowedGroups ?? null,
        limit,
        cursor,
        all,
      });
      return c.json({
        r2_bound: true,
        group_id: groupId,
        ...result,
      });
    } catch (err) {
      const msg = sanitizeSecretError(err, resolved.env.IMAGE_API_KEY);
      const status = msg.startsWith('Permission denied:') ? 403 : 400;
      return c.json({ error: msg }, status);
    }
  });

  api.on(['PUT', 'POST'], '/files/upload', async (c) => {
    const resolved = c.get('resolvedEnv');
    const auth = c.get('auth');
    c.header('Cache-Control', 'no-store, private');
    const rawGroup =
      c.req.query('group_id')?.trim() ||
      (auth?.allowedGroups?.length === 1 ? auth.allowedGroups[0]! : getDefaultGroupId(resolved.env));
    let groupId: string;
    try {
      groupId = validateR2FileGroupId(rawGroup);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : '非法的记忆分区名' }, 400);
    }
    const denied = ensureGroupAccess(c, groupId);
    if (denied) return denied;

    const rawPath = c.req.query('path') ?? '';
    if (!rawPath.trim()) {
      return c.json({ error: '缺少上传目标路径 path' }, 400);
    }
    if (!resolved.env.IMAGE_BUCKET) {
      return c.json({ error: '当前 Worker 未挂载 R2 桶绑定 (IMAGE_BUCKET)' }, 503);
    }

    const contentEncoding = (c.req.header('content-encoding') ?? '').trim().toLowerCase();
    const contentLengthHeader =
      contentEncoding && contentEncoding !== 'identity' ? null : c.req.header('content-length');
    if (contentLengthHeader) {
      const declaredBytes = Number.parseInt(contentLengthHeader, 10);
      if (Number.isFinite(declaredBytes) && declaredBytes > MAX_R2_FILE_BYTES) {
        return c.json(
          { error: `文件大小超过上限（单文件最大 ${Math.round(MAX_R2_FILE_BYTES / 1024 / 1024)} MiB）` },
          413,
        );
      }
    }

    const rawMtime = c.req.header('x-file-mtime');
    const mtimeMs = rawMtime ? Number.parseInt(rawMtime, 10) : null;
    const source = c.req.query('source') === 'sync' ? 'sync' : 'upload';

    try {
      const file = await uploadR2File({
        env: resolved.env,
        groupId,
        path: rawPath,
        body: c.req.raw.body,
        fallbackArrayBuffer: () => c.req.raw.arrayBuffer(),
        contentLengthHeader,
        contentEncoding,
        contentType: c.req.header('content-type') ?? null,
        sha256: c.req.header('x-file-sha256') ?? null,
        mtimeMs: Number.isFinite(mtimeMs) ? mtimeMs : null,
        source,
      });
      return c.json({ status: 'ok', file });
    } catch (err) {
      const msg = sanitizeSecretError(err, resolved.env.IMAGE_API_KEY);
      const status = msg.includes('safety limit') ? 413 : 400;
      return c.json({ error: msg }, status);
    }
  });

  api.get('/files/content', async (c) => {
    const resolved = c.get('resolvedEnv');
    const rawGroup = c.req.query('group_id')?.trim() || '';
    const rawPath = c.req.query('path') ?? '';
    let groupId: string;
    try {
      groupId = validateR2FileGroupId(rawGroup);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : '非法的记忆分区名' }, 400);
    }
    const denied = ensureGroupAccess(c, groupId);
    if (denied) return denied;
    if (!rawPath.trim()) {
      return c.json({ error: '缺少文件路径 path' }, 400);
    }
    if (!resolved.env.IMAGE_BUCKET) {
      return c.json({ error: '当前 Worker 未挂载 R2 桶绑定 (IMAGE_BUCKET)' }, 503);
    }

    let found: Awaited<ReturnType<typeof getR2FileObject>>;
    try {
      found = await getR2FileObject({ env: resolved.env, groupId, path: rawPath });
    } catch (err) {
      return c.json({ error: sanitizeSecretError(err, resolved.env.IMAGE_API_KEY) }, 400);
    }
    if (!found) {
      return c.json({ error: '文件不存在或已被删除' }, 404);
    }

    const { object, meta } = found;
    const downloadParam = c.req.query('download');
    const forceDownload =
      downloadParam === '1' ||
      downloadParam === 'true' ||
      !isSafeInlinePreviewMime(meta.content_type);

    const headers = new Headers({
      'Content-Type': meta.content_type,
      'Content-Length': String(object.size),
      'Content-Disposition': buildContentDispositionHeader(meta.name, forceDownload),
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'Cache-Control': 'no-store, private',
    });
    if (meta.etag) {
      headers.set('ETag', meta.etag);
      const ifNoneMatch = c.req.header('if-none-match');
      if (ifNoneMatch && ifNoneMatch === meta.etag) {
        await object.body?.cancel().catch(() => undefined);
        return new Response(null, { status: 304, headers });
      }
    }

    const body = object.body ?? (await object.arrayBuffer());
    return new Response(body, { status: 200, headers });
  });

  api.post('/files/move', async (c) => {
    const resolved = c.get('resolvedEnv');
    const body = MoveR2FileBodySchema.parse(await c.req.json());
    let groupId: string;
    try {
      groupId = validateR2FileGroupId(body.group_id);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : '非法的记忆分区名' }, 400);
    }
    const denied = ensureGroupAccess(c, groupId);
    if (denied) return denied;
    if (body.overwrite) {
      const destructiveDenied = requireNonDestructive(c);
      if (destructiveDenied) return destructiveDenied;
    }
    if (!resolved.env.IMAGE_BUCKET) {
      return c.json({ error: '当前 Worker 未挂载 R2 桶绑定 (IMAGE_BUCKET)' }, 503);
    }
    try {
      const file = await moveR2File({
        env: resolved.env,
        groupId,
        fromPath: body.from_path,
        toPath: body.to_path,
        overwrite: body.overwrite,
      });
      return c.json({ status: 'ok', file });
    } catch (err) {
      const msg = sanitizeSecretError(err, resolved.env.IMAGE_API_KEY);
      if (msg === 'Source file not found') return c.json({ error: '源文件不存在' }, 404);
      if (msg === 'Target path already exists') return c.json({ error: '目标路径已存在同名文件' }, 409);
      return c.json({ error: msg }, 400);
    }
  });

  api.delete('/files', async (c) => {
    const destructiveDenied = requireNonDestructive(c);
    if (destructiveDenied) return destructiveDenied;
    const resolved = c.get('resolvedEnv');
    const rawQueryGroup = c.req.query('group_id')?.trim();
    const rawQueryPath = c.req.query('path')?.trim();

    let groupIdRaw = rawQueryGroup ?? '';
    let paths: string[] = rawQueryPath ? [rawQueryPath] : [];

    if (!groupIdRaw || paths.length === 0) {
      const rawJson = await c.req.json().catch(() => null);
      if (rawJson) {
        const parsed = DeleteR2FilesBodySchema.parse(rawJson);
        groupIdRaw = parsed.group_id;
        paths = parsed.paths;
      }
    }

    if (!groupIdRaw || paths.length === 0) {
      return c.json({ error: '缺少要删除的分区名或文件路径' }, 400);
    }

    let groupId: string;
    try {
      groupId = validateR2FileGroupId(groupIdRaw);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : '非法的记忆分区名' }, 400);
    }
    const denied = ensureGroupAccess(c, groupId);
    if (denied) return denied;
    if (!resolved.env.IMAGE_BUCKET) {
      return c.json({ error: '当前 Worker 未挂载 R2 桶绑定 (IMAGE_BUCKET)' }, 503);
    }

    try {
      const result = await deleteR2Files({
        env: resolved.env,
        groupId,
        paths,
      });
      return c.json({
        status: 'ok',
        group_id: groupId,
        ...result,
      });
    } catch (err) {
      return c.json({ error: sanitizeSecretError(err, resolved.env.IMAGE_API_KEY) }, 400);
    }
  });

  // ---------------------------------------------------------------------------
  // Status, single-connection bootstrap & runtime telemetry (never fails 500 when DB is unconfigured)
  // ---------------------------------------------------------------------------
  const emptyLearningStats = () => ({
    total_skills: 0,
    active_skills: 0,
    profile_traits: 0,
    session_digests: 0,
    active_pitfalls: 0,
    critical_pitfalls: 0,
    active_blueprints: 0,
    skills_needing_attention: [] as Array<{
      uuid: string;
      group_id: string;
      slug: string;
      name: string;
      version: number;
      use_count: number;
      failure_count: number;
      success_rate: number;
    }>,
  });

  const emptyGraphSnapshotPayload = (groupIds: string[]) => ({
    group_ids: groupIds,
    counts: {
      entities: 0,
      edges: 0,
      episodes: 0,
      communities: 0,
      sagas: 0,
      invalidated_edges: 0,
    },
    nodes: [] as ReturnType<typeof toNodeResult>[],
    edges: [] as ReturnType<typeof formatFactResult>[],
    episodes: [] as ReturnType<typeof formatEpisodeResult>[],
    communities: [] as Array<{
      uuid: string;
      name: string;
      group_id: string;
      summary: string;
      created_at: string;
    }>,
    community_edges: [] as Array<{
      uuid: string;
      source_node_uuid: string;
      target_node_uuid: string;
      group_id: string;
    }>,
    sagas: [] as Array<{
      uuid: string;
      name: string;
      group_id: string;
      summary: string;
      first_episode_uuid: string | null;
      last_episode_uuid: string | null;
      last_summarized_at: string | null;
      last_summarized_episode_valid_at: string | null;
      created_at: string;
    }>,
  });

  const formatGraphSnapshotPayload = (
    snapshot: Awaited<ReturnType<RequestServiceContext['driver']['getGraphSnapshot']>>,
  ) => ({
    group_ids: snapshot.group_ids,
    counts: snapshot.counts,
    nodes: snapshot.nodes.map(toNodeResult),
    edges: snapshot.edges.map(formatFactResult),
    episodes: snapshot.episodes.map(formatEpisodeResult),
    communities: snapshot.communities.map((comm) => ({
      uuid: comm.uuid,
      name: comm.name,
      group_id: comm.group_id,
      summary: comm.summary,
      created_at: comm.created_at.toISOString(),
    })),
    community_edges: snapshot.community_edges.map((ce) => ({
      uuid: ce.uuid,
      source_node_uuid: ce.source_node_uuid,
      target_node_uuid: ce.target_node_uuid,
      group_id: ce.group_id,
    })),
    sagas: snapshot.sagas.map((s) => ({
      uuid: s.uuid,
      name: s.name,
      group_id: s.group_id,
      summary: s.summary,
      first_episode_uuid: s.first_episode_uuid,
      last_episode_uuid: s.last_episode_uuid,
      last_summarized_at: s.last_summarized_at?.toISOString() ?? null,
      last_summarized_episode_valid_at: s.last_summarized_episode_valid_at?.toISOString() ?? null,
      created_at: s.created_at.toISOString(),
    })),
  });

  const buildStatusPayload = (params: {
    resolved: EffectiveEnvResolution;
    svc: RequestServiceContext | null;
    dbConnected: boolean;
    dbError: string | null;
    groups: string[];
    workersAiQuota: Awaited<ReturnType<typeof getWorkersAiQuotaSnapshot>>;
  }) => {
    const { resolved, svc, dbConnected, dbError, groups, workersAiQuota } = params;
    const defaultGroupId = getDefaultGroupId(resolved.env);
    const configured = Boolean(overrides?.driver || resolved.databaseSource !== 'none');
    const llmConfigured = Boolean(svc?.engine.llmClient || hasLLM(resolved.env));
    const embedderConfigured = Boolean(svc?.engine.embedder || hasEmbedder(resolved.env));
    return {
      status: dbConnected ? 'ok' : 'error',
      service: 'graphiti-workers-mysql57',
      upstream_parity: 'getzep/graphiti@0.32.1 + mcp-server@1.1.5',
      database: {
        provider: svc?.driver.providerName ?? 'mysql-5.7',
        configured,
        source: overrides?.driver ? 'memory-test' : resolved.databaseSource,
        connected: dbConnected,
        error: dbError,
      },
      llm_configured: llmConfigured,
      llm_model: svc?.engine.llmClient?.model ??
        (resolved.env.LLM_PROVIDER === 'workers_ai' ? resolved.env.WORKERS_LLM_MODEL : resolved.env.LLM_MODEL) ?? null,
      embedder_configured: embedderConfigured,
      embedder_model: svc?.engine.embedder?.model ?? resolved.env.EMBEDDING_MODEL ?? null,
      image_gen_configured: Boolean(resolved.env.IMAGE_API_KEY?.trim() && resolved.env.IMAGE_BUCKET),
      image_model: resolved.env.IMAGE_API_KEY?.trim() ? getImageModel(resolved.env) : null,
      image_api_base_url: getImageApiBaseUrl(resolved.env),
      r2_bound: Boolean(resolved.env.IMAGE_BUCKET),
      workers_ai_quota: workersAiQuota,
      workflows_enabled: Boolean(resolved.env.GROUP_QUEUE_DO && resolved.env.EPISODE_WORKFLOW),
      auth_enabled:
        Boolean(resolved.env.API_AUTH_TOKEN?.trim()) ||
        Boolean(resolved.stored.scoped_api_tokens?.length),
      mcp_block_destructive: Boolean(resolved.stored.mcp_block_destructive),
      default_group_id: defaultGroupId,
      groups,
      recipes: Object.keys(SEARCH_RECIPES),
    };
  };

  const probeConnectedAndGroups = async (
    svc: RequestServiceContext,
    auth: AuthCheckResult | undefined,
  ): Promise<{ dbConnected: boolean; dbError: string | null; groups: string[]; schemaMissing: boolean }> => {
    try {
      // Single 9-table UNION verifies MySQL connectivity and fetches all group partitions in 1 RTT (no redundant SELECT 1 ping)
      const allGroups = await svc.driver.listGroupIds();
      const groups = auth?.allowedGroups
        ? allGroups.filter((g) => auth.allowedGroups!.includes(g))
        : allGroups;
      return { dbConnected: true, dbError: null, groups, schemaMissing: false };
    } catch (err) {
      if (isMysqlMissingTableError(err)) {
        // Fresh MySQL database connected cleanly before 16-table schema initialization
        try {
          const ok = await svc.driver.ping();
          return {
            dbConnected: ok,
            dbError: ok ? null : '数据库未响应健康探测',
            groups: [],
            schemaMissing: ok,
          };
        } catch (pingErr) {
          return {
            dbConnected: false,
            dbError: redactErrorSecrets(pingErr instanceof Error ? pingErr.message : String(pingErr)),
            groups: [],
            schemaMissing: false,
          };
        }
      }
      return {
        dbConnected: false,
        dbError: redactErrorSecrets(err instanceof Error ? err.message : String(err)),
        groups: [],
        schemaMissing: false,
      };
    }
  };

  api.get('/status', async (c) => {
    const resolved = c.get('resolvedEnv');
    const svc = requireService(c);
    const auth = c.get('auth');

    // Run DO Workers AI quota lookup in parallel with MySQL probe to avoid stacked roundtrips
    const quotaPromise = getWorkersAiQuotaSnapshot(resolved.env, overrides?.configStore);

    let dbConnected = false;
    let dbError: string | null = null;
    let groups: string[] = [];

    if (!svc) {
      dbError = '尚未配置 MySQL 5.7 数据库连接，请前往「配置」页签填写数据库地址并保存。';
    } else {
      const probe = await probeConnectedAndGroups(svc, auth);
      dbConnected = probe.dbConnected;
      dbError = probe.dbError;
      groups = probe.groups;
    }

    const workersAiQuota = await quotaPromise;
    return c.json(
      buildStatusPayload({
        resolved,
        svc,
        dbConnected,
        dbError,
        groups,
        workersAiQuota,
      }),
    );
  });

  // Single-connection console bootstrap endpoint: loads status + graph snapshot + lightweight learning KPI stats
  // over ONE MySQL TCP/TLS handshake without pulling multi-MB skill content/history or duplicating listGroupIds().
  api.get('/bootstrap', async (c) => {
    const resolved = c.get('resolvedEnv');
    const svc = requireService(c);
    const auth = c.get('auth');
    const defaultGroupId = getDefaultGroupId(resolved.env);

    const rawGroup = c.req.query('group_id');
    const includeGlobal = c.req.query('include_global') !== 'false';
    const limitParam = Number.parseInt(c.req.query('limit') ?? '250', 10);
    const limit = Number.isFinite(limitParam) ? Math.min(Math.max(limitParam, 1), 1000) : 250;
    const episodeLimitParam = Number.parseInt(c.req.query('episode_limit') ?? '30', 10);
    const episodeLimit = Number.isFinite(episodeLimitParam)
      ? Math.min(Math.max(episodeLimitParam, 0), 200)
      : 30;

    const requestedGroups = rawGroup && rawGroup !== '__all__' ? [rawGroup] : null;
    const scoped = resolveApiReadGroups(c, requestedGroups);
    if ('response' in scoped) return scoped.response;

    const scopedFallbackGroups =
      scoped.groups ?? (auth?.allowedGroups?.length ? [...auth.allowedGroups] : [defaultGroupId]);
    const quotaPromise = getWorkersAiQuotaSnapshot(resolved.env, overrides?.configStore);

    if (!svc) {
      const workersAiQuota = await quotaPromise;
      return c.json({
        status: buildStatusPayload({
          resolved,
          svc: null,
          dbConnected: false,
          dbError: '尚未配置 MySQL 5.7 数据库连接，请前往「配置」页签填写数据库地址并保存。',
          groups: [],
          workersAiQuota,
        }),
        snapshot: emptyGraphSnapshotPayload(scopedFallbackGroups),
        learning_stats: emptyLearningStats(),
      });
    }

    const probe = await probeConnectedAndGroups(svc, auth);
    if (!probe.dbConnected) {
      const workersAiQuota = await quotaPromise;
      return c.json({
        status: buildStatusPayload({
          resolved,
          svc,
          dbConnected: false,
          dbError: probe.dbError,
          groups: [],
          workersAiQuota,
        }),
        snapshot: emptyGraphSnapshotPayload(scopedFallbackGroups),
        learning_stats: emptyLearningStats(),
      });
    }

    let learningScopeGroups: string[] | null = null;
    if (auth?.allowedGroups && auth.allowedGroups.length > 0) {
      if (rawGroup && rawGroup !== '__all__') {
        const base = [rawGroup];
        if (
          includeGlobal &&
          isGroupAllowed(GLOBAL_LEARNING_GROUP, auth) &&
          !base.includes(GLOBAL_LEARNING_GROUP)
        ) {
          base.push(GLOBAL_LEARNING_GROUP);
        }
        learningScopeGroups = base;
      } else {
        learningScopeGroups = [...auth.allowedGroups];
      }
    } else {
      const explicitGroups = rawGroup && rawGroup !== '__all__' ? [rawGroup] : null;
      learningScopeGroups =
        rawGroup === '__all__' || !rawGroup
          ? null
          : resolveLearningGroupIds(explicitGroups, svc.defaultGroupId, includeGlobal);
    }

    let fatalDbError: string | null = null;
    const captureSubqueryErr = (err: unknown): boolean => {
      if (isMysqlMissingTableError(err)) return true;
      if (!fatalDbError) {
        fatalDbError = redactErrorSecrets(err instanceof Error ? err.message : String(err));
      }
      return false;
    };

    const [snapshotPayload, learningStats, workersAiQuota] = await Promise.all([
      probe.schemaMissing
        ? Promise.resolve(emptyGraphSnapshotPayload(scopedFallbackGroups))
        : svc.driver
            .getGraphSnapshot(scoped.groups, limit, {
              episodeLimit,
              resolvedGroupIds: probe.groups,
            })
            .then(formatGraphSnapshotPayload)
            .catch((err) => {
              captureSubqueryErr(err);
              return emptyGraphSnapshotPayload(scopedFallbackGroups);
            }),
      probe.schemaMissing
        ? Promise.resolve(emptyLearningStats())
        : svc.driver
            .getLearningStats(learningScopeGroups, { autoCreateTables: false })
            .catch((err) => {
              captureSubqueryErr(err);
              return emptyLearningStats();
            }),
      quotaPromise,
    ]);

    return c.json({
      status: buildStatusPayload({
        resolved,
        svc,
        dbConnected: fatalDbError === null,
        dbError: fatalDbError,
        groups: fatalDbError === null ? probe.groups : [],
        workersAiQuota,
      }),
      snapshot: snapshotPayload,
      learning_stats: learningStats,
    });
  });

  // One-click idempotent MySQL 5.7 schema initialization (creates all 16 tables)
  api.post('/init-schema', async (c) => {
    const adminDenied = requireAdmin(c);
    if (adminDenied) return adminDenied;
    const svc = requireService(c);
    if (!svc) return dbNotConfiguredResponse(c);
    await svc.driver.buildIndicesAndConstraints();
    return c.json({
      status: 'ok',
      message: 'MySQL 5.7 全部 16 张图谱与学习闭环表及索引已初始化完成',
      provider: svc.driver.providerName,
    });
  });

  // Only an authenticated console session may remove an entire partition.
  const groupTarget = z.string().min(1).max(128).refine(id => id.trim() === id && !/[\x00-\x1f\x7f]/.test(id));
  const previewGroup = z.object({ group_id: groupTarget }).strict();
  const confirmGroup = previewGroup.extend({ confirm: groupTarget, counts: RemovalCountsSchema });
  api.on(['POST', 'DELETE'], '/groups/removal', async (c) => {
    c.header('Cache-Control', 'no-store, private');
    const auth = c.get('auth');
    const origin = c.req.header('Origin');
    if (auth?.principal !== 'console-passcode' || auth.role !== 'admin' || auth.blockDestructive ||
        (origin && origin !== new URL(c.req.url).origin)) {
      return c.json({ error: '仅限已通过网页口令验证的管理员操作' }, 403);
    }
    if (c.req.header('Content-Type')?.split(';')[0]?.trim() !== 'application/json') {
      return c.json({ error: '需要 JSON 请求' }, 415);
    }
    const svc = requireService(c);
    if (!svc) return c.json({ error: '数据库未连接' }, 503);
    const raw: unknown = await c.req.json().catch(() => null);
    const removal = c.req.method === 'DELETE' ? confirmGroup.safeParse(raw) : null;
    const parsed = removal ?? previewGroup.safeParse(raw);
    if (!parsed.success) return c.json({ error: '分区名或确认信息无效' }, 400);
    const id = parsed.data.group_id;
    if (['main', '__all__', svc.defaultGroupId.toLowerCase()].includes(id.toLowerCase())) {
      return c.json({ error: '全局和默认分区受保护' }, 403);
    }
    if (removal?.success) {
      const body = removal.data;
      if (id !== body.confirm) return c.json({ error: '确认名称与分区名不一致' }, 400);
      if (!await svc.driver.removeGroup(id, body.counts)) {
        return c.json({ error: '分区统计已变化、已不存在或任务尚未结束，请重新核对' }, 409);
      }
      return c.json({ group_id: id, deleted: true });
    }
    const counts = await svc.driver.inspectGroup(id);
    if (!Object.values(counts).some(n => n > 0)) return c.json({ error: '该分区已不存在' }, 404);
    return c.json({ group_id: id, counts });
  });

  // List available group partitions
  api.get('/groups', async (c) => {
    const svc = requireService(c);
    const auth = c.get('auth');
    if (!svc) {
      const fallback = getDefaultGroupId(c.get('resolvedEnv').env);
      const visible = auth?.allowedGroups ? [...auth.allowedGroups] : [fallback];
      return c.json({ default_group_id: visible[0] ?? fallback, groups: visible });
    }
    const allGroups = await svc.driver.listGroupIds();
    const groups = auth?.allowedGroups
      ? allGroups.filter((g) => auth.allowedGroups!.includes(g))
      : allGroups;
    const fallbackList = auth?.allowedGroups ? [...auth.allowedGroups] : [svc.defaultGroupId];
    return c.json({
      default_group_id: groups[0] ?? fallbackList[0] ?? svc.defaultGroupId,
      groups: groups.length > 0 ? groups : fallbackList,
    });
  });

  // Graph snapshot for interactive visualization canvas
  api.get('/graph', async (c) => {
    const svc = requireService(c);
    if (!svc) {
      return c.json({
        group_ids: [getDefaultGroupId(c.get('resolvedEnv').env)],
        counts: {
          entities: 0,
          edges: 0,
          episodes: 0,
          communities: 0,
          sagas: 0,
          invalidated_edges: 0,
        },
        nodes: [],
        edges: [],
        episodes: [],
        communities: [],
        community_edges: [],
        sagas: [],
      });
    }
    const rawGroup = c.req.query('group_id');
    const limitParam = Number.parseInt(c.req.query('limit') ?? '200', 10);
    const limit = Number.isFinite(limitParam) ? Math.min(Math.max(limitParam, 1), 1000) : 200;
    const requestedGroups = rawGroup && rawGroup !== '__all__' ? [rawGroup] : null;
    const scoped = resolveApiReadGroups(c, requestedGroups);
    if ('response' in scoped) return scoped.response;
    const snapshot = await svc.driver.getGraphSnapshot(scoped.groups, limit);
    return c.json(formatGraphSnapshotPayload(snapshot));
  });

  // Full hybrid search playground across all 16 recipes
  api.post('/search', async (c) => {
    const svc = requireService(c);
    if (!svc) return dbNotConfiguredResponse(c);
    const body = SearchBodySchema.parse(await c.req.json());
    const auth = c.get('auth');
    const explicit =
      body.group_ids === '__all__' ? null : coerceGroupIds(body.group_ids);
    const scoped = resolveApiReadGroups(c, explicit);
    if ('response' in scoped) return scoped.response;
    const groupIds =
      scoped.groups ??
      (body.group_ids === '__all__'
        ? await svc.driver.listGroupIds()
        : auth?.allowedGroups
          ? [...auth.allowedGroups]
          : [svc.defaultGroupId]);

    const searchFilter: SearchFilters = buildFactSearchFilters({
      edge_types: body.edge_types ?? null,
      valid_at_after: body.valid_at_after ?? null,
      valid_at_before: body.valid_at_before ?? null,
      invalid_at_after: body.invalid_at_after ?? null,
      invalid_at_before: body.invalid_at_before ?? null,
    });
    if (body.node_labels && body.node_labels.length > 0) {
      validateNodeLabels(body.node_labels);
      searchFilter.node_labels = body.node_labels;
    }

    let effectiveCenterNodeUuid: string | null = body.center_node_uuid ?? null;
    if (effectiveCenterNodeUuid && auth?.allowedGroups && auth.allowedGroups.length > 0) {
      const centerNode = await svc.driver.getEntityNodeByUuid(effectiveCenterNodeUuid);
      if (!centerNode || !isGroupAllowed(centerNode.group_id, auth)) {
        // Treat foreign-group UUID identically to a non-existent UUID to prevent existence side channels
        effectiveCenterNodeUuid = null;
      }
    }

    const recipeKey =
      body.recipe in SEARCH_RECIPES
        ? (body.recipe as keyof typeof SEARCH_RECIPES)
        : 'COMBINED_HYBRID_SEARCH_RRF';
    const config = cloneRecipe(recipeKey, body.limit);

    const results = await svc.engine.search_({
      query: body.query,
      config,
      groupIds,
      centerNodeUuid: effectiveCenterNodeUuid,
      searchFilter,
    });

    return c.json({
      query: body.query,
      recipe: recipeKey,
      group_ids: groupIds,
      nodes: results.nodes.map((n, i) => ({
        ...toNodeResult(n),
        score: results.node_reranker_scores[i] ?? null,
      })),
      facts: results.edges.map((e, i) => ({
        ...formatFactResult(e),
        score: results.edge_reranker_scores[i] ?? null,
      })),
      episodes: results.episodes.map((ep, i) => ({
        ...formatEpisodeResult(ep),
        score: results.episode_reranker_scores[i] ?? null,
      })),
      communities: results.communities.map((comm, i) => ({
        uuid: comm.uuid,
        name: comm.name,
        group_id: comm.group_id,
        summary: comm.summary,
        score: results.community_reranker_scores[i] ?? null,
      })),
    });
  });

  // Ingest episode (queued via DO + Workflow by default, or sync when requested)
  api.post('/episodes', async (c) => {
    const svc = requireService(c);
    if (!svc) return dbNotConfiguredResponse(c);
    const body = IngestEpisodeBodySchema.parse(await c.req.json());
    const refTime = parseIsoTimestamp(body.reference_time) ?? new Date();
    const groupId = body.group_id?.trim() || svc.defaultGroupId;
    const forbidden = ensureGroupAccess(c, groupId);
    if (forbidden) return forbidden;

    if (body.sync) {
      try {
        const res = await svc.engine.addEpisode({
          name: body.name,
          episode_body: body.episode_body,
          source: body.source as EpisodeType,
          source_description: body.source_description,
          reference_time: refTime,
          group_id: groupId,
          uuid: body.uuid ?? null,
          excluded_entity_types: body.excluded_entity_types ?? null,
          custom_extraction_instructions: body.custom_extraction_instructions ?? null,
          previous_episode_uuids: body.previous_episode_uuids ?? null,
          update_communities: body.update_communities,
          strict_edge_types: body.strict_edge_types,
          saga: body.saga ?? null,
          saga_previous_episode_uuid: body.saga_previous_episode_uuid ?? null,
        });
        return c.json({
          mode: 'sync',
          message: `Episode '${body.name}' ingested synchronously into group '${groupId}'`,
          episode: formatEpisodeResult(res.episode),
          nodes: res.nodes.map(toNodeResult),
          edges: res.edges.map(toEdgeResult),
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes('already belongs to another group')) {
          return c.json({ error: redactErrorSecrets(msg), code: 'CROSS_GROUP_UUID_CONFLICT' }, 409);
        }
        throw err;
      }
    }

    let queued;
    try {
      queued = await svc.enqueueEpisodeJob({
        groupId,
        name: body.name,
        content: body.episode_body,
        source: body.source,
        sourceDescription: body.source_description,
        uuid: body.uuid ?? null,
        referenceTime: refTime.toISOString(),
        excludedEntityTypes: body.excluded_entity_types ?? null,
        customExtractionInstructions: body.custom_extraction_instructions ?? null,
        previousEpisodeUuids: body.previous_episode_uuids ?? null,
        updateCommunities: body.update_communities,
        strictEdgeTypes: body.strict_edge_types,
        saga: body.saga ?? null,
        sagaPreviousEpisodeUuid: body.saga_previous_episode_uuid ?? null,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('already belongs to another group')) {
        return c.json({ error: redactErrorSecrets(msg), code: 'CROSS_GROUP_UUID_CONFLICT' }, 409);
      }
      throw err;
    }

    return c.json(
      {
        mode: queued.mode,
        job_id: queued.jobId,
        workflow_instance_id: queued.workflowInstanceId,
        message: `Episode '${body.name}' queued for processing in group '${groupId}'`,
      },
      202,
    );
  });

  // Delete episode (cascade cleanup)
  api.delete('/episodes/:uuid', async (c) => {
    const svc = requireService(c);
    if (!svc) return dbNotConfiguredResponse(c);
    const uuid = c.req.param('uuid');
    const groupId = c.req.query('group_id') ?? null;
    if (groupId) {
      const forbidden = ensureGroupAccess(c, groupId);
      if (forbidden) return forbidden;
    }
    const auth = c.get('auth');
    if (auth?.allowedGroups && auth.allowedGroups.length > 0) {
      const existing = await svc.driver.getEpisodicNodeByUuid(uuid, groupId);
      if (!existing || !isGroupAllowed(existing.group_id, auth)) {
        return c.json({ error: `Episode '${uuid}' not found` }, 404);
      }
    }
    await svc.engine.removeEpisode(uuid, groupId);
    return c.json({ message: `Episode ${uuid} deleted with cascade cleanup` });
  });

  // Episode provenance
  api.get('/episodes/:uuid/entities', async (c) => {
    const svc = requireService(c);
    if (!svc) return dbNotConfiguredResponse(c);
    const uuid = c.req.param('uuid');
    const groupId = c.req.query('group_id') ?? null;
    if (groupId) {
      const forbidden = ensureGroupAccess(c, groupId);
      if (forbidden) return forbidden;
    }
    const auth = c.get('auth');
    if (auth?.allowedGroups && auth.allowedGroups.length > 0) {
      const existing = await svc.driver.getEpisodicNodeByUuid(uuid, groupId);
      if (!existing || !isGroupAllowed(existing.group_id, auth)) {
        return c.json({ error: `Episode '${uuid}' not found` }, 404);
      }
    }
    const res = await svc.engine.getNodesAndEdgesByEpisode([uuid], groupId);
    return c.json({
      nodes: res.nodes.map(toNodeResult),
      edges: res.edges.map(toEdgeResult),
    });
  });

  // Direct triplet insertion
  api.post('/triplets', async (c) => {
    const svc = requireService(c);
    if (!svc) return dbNotConfiguredResponse(c);
    const body = AddTripletBodySchema.parse(await c.req.json());
    const groupId = body.group_id?.trim() || svc.defaultGroupId;
    const forbidden = ensureGroupAccess(c, groupId);
    if (forbidden) return forbidden;
    const now = new Date();
    const validAt = parseIsoTimestamp(body.valid_at) ?? now;
    const invalidAt = parseIsoTimestamp(body.invalid_at);

    if (body.source_labels) validateNodeLabels(body.source_labels);
    if (body.target_labels) validateNodeLabels(body.target_labels);

    const sourceNode: EntityNode = {
      uuid: body.source_node_uuid || crypto.randomUUID(),
      name: body.source_node_name,
      group_id: groupId,
      labels: Array.from(new Set(['Entity', ...(body.source_labels ?? [])])),
      summary: '',
      attributes: {},
      name_embedding: null,
      created_at: now,
    };
    const targetNode: EntityNode = {
      uuid: body.target_node_uuid || crypto.randomUUID(),
      name: body.target_node_name,
      group_id: groupId,
      labels: Array.from(new Set(['Entity', ...(body.target_labels ?? [])])),
      summary: '',
      attributes: {},
      name_embedding: null,
      created_at: now,
    };
    const edge: EntityEdge = {
      uuid: crypto.randomUUID(),
      group_id: groupId,
      source_node_uuid: sourceNode.uuid,
      target_node_uuid: targetNode.uuid,
      name: body.edge_name,
      fact: body.fact,
      fact_embedding: null,
      episodes: [],
      attributes: {},
      created_at: now,
      valid_at: validAt,
      invalid_at: invalidAt,
      expired_at: null,
      reference_time: now,
    };

    const result = await svc.engine.addTriplet({ sourceNode, edge, targetNode });
    return c.json({
      message: `Triplet '${body.source_node_name} -[${body.edge_name}]-> ${body.target_node_name}' added`,
      nodes: result.nodes.map(toNodeResult),
      edges: result.edges.map(toEdgeResult),
    });
  });

  // Delete single fact edge
  api.delete('/edges/:uuid', async (c) => {
    const svc = requireService(c);
    if (!svc) return dbNotConfiguredResponse(c);
    const uuid = c.req.param('uuid');
    const groupId = c.req.query('group_id') ?? null;
    if (groupId) {
      const forbidden = ensureGroupAccess(c, groupId);
      if (forbidden) return forbidden;
    }
    const auth = c.get('auth');
    const existing = await svc.driver.getEntityEdgeByUuid(uuid, groupId);
    if (!existing || !isGroupAllowed(existing.group_id, auth)) {
      return c.json({ error: `Edge '${uuid}' not found` }, 404);
    }
    await svc.driver.deleteEntityEdge(uuid);
    return c.json({ message: `Entity edge ${uuid} deleted` });
  });

  // Update entity node metadata (name / summary / labels / attributes + auto re-embed on name change)
  api.put('/nodes/:uuid', async (c) => {
    const svc = requireService(c);
    if (!svc) return dbNotConfiguredResponse(c);
    const uuid = c.req.param('uuid');
    const body = z
      .object({
        name: z.string().min(1).max(191).optional(),
        summary: z.string().optional(),
        labels: z.array(z.string().min(1).max(64)).optional(),
        attributes: z.record(z.unknown()).optional(),
      })
      .parse(await c.req.json());

    const auth = c.get('auth');
    const existing = await svc.driver.getEntityNodeByUuid(uuid);
    if (!existing || !isGroupAllowed(existing.group_id, auth)) {
      return c.json({ error: `Entity node '${uuid}' not found` }, 404);
    }

    if (body.labels) validateNodeLabels(body.labels);
    let nameEmbedding: number[] | null | undefined = undefined;
    if (body.name !== undefined && body.name.trim() !== existing.name) {
      nameEmbedding = svc.engine.embedder
        ? await svc.engine.embedder.create(body.name.trim()).catch(() => null)
        : null;
    }

    const updated = await svc.driver.updateEntityNode(uuid, {
      ...(body.name !== undefined ? { name: body.name } : {}),
      ...(body.summary !== undefined ? { summary: body.summary } : {}),
      ...(body.labels !== undefined ? { labels: body.labels } : {}),
      ...(body.attributes !== undefined ? { attributes: body.attributes } : {}),
      ...(nameEmbedding !== undefined ? { name_embedding: nameEmbedding } : {}),
    });
    if (!updated) {
      return c.json({ error: `Entity node '${uuid}' not found` }, 404);
    }
    return c.json({
      message: `实体节点「${updated.name}」已更新`,
      node: toNodeResult(updated),
    });
  });

  // Merge duplicate entity node (source_uuid -> target_uuid within same group_id)
  api.post('/nodes/merge', async (c) => {
    const destructiveDenied = requireNonDestructive(c);
    if (destructiveDenied) return destructiveDenied;
    const svc = requireService(c);
    if (!svc) return dbNotConfiguredResponse(c);
    const body = z
      .object({
        source_uuid: z.string().min(1).max(64),
        target_uuid: z.string().min(1).max(64),
        group_id: z.string().max(128).optional(),
        merge_summary: z.boolean().optional().default(true),
      })
      .parse(await c.req.json());

    const auth = c.get('auth');
    const [source, target] = await Promise.all([
      svc.driver.getEntityNodeByUuid(body.source_uuid),
      svc.driver.getEntityNodeByUuid(body.target_uuid),
    ]);
    if (!source || !isGroupAllowed(source.group_id, auth)) {
      return c.json({ error: `源节点 '${body.source_uuid}' 不存在` }, 404);
    }
    if (!target || !isGroupAllowed(target.group_id, auth)) {
      return c.json({ error: `目标节点 '${body.target_uuid}' 不存在` }, 404);
    }
    if (source.group_id !== target.group_id) {
      return c.json(
        { error: `禁止跨分区合并节点（${source.group_id} vs ${target.group_id}）` },
        400,
      );
    }

    try {
      const result = await svc.driver.mergeEntityNodes(body.source_uuid, body.target_uuid, {
        groupId: body.group_id ?? null,
        mergeSummary: body.merge_summary,
      });
      const updatedTarget = await svc.driver.getEntityNodeByUuid(body.target_uuid);
      return c.json({
        message: `已将「${source.name}」合并至「${target.name}」（迁移 ${result.moved_edges} 条边，去重 ${result.deduplicated_edges} 条，移除 ${result.dropped_self_loops} 条自环）`,
        result,
        target_node: updatedTarget ? toNodeResult(updatedTarget) : null,
      });
    } catch (err) {
      return c.json(
        { error: redactErrorSecrets(err instanceof Error ? err.message : String(err)) },
        400,
      );
    }
  });

  // Delete single entity node (cascade edge/episodic link cleanup)
  api.delete('/nodes/:uuid', async (c) => {
    const svc = requireService(c);
    if (!svc) return dbNotConfiguredResponse(c);
    const uuid = c.req.param('uuid');
    const groupId = c.req.query('group_id') ?? null;
    if (groupId) {
      const forbidden = ensureGroupAccess(c, groupId);
      if (forbidden) return forbidden;
    }
    const auth = c.get('auth');
    const existing = await svc.driver.getEntityNodeByUuid(uuid);
    if (!existing || (groupId && existing.group_id !== groupId) || !isGroupAllowed(existing.group_id, auth)) {
      return c.json({ error: `Entity node '${uuid}' not found` }, 404);
    }
    await svc.driver.deleteEntityNodesByUuids([uuid]);
    return c.json({ message: `Entity node '${existing.name}' (${uuid}) deleted`, uuid });
  });

  // Batch re-index missing or dimension-mismatched embeddings after model switches
  api.post('/vectors/reindex', async (c) => {
    const svc = requireService(c);
    if (!svc) return dbNotConfiguredResponse(c);
    if (!svc.engine.embedder) {
      return c.json({ error: '当前未配置有效的 Embedding 模型，无法重建向量索引' }, 400);
    }

    const body = z
      .object({
        group_ids: z.union([z.string(), z.array(z.string())]).optional(),
        batch_size: z.coerce.number().int().min(1).max(100).optional().default(25),
      })
      .parse(await c.req.json().catch(() => ({})));

    const requestedGroups = coerceGroupIds(body.group_ids);
    const scoped = resolveApiReadGroups(c, requestedGroups);
    if ('response' in scoped) return scoped.response;
    const groupIds = scoped.groups;
    const resolved = c.get('resolvedEnv');
    const configuredDim = Number.parseInt(resolved.env.EMBEDDING_DIM ?? '1536', 10) || 1536;
    // Probe live embedder dimension first so switching models triggers reindex even if EMBEDDING_DIM wasn't updated
    const probeVec = await svc.engine.embedder.create('graphiti vector dimension probe');
    const expectedDim = probeVec.length > 0 ? probeVec.length : configuredDim;
    const scan = await svc.driver.scanVectorsNeedingRefresh(expectedDim, groupIds, body.batch_size);

    if (scan.candidates.length === 0) {
      return c.json({
        expected_dim: expectedDim,
        updated_count: 0,
        remaining_missing: scan.missing_count,
        remaining_mismatched: scan.mismatched_count,
        message: '所有记录的向量维度均已一致，无需重建',
      });
    }

    const texts = scan.candidates.map((item) => item.text);
    const vectors = await svc.engine.embedder.createBatch(texts);

    let updatedCount = 0;
    let actualDim = expectedDim;
    for (let i = 0; i < scan.candidates.length; i++) {
      const candidate = scan.candidates[i];
      const vec = vectors[i];
      if (!candidate || !vec || vec.length === 0) continue;
      actualDim = vec.length;
      await svc.driver.updateTargetEmbedding(candidate.kind, candidate.uuid, vec);
      updatedCount++;
    }

    const after = await svc.driver.scanVectorsNeedingRefresh(actualDim, groupIds, 0);
    return c.json({
      expected_dim: actualDim,
      updated_count: updatedCount,
      remaining_missing: after.missing_count,
      remaining_mismatched: after.mismatched_count,
      message: `已重建 ${updatedCount} 条向量索引（目标维度 ${actualDim}，剩余缺失 ${after.missing_count} / 维度不一致 ${after.mismatched_count}）`,
    });
  });

  // Build communities (sync or via CommunityBuildWorkflow)
  api.post('/communities/build', async (c) => {
    const svc = requireService(c);
    if (!svc) return dbNotConfiguredResponse(c);
    const body = z
      .object({
        group_ids: z.union([z.string(), z.array(z.string())]).optional(),
        async: z.boolean().optional(),
      })
      .parse(await c.req.json().catch(() => ({})));
    const requested = coerceGroupIds(body.group_ids);
    const scoped = resolveApiReadGroups(c, requested);
    if ('response' in scoped) return scoped.response;
    const groupIds = scoped.groups ?? [svc.defaultGroupId];

    if (body.async && svc.env.COMMUNITY_WORKFLOW) {
      const jobId = crypto.randomUUID();
      await svc.driver.createIngestionJob({
        job_id: jobId,
        group_id: groupIds[0] ?? svc.defaultGroupId,
        job_type: 'communities',
        status: 'queued',
        workflow_instance_id: null,
        payload: { group_ids: groupIds },
        result: null,
        error_message: null,
        created_at: new Date(),
        started_at: null,
        completed_at: null,
      });
      try {
        const inst = await svc.env.COMMUNITY_WORKFLOW.create({
          id: jobId,
          params: { jobId, groupIds },
        });
        await svc.driver.updateIngestionJob(jobId, {
          status: 'queued',
          workflow_instance_id: inst.id,
        });
        return c.json(
          {
            mode: 'workflow',
            job_id: jobId,
            workflow_instance_id: inst.id,
            message: `Community build queued for groups: ${groupIds.join(', ')}`,
          },
          202,
        );
      } catch (dispatchErr) {
        await svc.driver.updateIngestionJob(jobId, {
          status: 'failed',
          error_message: redactErrorSecrets(
            dispatchErr instanceof Error ? dispatchErr.message : String(dispatchErr),
          ),
          completed_at: new Date(),
        });
        throw dispatchErr;
      }
    }

    const res = await svc.engine.buildCommunities(groupIds);
    return c.json({
      message: `Built ${res.communities.length} communities`,
      community_count: res.communities.length,
      edge_count: res.communityEdges.length,
      communities: res.communities.map((comm) => ({
        uuid: comm.uuid,
        name: comm.name,
        group_id: comm.group_id,
        summary: comm.summary,
      })),
    });
  });

  // Summarize saga by name
  api.post('/sagas/summarize', async (c) => {
    const svc = requireService(c);
    if (!svc) return dbNotConfiguredResponse(c);
    const body = z
      .object({ saga_name: z.string().min(1), group_id: z.string().optional() })
      .parse(await c.req.json());
    const groupId = body.group_id?.trim() || svc.defaultGroupId;
    const forbidden = ensureGroupAccess(c, groupId);
    if (forbidden) return forbidden;
    const sagas = await svc.driver.getSagasByGroupIds([groupId]);
    const match = sagas.find((s) => s.name === body.saga_name);
    if (!match) {
      return c.json({ error: `No saga named '${body.saga_name}' found in group '${groupId}'` }, 404);
    }
    const updated = await svc.engine.summarizeSaga(match.uuid, groupId);
    return c.json({
      message: `Saga '${updated.name}' summarized successfully`,
      uuid: updated.uuid,
      name: updated.name,
      summary: updated.summary,
    });
  });

  // Ingestion jobs & DO queue inspection
  api.get('/jobs', async (c) => {
    const svc = requireService(c);
    if (!svc) {
      return c.json({ jobs: [], do_queue_state: null });
    }
    const groupId = c.req.query('group_id') ?? null;
    if (groupId) {
      const forbidden = ensureGroupAccess(c, groupId);
      if (forbidden) return forbidden;
    }
    const auth = c.get('auth');
    const limit = Math.min(Number.parseInt(c.req.query('limit') ?? '50', 10) || 50, 200);
    const jobs = await svc.driver.listIngestionJobs(groupId, limit, auth?.allowedGroups ?? null);

    let doQueueState: unknown = null;
    if (groupId && svc.env.GROUP_QUEUE_DO) {
      try {
        const stub = svc.env.GROUP_QUEUE_DO.get(svc.env.GROUP_QUEUE_DO.idFromName(groupId));
        const res = await stub.fetch('https://group-queue.internal/state');
        if (res.ok) doQueueState = await res.json();
      } catch {
        doQueueState = null;
      }
    }

    return c.json({
      jobs: jobs.map((j) => {
        const rawPayload = j.payload ?? {};
        const rawContent = typeof rawPayload.content === 'string' ? rawPayload.content : '';
        const { content: _omitContent, ...restPayload } = rawPayload;
        const preview =
          typeof rawPayload.content_preview === 'string'
            ? rawPayload.content_preview
            : rawContent.slice(0, 200);
        return {
          ...j,
          can_retry: j.job_type === 'episode' && rawContent.trim().length > 0,
          payload: {
            ...restPayload,
            ...(preview ? { content_preview: preview } : {}),
          },
          error_message: j.error_message ? redactErrorSecrets(j.error_message) : null,
          created_at: j.created_at.toISOString(),
          started_at: j.started_at?.toISOString() ?? null,
          completed_at: j.completed_at?.toISOString() ?? null,
        };
      }),
      do_queue_state: doQueueState,
    });
  });

  // Retry a failed (or non-running) ingestion job using its persisted replay payload
  const ReplayJobPayloadSchema = z.object({
    name: z.string().optional(),
    content: z.string().max(262144).optional(),
    source: z.enum(['text', 'json', 'message', 'fact_triple']).optional(),
    source_description: z.string().optional(),
    uuid: z.string().nullable().optional(),
    reference_time: z.string().optional(),
    excluded_entity_types: z.array(z.string()).nullable().optional(),
    custom_extraction_instructions: z.string().nullable().optional(),
    previous_episode_uuids: z.array(z.string()).nullable().optional(),
    update_communities: z.boolean().optional(),
    strict_edge_types: z.boolean().optional(),
    saga: z.string().nullable().optional(),
    saga_previous_episode_uuid: z.string().nullable().optional(),
  });

  api.post('/jobs/:jobId/retry', async (c) => {
    const svc = requireService(c);
    if (!svc) return dbNotConfiguredResponse(c);
    const auth = c.get('auth');
    const jobId = c.req.param('jobId');
    const job = await svc.driver.getIngestionJob(jobId);
    if (!job || !isGroupAllowed(job.group_id, auth)) {
      return c.json({ error: `任务 '${jobId}' 不存在` }, 404);
    }
    if (job.status === 'running' || job.status === 'queued') {
      return c.json({ error: `任务 '${jobId}' 当前处于 ${job.status} 状态，无需重复入队` }, 409);
    }
    if (job.job_type !== 'episode') {
      return c.json({ error: `暂仅支持重试剧集入库任务（当前类型：${job.job_type}）` }, 400);
    }

    const parsedPayload = ReplayJobPayloadSchema.safeParse(job.payload ?? {});
    const p = parsedPayload.success ? parsedPayload.data : {};
    const content = typeof p.content === 'string' ? p.content : '';
    if (!content.trim()) {
      return c.json(
        {
          error:
            '该历史任务创建于旧版本，未持久化原始剧集正文（payload.content），请在「录入」页重新提交内容。',
        },
        400,
      );
    }

    const name = p.name?.trim() ? p.name.trim().slice(0, 191) : `Retry ${jobId.slice(0, 8)}`;
    const source: EpisodeType = p.source ?? 'text';
    const referenceTime =
      p.reference_time?.trim() ? p.reference_time : new Date().toISOString();

    const queued = await svc.enqueueEpisodeJob({
      groupId: job.group_id,
      name,
      content,
      source,
      sourceDescription: p.source_description ?? '',
      uuid: p.uuid ?? null,
      referenceTime,
      excludedEntityTypes: p.excluded_entity_types ?? null,
      customExtractionInstructions: p.custom_extraction_instructions ?? null,
      previousEpisodeUuids: p.previous_episode_uuids ?? null,
      updateCommunities: Boolean(p.update_communities),
      strictEdgeTypes: Boolean(p.strict_edge_types),
      saga: p.saga ?? null,
      sagaPreviousEpisodeUuid: p.saga_previous_episode_uuid ?? null,
    });

    return c.json(
      {
        mode: queued.mode,
        job_id: queued.jobId,
        retried_from_job_id: jobId,
        workflow_instance_id: queued.workflowInstanceId,
        message: `任务「${name}」已重新入队（新任务 ${queued.jobId.slice(0, 8)}）`,
      },
      202,
    );
  });

  // Emergency DO queue unlock & stuck-job cleanup per group_id
  api.post('/jobs/reset', async (c) => {
    const adminDenied = requireAdmin(c);
    if (adminDenied) return adminDenied;
    const destructiveDenied = requireNonDestructive(c);
    if (destructiveDenied) return destructiveDenied;
    const svc = requireService(c);
    if (!svc) return dbNotConfiguredResponse(c);
    const body = z
      .object({ group_id: z.string().min(1).max(128).optional() })
      .parse(await c.req.json().catch(() => ({})));
    const groupId = body.group_id?.trim() || svc.defaultGroupId;
    const forbidden = ensureGroupAccess(c, groupId);
    if (forbidden) return forbidden;

    let clearedState: unknown = null;
    if (svc.env.GROUP_QUEUE_DO) {
      const stub = svc.env.GROUP_QUEUE_DO.get(svc.env.GROUP_QUEUE_DO.idFromName(groupId));
      const res = await stub.fetch('https://group-queue.internal/reset', { method: 'POST' });
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        return c.json(
          { error: `Durable Object 队列重置失败 (${res.status}): ${redactErrorSecrets(text)}` },
          502,
        );
      }
      clearedState = await res.json();
    }

    const recent = await svc.driver.listIngestionJobs(groupId, 500);
    let abortedCount = 0;
    const now = new Date();
    for (const job of recent) {
      if (job.status === 'queued' || job.status === 'running') {
        await svc.driver.updateIngestionJob(job.job_id, {
          status: 'failed',
          error_message: 'Reset manually by administrator',
          completed_at: now,
        });
        abortedCount++;
      }
    }

    return c.json({
      ok: true,
      group_id: groupId,
      aborted_jobs: abortedCount,
      cleared_do_queue: clearedState,
      message: `已重置分区 '${groupId}' 的队列锁，并终止 ${abortedCount} 个滞留任务`,
    });
  });

  // Custom Ontology CRUD per group_id
  api.get('/ontology/:groupId', async (c) => {
    const svc = requireService(c);
    const groupId = c.req.param('groupId');
    const forbidden = ensureGroupAccess(c, groupId);
    if (forbidden) return forbidden;
    if (!svc) {
      return c.json({
        group_id: groupId,
        entity_types: [],
        edge_types: [],
        edge_type_map: [],
      });
    }
    const cfg = await svc.driver.getOntologyConfig(groupId);
    return c.json(
      cfg ?? {
        group_id: groupId,
        entity_types: [],
        edge_types: [],
        edge_type_map: [],
      },
    );
  });

  api.put('/ontology/:groupId', async (c) => {
    const svc = requireService(c);
    if (!svc) return dbNotConfiguredResponse(c);
    const groupId = c.req.param('groupId');
    const forbidden = ensureGroupAccess(c, groupId);
    if (forbidden) return forbidden;
    const parsed = OntologyConfigSchema.parse(await c.req.json());
    const config: OntologyConfig = {
      group_id: groupId,
      entity_types: parsed.entity_types,
      edge_types: parsed.edge_types,
      edge_type_map: parsed.edge_type_map,
      updated_at: new Date(),
    };
    await svc.driver.saveOntologyConfig(config);
    return c.json({ message: `Saved ontology for group '${groupId}'`, config });
  });

  // Clear group graph data (requires explicit group_ids confirmation)
  api.post('/graph/clear', async (c) => {
    const destructiveDenied = requireNonDestructive(c);
    if (destructiveDenied) return destructiveDenied;
    const svc = requireService(c);
    if (!svc) return dbNotConfiguredResponse(c);
    const body = z
      .object({
        group_ids: z.union([z.string(), z.array(z.string())]),
      })
      .parse(await c.req.json());
    const groups = coerceGroupIds(body.group_ids);
    if (!groups || groups.length === 0) {
      return c.json({ error: 'At least one group_id must be specified' }, 400);
    }
    const scoped = resolveApiReadGroups(c, groups);
    if ('response' in scoped) return scoped.response;
    await svc.driver.clearData(groups);
    return c.json({ message: `Graph cleared for groups: ${groups.join(', ')}` });
  });

  // ---------------------------------------------------------------------------
  // Hermes-style Learning Loop REST API (Skills, User Profiles, Session Digests)
  // ---------------------------------------------------------------------------

  const SkillUpsertBodySchema = z.object({
    group_id: z.string().max(128).optional(),
    slug: z.string().min(1).max(128),
    name: z.string().min(1).max(191),
    description: z.string().min(1),
    content: z.string().min(1),
    triggers: z.array(z.string()).optional().default([]),
    tags: z.array(z.string()).optional().default([]),
    changelog: z.string().optional(),
    status: z.enum(['active', 'deprecated']).optional().default('active'),
  });

  const ProfileTraitBodySchema = z.object({
    group_id: z.string().max(128).optional().default(GLOBAL_LEARNING_GROUP),
    category: z.enum(['preference', 'constraint', 'environment', 'workflow', 'persona', 'fact']),
    trait_key: z.string().min(1).max(128),
    trait_value: z.string().min(1),
    confidence: z.coerce.number().int().min(1).max(100).optional().default(85),
    source_note: z.string().max(191).optional().default(''),
  });

  const SessionDigestBodySchema = z.object({
    group_id: z.string().max(128).optional(),
    session_id: z.string().max(128).optional(),
    title: z.string().min(1).max(191),
    summary: z.string().min(1),
    transcript_excerpt: z.string().optional().default(''),
    key_decisions: z.array(z.string()).optional().default([]),
    skills_used: z.array(z.string()).optional().default([]),
  });

  const PitfallBodySchema = z.object({
    group_id: z.string().max(128).optional(),
    slug: z.string().min(1).max(128),
    title: z.string().min(1).max(191),
    severity: z.enum(['critical', 'high', 'medium']).optional().default('high'),
    symptom: z.string().min(1),
    root_cause: z.string().min(1),
    anti_pattern: z.string().min(1),
    correct_pattern: z.string().min(1),
    verify_command: z.string().max(191).optional().default(''),
    tags: z.array(z.string()).optional().default([]),
    status: z.enum(['active', 'resolved']).optional().default('active'),
  });

  const BlueprintBodySchema = z.object({
    group_id: z.string().max(128).optional(),
    slug: z.string().min(1).max(128),
    title: z.string().min(1).max(191),
    context: z.string().min(1),
    options_considered: z.string().optional().default(''),
    decision: z.string().min(1),
    guardrails: z.string().optional().default(''),
    tags: z.array(z.string()).optional().default([]),
    status: z.enum(['active', 'superseded', 'draft']).optional().default('active'),
    superseded_by: z.string().max(128).optional().default(''),
  });

  api.get('/learning/overview', async (c) => {
    const svc = requireService(c);
    const rawGroup = c.req.query('group_id');
    const includeGlobal = c.req.query('include_global') !== 'false';
    const skillsLimitParam = Number.parseInt(c.req.query('skills_limit') ?? '200', 10);
    const skillsLimit = Number.isFinite(skillsLimitParam)
      ? Math.min(Math.max(skillsLimitParam, 1), 500)
      : 200;
    const skillsOffsetParam = Number.parseInt(c.req.query('skills_offset') ?? '0', 10);
    const skillsOffset = Number.isFinite(skillsOffsetParam) ? Math.max(0, skillsOffsetParam) : 0;

    if (!svc) {
      return c.json({
        group_ids: [GLOBAL_LEARNING_GROUP],
        stats: {
          total_skills: 0,
          active_skills: 0,
          profile_traits: 0,
          session_digests: 0,
          active_pitfalls: 0,
          critical_pitfalls: 0,
          active_blueprints: 0,
          skills_needing_attention: [],
        },
        skills_total: 0,
        skills: [],
        profile: [],
        sessions: [],
        pitfalls: [],
        blueprints: [],
      });
    }
    const auth = c.get('auth');
    let scopeGroups: string[] | null = null;
    if (auth?.allowedGroups && auth.allowedGroups.length > 0) {
      if (rawGroup && rawGroup !== '__all__') {
        const forbidden = ensureGroupAccess(c, rawGroup);
        if (forbidden) return forbidden;
        const base = [rawGroup];
        if (includeGlobal && isGroupAllowed(GLOBAL_LEARNING_GROUP, auth) && !base.includes(GLOBAL_LEARNING_GROUP)) {
          base.push(GLOBAL_LEARNING_GROUP);
        }
        scopeGroups = base;
      } else {
        scopeGroups = [...auth.allowedGroups];
      }
    } else {
      const explicitGroups = rawGroup && rawGroup !== '__all__' ? [rawGroup] : null;
      scopeGroups =
        rawGroup === '__all__'
          ? null
          : resolveLearningGroupIds(explicitGroups, svc.defaultGroupId, includeGlobal);
    }

    const includeHistory = c.req.query('include_history') !== 'false';
    const [stats, skills, profile, sessions, pitfalls, blueprints] = await Promise.all([
      svc.driver.getLearningStats(scopeGroups),
      svc.driver.listSkills(scopeGroups, 'all', skillsLimit, skillsOffset, includeHistory),
      svc.driver.listUserProfileTraits(scopeGroups, null),
      svc.driver.listSessionDigests(scopeGroups, 40),
      svc.driver.listPitfalls(scopeGroups, 'all', 100),
      svc.driver.listDesignBlueprints(scopeGroups, 'all', 100),
    ]);
    return c.json({
      group_ids: scopeGroups ?? ['__all__'],
      stats,
      skills_total: stats.total_skills,
      skills: skills.map((s) => formatSkillResult(s, { includeContent: true, includeHistory })),
      profile: profile.map(formatProfileTraitResult),
      sessions: sessions.map((s) => formatSessionDigestResult(s)),
      pitfalls: pitfalls.map((p) => formatPitfallResult(p)),
      blueprints: blueprints.map((b) => formatBlueprintResult(b)),
    });
  });

  api.get('/learning/skills/:uuid', async (c) => {
    const svc = requireService(c);
    if (!svc) return dbNotConfiguredResponse(c);
    const auth = c.get('auth');
    const uuid = c.req.param('uuid');
    const skill = await svc.driver.getSkillBySlugOrUuid(uuid, auth?.allowedGroups ?? null);
    if (!skill || !isGroupAllowed(skill.group_id, auth)) {
      return c.json({ error: `Skill '${uuid}' not found` }, 404);
    }
    return c.json({
      skill: formatSkillResult(skill, { includeContent: true, includeHistory: true }),
    });
  });

  api.post('/learning/skills', async (c) => {
    const svc = requireService(c);
    if (!svc) return dbNotConfiguredResponse(c);
    const body = SkillUpsertBodySchema.parse(await c.req.json());
    const groupId = body.group_id?.trim() || svc.defaultGroupId || GLOBAL_LEARNING_GROUP;
    const forbidden = ensureGroupAccess(c, groupId);
    if (forbidden) return forbidden;
    let embedding: number[] | null | undefined = undefined;
    if (svc.engine.embedder) {
      const doc = buildSkillSearchDocument({
        slug: body.slug,
        name: body.name,
        description: body.description,
        triggers: body.triggers,
        tags: body.tags,
        content: body.content,
      });
      embedding = await svc.engine.embedder.create(doc).catch(() => null);
    }
    const { skill, created } = await svc.driver.upsertSkill({
      ...body,
      group_id: groupId,
      embedding,
    });
    return c.json({
      created,
      message: created
        ? `技能「${skill.name}」已创建（v${skill.version}）`
        : `技能「${skill.name}」已迭代升级至 v${skill.version}`,
      skill: formatSkillResult(skill, { includeContent: true, includeHistory: true }),
    });
  });

  // Non-destructive rollback: publishes v(N+1) from a historical snapshot in `history`
  api.post('/learning/skills/:uuid/rollback', async (c) => {
    const svc = requireService(c);
    if (!svc) return dbNotConfiguredResponse(c);
    const uuid = c.req.param('uuid');
    const body = z
      .object({
        target_version: z.coerce.number().int().min(1),
        changelog: z.string().max(191).optional(),
      })
      .parse(await c.req.json());

    const auth = c.get('auth');
    const existing = await svc.driver.getSkillBySlugOrUuid(uuid, auth?.allowedGroups ?? null);
    if (!existing || !isGroupAllowed(existing.group_id, auth)) {
      return c.json({ error: `Skill '${uuid}' not found` }, 404);
    }

    const snapshot = existing.history.find((h) => h.version === body.target_version);
    if (!snapshot) {
      return c.json(
        { error: `历史快照中未找到版本 v${body.target_version}（当前版本 v${existing.version}）` },
        404,
      );
    }

    let embedding: number[] | null | undefined = undefined;
    if (svc.engine.embedder) {
      const doc = buildSkillSearchDocument({
        slug: existing.slug,
        name: existing.name,
        description: existing.description,
        triggers: existing.triggers,
        tags: existing.tags,
        content: snapshot.content,
      });
      embedding = await svc.engine.embedder.create(doc).catch(() => null);
    }

    const { skill } = await svc.driver.upsertSkill({
      group_id: existing.group_id,
      slug: existing.slug,
      name: existing.name,
      description: existing.description,
      triggers: existing.triggers,
      tags: existing.tags,
      content: snapshot.content,
      changelog: body.changelog?.trim() || `Rollback to v${snapshot.version}`,
      status: existing.status,
      embedding,
    });

    return c.json({
      message: `已非破坏性回滚至 v${snapshot.version} 内容，并发布为新版本 v${skill.version}`,
      rolled_back_to_version: snapshot.version,
      skill: formatSkillResult(skill, { includeContent: true, includeHistory: true }),
    });
  });

  api.post('/learning/skills/:uuid/feedback', async (c) => {
    const svc = requireService(c);
    if (!svc) return dbNotConfiguredResponse(c);
    const uuid = c.req.param('uuid');
    const body = z
      .object({
        outcome: z.enum(['success', 'failure', 'needs_update']),
        note: z.string().optional(),
      })
      .parse(await c.req.json());
    const auth = c.get('auth');
    const existing = await svc.driver.getSkillBySlugOrUuid(uuid, auth?.allowedGroups ?? null);
    if (!existing || !isGroupAllowed(existing.group_id, auth)) {
      return c.json({ error: `Skill '${uuid}' not found` }, 404);
    }
    const updated = await svc.driver.recordSkillFeedback(existing.uuid, body.outcome, [existing.group_id]);
    if (!updated) return c.json({ error: `Skill '${uuid}' not found` }, 404);
    const nudge = buildFeedbackNudge(updated, body.outcome, body.note);
    return c.json({
      message: `已记录反馈（${body.outcome}）`,
      skill: formatSkillResult(updated, { includeContent: true, includeHistory: true }),
      nudge,
    });
  });

  api.delete('/learning/skills/:uuid', async (c) => {
    const svc = requireService(c);
    if (!svc) return dbNotConfiguredResponse(c);
    const uuid = c.req.param('uuid');
    const auth = c.get('auth');
    const resolved = await svc.driver.resolveLearningRecordUuid('skill', { uuid });
    if (!resolved || !isGroupAllowed(resolved.group_id, auth)) {
      return c.json({ error: `Skill '${uuid}' not found` }, 404);
    }
    const deleted = await svc.driver.deleteSkill(uuid);
    if (!deleted) return c.json({ error: `Skill '${uuid}' not found` }, 404);
    return c.json({ message: `技能 ${uuid} 已删除` });
  });

  api.put('/learning/profile', async (c) => {
    const svc = requireService(c);
    if (!svc) return dbNotConfiguredResponse(c);
    const body = ProfileTraitBodySchema.parse(await c.req.json());
    const groupId = body.group_id.trim() || GLOBAL_LEARNING_GROUP;
    const forbidden = ensureGroupAccess(c, groupId);
    if (forbidden) return forbidden;
    const { trait, created } = await svc.driver.upsertUserProfileTrait({
      group_id: groupId,
      category: body.category as ProfileCategory,
      trait_key: body.trait_key,
      trait_value: body.trait_value,
      confidence: body.confidence,
      source_note: body.source_note,
    });
    return c.json({
      created,
      message: created ? `画像条目「${trait.trait_key}」已创建` : `画像条目「${trait.trait_key}」已印证更新`,
      trait: formatProfileTraitResult(trait),
    });
  });

  api.delete('/learning/profile/:uuid', async (c) => {
    const svc = requireService(c);
    if (!svc) return dbNotConfiguredResponse(c);
    const uuid = c.req.param('uuid');
    const auth = c.get('auth');
    const target = await svc.driver.getUserProfileTraitByUuid(uuid);
    if (!target || !isGroupAllowed(target.group_id, auth)) {
      return c.json({ error: `Profile trait '${uuid}' not found` }, 404);
    }
    const deleted = await svc.driver.deleteUserProfileTrait({ uuid });
    if (!deleted) return c.json({ error: `Profile trait '${uuid}' not found` }, 404);
    return c.json({ message: `画像条目 ${uuid} 已删除` });
  });

  api.post('/learning/sessions', async (c) => {
    const svc = requireService(c);
    if (!svc) return dbNotConfiguredResponse(c);
    const body = SessionDigestBodySchema.parse(await c.req.json());
    const groupId = body.group_id?.trim() || svc.defaultGroupId || GLOBAL_LEARNING_GROUP;
    const forbidden = ensureGroupAccess(c, groupId);
    if (forbidden) return forbidden;
    const sessionId =
      body.session_id?.trim() || `sess-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    const { session, created } = await svc.driver.saveSessionDigest({
      group_id: groupId,
      session_id: sessionId,
      title: body.title,
      summary: body.summary,
      transcript_excerpt: body.transcript_excerpt,
      key_decisions: body.key_decisions,
      skills_used: body.skills_used,
    });
    return c.json({
      created,
      message: created ? `会话摘要「${session.title}」已归档` : `会话摘要「${session.title}」已更新`,
      session: formatSessionDigestResult(session),
    });
  });

  api.get('/learning/sessions/search', async (c) => {
    const svc = requireService(c);
    if (!svc) return dbNotConfiguredResponse(c);
    const q = (c.req.query('q') ?? '').trim();
    const rawGroup = c.req.query('group_id');
    const limit = Math.min(Number.parseInt(c.req.query('limit') ?? '15', 10) || 15, 50);
    const auth = c.get('auth');
    let scopeGroups: string[] | null = null;
    if (auth?.allowedGroups && auth.allowedGroups.length > 0) {
      if (rawGroup && rawGroup !== '__all__') {
        const forbidden = ensureGroupAccess(c, rawGroup);
        if (forbidden) return forbidden;
        scopeGroups = [rawGroup];
      } else {
        scopeGroups = [...auth.allowedGroups];
      }
    } else {
      scopeGroups =
        rawGroup && rawGroup !== '__all__'
          ? resolveLearningGroupIds([rawGroup], svc.defaultGroupId, true)
          : null;
    }
    if (!q) {
      const list = await svc.driver.listSessionDigests(scopeGroups, limit);
      return c.json({
        query: '',
        sessions: list.map((s) => formatSessionDigestResult(s)),
      });
    }
    const hits = await svc.driver.searchSessionDigests(q, scopeGroups, limit);
    return c.json({
      query: q,
      sessions: hits.map((h) => formatSessionDigestResult(h.session, h.score)),
    });
  });

  api.delete('/learning/sessions/:uuid', async (c) => {
    const svc = requireService(c);
    if (!svc) return dbNotConfiguredResponse(c);
    const uuid = c.req.param('uuid');
    const auth = c.get('auth');
    const resolved = await svc.driver.resolveLearningRecordUuid('session_digest', { uuid });
    if (!resolved || !isGroupAllowed(resolved.group_id, auth)) {
      return c.json({ error: `Session digest '${uuid}' not found` }, 404);
    }
    const deleted = await svc.driver.deleteSessionDigest(uuid);
    if (!deleted) return c.json({ error: `Session digest '${uuid}' not found` }, 404);
    return c.json({ message: `会话摘要 ${uuid} 已删除` });
  });

  api.post('/learning/pitfalls', async (c) => {
    const svc = requireService(c);
    if (!svc) return dbNotConfiguredResponse(c);
    const body = PitfallBodySchema.parse(await c.req.json());
    const groupId = body.group_id?.trim() || svc.defaultGroupId || GLOBAL_LEARNING_GROUP;
    const forbidden = ensureGroupAccess(c, groupId);
    if (forbidden) return forbidden;
    let embedding: number[] | null | undefined = undefined;
    if (svc.engine.embedder) {
      const doc = buildPitfallSearchDocument({
        slug: body.slug,
        title: body.title,
        symptom: body.symptom,
        root_cause: body.root_cause,
        anti_pattern: body.anti_pattern,
        correct_pattern: body.correct_pattern,
        tags: body.tags,
      });
      embedding = await svc.engine.embedder.create(doc).catch(() => null);
    }
    const { pitfall, created } = await svc.driver.upsertPitfall({
      ...body,
      group_id: groupId,
      severity: body.severity as PitfallSeverity,
      status: body.status as PitfallStatus,
      embedding,
    });
    return c.json({
      created,
      message: created
        ? `避坑记录「${pitfall.title}」已入库`
        : `避坑记录「${pitfall.title}」已加固（累计 ×${pitfall.hit_count}）`,
      pitfall: formatPitfallResult(pitfall),
    });
  });

  api.delete('/learning/pitfalls/:uuid', async (c) => {
    const svc = requireService(c);
    if (!svc) return dbNotConfiguredResponse(c);
    const uuid = c.req.param('uuid');
    const auth = c.get('auth');
    const resolved = await svc.driver.resolveLearningRecordUuid('pitfall', { uuid });
    if (!resolved || !isGroupAllowed(resolved.group_id, auth)) {
      return c.json({ error: `Pitfall '${uuid}' not found` }, 404);
    }
    const deleted = await svc.driver.deletePitfall(uuid);
    if (!deleted) return c.json({ error: `Pitfall '${uuid}' not found` }, 404);
    return c.json({ message: `避坑记录 ${uuid} 已删除` });
  });

  api.post('/learning/blueprints', async (c) => {
    const svc = requireService(c);
    if (!svc) return dbNotConfiguredResponse(c);
    const body = BlueprintBodySchema.parse(await c.req.json());
    const groupId = body.group_id?.trim() || svc.defaultGroupId || GLOBAL_LEARNING_GROUP;
    const forbidden = ensureGroupAccess(c, groupId);
    if (forbidden) return forbidden;
    let embedding: number[] | null | undefined = undefined;
    if (svc.engine.embedder) {
      const doc = buildBlueprintSearchDocument({
        slug: body.slug,
        title: body.title,
        context: body.context,
        options_considered: body.options_considered,
        decision: body.decision,
        guardrails: body.guardrails,
        tags: body.tags,
      });
      embedding = await svc.engine.embedder.create(doc).catch(() => null);
    }
    const { blueprint, created } = await svc.driver.upsertDesignBlueprint({
      ...body,
      group_id: groupId,
      status: body.status as BlueprintStatus,
      embedding,
    });
    return c.json({
      created,
      message: created
        ? `架构蓝图「${blueprint.title}」已创建（v${blueprint.version}）`
        : `架构蓝图「${blueprint.title}」已更新至 v${blueprint.version}`,
      blueprint: formatBlueprintResult(blueprint),
    });
  });

  api.delete('/learning/blueprints/:uuid', async (c) => {
    const svc = requireService(c);
    if (!svc) return dbNotConfiguredResponse(c);
    const uuid = c.req.param('uuid');
    const auth = c.get('auth');
    const resolved = await svc.driver.resolveLearningRecordUuid('blueprint', { uuid });
    if (!resolved || !isGroupAllowed(resolved.group_id, auth)) {
      return c.json({ error: `Design blueprint '${uuid}' not found` }, 404);
    }
    const deleted = await svc.driver.deleteDesignBlueprint(uuid);
    if (!deleted) return c.json({ error: `Design blueprint '${uuid}' not found` }, 404);
    return c.json({ message: `架构蓝图 ${uuid} 已删除` });
  });

  api.post('/learning/guardrails/recall', async (c) => {
    const svc = requireService(c);
    if (!svc) return dbNotConfiguredResponse(c);
    const body = z
      .object({
        task: z.string().optional().default(''),
        group_id: z.string().max(128).optional(),
        tags: z.array(z.string()).optional(),
        include_global: z.boolean().optional().default(true),
        limit: z.coerce.number().int().min(1).max(30).optional().default(12),
      })
      .parse(await c.req.json());
    const auth = c.get('auth');
    let scopeGroups: string[] | null = null;
    if (auth?.allowedGroups && auth.allowedGroups.length > 0) {
      if (body.group_id && body.group_id !== '__all__') {
        const forbidden = ensureGroupAccess(c, body.group_id);
        if (forbidden) return forbidden;
        const base = [body.group_id];
        if (body.include_global && isGroupAllowed(GLOBAL_LEARNING_GROUP, auth) && !base.includes(GLOBAL_LEARNING_GROUP)) {
          base.push(GLOBAL_LEARNING_GROUP);
        }
        scopeGroups = base;
      } else {
        scopeGroups = [...auth.allowedGroups];
      }
    } else {
      const explicit = body.group_id && body.group_id !== '__all__' ? [body.group_id] : null;
      scopeGroups =
        body.group_id === '__all__'
          ? null
          : resolveLearningGroupIds(explicit, svc.defaultGroupId, body.include_global);
    }
    const taskQuery = body.task.trim();
    const tags = body.tags && body.tags.length > 0 ? body.tags : null;
    let queryVector: number[] | null = null;
    if (taskQuery && svc.engine.embedder) {
      queryVector = await svc.engine.embedder.create(taskQuery).catch(() => null);
    }
    const [pitfalls, blueprints, skillPage, profile] = await Promise.all([
      svc.driver.searchPitfalls(taskQuery, {
        groupIds: scopeGroups,
        tags,
        queryVector,
        includeResolved: false,
        limit: body.limit,
      }),
      svc.driver.searchDesignBlueprints(taskQuery, {
        groupIds: scopeGroups,
        tags,
        queryVector,
        includeSuperseded: false,
        limit: body.limit,
      }),
      svc.driver.searchSkillsPaged(taskQuery, {
        groupIds: scopeGroups,
        tags,
        queryVector,
        includeDeprecated: false,
        limit: body.limit,
        offset: 0,
      }),
      svc.driver.listUserProfileTraits(scopeGroups, null),
    ]);
    return c.json({
      group_ids: scopeGroups ?? ['__all__'],
      total_skills: skillPage.total,
      has_more_skills: skillPage.hits.length < skillPage.total,
      warnings: buildGuardrailWarnings(
        pitfalls.map((p) => p.pitfall),
        blueprints.map((b) => b.blueprint),
      ),
      pitfalls: pitfalls.map((p) => formatPitfallResult(p.pitfall, p.score)),
      blueprints: blueprints.map((b) => formatBlueprintResult(b.blueprint, b.score)),
      skills: skillPage.hits.map((s) =>
        formatSkillResult(s.skill, { includeContent: true, score: s.score }),
      ),
      profile_traits: profile.map(formatProfileTraitResult),
    });
  });

  // ---------------------------------------------------------------------------
  // Portable Secret-Free JSON Backup Export & Restore
  // ---------------------------------------------------------------------------

  api.get('/backup/export', async (c) => {
    c.header('Cache-Control', 'no-store, private');
    const svc = requireService(c);
    if (!svc) return dbNotConfiguredResponse(c);
    const rawGroup = c.req.query('group_id');
    const explicit = rawGroup && rawGroup !== '__all__' ? [rawGroup] : null;
    const scoped = resolveApiReadGroups(c, explicit);
    if ('response' in scoped) return scoped.response;

    const snapshot = await exportBackupSnapshot(svc.driver, scoped.groups);
    if (c.req.query('download') === '1') {
      const stamp = new Date().toISOString().slice(0, 10);
      const label = rawGroup && rawGroup !== '__all__' ? rawGroup.replace(/[^A-Za-z0-9_-]/g, '_') : 'all';
      c.header(
        'Content-Disposition',
        `attachment; filename="graphiti-backup-${label}-${stamp}.json"`,
      );
    }
    return c.json(snapshot);
  });

  api.post('/backup/import', async (c) => {
    const svc = requireService(c);
    if (!svc) return dbNotConfiguredResponse(c);
    const body = z
      .object({
        backup: z.unknown(),
        mode: z.enum(['merge', 'replace_groups']).optional().default('merge'),
      })
      .parse(await c.req.json());

    const auth = c.get('auth');
    if (body.mode === 'replace_groups' && auth?.blockDestructive) {
      return c.json(
        { error: '当前令牌禁止执行覆盖替换恢复（replace_groups），请使用增量合并模式（merge）' },
        403,
      );
    }

    try {
      const summary = await importBackupSnapshot(svc.driver, body.backup, {
        mode: body.mode,
        allowedGroups: auth?.allowedGroups ?? null,
      });
      return c.json({
        status: 'ok',
        message: `备份恢复完成（${summary.mode === 'replace_groups' ? '按分区重建' : '增量合并'}），涉及 ${summary.affected_groups.length} 个分区`,
        summary,
      });
    } catch (err) {
      const msg = redactErrorSecrets(err instanceof Error ? err.message : String(err));
      const status = msg.includes('outside token scope')
        ? 403
        : msg.includes('cross-group UUID conflict')
          ? 409
          : 400;
      return c.json({ error: msg }, status);
    }
  });

  // ---------------------------------------------------------------------------
  // Memory Health Audit & Selective Cleanup
  // ---------------------------------------------------------------------------

  api.get('/health-audit', async (c) => {
    const svc = requireService(c);
    if (!svc) return dbNotConfiguredResponse(c);
    const rawGroup = c.req.query('group_id');
    const staleParam = Number.parseInt(c.req.query('stale_days') ?? '90', 10);
    const staleDays = Number.isFinite(staleParam) ? Math.min(Math.max(staleParam, 1), 3650) : 90;
    const explicit = rawGroup && rawGroup !== '__all__' ? [rawGroup] : null;
    const scoped = resolveApiReadGroups(c, explicit);
    if ('response' in scoped) return scoped.response;

    const report = await svc.driver.getMemoryHealthReport(scoped.groups, staleDays);
    return c.json(report);
  });

  api.post('/health-audit/cleanup', async (c) => {
    const destructiveDenied = requireNonDestructive(c);
    if (destructiveDenied) return destructiveDenied;
    const svc = requireService(c);
    if (!svc) return dbNotConfiguredResponse(c);
    const body = z
      .object({
        action: z.enum(['delete_orphan_nodes', 'delete_invalidated_edges', 'deprecate_skills']),
        uuids: z.array(z.string().min(1).max(64)).min(1).max(200),
      })
      .parse(await c.req.json());

    const auth = c.get('auth');
    const uniqueUuids = Array.from(new Set(body.uuids));

    if (body.action === 'delete_orphan_nodes') {
      const res = await svc.driver.deleteOrphanEntityNodesByUuids(
        uniqueUuids,
        auth?.allowedGroups ?? null,
      );
      if (res.forbiddenGroup) {
        return c.json({ error: '目标中包含当前令牌无权操作的分区节点', code: 'GROUP_SCOPE_FORBIDDEN' }, 403);
      }
      return c.json({
        action: body.action,
        affected_count: res.deletedCount,
        message: `已清理 ${res.deletedCount} 个孤立实体节点`,
      });
    }

    if (body.action === 'delete_invalidated_edges') {
      const res = await svc.driver.deleteInvalidatedEntityEdgesByUuids(
        uniqueUuids,
        auth?.allowedGroups ?? null,
      );
      if (res.forbiddenGroup) {
        return c.json({ error: '目标中包含当前令牌无权操作的分区事实边', code: 'GROUP_SCOPE_FORBIDDEN' }, 403);
      }
      return c.json({
        action: body.action,
        affected_count: res.deletedCount,
        message: `已清理 ${res.deletedCount} 条历史失效事实边`,
      });
    }

    // deprecate_skills
    if (auth?.allowedGroups && auth.allowedGroups.length > 0) {
      for (const uuid of uniqueUuids) {
        const resolved = await svc.driver.resolveLearningRecordUuid('skill', { uuid });
        if (resolved && !auth.allowedGroups.includes(resolved.group_id)) {
          return c.json({ error: '目标中包含当前令牌无权操作的分区技能', code: 'GROUP_SCOPE_FORBIDDEN' }, 403);
        }
      }
    }
    const deprecatedCount = await svc.driver.deprecateSkillsByUuids(uniqueUuids);
    return c.json({
      action: body.action,
      affected_count: deprecatedCount,
      message: `已将 ${deprecatedCount} 条技能标记为已停用（deprecated）`,
    });
  });

  return api;
}
