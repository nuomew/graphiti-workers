import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { InMemoryMySQL57Driver } from '../src/driver/memory.js';
import { InMemoryRuntimeConfigStore, savePasscodeConfig } from '../src/runtime/config-store.js';
import type { CfSqlStorageLike } from '../src/runtime/group-queue.js';
import {
  D1McpOAuthStore,
  DurableObjectMcpOAuthStore,
  DurableObjectSqlOAuthStore,
  InMemoryMcpOAuthStore,
  OAUTH_ACCESS_TOKEN_PREFIX,
  OAUTH_CODE_PREFIX,
  OAUTH_REFRESH_TOKEN_PREFIX,
  type OAuthDoRpcPayload,
  sha256Base64Url,
  validateRedirectUri,
} from '../src/runtime/oauth.js';
import {
  generatePasscodeSecret,
  hashConsolePasscode,
  issuePasscodeSessionToken,
  PASSCODE_SESSION_COOKIE,
} from '../src/runtime/passcode.js';
import type { D1DatabaseLike, D1PreparedStatementLike, Env } from '../src/types/env.js';

const BASE_ORIGIN = 'https://graphiti.example.com';

const GEMINI_REDIRECT_URIS = [
  'https://oauth-redirect.googleusercontent.com/r/user_mcp_app',
  'https://oauth-redirect-sandbox.googleusercontent.com/r/user_mcp_app',
  'https://oauth-redirect-test.googleusercontent.com/r/user_mcp_app',
  'https://gemini.google.com/oauth/callback',
  'https://oauth-redirect.googleusercontent.com/a/default',
  'https://oauth-redirect.googleusercontent.com/r/custom_mcp',
];

function createTestEnv(extra?: Partial<Env>): Env {
  return {
    DEFAULT_GROUP_ID: 'main',
    ...extra,
  };
}

function createHarness(options?: {
  env?: Partial<Env>;
  configStore?: InMemoryRuntimeConfigStore;
  oauthStore?: InMemoryMcpOAuthStore;
}) {
  const configStore = options?.configStore ?? new InMemoryRuntimeConfigStore();
  const oauthStore = options?.oauthStore ?? new InMemoryMcpOAuthStore();
  const driver = new InMemoryMySQL57Driver();
  const env = createTestEnv(options?.env);
  const app = createApp({
    driver,
    configStore,
    oauthStore,
  });
  return { app, env, configStore, oauthStore, driver };
}

async function makePkcePair(verifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk-extra') {
  const challenge = await sha256Base64Url(verifier);
  return { verifier, challenge };
}

function extractCsrfFromAuthorizeResponse(res: Response, html: string) {
  const setCookie = res.headers.get('set-cookie') ?? '';
  const cookiePair = setCookie.split(';')[0]?.trim() ?? '';
  const match = /name="csrf"\s+value="([^"]+)"/.exec(html);
  expect(match?.[1]).toBeTruthy();
  return { cookiePair, csrf: match![1]! };
}

function formPost(
  url: string,
  fields: Record<string, string>,
  extraHeaders?: Record<string, string>,
): Request {
  const body = new URLSearchParams(fields).toString();
  return new Request(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      ...extraHeaders,
    },
    body,
  });
}

function mcpRpc(
  method: string,
  params: Record<string, unknown> = {},
  headers: Record<string, string> = {},
): Request {
  return new Request(`${BASE_ORIGIN}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...headers,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method,
      params,
    }),
  });
}

async function registerClient(
  app: ReturnType<typeof createApp>,
  env: Env,
  body: Record<string, unknown>,
  ip = '203.0.113.10',
) {
  const res = await app.fetch(
    new Request(`${BASE_ORIGIN}/oauth/register`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'CF-Connecting-IP': ip,
      },
      body: JSON.stringify(body),
    }),
    env,
  );
  const json = (await res.json()) as Record<string, unknown>;
  return { res, json };
}

async function enablePasscode(configStore: InMemoryRuntimeConfigStore, env: Env, passcode: string) {
  const { hash, salt } = await hashConsolePasscode(passcode);
  const secret = generatePasscodeSecret();
  await savePasscodeConfig(
    env,
    {
      console_passcode_hash: hash,
      console_passcode_salt: salt,
      console_passcode_secret: secret,
      console_passcode_remember_days: 7,
    },
    configStore,
  );
  return { secret };
}

// ---------------------------------------------------------------------------
// Minimal fake D1 database verifying no exec(), individual DDL, RETURNING,
// and self-heal on missing table.
// ---------------------------------------------------------------------------
class FakeOAuthD1 implements D1DatabaseLike {
  readonly execCalls: string[] = [];
  readonly prepareSqls: string[] = [];
  tablesReady = false;
  simulateMissingTableOnce = false;
  private clients = new Map<string, { client_id: string; payload_json: string; created_at: string }>();
  private codes = new Map<string, { code_hash: string; payload_json: string; expires_at: string }>();
  private tokens = new Map<
    string,
    {
      id: string;
      client_id: string;
      access_token_hash: string;
      refresh_token_hash: string;
      payload_json: string;
      refresh_expires_at: string;
      revoked_at: string | null;
      created_at: string;
    }
  >();

  async exec(query: string): Promise<{ count: number; duration: number }> {
    this.execCalls.push(query);
    throw new Error('D1 exec() must not be used for multi-line OAuth DDL');
  }

  prepare(query: string): D1PreparedStatementLike {
    this.prepareSqls.push(query);
    const db = this;
    const makeStmt = (params: unknown[]): D1PreparedStatementLike => ({
      bind(...nextParams: unknown[]) {
        return makeStmt(nextParams);
      },
      async first<T = Record<string, unknown>>() {
        db.checkTable(query);
        if (query.startsWith('SELECT COUNT(*) AS cnt FROM mcp_oauth_clients')) {
          return { cnt: db.clients.size } as T;
        }
        if (query.startsWith('SELECT payload_json FROM mcp_oauth_clients WHERE client_id = ?')) {
          const row = db.clients.get(String(params[0]));
          return (row ? { payload_json: row.payload_json } : null) as T | null;
        }
        if (query.startsWith('DELETE FROM mcp_oauth_codes WHERE code_hash = ? RETURNING')) {
          const key = String(params[0]);
          const row = db.codes.get(key);
          if (!row) return null;
          db.codes.delete(key);
          return { payload_json: row.payload_json, expires_at: row.expires_at } as T;
        }
        if (query.startsWith('SELECT payload_json FROM mcp_oauth_tokens WHERE access_token_hash = ?')) {
          for (const t of db.tokens.values()) {
            if (t.access_token_hash === String(params[0])) return { payload_json: t.payload_json } as T;
          }
          return null;
        }
        if (query.startsWith('SELECT payload_json FROM mcp_oauth_tokens WHERE refresh_token_hash = ?')) {
          for (const t of db.tokens.values()) {
            if (t.refresh_token_hash === String(params[0])) return { payload_json: t.payload_json } as T;
          }
          return null;
        }
        if (query.startsWith('SELECT payload_json FROM mcp_oauth_tokens WHERE id = ? AND revoked_at IS NULL')) {
          const row = db.tokens.get(String(params[0]));
          return (row && !row.revoked_at ? { payload_json: row.payload_json } : null) as T | null;
        }
        if (query.startsWith('SELECT id, payload_json FROM mcp_oauth_tokens WHERE')) {
          const hash = String(params[0]);
          const clientFilter = params.length >= 3 ? String(params[2]) : undefined;
          for (const t of db.tokens.values()) {
            if (t.revoked_at) continue;
            if (clientFilter && t.client_id !== clientFilter) continue;
            if (t.access_token_hash === hash || t.refresh_token_hash === hash) {
              return { id: t.id, payload_json: t.payload_json } as T;
            }
          }
          return null;
        }
        return null;
      },
      async all<T = Record<string, unknown>>() {
        db.checkTable(query);
        if (query.startsWith('SELECT payload_json FROM mcp_oauth_tokens WHERE revoked_at IS NULL')) {
          const nowIso = String(params[0]);
          const rows = Array.from(db.tokens.values())
            .filter((t) => !t.revoked_at && t.refresh_expires_at > nowIso)
            .sort((a, b) => b.created_at.localeCompare(a.created_at))
            .map((t) => ({ payload_json: t.payload_json }) as T);
          return { results: rows };
        }
        return { results: [] };
      },
      async run() {
        if (query.startsWith('CREATE TABLE IF NOT EXISTS')) {
          db.tablesReady = true;
          return { success: true, meta: { changes: 0 } };
        }
        db.checkTable(query);
        if (query.startsWith('INSERT INTO mcp_oauth_clients')) {
          const [client_id, payload_json, created_at] = params as [string, string, string];
          db.clients.set(client_id, { client_id, payload_json, created_at });
          return { success: true, meta: { changes: 1 } };
        }
        if (query.startsWith('DELETE FROM mcp_oauth_codes WHERE expires_at <= ?')) {
          const nowIso = String(params[0]);
          let changes = 0;
          for (const [k, v] of db.codes.entries()) {
            if (v.expires_at <= nowIso) {
              db.codes.delete(k);
              changes++;
            }
          }
          return { success: true, meta: { changes } };
        }
        if (query.startsWith('INSERT INTO mcp_oauth_codes')) {
          const [code_hash, payload_json, expires_at] = params as [string, string, string];
          db.codes.set(code_hash, { code_hash, payload_json, expires_at });
          return { success: true, meta: { changes: 1 } };
        }
        if (query.startsWith('INSERT INTO mcp_oauth_tokens')) {
          const [id, client_id, access_token_hash, refresh_token_hash, payload_json, refresh_expires_at, revoked_at, created_at] =
            params as [string, string, string, string, string, string, string | null, string];
          db.tokens.set(id, {
            id,
            client_id,
            access_token_hash,
            refresh_token_hash,
            payload_json,
            refresh_expires_at,
            revoked_at,
            created_at,
          });
          return { success: true, meta: { changes: 1 } };
        }
        if (query.startsWith('UPDATE mcp_oauth_tokens SET access_token_hash = ?')) {
          const [access_token_hash, payload_json, refresh_expires_at, id] = params as [string, string, string, string];
          const row = db.tokens.get(id);
          if (!row || row.revoked_at) return { success: true, meta: { changes: 0 } };
          db.tokens.set(id, { ...row, access_token_hash, payload_json, refresh_expires_at });
          return { success: true, meta: { changes: 1 } };
        }
        if (query.startsWith('UPDATE mcp_oauth_tokens SET payload_json = ?')) {
          const [payload_json, id] = params as [string, string];
          const row = db.tokens.get(id);
          if (!row || row.revoked_at) return { success: true, meta: { changes: 0 } };
          db.tokens.set(id, { ...row, payload_json });
          return { success: true, meta: { changes: 1 } };
        }
        if (query.startsWith('UPDATE mcp_oauth_tokens SET revoked_at = ?')) {
          const [revoked_at, payload_json, id] = params as [string, string, string];
          const row = db.tokens.get(id);
          if (!row) return { success: true, meta: { changes: 0 } };
          db.tokens.set(id, { ...row, revoked_at, payload_json });
          return { success: true, meta: { changes: 1 } };
        }
        return { success: true, meta: { changes: 0 } };
      },
    });
    return makeStmt([]);
  }

  private checkTable(query: string) {
    if (this.simulateMissingTableOnce && !query.startsWith('CREATE TABLE')) {
      this.simulateMissingTableOnce = false;
      this.tablesReady = false;
      throw new Error('D1_ERROR: no such table: mcp_oauth_clients');
    }
    if (!this.tablesReady && !query.startsWith('CREATE TABLE')) {
      throw new Error('D1_ERROR: no such table: mcp_oauth_tokens');
    }
  }
}

// Minimal fake DO SQLite storage
function createFakeDoSql(): CfSqlStorageLike {
  const clients = new Map<string, { client_id: string; payload_json: string; created_at: string }>();
  const codes = new Map<string, { code_hash: string; payload_json: string; expires_at: string }>();
  const tokens = new Map<
    string,
    {
      id: string;
      client_id: string;
      access_token_hash: string;
      refresh_token_hash: string;
      payload_json: string;
      refresh_expires_at: string;
      revoked_at: string | null;
      created_at: string;
    }
  >();

  return {
    exec(query: string, ...bindings: unknown[]) {
      const q = query.replace(/\s+/g, ' ').trim();
      let rows: Record<string, unknown>[] = [];
      if (q.startsWith('CREATE TABLE')) {
        rows = [];
      } else if (q.startsWith('INSERT INTO mcp_oauth_clients')) {
        const [client_id, payload_json, created_at] = bindings as [string, string, string];
        clients.set(client_id, { client_id, payload_json, created_at });
      } else if (q.startsWith('SELECT COUNT(*) AS cnt FROM mcp_oauth_clients')) {
        rows = [{ cnt: clients.size }];
      } else if (q.startsWith('SELECT payload_json FROM mcp_oauth_clients WHERE client_id = ?')) {
        const hit = clients.get(String(bindings[0]));
        if (hit) rows = [{ payload_json: hit.payload_json }];
      } else if (q.startsWith('DELETE FROM mcp_oauth_codes WHERE expires_at <= ?')) {
        const nowIso = String(bindings[0]);
        for (const [k, v] of codes.entries()) {
          if (v.expires_at <= nowIso) codes.delete(k);
        }
      } else if (q.startsWith('INSERT INTO mcp_oauth_codes')) {
        const [code_hash, payload_json, expires_at] = bindings as [string, string, string];
        codes.set(code_hash, { code_hash, payload_json, expires_at });
      } else if (q.startsWith('SELECT payload_json, expires_at FROM mcp_oauth_codes WHERE code_hash = ?')) {
        const hit = codes.get(String(bindings[0]));
        if (hit) rows = [{ payload_json: hit.payload_json, expires_at: hit.expires_at }];
      } else if (q.startsWith('DELETE FROM mcp_oauth_codes WHERE code_hash = ?')) {
        codes.delete(String(bindings[0]));
      } else if (q.startsWith('INSERT INTO mcp_oauth_tokens')) {
        const [id, client_id, access_token_hash, refresh_token_hash, payload_json, refresh_expires_at, revoked_at, created_at] =
          bindings as [string, string, string, string, string, string, string | null, string];
        tokens.set(id, {
          id,
          client_id,
          access_token_hash,
          refresh_token_hash,
          payload_json,
          refresh_expires_at,
          revoked_at,
          created_at,
        });
      } else if (q.startsWith('SELECT payload_json FROM mcp_oauth_tokens WHERE access_token_hash = ?')) {
        for (const t of tokens.values()) {
          if (t.access_token_hash === String(bindings[0])) rows = [{ payload_json: t.payload_json }];
        }
      } else if (q.startsWith('SELECT payload_json FROM mcp_oauth_tokens WHERE refresh_token_hash = ?')) {
        for (const t of tokens.values()) {
          if (t.refresh_token_hash === String(bindings[0])) rows = [{ payload_json: t.payload_json }];
        }
      } else if (q.startsWith('SELECT payload_json FROM mcp_oauth_tokens WHERE id = ? AND revoked_at IS NULL')) {
        const t = tokens.get(String(bindings[0]));
        if (t && !t.revoked_at) rows = [{ payload_json: t.payload_json }];
      } else if (q.startsWith('SELECT id, payload_json FROM mcp_oauth_tokens WHERE')) {
        const hash = String(bindings[0]);
        const clientFilter = bindings.length >= 3 ? String(bindings[2]) : undefined;
        for (const t of tokens.values()) {
          if (t.revoked_at) continue;
          if (clientFilter && t.client_id !== clientFilter) continue;
          if (t.access_token_hash === hash || t.refresh_token_hash === hash) {
            rows = [{ id: t.id, payload_json: t.payload_json }];
            break;
          }
        }
      } else if (q.startsWith('UPDATE mcp_oauth_tokens SET access_token_hash = ?')) {
        const [access_token_hash, payload_json, refresh_expires_at, id] = bindings as [string, string, string, string];
        const t = tokens.get(id);
        if (t && !t.revoked_at) tokens.set(id, { ...t, access_token_hash, payload_json, refresh_expires_at });
      } else if (q.startsWith('UPDATE mcp_oauth_tokens SET payload_json = ?')) {
        const [payload_json, id] = bindings as [string, string];
        const t = tokens.get(id);
        if (t && !t.revoked_at) tokens.set(id, { ...t, payload_json });
      } else if (q.startsWith('UPDATE mcp_oauth_tokens SET revoked_at = ?')) {
        const [revoked_at, payload_json, id] = bindings as [string, string, string];
        const t = tokens.get(id);
        if (t) tokens.set(id, { ...t, revoked_at, payload_json });
      } else if (q.startsWith('SELECT payload_json FROM mcp_oauth_tokens WHERE revoked_at IS NULL')) {
        const nowIso = String(bindings[0]);
        rows = Array.from(tokens.values())
          .filter((t) => !t.revoked_at && t.refresh_expires_at > nowIso)
          .sort((a, b) => b.created_at.localeCompare(a.created_at))
          .map((t) => ({ payload_json: t.payload_json }));
      }
      return {
        toArray: () => rows,
      };
    },
  };
}

describe('MCP OAuth 2.1 (RFC 9728 / RFC 8414 / RFC 7591 / PKCE / Gemini)', () => {
  it('returns 401 with RFC 9728 WWW-Authenticate on protected /mcp, supports HEAD 200, normalizes Accept, and keeps GET/DELETE 405', async () => {
    const protectedHarness = createHarness({ env: { API_AUTH_TOKEN: 'secret-token-123' } });

    const unauthPost = await protectedHarness.app.fetch(
      mcpRpc('tools/list'),
      protectedHarness.env,
    );
    expect(unauthPost.status).toBe(401);
    const wwwAuth = unauthPost.headers.get('www-authenticate') ?? '';
    expect(wwwAuth).toContain('Bearer');
    expect(wwwAuth).toContain(
      `resource_metadata="${BASE_ORIGIN}/.well-known/oauth-protected-resource/mcp"`,
    );

    const unauthHead = await protectedHarness.app.fetch(
      new Request(`${BASE_ORIGIN}/mcp`, { method: 'HEAD' }),
      protectedHarness.env,
    );
    expect(unauthHead.status).toBe(401);
    expect(unauthHead.headers.get('www-authenticate')).toContain('resource_metadata=');

    const openHarness = createHarness();
    const openHead = await openHarness.app.fetch(
      new Request(`${BASE_ORIGIN}/mcp`, { method: 'HEAD' }),
      openHarness.env,
    );
    expect(openHead.status).toBe(200);
    expect(openHead.headers.get('allow')).toContain('HEAD');
    expect(openHead.headers.get('mcp-protocol-version')).toBe('2025-06-18');

    const getRes = await openHarness.app.fetch(
      new Request(`${BASE_ORIGIN}/mcp`, { method: 'GET' }),
      openHarness.env,
    );
    expect(getRes.status).toBe(405);
    expect(getRes.headers.get('allow')).toBe('POST');

    const delRes = await openHarness.app.fetch(
      new Request(`${BASE_ORIGIN}/mcp`, { method: 'DELETE' }),
      openHarness.env,
    );
    expect(delRes.status).toBe(405);
    expect(delRes.headers.get('allow')).toBe('POST');

    // Accept: application/json only must NOT trigger 406 from Streamable HTTP transport
    const toolsList = await openHarness.app.fetch(
      mcpRpc('tools/list', {}, { Accept: 'application/json' }),
      openHarness.env,
    );
    expect(toolsList.status).toBe(200);
    const payload = (await toolsList.json()) as { result?: { tools?: unknown[] } };
    expect(payload.result?.tools?.length).toBe(29);
  });

  it('serves all 6 well-known discovery endpoints even when console passcode gate is enabled', async () => {
    const { app, env, configStore } = createHarness();
    await enablePasscode(configStore, env, 'my-console-pass-42');

    // Confirm root page is indeed gated
    const rootRes = await app.fetch(new Request(`${BASE_ORIGIN}/`), env);
    expect(rootRes.status).toBe(401);

    const prmPaths = [
      '/.well-known/oauth-protected-resource',
      '/.well-known/oauth-protected-resource/mcp',
      '/.well-known/oauth-protected-resource/mcp/',
    ];
    for (const p of prmPaths) {
      const res = await app.fetch(new Request(`${BASE_ORIGIN}${p}`), env);
      expect(res.status, p).toBe(200);
      const data = (await res.json()) as Record<string, unknown>;
      expect(data.resource).toBe(`${BASE_ORIGIN}/mcp`);
      expect(data.authorization_servers).toEqual([BASE_ORIGIN]);
      expect(data.bearer_methods_supported).toEqual(['header']);
      expect(data.scopes_supported).toEqual(['mcp', 'mcp:read']);
    }

    const asmPaths = [
      '/.well-known/oauth-authorization-server',
      '/.well-known/oauth-authorization-server/mcp',
      '/.well-known/openid-configuration',
    ];
    for (const p of asmPaths) {
      const res = await app.fetch(new Request(`${BASE_ORIGIN}${p}`), env);
      expect(res.status, p).toBe(200);
      const data = (await res.json()) as Record<string, unknown>;
      expect(data.issuer).toBe(BASE_ORIGIN);
      expect(String(data.issuer).endsWith('/')).toBe(false);
      expect(data.authorization_endpoint).toBe(`${BASE_ORIGIN}/oauth/authorize`);
      expect(data.token_endpoint).toBe(`${BASE_ORIGIN}/oauth/token`);
      expect(data.registration_endpoint).toBe(`${BASE_ORIGIN}/oauth/register`);
      expect(data.revocation_endpoint).toBe(`${BASE_ORIGIN}/oauth/revoke`);
      expect(data.code_challenge_methods_supported).toEqual(['S256']);
      expect(data.authorization_response_iss_parameter_supported).toBe(true);
      expect(data).not.toHaveProperty('agent_auth');
    }
  });

  it('completes full Gemini DCR + consent + PKCE S256 + MCP call + non-rotating refresh + revocation flow', async () => {
    const apiToken = 'admin-api-token-gemini-flow';
    const { app, env, oauthStore } = createHarness({ env: { API_AUTH_TOKEN: apiToken } });

    // 1. DCR with all 6 Google Gemini redirect URIs
    const dcr = await registerClient(app, env, {
      client_name: 'Google Gemini',
      redirect_uris: GEMINI_REDIRECT_URIS,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'client_secret_post',
      scope: 'mcp offline_access ACCESS_VIEW_MANAGE_MCP_CONTENT',
    });
    expect(dcr.res.status).toBe(201);
    const clientId = String(dcr.json.client_id);
    const clientSecret = String(dcr.json.client_secret);
    expect(clientId).toMatch(/^gw_cid_/);
    expect(clientSecret).toMatch(/^gw_cs_/);

    // Ensure client secret is stored only as SHA-256 hash
    const storedClient = await oauthStore.getClient(clientId);
    expect(storedClient?.client_secret_hash).toBe(await sha256Base64Url(clientSecret));

    // 2. GET /oauth/authorize with ~1500-char opaque state
    const { verifier, challenge } = await makePkcePair();
    const longState = `gemini_state_${'A1b2-_.~'.repeat(185)}`;
    expect(longState.length).toBeGreaterThan(1450);
    const redirectUri = GEMINI_REDIRECT_URIS[0]!;
    const authUrl = new URL(`${BASE_ORIGIN}/oauth/authorize`);
    authUrl.searchParams.set('client_id', clientId);
    authUrl.searchParams.set('redirect_uri', redirectUri);
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('state', longState);
    authUrl.searchParams.set('scope', 'mcp offline_access ACCESS_VIEW_MANAGE_MCP_CONTENT');
    authUrl.searchParams.set('code_challenge', challenge);
    authUrl.searchParams.set('code_challenge_method', 'S256');
    authUrl.searchParams.set('resource', `${BASE_ORIGIN}/mcp`);

    const getAuthRes = await app.fetch(new Request(authUrl.toString()), env);
    expect(getAuthRes.status).toBe(200);
    const csp = getAuthRes.headers.get('content-security-policy') ?? '';
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp.toLowerCase()).not.toContain('form-action');
    expect(getAuthRes.headers.get('x-frame-options')).toBe('DENY');

    const html = await getAuthRes.text();
    const { cookiePair, csrf } = extractCsrfFromAuthorizeResponse(getAuthRes, html);
    expect(html).toContain('Google Gemini');
    expect(html).toContain('API_AUTH_TOKEN');

    // 3. POST /oauth/authorize approving with API_AUTH_TOKEN
    const postAuthRes = await app.fetch(
      formPost(
        `${BASE_ORIGIN}/oauth/authorize`,
        {
          action: 'approve',
          permission_mode: 'full',
          credential: apiToken,
          csrf,
          client_id: clientId,
          redirect_uri: redirectUri,
          response_type: 'code',
          state: longState,
          scope: 'mcp offline_access ACCESS_VIEW_MANAGE_MCP_CONTENT',
          code_challenge: challenge,
          code_challenge_method: 'S256',
          resource: `${BASE_ORIGIN}/mcp`,
        },
        { Cookie: cookiePair },
      ),
      env,
    );
    expect(postAuthRes.status).toBe(302);
    const location = new URL(postAuthRes.headers.get('location')!);
    expect(location.origin + location.pathname).toBe(redirectUri);
    const code = location.searchParams.get('code') ?? '';
    expect(code.startsWith(OAUTH_CODE_PREFIX)).toBe(true);
    expect(location.searchParams.get('state')).toBe(longState);
    expect(location.searchParams.get('iss')).toBe(BASE_ORIGIN);

    // 4. Token exchange
    const tokenRes = await app.fetch(
      formPost(`${BASE_ORIGIN}/oauth/token`, {
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectUri,
        client_id: clientId,
        client_secret: clientSecret,
        code_verifier: verifier,
        resource: `${BASE_ORIGIN}/mcp`,
      }),
      env,
    );
    expect(tokenRes.status).toBe(200);
    const tokens = (await tokenRes.json()) as {
      access_token: string;
      refresh_token: string;
      token_type: string;
      expires_in: number;
      scope: string;
    };
    expect(tokens.access_token.startsWith(OAUTH_ACCESS_TOKEN_PREFIX)).toBe(true);
    expect(tokens.refresh_token.startsWith(OAUTH_REFRESH_TOKEN_PREFIX)).toBe(true);
    expect(tokens.token_type).toBe('Bearer');
    expect(tokens.expires_in).toBe(3600);
    expect(tokens.scope).toContain('mcp');

    // 5. Call /mcp tools/list using OAuth Bearer token + JSON-only Accept
    const mcpRes = await app.fetch(
      mcpRpc(
        'tools/list',
        {},
        {
          Authorization: `Bearer ${tokens.access_token}`,
          Accept: 'application/json',
        },
      ),
      env,
    );
    expect(mcpRes.status).toBe(200);
    const toolsPayload = (await mcpRes.json()) as { result?: { tools?: unknown[] } };
    expect(toolsPayload.result?.tools?.length).toBe(29);

    // 6. Refresh token returns EXACT SAME refresh_token and invalidates previous access_token
    const refreshRes = await app.fetch(
      formPost(`${BASE_ORIGIN}/oauth/token`, {
        grant_type: 'refresh_token',
        refresh_token: tokens.refresh_token,
        client_id: clientId,
        client_secret: clientSecret,
      }),
      env,
    );
    expect(refreshRes.status).toBe(200);
    const refreshed = (await refreshRes.json()) as {
      access_token: string;
      refresh_token: string;
    };
    expect(refreshed.refresh_token).toBe(tokens.refresh_token);
    expect(refreshed.access_token).not.toBe(tokens.access_token);

    const oldTokRes = await app.fetch(
      mcpRpc('tools/list', {}, { Authorization: `Bearer ${tokens.access_token}` }),
      env,
    );
    expect(oldTokRes.status).toBe(401);
    expect(oldTokRes.headers.get('www-authenticate')).toContain('error="invalid_token"');

    const newTokRes = await app.fetch(
      mcpRpc('tools/list', {}, { Authorization: `Bearer ${refreshed.access_token}` }),
      env,
    );
    expect(newTokRes.status).toBe(200);

    // 7. RFC 7009 revoke kills both access & refresh tokens
    const revokeRes = await app.fetch(
      formPost(`${BASE_ORIGIN}/oauth/revoke`, {
        token: refreshed.refresh_token,
        client_id: clientId,
        client_secret: clientSecret,
      }),
      env,
    );
    expect(revokeRes.status).toBe(200);
    expect(await revokeRes.json()).toEqual({ revoked: true });

    const afterRevokeMcp = await app.fetch(
      mcpRpc('tools/list', {}, { Authorization: `Bearer ${refreshed.access_token}` }),
      env,
    );
    expect(afterRevokeMcp.status).toBe(401);

    const afterRevokeRefresh = await app.fetch(
      formPost(`${BASE_ORIGIN}/oauth/token`, {
        grant_type: 'refresh_token',
        refresh_token: tokens.refresh_token,
        client_id: clientId,
        client_secret: clientSecret,
      }),
      env,
    );
    expect(afterRevokeRefresh.status).toBe(400);
  });

  it('supports console passcode, existing passcode session cookie, rate limiting, and no-credential warning mode', async () => {
    const { app, env, configStore } = createHarness();
    const { secret } = await enablePasscode(configStore, env, 'correct-horse-99');

    const dcr = await registerClient(app, env, {
      client_name: 'Claude',
      redirect_uris: ['https://claude.ai/api/mcp/auth_callback'],
      token_endpoint_auth_method: 'none',
    });
    const clientId = String(dcr.json.client_id);
    const { challenge } = await makePkcePair();
    const redirectUri = 'https://claude.ai/api/mcp/auth_callback';
    const baseQuery = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      state: 's1',
      code_challenge: challenge,
      code_challenge_method: 'S256',
    });

    // A. Valid passcode via form input
    const g1 = await app.fetch(new Request(`${BASE_ORIGIN}/oauth/authorize?${baseQuery}`), env);
    const c1 = extractCsrfFromAuthorizeResponse(g1, await g1.text());
    const p1 = await app.fetch(
      formPost(
        `${BASE_ORIGIN}/oauth/authorize`,
        { ...Object.fromEntries(baseQuery), action: 'approve', credential: 'correct-horse-99', csrf: c1.csrf },
        { Cookie: c1.cookiePair, 'CF-Connecting-IP': '198.51.100.2' },
      ),
      env,
    );
    expect(p1.status).toBe(302);
    expect(new URL(p1.headers.get('location')!).searchParams.get('code')).toMatch(/^gw_oc_/);

    // B. Existing console passcode session cookie -> 1-click approve without credential
    const session = await issuePasscodeSessionToken(secret, 7);
    const g2 = await app.fetch(
      new Request(`${BASE_ORIGIN}/oauth/authorize?${baseQuery}`, {
        headers: { Cookie: `${PASSCODE_SESSION_COOKIE}=${encodeURIComponent(session.token)}` },
      }),
      env,
    );
    const g2Html = await g2.text();
    expect(g2Html).toContain('免验会话');
    const c2 = extractCsrfFromAuthorizeResponse(g2, g2Html);
    const p2 = await app.fetch(
      formPost(
        `${BASE_ORIGIN}/oauth/authorize`,
        { ...Object.fromEntries(baseQuery), action: 'approve', csrf: c2.csrf },
        { Cookie: `${c2.cookiePair}; ${PASSCODE_SESSION_COOKIE}=${encodeURIComponent(session.token)}` },
      ),
      env,
    );
    expect(p2.status).toBe(302);

    // C. Rate-limit lockout after 5 bad credentials from same IP
    for (let attempt = 1; attempt <= 5; attempt++) {
      const g = await app.fetch(new Request(`${BASE_ORIGIN}/oauth/authorize?${baseQuery}`), env);
      const { cookiePair, csrf } = extractCsrfFromAuthorizeResponse(g, await g.text());
      const res = await app.fetch(
        formPost(
          `${BASE_ORIGIN}/oauth/authorize`,
          { ...Object.fromEntries(baseQuery), action: 'approve', credential: 'wrong-pass', csrf },
          { Cookie: cookiePair, 'CF-Connecting-IP': '198.51.100.55' },
        ),
        env,
      );
      expect(res.status).toBe(attempt < 5 ? 401 : 429);
    }

    // D. No credential configured -> renders amber warning and permits 1-click approve
    const open = createHarness();
    const dcrOpen = await registerClient(open.app, open.env, {
      client_name: 'Open Client',
      redirect_uris: ['https://chatgpt.com/connector_platform_oauth_redirect'],
      token_endpoint_auth_method: 'none',
    });
    const openQuery = new URLSearchParams({
      client_id: String(dcrOpen.json.client_id),
      redirect_uri: 'https://chatgpt.com/connector_platform_oauth_redirect',
      response_type: 'code',
      state: 'open-st',
      code_challenge: challenge,
      code_challenge_method: 'S256',
    });
    const gOpen = await open.app.fetch(new Request(`${BASE_ORIGIN}/oauth/authorize?${openQuery}`), open.env);
    const openHtml = await gOpen.text();
    expect(openHtml).toContain('当前未设置控制台口令或 API_AUTH_TOKEN');
    const cOpen = extractCsrfFromAuthorizeResponse(gOpen, openHtml);
    const pOpen = await open.app.fetch(
      formPost(
        `${BASE_ORIGIN}/oauth/authorize`,
        { ...Object.fromEntries(openQuery), action: 'approve', csrf: cOpen.csrf },
        { Cookie: cOpen.cookiePair },
      ),
      open.env,
    );
    expect(pOpen.status).toBe(302);
  });

  it('supports public PKCE, client_secret_basic, readonly mcp:read enforcement, and rejects invalid requests', async () => {
    const apiToken = 'admin-secret-xyz';
    const { app, env } = createHarness({ env: { API_AUTH_TOKEN: apiToken } });

    // Invalid redirect URIs rejected at DCR
    expect(validateRedirectUri('http://evil.example/cb')).toBeNull();
    expect(validateRedirectUri('javascript:alert(1)')).toBeNull();
    expect(validateRedirectUri('https://example.com/cb#frag')).toBeNull();
    expect(validateRedirectUri('http://127.0.0.1:8787/cb')).toBe('http://127.0.0.1:8787/cb');

    const badDcr = await registerClient(app, env, {
      redirect_uris: ['http://evil.example/cb'],
    });
    expect(badDcr.res.status).toBe(400);

    // Public client + XSS escaping in client_name + deny flow
    const pubDcr = await registerClient(app, env, {
      client_name: '<script>alert(1)</script>',
      redirect_uris: ['https://chatgpt.com/cb'],
      token_endpoint_auth_method: 'none',
    });
    const pubId = String(pubDcr.json.client_id);
    expect(pubDcr.json.client_secret).toBeUndefined();

    const { verifier, challenge } = await makePkcePair();

    // redirect_uri mismatch -> 400 HTML (no redirect)
    const mismatchRes = await app.fetch(
      new Request(
        `${BASE_ORIGIN}/oauth/authorize?client_id=${pubId}&redirect_uri=${encodeURIComponent('https://evil.example/cb')}&response_type=code&code_challenge=${challenge}&code_challenge_method=S256`,
      ),
      env,
    );
    expect(mismatchRes.status).toBe(400);
    expect(mismatchRes.headers.get('location')).toBeNull();

    // plain PKCE rejected
    const plainRes = await app.fetch(
      new Request(
        `${BASE_ORIGIN}/oauth/authorize?client_id=${pubId}&redirect_uri=${encodeURIComponent('https://chatgpt.com/cb')}&response_type=code&code_challenge=${challenge}&code_challenge_method=plain`,
      ),
      env,
    );
    expect(plainRes.status).toBe(400);

    // invalid resource rejected
    const badResUrl = await app.fetch(
      new Request(
        `${BASE_ORIGIN}/oauth/authorize?client_id=${pubId}&redirect_uri=${encodeURIComponent('https://chatgpt.com/cb')}&response_type=code&code_challenge=${challenge}&code_challenge_method=S256&resource=${encodeURIComponent('https://other.example.com/mcp')}`,
      ),
      env,
    );
    expect(badResUrl.status).toBe(400);

    // Consent HTML escapes XSS
    const gPub = await app.fetch(
      new Request(
        `${BASE_ORIGIN}/oauth/authorize?client_id=${pubId}&redirect_uri=${encodeURIComponent('https://chatgpt.com/cb')}&response_type=code&state=st1&scope=mcp:read&code_challenge=${challenge}&code_challenge_method=S256`,
      ),
      env,
    );
    const pubHtml = await gPub.text();
    expect(pubHtml).not.toContain('<script>alert(1)</script>');
    expect(pubHtml).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    const cPub = extractCsrfFromAuthorizeResponse(gPub, pubHtml);

    // CSRF mismatch -> 403
    const badCsrf = await app.fetch(
      formPost(
        `${BASE_ORIGIN}/oauth/authorize`,
        {
          action: 'approve',
          credential: apiToken,
          csrf: 'wrong-csrf',
          client_id: pubId,
          redirect_uri: 'https://chatgpt.com/cb',
          response_type: 'code',
          state: 'st1',
          scope: 'mcp:read',
          code_challenge: challenge,
          code_challenge_method: 'S256',
        },
        { Cookie: cPub.cookiePair },
      ),
      env,
    );
    expect(badCsrf.status).toBe(403);

    // Deny redirects with access_denied
    const denyRes = await app.fetch(
      formPost(
        `${BASE_ORIGIN}/oauth/authorize`,
        {
          action: 'deny',
          csrf: cPub.csrf,
          client_id: pubId,
          redirect_uri: 'https://chatgpt.com/cb',
          response_type: 'code',
          state: 'deny-state',
          scope: 'mcp:read',
          code_challenge: challenge,
          code_challenge_method: 'S256',
        },
        { Cookie: cPub.cookiePair },
      ),
      env,
    );
    expect(denyRes.status).toBe(302);
    const denyLoc = new URL(denyRes.headers.get('location')!);
    expect(denyLoc.searchParams.get('error')).toBe('access_denied');
    expect(denyLoc.searchParams.get('state')).toBe('deny-state');
    expect(denyLoc.searchParams.get('iss')).toBe(BASE_ORIGIN);

    // Approve readonly grant
    const gRo = await app.fetch(
      new Request(
        `${BASE_ORIGIN}/oauth/authorize?client_id=${pubId}&redirect_uri=${encodeURIComponent('https://chatgpt.com/cb')}&response_type=code&state=ro1&scope=mcp:read&code_challenge=${challenge}&code_challenge_method=S256`,
      ),
      env,
    );
    const cRo = extractCsrfFromAuthorizeResponse(gRo, await gRo.text());
    const pRo = await app.fetch(
      formPost(
        `${BASE_ORIGIN}/oauth/authorize`,
        {
          action: 'approve',
          permission_mode: 'readonly',
          credential: apiToken,
          csrf: cRo.csrf,
          client_id: pubId,
          redirect_uri: 'https://chatgpt.com/cb',
          response_type: 'code',
          state: 'ro1',
          scope: 'mcp:read',
          code_challenge: challenge,
          code_challenge_method: 'S256',
        },
        { Cookie: cRo.cookiePair },
      ),
      env,
    );
    const roCode = new URL(pRo.headers.get('location')!).searchParams.get('code')!;

    // Wrong PKCE verifier fails (and consumes the single-use code)
    const wrongPkce = await app.fetch(
      formPost(`${BASE_ORIGIN}/oauth/token`, {
        grant_type: 'authorization_code',
        code: roCode,
        redirect_uri: 'https://chatgpt.com/cb',
        client_id: pubId,
        code_verifier: 'wrong-verifier-value-that-is-over-43-characters-long',
      }),
      env,
    );
    expect(wrongPkce.status).toBe(400);

    // Replaying consumed code with right verifier also fails
    const replayRes = await app.fetch(
      formPost(`${BASE_ORIGIN}/oauth/token`, {
        grant_type: 'authorization_code',
        code: roCode,
        redirect_uri: 'https://chatgpt.com/cb',
        client_id: pubId,
        code_verifier: verifier,
      }),
      env,
    );
    expect(replayRes.status).toBe(400);

    // Obtain a fresh readonly token
    const gRo2 = await app.fetch(
      new Request(
        `${BASE_ORIGIN}/oauth/authorize?client_id=${pubId}&redirect_uri=${encodeURIComponent('https://chatgpt.com/cb')}&response_type=code&state=ro2&scope=mcp:read&code_challenge=${challenge}&code_challenge_method=S256`,
      ),
      env,
    );
    const cRo2 = extractCsrfFromAuthorizeResponse(gRo2, await gRo2.text());
    const pRo2 = await app.fetch(
      formPost(
        `${BASE_ORIGIN}/oauth/authorize`,
        {
          action: 'approve',
          permission_mode: 'readonly',
          credential: apiToken,
          csrf: cRo2.csrf,
          client_id: pubId,
          redirect_uri: 'https://chatgpt.com/cb',
          response_type: 'code',
          state: 'ro2',
          scope: 'mcp:read',
          code_challenge: challenge,
          code_challenge_method: 'S256',
        },
        { Cookie: cRo2.cookiePair },
      ),
      env,
    );
    const roCode2 = new URL(pRo2.headers.get('location')!).searchParams.get('code')!;
    const roTokRes = await app.fetch(
      formPost(`${BASE_ORIGIN}/oauth/token`, {
        grant_type: 'authorization_code',
        code: roCode2,
        redirect_uri: 'https://chatgpt.com/cb',
        client_id: pubId,
        code_verifier: verifier,
      }),
      env,
    );
    expect(roTokRes.status).toBe(200);
    const roTok = (await roTokRes.json()) as { access_token: string; scope: string };
    expect(roTok.scope).toBe('mcp:read');

    // Readonly OAuth token cannot call write tool add_triplet
    const writeCall = await app.fetch(
      mcpRpc(
        'tools/call',
        {
          name: 'add_triplet',
          arguments: {
            source_node_name: 'Alice',
            edge_name: 'KNOWS',
            target_node_name: 'Bob',
            fact: 'Alice knows Bob',
          },
        },
        { Authorization: `Bearer ${roTok.access_token}` },
      ),
      env,
    );
    expect(writeCall.status).toBe(200);
    const writeBody = (await writeCall.json()) as {
      result?: { isError?: boolean; content?: Array<{ text?: string }> };
    };
    expect(writeBody.result?.isError).toBe(true);
    expect(writeBody.result?.content?.[0]?.text ?? '').toMatch(/readonly|只读|权限/i);

    // client_secret_basic with URL-encoded credentials
    const basicDcr = await registerClient(app, env, {
      client_name: 'Basic Client',
      redirect_uris: ['https://gemini.google.com/oauth/callback'],
      token_endpoint_auth_method: 'client_secret_basic',
    });
    const bId = String(basicDcr.json.client_id);
    const bSecret = String(basicDcr.json.client_secret);
    const gB = await app.fetch(
      new Request(
        `${BASE_ORIGIN}/oauth/authorize?client_id=${bId}&redirect_uri=${encodeURIComponent('https://gemini.google.com/oauth/callback')}&response_type=code&code_challenge=${challenge}&code_challenge_method=S256`,
      ),
      env,
    );
    const cB = extractCsrfFromAuthorizeResponse(gB, await gB.text());
    const pB = await app.fetch(
      formPost(
        `${BASE_ORIGIN}/oauth/authorize`,
        {
          action: 'approve',
          credential: apiToken,
          csrf: cB.csrf,
          client_id: bId,
          redirect_uri: 'https://gemini.google.com/oauth/callback',
          response_type: 'code',
          code_challenge: challenge,
          code_challenge_method: 'S256',
        },
        { Cookie: cB.cookiePair },
      ),
      env,
    );
    const bCode = new URL(pB.headers.get('location')!).searchParams.get('code')!;
    const basicHeader = `Basic ${btoa(`${encodeURIComponent(bId)}:${encodeURIComponent(bSecret)}`)}`;
    const basicTok = await app.fetch(
      formPost(
        `${BASE_ORIGIN}/oauth/token`,
        {
          grant_type: 'authorization_code',
          code: bCode,
          redirect_uri: 'https://gemini.google.com/oauth/callback',
          code_verifier: verifier,
        },
        { Authorization: basicHeader },
      ),
      env,
    );
    expect(basicTok.status).toBe(200);
  });

  it('exposes admin /api/oauth/grants list and revoke endpoints and blocks revoked tokens immediately', async () => {
    const apiToken = 'admin-grants-token';
    const { app, env } = createHarness({ env: { API_AUTH_TOKEN: apiToken } });

    const dcr = await registerClient(app, env, {
      client_name: 'Google Gemini',
      redirect_uris: [GEMINI_REDIRECT_URIS[0]!],
      token_endpoint_auth_method: 'none',
    });
    const clientId = String(dcr.json.client_id);
    const { verifier, challenge } = await makePkcePair();
    const g = await app.fetch(
      new Request(
        `${BASE_ORIGIN}/oauth/authorize?client_id=${clientId}&redirect_uri=${encodeURIComponent(GEMINI_REDIRECT_URIS[0]!)}&response_type=code&code_challenge=${challenge}&code_challenge_method=S256`,
      ),
      env,
    );
    const c = extractCsrfFromAuthorizeResponse(g, await g.text());
    const p = await app.fetch(
      formPost(
        `${BASE_ORIGIN}/oauth/authorize`,
        {
          action: 'approve',
          credential: apiToken,
          csrf: c.csrf,
          client_id: clientId,
          redirect_uri: GEMINI_REDIRECT_URIS[0]!,
          response_type: 'code',
          code_challenge: challenge,
          code_challenge_method: 'S256',
        },
        { Cookie: c.cookiePair },
      ),
      env,
    );
    const code = new URL(p.headers.get('location')!).searchParams.get('code')!;
    const tokRes = await app.fetch(
      formPost(`${BASE_ORIGIN}/oauth/token`, {
        grant_type: 'authorization_code',
        code,
        redirect_uri: GEMINI_REDIRECT_URIS[0]!,
        client_id: clientId,
        code_verifier: verifier,
      }),
      env,
    );
    const tok = (await tokRes.json()) as { access_token: string };

    // Unauthenticated call to /api/oauth/grants fails with 401
    const unauthList = await app.fetch(new Request(`${BASE_ORIGIN}/api/oauth/grants`), env);
    expect(unauthList.status).toBe(401);

    // Admin lists active grants without leaking hashes/tokens
    const listRes = await app.fetch(
      new Request(`${BASE_ORIGIN}/api/oauth/grants`, {
        headers: { Authorization: `Bearer ${apiToken}` },
      }),
      env,
    );
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as { grants: Array<Record<string, unknown>> };
    expect(listBody.grants).toHaveLength(1);
    const grant = listBody.grants[0]!;
    expect(grant.app_label).toBe('Google Gemini');
    expect(grant).not.toHaveProperty('access_token_hash');
    expect(grant).not.toHaveProperty('refresh_token_hash');

    // Admin revokes grant
    const delRes = await app.fetch(
      new Request(`${BASE_ORIGIN}/api/oauth/grants/${String(grant.id)}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${apiToken}` },
      }),
      env,
    );
    expect(delRes.status).toBe(200);
    expect(await delRes.json()).toEqual({ status: 'ok', revoked: true });

    // Token stops working immediately
    const postRevoke = await app.fetch(
      mcpRpc('tools/list', {}, { Authorization: `Bearer ${tok.access_token}` }),
      env,
    );
    expect(postRevoke.status).toBe(401);
  });

  it('persists OAuth records cleanly in D1McpOAuthStore (no exec, self-heal, atomic consume) and DurableObjectSqlOAuthStore', async () => {
    const fakeD1 = new FakeOAuthD1();
    const d1Store = new D1McpOAuthStore(fakeD1);

    await d1Store.saveClient({
      client_id: 'gw_cid_test1',
      client_name: 'Gemini',
      client_secret_hash: null,
      redirect_uris: [GEMINI_REDIRECT_URIS[0]!],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      scope: 'mcp offline_access',
      created_at: new Date().toISOString(),
    });
    expect(fakeD1.execCalls).toHaveLength(0);
    const ddlCalls = fakeD1.prepareSqls.filter((q) => q.startsWith('CREATE TABLE IF NOT EXISTS'));
    expect(ddlCalls).toHaveLength(3);

    // Simulate missing table self-heal on read
    fakeD1.simulateMissingTableOnce = true;
    expect(await d1Store.getClient('gw_cid_test1')).toMatchObject({ client_id: 'gw_cid_test1' });

    const futureIso = new Date(Date.now() + 300_000).toISOString();
    await d1Store.saveAuthorizationCode({
      code_hash: 'hash_code_1',
      client_id: 'gw_cid_test1',
      redirect_uri: GEMINI_REDIRECT_URIS[0]!,
      code_challenge: 'chal',
      code_challenge_method: 'S256',
      scope: 'mcp',
      role: 'admin',
      resource: `${BASE_ORIGIN}/mcp`,
      created_at: new Date().toISOString(),
      expires_at: futureIso,
    });
    // First consume returns record; second returns null (atomic DELETE ... RETURNING)
    expect(await d1Store.consumeAuthorizationCode('hash_code_1')).not.toBeNull();
    expect(await d1Store.consumeAuthorizationCode('hash_code_1')).toBeNull();

    const longFutureIso = new Date(Date.now() + 86_400_000).toISOString();
    await d1Store.saveToken({
      id: 'tok-d1-1',
      client_id: 'gw_cid_test1',
      client_name: 'Gemini',
      app_label: 'Google Gemini',
      access_token_hash: 'acc_1',
      refresh_token_hash: 'ref_1',
      scope: 'mcp',
      role: 'admin',
      resource: `${BASE_ORIGIN}/mcp`,
      access_expires_at: futureIso,
      refresh_expires_at: longFutureIso,
      created_at: new Date().toISOString(),
      last_used_at: null,
      revoked_at: null,
    });
    const rotated = await d1Store.rotateAccessToken({
      id: 'tok-d1-1',
      nextAccessTokenHash: 'acc_2',
      nextAccessExpiresAt: longFutureIso,
      nextRefreshExpiresAt: longFutureIso,
      lastUsedAt: new Date().toISOString(),
    });
    expect(rotated?.access_token_hash).toBe('acc_2');
    expect(await d1Store.listActiveTokens()).toHaveLength(1);
    expect(await d1Store.revokeTokenById('tok-d1-1')).toBe(true);
    expect(await d1Store.listActiveTokens()).toHaveLength(0);

    // DurableObjectSqlOAuthStore + DurableObjectMcpOAuthStore RPC roundtrip
    const sqlStore = new DurableObjectSqlOAuthStore(createFakeDoSql());
    const fakeNs = {
      idFromName: (name: string) => ({ name } as unknown as DurableObjectId),
      get: () =>
        ({
          fetch: async (_url: string, init?: RequestInit) => {
            const payload = JSON.parse(String(init?.body ?? '{}')) as OAuthDoRpcPayload;
            return Response.json(sqlStore.handleRpcSync(payload));
          },
        }) as unknown as DurableObjectStub,
    } as unknown as DurableObjectNamespace;
    const doStore = new DurableObjectMcpOAuthStore(fakeNs);
    await doStore.saveClient({
      client_id: 'gw_cid_do1',
      client_name: 'DO Gemini',
      client_secret_hash: null,
      redirect_uris: [GEMINI_REDIRECT_URIS[0]!],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      scope: 'mcp',
      created_at: new Date().toISOString(),
    });
    expect((await doStore.getClient('gw_cid_do1'))?.client_name).toBe('DO Gemini');
    await doStore.saveToken({
      id: 'tok-do-1',
      client_id: 'gw_cid_do1',
      client_name: 'DO Gemini',
      app_label: 'Google Gemini',
      access_token_hash: 'do_acc_1',
      refresh_token_hash: 'do_ref_1',
      scope: 'mcp',
      role: 'admin',
      resource: `${BASE_ORIGIN}/mcp`,
      access_expires_at: futureIso,
      refresh_expires_at: longFutureIso,
      created_at: new Date().toISOString(),
      last_used_at: null,
      revoked_at: null,
    });
    expect(await doStore.listActiveTokens()).toHaveLength(1);
    expect(await doStore.revokeTokenByHash('do_ref_1', 'gw_cid_do1')).toBe(true);
    expect(await doStore.listActiveTokens()).toHaveLength(0);
  });
});
