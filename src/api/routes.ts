/**
 * Hono REST API (`/api/*`) powering the Graphiti Workers Web Management &
 * Knowledge Graph Visualization Console.
 */

import { type Context, Hono } from 'hono';
import { z } from 'zod';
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
import { MySQL57GraphDriver } from '../driver/mysql57.js';
import { verifyRequestAuth } from '../runtime/auth.js';
import {
  checkPasscodeRateLimit,
  clearPasscodeRateLimit,
  type EffectiveEnvResolution,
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
import type { Env } from '../types/env.js';
import { getDefaultGroupId } from '../types/env.js';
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
  };
}

const IngestEpisodeBodySchema = z.object({
  name: z.string().min(1).max(191),
  episode_body: z.string().min(1),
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
  llm_model: z.string().max(128).optional(),
  embedder_provider: z.enum(['openai', 'workers_ai']).optional(),
  embedding_base_url: z.string().max(512).optional(),
  embedding_api_key: z.string().max(512).optional(),
  embedding_model: z.string().max(128).optional(),
  embedding_dim: z.coerce.number().int().min(1).max(8192).optional(),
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

function dbNotConfiguredResponse(c: Context<ApiAppEnv>) {
  return c.json(
    {
      error:
        '尚未配置 MySQL 5.7 数据库连接。请先在右侧「配置」页签填写 MySQL 主机、端口、用户名、密码与数据库名并保存。',
    },
    503,
  );
}

export function createApiRouter(overrides?: ServiceOverrides): Hono<ApiAppEnv> {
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

  // Read sanitized runtime configuration (never returns plaintext secrets)
  api.get('/config', (c) => {
    const resolved = c.get('resolvedEnv');
    return c.json(toPublicRuntimeConfig(resolved));
  });

  // Persist database / LLM / embedding / auth settings into Durable Object SQLite
  api.put('/config', async (c) => {
    const patch = RuntimeConfigPatchSchema.parse(await c.req.json());
    await saveRuntimeConfig(c.env, patch, overrides?.configStore);
    const refreshed = await resolveEffectiveEnv(c.env, overrides?.configStore);
    return c.json({
      status: 'ok',
      message: '配置已安全保存并立即生效',
      config: toPublicRuntimeConfig(refreshed),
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
    const apiTokenRequired = Boolean(resolved.env.API_AUTH_TOKEN?.trim());

    if (!enabled) {
      const apiTokenValid = !apiTokenRequired || verifyRequestAuth(c.req.raw, resolved.env).authorized;
      return c.json({
        enabled: false,
        authenticated: apiTokenValid,
        api_token_required: apiTokenRequired,
        remember_days: rememberDays,
        expires_at: null,
        updated_at: resolved.stored.console_passcode_updated_at ?? null,
        config_store_backend: resolved.configStoreBackend,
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

    if (!hash || !salt || !secret) {
      return c.json({
        ok: true,
        enabled: false,
        authenticated: true,
        remember_days: rememberDays,
        session_token: null,
        expires_at: null,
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
    const resolved = c.get('resolvedEnv');
    const rawBody = (await c.req.json().catch(() => ({}))) as unknown;
    const body = TestLlmBodySchema.parse(rawBody);

    const baseUrl = (
      body.openai_base_url?.trim() ||
      resolved.env.OPENAI_BASE_URL?.trim() ||
      'https://api.openai.com/v1'
    ).replace(/\/+$/, '');
    const apiKey = body.openai_api_key?.trim() || resolved.env.OPENAI_API_KEY?.trim() || '';
    const llmModel = body.llm_model?.trim() || resolved.env.LLM_MODEL?.trim() || 'gpt-4.1-mini';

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
    const embeddingModel =
      body.embedding_model?.trim() ||
      resolved.env.EMBEDDING_MODEL?.trim() ||
      'text-embedding-3-small';
    const configuredDim =
      body.embedding_dim ??
      (Number.parseInt(resolved.env.EMBEDDING_DIM ?? '1536', 10) || 1536);

    // 1. Test Chat LLM endpoint
    const llmProbe = await (async (): Promise<{
      ok: boolean;
      model: string;
      latency_ms: number;
      reply?: string;
      error?: string;
    }> => {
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

  // ---------------------------------------------------------------------------
  // Status & runtime telemetry (never fails 500 when DB is unconfigured)
  // ---------------------------------------------------------------------------
  api.get('/status', async (c) => {
    const resolved = c.get('resolvedEnv');
    const svc = requireService(c);
    const defaultGroupId = getDefaultGroupId(resolved.env);
    const configured = Boolean(overrides?.driver || resolved.databaseSource !== 'none');

    let dbConnected = false;
    let dbError: string | null = null;
    let groups: string[] = [];

    if (!svc) {
      dbError = '尚未配置 MySQL 5.7 数据库连接，请前往「配置」页签填写数据库地址并保存。';
    } else {
      try {
        dbConnected = await svc.driver.ping();
        if (dbConnected) {
          groups = await svc.driver.listGroupIds().catch(() => []);
        }
      } catch (err) {
        dbError = redactErrorSecrets(err instanceof Error ? err.message : String(err));
      }
    }

    const llmConfigured = Boolean(svc?.engine.llmClient || resolved.env.OPENAI_API_KEY?.trim());
    const embedderConfigured = Boolean(
      svc?.engine.embedder ||
        (resolved.env.EMBEDDER_PROVIDER === 'workers_ai' && resolved.env.AI) ||
        resolved.env.EMBEDDING_API_KEY?.trim() ||
        resolved.env.OPENAI_API_KEY?.trim(),
    );

    const workersAiQuota = await getWorkersAiQuotaSnapshot(resolved.env, overrides?.configStore);

    return c.json({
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
      llm_model: svc?.engine.llmClient?.model ?? resolved.env.LLM_MODEL ?? null,
      embedder_configured: embedderConfigured,
      embedder_model: svc?.engine.embedder?.model ?? resolved.env.EMBEDDING_MODEL ?? null,
      workers_ai_quota: workersAiQuota,
      workflows_enabled: Boolean(resolved.env.GROUP_QUEUE_DO && resolved.env.EPISODE_WORKFLOW),
      auth_enabled: Boolean(resolved.env.API_AUTH_TOKEN?.trim()),
      default_group_id: defaultGroupId,
      groups,
      recipes: Object.keys(SEARCH_RECIPES),
    });
  });

  // One-click idempotent MySQL 5.7 schema initialization (creates all 16 tables)
  api.post('/init-schema', async (c) => {
    const svc = requireService(c);
    if (!svc) return dbNotConfiguredResponse(c);
    await svc.driver.buildIndicesAndConstraints();
    return c.json({
      status: 'ok',
      message: 'MySQL 5.7 全部 16 张图谱与学习闭环表及索引已初始化完成',
      provider: svc.driver.providerName,
    });
  });

  // List available group partitions
  api.get('/groups', async (c) => {
    const svc = requireService(c);
    if (!svc) {
      const fallback = getDefaultGroupId(c.get('resolvedEnv').env);
      return c.json({ default_group_id: fallback, groups: [fallback] });
    }
    const groups = await svc.driver.listGroupIds();
    return c.json({
      default_group_id: svc.defaultGroupId,
      groups: groups.length > 0 ? groups : [svc.defaultGroupId],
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
    const groupIds = rawGroup && rawGroup !== '__all__' ? [rawGroup] : null;
    const snapshot = await svc.driver.getGraphSnapshot(groupIds, limit);

    return c.json({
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
  });

  // Full hybrid search playground across all 16 recipes
  api.post('/search', async (c) => {
    const svc = requireService(c);
    if (!svc) return dbNotConfiguredResponse(c);
    const body = SearchBodySchema.parse(await c.req.json());
    const groupIds =
      body.group_ids === '__all__'
        ? await svc.driver.listGroupIds()
        : coerceGroupIds(body.group_ids) ?? [svc.defaultGroupId];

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

    const recipeKey =
      body.recipe in SEARCH_RECIPES
        ? (body.recipe as keyof typeof SEARCH_RECIPES)
        : 'COMBINED_HYBRID_SEARCH_RRF';
    const config = cloneRecipe(recipeKey, body.limit);

    const results = await svc.engine.search_({
      query: body.query,
      config,
      groupIds,
      centerNodeUuid: body.center_node_uuid ?? null,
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

    if (body.sync) {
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
    }

    const queued = await svc.enqueueEpisodeJob({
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
    await svc.engine.removeEpisode(uuid, groupId);
    return c.json({ message: `Episode ${uuid} deleted with cascade cleanup` });
  });

  // Episode provenance
  api.get('/episodes/:uuid/entities', async (c) => {
    const svc = requireService(c);
    if (!svc) return dbNotConfiguredResponse(c);
    const uuid = c.req.param('uuid');
    const groupId = c.req.query('group_id') ?? null;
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
    const existing = await svc.driver.getEntityEdgeByUuid(uuid, groupId);
    if (!existing) {
      return c.json({ error: `Edge '${uuid}' not found` }, 404);
    }
    await svc.driver.deleteEntityEdge(uuid);
    return c.json({ message: `Entity edge ${uuid} deleted` });
  });

  // Delete single entity node (cascade edge/episodic link cleanup)
  api.delete('/nodes/:uuid', async (c) => {
    const svc = requireService(c);
    if (!svc) return dbNotConfiguredResponse(c);
    const uuid = c.req.param('uuid');
    const groupId = c.req.query('group_id') ?? null;
    const existing = await svc.driver.getEntityNodeByUuid(uuid);
    if (!existing || (groupId && existing.group_id !== groupId)) {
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

    const groupIds = coerceGroupIds(body.group_ids);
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
    const groupIds = coerceGroupIds(body.group_ids) ?? [svc.defaultGroupId];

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
    const limit = Math.min(Number.parseInt(c.req.query('limit') ?? '50', 10) || 50, 200);
    const jobs = await svc.driver.listIngestionJobs(groupId, limit);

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
      jobs: jobs.map((j) => ({
        ...j,
        error_message: j.error_message ? redactErrorSecrets(j.error_message) : null,
        created_at: j.created_at.toISOString(),
        started_at: j.started_at?.toISOString() ?? null,
        completed_at: j.completed_at?.toISOString() ?? null,
      })),
      do_queue_state: doQueueState,
    });
  });

  // Emergency DO queue unlock & stuck-job cleanup per group_id
  api.post('/jobs/reset', async (c) => {
    const svc = requireService(c);
    if (!svc) return dbNotConfiguredResponse(c);
    const body = z
      .object({ group_id: z.string().min(1).max(128).optional() })
      .parse(await c.req.json().catch(() => ({})));
    const groupId = body.group_id?.trim() || svc.defaultGroupId;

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
        skills: [],
        profile: [],
        sessions: [],
        pitfalls: [],
        blueprints: [],
      });
    }
    const explicitGroups = rawGroup && rawGroup !== '__all__' ? [rawGroup] : null;
    const scopeGroups =
      rawGroup === '__all__'
        ? null
        : resolveLearningGroupIds(explicitGroups, svc.defaultGroupId, includeGlobal);
    const [stats, skills, profile, sessions, pitfalls, blueprints] = await Promise.all([
      svc.driver.getLearningStats(scopeGroups),
      svc.driver.listSkills(scopeGroups, 'all', 100),
      svc.driver.listUserProfileTraits(scopeGroups, null),
      svc.driver.listSessionDigests(scopeGroups, 40),
      svc.driver.listPitfalls(scopeGroups, 'all', 100),
      svc.driver.listDesignBlueprints(scopeGroups, 'all', 100),
    ]);
    return c.json({
      group_ids: scopeGroups ?? ['__all__'],
      stats,
      skills: skills.map((s) => formatSkillResult(s, { includeContent: true, includeHistory: true })),
      profile: profile.map(formatProfileTraitResult),
      sessions: sessions.map((s) => formatSessionDigestResult(s)),
      pitfalls: pitfalls.map((p) => formatPitfallResult(p)),
      blueprints: blueprints.map((b) => formatBlueprintResult(b)),
    });
  });

  api.post('/learning/skills', async (c) => {
    const svc = requireService(c);
    if (!svc) return dbNotConfiguredResponse(c);
    const body = SkillUpsertBodySchema.parse(await c.req.json());
    const groupId = body.group_id?.trim() || svc.defaultGroupId || GLOBAL_LEARNING_GROUP;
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
    const updated = await svc.driver.recordSkillFeedback(uuid, body.outcome, null);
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
    const deleted = await svc.driver.deleteSkill(uuid);
    if (!deleted) return c.json({ error: `Skill '${uuid}' not found` }, 404);
    return c.json({ message: `技能 ${uuid} 已删除` });
  });

  api.put('/learning/profile', async (c) => {
    const svc = requireService(c);
    if (!svc) return dbNotConfiguredResponse(c);
    const body = ProfileTraitBodySchema.parse(await c.req.json());
    const { trait, created } = await svc.driver.upsertUserProfileTrait({
      group_id: body.group_id.trim() || GLOBAL_LEARNING_GROUP,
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
    const deleted = await svc.driver.deleteUserProfileTrait({ uuid });
    if (!deleted) return c.json({ error: `Profile trait '${uuid}' not found` }, 404);
    return c.json({ message: `画像条目 ${uuid} 已删除` });
  });

  api.post('/learning/sessions', async (c) => {
    const svc = requireService(c);
    if (!svc) return dbNotConfiguredResponse(c);
    const body = SessionDigestBodySchema.parse(await c.req.json());
    const groupId = body.group_id?.trim() || svc.defaultGroupId || GLOBAL_LEARNING_GROUP;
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
    const scopeGroups =
      rawGroup && rawGroup !== '__all__'
        ? resolveLearningGroupIds([rawGroup], svc.defaultGroupId, true)
        : null;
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
    const deleted = await svc.driver.deleteSessionDigest(uuid);
    if (!deleted) return c.json({ error: `Session digest '${uuid}' not found` }, 404);
    return c.json({ message: `会话摘要 ${uuid} 已删除` });
  });

  api.post('/learning/pitfalls', async (c) => {
    const svc = requireService(c);
    if (!svc) return dbNotConfiguredResponse(c);
    const body = PitfallBodySchema.parse(await c.req.json());
    const groupId = body.group_id?.trim() || svc.defaultGroupId || GLOBAL_LEARNING_GROUP;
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
    const deleted = await svc.driver.deletePitfall(uuid);
    if (!deleted) return c.json({ error: `Pitfall '${uuid}' not found` }, 404);
    return c.json({ message: `避坑记录 ${uuid} 已删除` });
  });

  api.post('/learning/blueprints', async (c) => {
    const svc = requireService(c);
    if (!svc) return dbNotConfiguredResponse(c);
    const body = BlueprintBodySchema.parse(await c.req.json());
    const groupId = body.group_id?.trim() || svc.defaultGroupId || GLOBAL_LEARNING_GROUP;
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
    const explicit = body.group_id && body.group_id !== '__all__' ? [body.group_id] : null;
    const scopeGroups =
      body.group_id === '__all__'
        ? null
        : resolveLearningGroupIds(explicit, svc.defaultGroupId, body.include_global);
    const taskQuery = body.task.trim();
    const tags = body.tags && body.tags.length > 0 ? body.tags : null;
    let queryVector: number[] | null = null;
    if (taskQuery && svc.engine.embedder) {
      queryVector = await svc.engine.embedder.create(taskQuery).catch(() => null);
    }
    const [pitfalls, blueprints, skills, profile] = await Promise.all([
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
      svc.driver.searchSkills(taskQuery, {
        groupIds: scopeGroups,
        tags,
        queryVector,
        includeDeprecated: false,
        limit: body.limit,
      }),
      svc.driver.listUserProfileTraits(scopeGroups, null),
    ]);
    return c.json({
      group_ids: scopeGroups ?? ['__all__'],
      warnings: buildGuardrailWarnings(
        pitfalls.map((p) => p.pitfall),
        blueprints.map((b) => b.blueprint),
      ),
      pitfalls: pitfalls.map((p) => formatPitfallResult(p.pitfall, p.score)),
      blueprints: blueprints.map((b) => formatBlueprintResult(b.blueprint, b.score)),
      skills: skills.map((s) => formatSkillResult(s.skill, { includeContent: true, score: s.score })),
      profile_traits: profile.map(formatProfileTraitResult),
    });
  });

  return api;
}
