/**
 * Core Hono HTTP application assembling:
 * - GET  /health           (unauthenticated probe)
 * - GET  /media/r2/*       (permanent direct Worker R2 raster image delivery)
 * - ALL  /mcp, /mcp/*      (stateless Streamable HTTP MCP server, all 29 tools + 2 prompts)
 * - ALL  /api/*            (REST management, runtime config, image studio & graph explorer API)
 * - Fallback               (Workers Static Assets SPA for Web Console at `/` and `/admin`)
 */

import { type Handler, Hono, type MiddlewareHandler } from 'hono';
import { cors } from 'hono/cors';
import { ZodError } from 'zod';
import { createApiRouter } from './api/routes.js';
import { isSafeMediaImageKey } from './core/image-gen.js';
import { hasDatabaseConfig } from './driver/index.js';
import { handleMcpHttpRequest } from './mcp/server.js';
import {
  type AuthCheckResult,
  DEFAULT_ADMIN_AUTH,
  verifyRequestAuth,
} from './runtime/auth.js';
import {
  type EffectiveEnvResolution,
  redactErrorSecrets,
  resolveEffectiveEnv,
} from './runtime/config-store.js';
import {
  getRequestOrigin,
  InMemoryMcpOAuthStore,
  OAUTH_ACCESS_TOKEN_PREFIX,
  registerMcpOAuthRoutes,
  resolveMcpOAuthStore,
  verifyOAuthAccessToken,
} from './runtime/oauth.js';
import {
  buildPasscodeClearCookieHeader,
  clampPasscodeRememberDays,
  DEFAULT_PASSCODE_REMEMBER_DAYS,
  extractPasscodeSessionCookie,
  extractPasscodeSessionToken,
  renderPasscodeGateHtml,
  verifyPasscodeSessionToken,
} from './runtime/passcode.js';
import {
  createDbLessRequestService,
  createRequestService,
  type RequestServiceContext,
  type ServiceOverrides,
} from './runtime/service.js';
import type { Env } from './types/env.js';

export interface AppBindings {
  Bindings: Env;
  Variables: {
    resolvedEnv: EffectiveEnvResolution;
    service: RequestServiceContext | null;
    auth: AuthCheckResult;
  };
}

export function createApp(overrides?: ServiceOverrides): Hono<AppBindings> {
  const app = new Hono<AppBindings>();
  const fallbackOAuthStore =
    overrides?.configStore && !overrides?.oauthStore ? new InMemoryMcpOAuthStore() : undefined;
  const getOAuthStore = (env: Env) =>
    resolveMcpOAuthStore(env, overrides?.oauthStore, fallbackOAuthStore);

  app.use(
    '*',
    cors({
      origin: '*',
      allowMethods: ['GET', 'POST', 'PUT', 'DELETE', 'HEAD', 'OPTIONS'],
      allowHeaders: [
        'Content-Type',
        'Authorization',
        'X-API-Key',
        'X-Console-Passcode-Session',
        'Accept',
        'Mcp-Session-Id',
        'Last-Event-ID',
        'MCP-Protocol-Version',
      ],
      exposeHeaders: ['Mcp-Session-Id', 'WWW-Authenticate'],
    }),
  );

  app.onError((err, c) => {
    if (err instanceof ZodError) {
      return c.json(
        {
          error: '参数校验失败',
          details: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
        },
        400,
      );
    }
    const rawMsg = err instanceof Error ? err.message : 'Internal server error';
    return c.json({ error: redactErrorSecrets(rawMsg) }, 500);
  });

  // Unauthenticated health probe (matches upstream `/health`)
  app.get('/health', (c) =>
    c.json({
      status: 'healthy',
      service: 'graphiti-mcp',
      runtime: 'cloudflare-workers',
      database: 'mysql-5.7',
    }),
  );

  // Built-in standard MCP OAuth 2.1 metadata, DCR, consent, token & revocation endpoints.
  // Registered before passcode gate & SPA fallback so Gemini/ChatGPT/Claude can discover & connect.
  registerMcpOAuthRoutes(app, getOAuthStore, overrides);

  const normalizeMatchedPath = (rawPath: string): string => {
    const collapsed = rawPath.replace(/\/{2,}/g, '/');
    return collapsed.length > 1 && collapsed.endsWith('/') ? collapsed.slice(0, -1) : collapsed;
  };

  const attachServiceAndRun = async (
    c: Parameters<MiddlewareHandler<AppBindings>>[0],
    next: Parameters<MiddlewareHandler<AppBindings>>[1],
    resolved: EffectiveEnvResolution,
    auth: AuthCheckResult,
  ) => {
    c.set('resolvedEnv', resolved);
    c.set('auth', auth);
    let svc: RequestServiceContext | null = null;
    if (overrides?.driver || hasDatabaseConfig(resolved.env)) {
      svc = createRequestService(resolved.env, overrides, auth, resolved.stored);
    }
    c.set('service', svc);
    try {
      await next();
    } finally {
      if (svc) {
        await svc.dispose();
      }
    }
  };

  // Dedicated REST API auth middleware (uses Hono's decoded `c.req.path` — immune to URL %xx bypasses)
  const apiAuthMiddleware: MiddlewareHandler<AppBindings> = async (c, next) => {
    if (c.req.method === 'OPTIONS') {
      return c.body(null, 204);
    }
    const resolved = await resolveEffectiveEnv(c.env, overrides?.configStore);
    const pathname = normalizeMatchedPath(c.req.path);
    let auth: AuthCheckResult = DEFAULT_ADMIN_AUTH;

    const isPasscodePublic =
      pathname === '/api/passcode/status' ||
      pathname === '/api/passcode/verify' ||
      pathname === '/api/passcode/logout';

    if (isPasscodePublic) {
      c.set('resolvedEnv', resolved);
      c.set('service', null);
      c.set('auth', auth);
      await next();
      return;
    }

    const passcodeEnabled = Boolean(
      resolved.stored.console_passcode_hash &&
        resolved.stored.console_passcode_salt &&
        resolved.stored.console_passcode_secret,
    );

    if (passcodeEnabled) {
      const sessionToken = extractPasscodeSessionToken(c.req.raw);
      const sessionCheck = await verifyPasscodeSessionToken(
        sessionToken,
        resolved.stored.console_passcode_secret,
      );
      if (!sessionCheck.valid) {
        c.header('Cache-Control', 'no-store, private');
        if (extractPasscodeSessionCookie(c.req.raw)) {
          c.header('Set-Cookie', buildPasscodeClearCookieHeader(c.req.raw));
        }
        return c.json(
          {
            error: '需要验证访问口令（本机免验证未生效或已过期）',
            code: 'PASSCODE_REQUIRED',
          },
          401,
        );
      }
      auth = {
        authorized: true,
        principal: 'console-passcode',
        role: 'admin',
        allowedGroups: null,
        blockDestructive: false,
      };
    } else {
      auth = verifyRequestAuth(c.req.raw, resolved.env, resolved.stored, 'api');
      if (!auth.authorized) {
        return c.json(
          { error: auth.reason ?? 'Unauthorized', code: 'API_TOKEN_REQUIRED' },
          401,
        );
      }
    }

    // Enforce scoped / readonly / non-destructive token boundaries on REST API routes
    if (auth.role !== 'admin') {
      const isAdminOnlyRoute =
        pathname === '/api/config' ||
        pathname.startsWith('/api/config/') ||
        pathname === '/api/passcode' ||
        pathname.startsWith('/api/passcode/') ||
        pathname === '/api/oauth/grants' ||
        pathname.startsWith('/api/oauth/grants/') ||
        pathname === '/api/init-schema' ||
        pathname === '/api/jobs/reset';
      if (isAdminOnlyRoute) {
        return c.json(
          { error: '当前作用域令牌无权访问系统配置、口令管理、OAuth 授权管理或全局重置接口', code: 'TOKEN_FORBIDDEN' },
          403,
        );
      }

      const method = c.req.method.toUpperCase();
      const isReadOnlyPost =
        method === 'POST' &&
        (pathname === '/api/search' || pathname === '/api/learning/guardrails/recall');
      if (auth.role === 'readonly' && method !== 'GET' && method !== 'HEAD' && !isReadOnlyPost) {
        return c.json(
          { error: '当前为只读令牌（readonly），禁止执行写入或删除操作', code: 'TOKEN_READONLY' },
          403,
        );
      }

      const isDestructiveRoute =
        method === 'DELETE' ||
        pathname === '/api/graph/clear' ||
        pathname === '/api/health-audit/cleanup' ||
        pathname === '/api/nodes/merge' ||
        pathname === '/api/jobs/reset';
      if (auth.blockDestructive && isDestructiveRoute) {
        return c.json(
          { error: '当前令牌已启用破坏性操作保护，禁止执行删除、合并或清空操作', code: 'DESTRUCTIVE_BLOCKED' },
          403,
        );
      }
    }

    await attachServiceAndRun(c, next, resolved, auth);
  };

  // Dedicated MCP auth middleware (supports both OAuth 2.1 Bearer access tokens and static API tokens)
  const mcpAuthMiddleware: MiddlewareHandler<AppBindings> = async (c, next) => {
    if (c.req.method === 'OPTIONS') {
      return c.body(null, 204);
    }
    const resolved = await resolveEffectiveEnv(c.env, overrides?.configStore);
    const resourceMetadataUrl = `${getRequestOrigin(c.req.raw)}/.well-known/oauth-protected-resource/mcp`;
    const authHeader = c.req.header('authorization') ?? '';
    const bearerMatch = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
    const bearerToken = bearerMatch?.[1]?.trim() ?? '';

    if (bearerToken.startsWith(OAUTH_ACCESS_TOKEN_PREFIX)) {
      const oauthAuth = await verifyOAuthAccessToken(
        c.req.raw,
        bearerToken,
        getOAuthStore(c.env),
        resolved.stored,
      );
      if (!oauthAuth.authorized) {
        c.header(
          'WWW-Authenticate',
          `Bearer realm="graphiti-mcp", resource_metadata="${resourceMetadataUrl}", error="invalid_token", error_description="Access token is invalid or expired"`,
        );
        c.header('Cache-Control', 'no-store');
        return c.json({ error: oauthAuth.reason ?? 'Unauthorized' }, 401);
      }
      await attachServiceAndRun(c, next, resolved, oauthAuth);
      return;
    }

    const auth = verifyRequestAuth(c.req.raw, resolved.env, resolved.stored, 'mcp');
    if (!auth.authorized) {
      c.header(
        'WWW-Authenticate',
        `Bearer realm="graphiti-mcp", resource_metadata="${resourceMetadataUrl}", scope="mcp"`,
      );
      c.header('Cache-Control', 'no-store');
      return c.json({ error: auth.reason ?? 'Unauthorized' }, 401);
    }
    await attachServiceAndRun(c, next, resolved, auth);
  };

  app.use('/api/*', apiAuthMiddleware);
  app.use('/mcp/*', mcpAuthMiddleware);

  // Streamable HTTP MCP endpoints (`/mcp` and `/mcp/`)
  // Always honor stateless `GET/DELETE -> 405 Allow: POST` and allow DB-independent tools
  // (e.g. SophNet/R2 image tools & tools/list) even before MySQL 5.7 is configured.
  const mcpRouteHandler: Handler<AppBindings> = async (c) => {
    const resolved = c.get('resolvedEnv');
    const auth = c.get('auth');
    const svc =
      c.get('service') ??
      createDbLessRequestService(resolved.env, overrides, auth, resolved.stored);
    return handleMcpHttpRequest(c.req.raw, svc);
  };
  app.all('/mcp', mcpRouteHandler);
  app.all('/mcp/', mcpRouteHandler);

  // REST API for Web Management Console (including runtime config endpoints that work before DB setup)
  app.route('/api', createApiRouter(overrides, getOAuthStore));

  // Direct permanent Worker R2 media delivery (`/media/r2/generated/...` & `/media/r2/references/...`).
  // Listing, deleting, uploading references, and generating images remain strictly protected behind
  // `/api/*` & `/mcp`, while individual unguessable UUID keys are served directly with strict MIME/sandbox guards.
  const SAFE_RASTER_CONTENT_TYPES = new Set([
    'image/png',
    'image/jpeg',
    'image/webp',
    'image/gif',
  ]);
  app.get('/media/r2/*', async (c) => {
    const pathname = normalizeMatchedPath(c.req.path);
    const rawKey = pathname.startsWith('/media/r2/') ? pathname.slice('/media/r2/'.length) : '';
    if (!isSafeMediaImageKey(rawKey)) {
      return c.json({ error: '非法的图片对象键', code: 'INVALID_IMAGE_KEY' }, 400);
    }

    if (!c.env.IMAGE_BUCKET) {
      return c.json({ error: '当前 Worker 未挂载 R2 桶绑定 (IMAGE_BUCKET)' }, 503);
    }

    const obj = await c.env.IMAGE_BUCKET.get(rawKey);
    if (!obj) {
      return c.json({ error: '图片不存在或已被删除', code: 'IMAGE_NOT_FOUND' }, 404);
    }

    // Fail-closed: require explicit whitelisted raster MIME on stored R2 object
    const declaredMime = (obj.httpMetadata?.contentType ?? '').split(';')[0]!.trim().toLowerCase();
    if (!SAFE_RASTER_CONTENT_TYPES.has(declaredMime)) {
      await obj.body?.cancel().catch(() => {});
      return c.json({ error: '对象媒体类型不受允许或缺失', code: 'UNSAFE_MEDIA_TYPE' }, 415);
    }

    const etag = obj.httpEtag || (obj.etag ? `"${obj.etag}"` : undefined);
    const ifNoneMatch = c.req.header('if-none-match');
    const headers = new Headers({
      'Content-Type': declaredMime,
      'Content-Length': String(obj.size),
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'Cache-Control': 'public, max-age=31536000, immutable',
    });
    if (etag) {
      headers.set('ETag', etag);
      if (ifNoneMatch && ifNoneMatch === etag) {
        await obj.body?.cancel().catch(() => {});
        return new Response(null, { status: 304, headers });
      }
    }

    const body = obj.body ?? (await obj.arrayBuffer());
    return new Response(body, { status: 200, headers });
  });

  // Static Assets SPA fallback (`/` and `/admin`) with hard edge passcode gate
  const PUBLIC_GATE_ASSETS = new Set([
    '/assets/astra-mascot.jpg',
    '/assets/schale-hero.jpg',
    '/assets/schale-avatar.jpg',
    '/favicon.ico',
  ]);

  app.all('*', async (c) => {
    const pathname = normalizeMatchedPath(c.req.path);

    if (PUBLIC_GATE_ASSETS.has(pathname) && c.env.ASSETS) {
      return c.env.ASSETS.fetch(c.req.raw);
    }

    const resolved = await resolveEffectiveEnv(c.env, overrides?.configStore);
    const passcodeEnabled = Boolean(
      resolved.stored.console_passcode_hash &&
        resolved.stored.console_passcode_salt &&
        resolved.stored.console_passcode_secret,
    );

    if (passcodeEnabled) {
      const sessionToken = extractPasscodeSessionToken(c.req.raw);
      const sessionCheck = await verifyPasscodeSessionToken(
        sessionToken,
        resolved.stored.console_passcode_secret,
      );
      if (!sessionCheck.valid) {
        const headers = new Headers({
          'Cache-Control': 'no-store, private',
        });
        if (extractPasscodeSessionCookie(c.req.raw)) {
          headers.set('Set-Cookie', buildPasscodeClearCookieHeader(c.req.raw));
        }

        // Block direct access to app bundles/assets when unauthenticated
        const isAssetFile =
          pathname.startsWith('/assets/') ||
          /\.(?:js|mjs|css|map|json|svg|png|jpe?g|webp|woff2?)$/i.test(pathname);
        if (isAssetFile) {
          headers.set('Content-Type', 'application/json; charset=utf-8');
          return new Response(
            JSON.stringify({ error: '需要验证访问口令', code: 'PASSCODE_REQUIRED' }),
            { status: 401, headers },
          );
        }

        const rememberDays = clampPasscodeRememberDays(
          resolved.stored.console_passcode_remember_days,
          DEFAULT_PASSCODE_REMEMBER_DAYS,
        );
        headers.set('Content-Type', 'text/html; charset=utf-8');
        return new Response(renderPasscodeGateHtml(rememberDays), {
          status: 401,
          headers,
        });
      }
    }

    if (c.env.ASSETS) {
      const assetRes = await c.env.ASSETS.fetch(c.req.raw);
      const contentType = assetRes.headers.get('content-type') ?? '';
      // Never allow browser/edge caching of HTML shell so logout/cache-clear immediately hits the gate
      if (contentType.includes('text/html') || pathname === '/' || pathname === '/index.html') {
        const clonedHeaders = new Headers(assetRes.headers);
        clonedHeaders.set('Cache-Control', 'no-store, private');
        return new Response(assetRes.body, {
          status: assetRes.status,
          statusText: assetRes.statusText,
          headers: clonedHeaders,
        });
      }
      return assetRes;
    }

    return c.json(
      {
        service: 'graphiti-workers-mysql57',
        mcp_endpoint: '/mcp',
        api_base: '/api',
        health: '/health',
        note: 'Run `npm run build:web` to bundle static console assets into dist/web/.',
      },
      200,
    );
  });

  return app;
}
