/**
 * Core Hono HTTP application assembling:
 * - GET  /health           (unauthenticated probe)
 * - ALL  /mcp, /mcp/*      (stateless Streamable HTTP MCP server, all 13 tools)
 * - ALL  /api/*            (REST management, runtime config & graph explorer API)
 * - Fallback               (Workers Static Assets SPA for Web Console at `/` and `/admin`)
 */

import { type Handler, Hono, type MiddlewareHandler } from 'hono';
import { cors } from 'hono/cors';
import { ZodError } from 'zod';
import { createApiRouter } from './api/routes.js';
import { hasDatabaseConfig } from './driver/index.js';
import { handleMcpHttpRequest } from './mcp/server.js';
import { verifyRequestAuth } from './runtime/auth.js';
import {
  type EffectiveEnvResolution,
  redactErrorSecrets,
  resolveEffectiveEnv,
} from './runtime/config-store.js';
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
  };
}

export function createApp(overrides?: ServiceOverrides): Hono<AppBindings> {
  const app = new Hono<AppBindings>();

  app.use(
    '*',
    cors({
      origin: '*',
      allowMethods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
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
      exposeHeaders: ['Mcp-Session-Id'],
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

  // Resolve persisted runtime config + enforce auth boundaries:
  // - `/mcp*`: always governed exclusively by `API_AUTH_TOKEN` / Zero Trust Access
  // - `/api/passcode/{status,verify,logout}`: always reachable so fresh browsers can verify
  // - other `/api/*`: when console passcode is enabled, require a valid local passcode session
  //   (Cookie or Header), which directly authorizes console API access even if API_AUTH_TOKEN is set for /mcp;
  //   when passcode is disabled, enforce API_AUTH_TOKEN as before.
  const attachAuthAndEnv: MiddlewareHandler<AppBindings> = async (c, next) => {
    if (c.req.method === 'OPTIONS') {
      return c.body(null, 204);
    }
    const resolved = await resolveEffectiveEnv(c.env, overrides?.configStore);
    const pathname = new URL(c.req.url).pathname;

    if (pathname.startsWith('/api/')) {
      const isPasscodePublic =
        pathname === '/api/passcode/status' ||
        pathname === '/api/passcode/verify' ||
        pathname === '/api/passcode/logout';

      if (isPasscodePublic) {
        c.set('resolvedEnv', resolved);
        c.set('service', null);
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
      } else {
        const auth = verifyRequestAuth(c.req.raw, resolved.env);
        if (!auth.authorized) {
          return c.json(
            { error: auth.reason ?? 'Unauthorized', code: 'API_TOKEN_REQUIRED' },
            401,
          );
        }
      }
    } else {
      // `/mcp` and `/mcp/*` remain governed solely by API_AUTH_TOKEN
      const auth = verifyRequestAuth(c.req.raw, resolved.env);
      if (!auth.authorized) {
        return c.json({ error: auth.reason ?? 'Unauthorized' }, 401);
      }
    }

    c.set('resolvedEnv', resolved);

    // Lazily attach DB-backed service only when DB is configured (or test override is injected)
    let svc: RequestServiceContext | null = null;
    if (overrides?.driver || hasDatabaseConfig(resolved.env)) {
      svc = createRequestService(resolved.env, overrides);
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

  app.use('/api/*', attachAuthAndEnv);
  app.use('/mcp', attachAuthAndEnv);
  app.use('/mcp/*', attachAuthAndEnv);

  // Streamable HTTP MCP endpoints (`/mcp` and `/mcp/`)
  const mcpRouteHandler: Handler<AppBindings> = async (c) => {
    const svc = c.get('service');
    if (!svc) {
      return c.json(
        {
          error:
            '尚未配置 MySQL 5.7 数据库连接。请先访问控制台首页「配置」页签填写数据库地址并保存。',
        },
        503,
      );
    }
    return handleMcpHttpRequest(c.req.raw, svc);
  };
  app.all('/mcp', mcpRouteHandler);
  app.all('/mcp/', mcpRouteHandler);

  // REST API for Web Management Console (including runtime config endpoints that work before DB setup)
  app.route('/api', createApiRouter(overrides));

  // Static Assets SPA fallback (`/` and `/admin`) with hard edge passcode gate
  const PUBLIC_GATE_ASSETS = new Set([
    '/assets/astra-mascot.jpg',
    '/assets/schale-hero.jpg',
    '/assets/schale-avatar.jpg',
    '/favicon.ico',
  ]);

  app.all('*', async (c) => {
    const pathname = new URL(c.req.url).pathname;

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
