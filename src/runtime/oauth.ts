/**
 * Built-in standard MCP OAuth 2.1 Authorization Server & Resource Metadata support:
 * - RFC 9728 Protected Resource Metadata (`/.well-known/oauth-protected-resource[/mcp]`)
 * - RFC 8414 / OIDC Authorization Server Metadata (`/.well-known/oauth-authorization-server`, `/.well-known/openid-configuration`)
 * - RFC 7591 Dynamic Client Registration (`POST /oauth/register`)
 * - OAuth 2.1 Authorization Code + PKCE S256 (`GET/POST /oauth/authorize`, `POST /oauth/token`)
 * - RFC 9207 `iss` parameter on authorization responses
 * - RFC 8707 `resource` indicator validation
 * - Persistent Refresh Tokens (non-rotating for Google Gemini Connected Apps compatibility)
 * - RFC 7009 Token Revocation (`POST /oauth/revoke`)
 *
 * Security invariants:
 * - Client secrets, authorization codes, access tokens, and refresh tokens are persisted
 *   strictly as SHA-256 base64url digests (never plaintext).
 * - `/oauth/authorize` omits CSP `form-action` so multi-hop relay redirects through
 *   Google's `oauth-redirect.googleusercontent.com` to `gemini.google.com` are not blocked.
 * - All user-controlled strings rendered on HTML consent/error pages are strictly HTML-escaped.
 */

import type { Hono } from 'hono';
import type { D1DatabaseLike, Env } from '../types/env.js';
import { type AuthCheckResult, constantTimeEqual } from './auth.js';
import {
  checkPasscodeRateLimit,
  clearPasscodeRateLimit,
  recordPasscodeFailure,
  resolveEffectiveEnv,
  type StoredRuntimeConfig,
} from './config-store.js';
import type { CfSqlStorageLike } from './group-queue.js';
import {
  extractPasscodeSessionToken,
  verifyConsolePasscode,
  verifyPasscodeSessionToken,
} from './passcode.js';
import type { ServiceOverrides } from './service.js';

export const OAUTH_CLIENT_ID_PREFIX = 'gw_cid_';
export const OAUTH_CLIENT_SECRET_PREFIX = 'gw_cs_';
export const OAUTH_CODE_PREFIX = 'gw_oc_';
export const OAUTH_ACCESS_TOKEN_PREFIX = 'gw_oa_';
export const OAUTH_REFRESH_TOKEN_PREFIX = 'gw_or_';

export const OAUTH_CODE_TTL_SECONDS = 300; // 5 minutes
export const OAUTH_ACCESS_TOKEN_TTL_SECONDS = 3600; // 1 hour
export const OAUTH_REFRESH_TOKEN_TTL_SECONDS = 180 * 86_400; // 180 days sliding
export const MAX_OAUTH_CLIENTS = 100;

const OAUTH_CSRF_COOKIE = 'graphiti_oauth_csrf';
const OAUTH_DCR_MAX_PER_WINDOW = 20;
const OAUTH_AUTH_IP_MAX = 5;
const OAUTH_AUTH_GLOBAL_MAX = 25;
const OAUTH_GLOBAL_AUTH_KEY = '__global_oauth_auth__';
const RUNTIME_CONFIG_DO_NAME = '__runtime_config__';
const LAST_USED_TOUCH_INTERVAL_MS = 5 * 60_000;
const MAX_STATE_LENGTH = 4096;
const MAX_REDIRECT_URIS = 10;
const MAX_REDIRECT_URI_LENGTH = 512;
const GEMINI_COMPAT_SCOPE = 'ACCESS_VIEW_MANAGE_MCP_CONTENT';

export type OAuthTokenEndpointAuthMethod = 'client_secret_post' | 'client_secret_basic' | 'none';
export type OAuthGrantedRole = 'admin' | 'readonly';

export interface StoredOAuthClient {
  client_id: string;
  client_name: string;
  client_secret_hash: string | null;
  redirect_uris: string[];
  grant_types: string[];
  response_types: string[];
  token_endpoint_auth_method: OAuthTokenEndpointAuthMethod;
  scope: string;
  created_at: string;
}

export interface StoredOAuthCode {
  code_hash: string;
  client_id: string;
  redirect_uri: string;
  code_challenge: string | null;
  code_challenge_method: string | null;
  scope: string;
  role: OAuthGrantedRole;
  resource: string;
  created_at: string;
  expires_at: string;
}

export interface StoredOAuthToken {
  id: string;
  client_id: string;
  client_name: string;
  app_label: string;
  access_token_hash: string;
  refresh_token_hash: string;
  scope: string;
  role: OAuthGrantedRole;
  resource: string;
  access_expires_at: string;
  refresh_expires_at: string;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
}

export interface PublicOAuthGrant {
  id: string;
  client_id: string;
  client_name: string;
  app_label: string;
  scope: string;
  role: OAuthGrantedRole;
  resource: string;
  access_expires_at: string;
  refresh_expires_at: string;
  created_at: string;
  last_used_at: string | null;
}

export interface RotateAccessTokenParams {
  id: string;
  nextAccessTokenHash: string;
  nextAccessExpiresAt: string;
  nextRefreshExpiresAt: string;
  lastUsedAt: string;
}

export interface McpOAuthStore {
  saveClient(client: StoredOAuthClient): Promise<void>;
  getClient(clientId: string): Promise<StoredOAuthClient | null>;
  saveAuthorizationCode(code: StoredOAuthCode): Promise<void>;
  consumeAuthorizationCode(codeHash: string): Promise<StoredOAuthCode | null>;
  saveToken(token: StoredOAuthToken): Promise<void>;
  getTokenByAccessHash(accessTokenHash: string): Promise<StoredOAuthToken | null>;
  getTokenByRefreshHash(refreshTokenHash: string): Promise<StoredOAuthToken | null>;
  rotateAccessToken(params: RotateAccessTokenParams): Promise<StoredOAuthToken | null>;
  touchTokenLastUsed(id: string, lastUsedAt: string): Promise<void>;
  revokeTokenByHash(tokenHash: string, clientId?: string): Promise<boolean>;
  revokeTokenById(id: string): Promise<boolean>;
  listActiveTokens(): Promise<PublicOAuthGrant[]>;
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function utf8ToBuffer(text: string): Uint8Array<ArrayBuffer> {
  const encoded = new TextEncoder().encode(text);
  const buffer = new ArrayBuffer(encoded.byteLength);
  const out = new Uint8Array(buffer);
  out.set(encoded);
  return out;
}

function randomBase64Url(byteLength: number): string {
  const buffer = new ArrayBuffer(byteLength);
  const bytes = new Uint8Array(buffer);
  crypto.getRandomValues(bytes);
  return toBase64Url(bytes);
}

export async function sha256Base64Url(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', utf8ToBuffer(value));
  return toBase64Url(new Uint8Array(digest));
}

function generateOAuthSecretValue(prefix: string, bytes = 32): string {
  return `${prefix}${randomBase64Url(bytes)}`;
}

function toPublicOAuthGrant(token: StoredOAuthToken): PublicOAuthGrant {
  return {
    id: token.id,
    client_id: token.client_id,
    client_name: token.client_name,
    app_label: token.app_label,
    scope: token.scope,
    role: token.role,
    resource: token.resource,
    access_expires_at: token.access_expires_at,
    refresh_expires_at: token.refresh_expires_at,
    created_at: token.created_at,
    last_used_at: token.last_used_at,
  };
}

function isMissingTableError(err: unknown): boolean {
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

function parseJsonSafe<T>(raw: unknown): T | null {
  if (typeof raw !== 'string') return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// 1. In-memory OAuth store (for unit tests and local fallback)
// ---------------------------------------------------------------------------

export class InMemoryMcpOAuthStore implements McpOAuthStore {
  private readonly clients = new Map<string, StoredOAuthClient>();
  private readonly codes = new Map<string, StoredOAuthCode>();
  private readonly tokens = new Map<string, StoredOAuthToken>();

  async saveClient(client: StoredOAuthClient): Promise<void> {
    this.clients.set(client.client_id, { ...client, redirect_uris: [...client.redirect_uris] });
    this.pruneOldClients();
  }

  private pruneOldClients(): void {
    if (this.clients.size <= MAX_OAUTH_CLIENTS) return;
    const activeClientIds = new Set<string>();
    const nowIso = new Date().toISOString();
    for (const tok of this.tokens.values()) {
      if (!tok.revoked_at && tok.refresh_expires_at > nowIso) {
        activeClientIds.add(tok.client_id);
      }
    }
    const candidates = Array.from(this.clients.values())
      .filter((c) => !activeClientIds.has(c.client_id))
      .sort((a, b) => a.created_at.localeCompare(b.created_at));
    for (const c of candidates) {
      if (this.clients.size <= MAX_OAUTH_CLIENTS) break;
      this.clients.delete(c.client_id);
    }
  }

  async getClient(clientId: string): Promise<StoredOAuthClient | null> {
    const found = this.clients.get(clientId);
    return found ? { ...found, redirect_uris: [...found.redirect_uris] } : null;
  }

  async saveAuthorizationCode(code: StoredOAuthCode): Promise<void> {
    const nowIso = new Date().toISOString();
    for (const [k, v] of this.codes.entries()) {
      if (v.expires_at <= nowIso) this.codes.delete(k);
    }
    this.codes.set(code.code_hash, { ...code });
  }

  async consumeAuthorizationCode(codeHash: string): Promise<StoredOAuthCode | null> {
    const found = this.codes.get(codeHash);
    if (!found) return null;
    this.codes.delete(codeHash);
    if (found.expires_at <= new Date().toISOString()) return null;
    return { ...found };
  }

  async saveToken(token: StoredOAuthToken): Promise<void> {
    this.tokens.set(token.id, { ...token });
  }

  async getTokenByAccessHash(accessTokenHash: string): Promise<StoredOAuthToken | null> {
    for (const tok of this.tokens.values()) {
      if (tok.access_token_hash === accessTokenHash) return { ...tok };
    }
    return null;
  }

  async getTokenByRefreshHash(refreshTokenHash: string): Promise<StoredOAuthToken | null> {
    for (const tok of this.tokens.values()) {
      if (tok.refresh_token_hash === refreshTokenHash) return { ...tok };
    }
    return null;
  }

  async rotateAccessToken(params: RotateAccessTokenParams): Promise<StoredOAuthToken | null> {
    const existing = this.tokens.get(params.id);
    if (!existing || existing.revoked_at) return null;
    const updated: StoredOAuthToken = {
      ...existing,
      access_token_hash: params.nextAccessTokenHash,
      access_expires_at: params.nextAccessExpiresAt,
      refresh_expires_at: params.nextRefreshExpiresAt,
      last_used_at: params.lastUsedAt,
    };
    this.tokens.set(params.id, updated);
    return { ...updated };
  }

  async touchTokenLastUsed(id: string, lastUsedAt: string): Promise<void> {
    const existing = this.tokens.get(id);
    if (!existing || existing.revoked_at) return;
    this.tokens.set(id, { ...existing, last_used_at: lastUsedAt });
  }

  async revokeTokenByHash(tokenHash: string, clientId?: string): Promise<boolean> {
    const nowIso = new Date().toISOString();
    let changed = false;
    for (const [id, tok] of this.tokens.entries()) {
      if (tok.revoked_at) continue;
      if (clientId && tok.client_id !== clientId) continue;
      if (tok.access_token_hash === tokenHash || tok.refresh_token_hash === tokenHash) {
        this.tokens.set(id, { ...tok, revoked_at: nowIso });
        changed = true;
      }
    }
    return changed;
  }

  async revokeTokenById(id: string): Promise<boolean> {
    const existing = this.tokens.get(id);
    if (!existing || existing.revoked_at) return false;
    this.tokens.set(id, { ...existing, revoked_at: new Date().toISOString() });
    return true;
  }

  async listActiveTokens(): Promise<PublicOAuthGrant[]> {
    const nowIso = new Date().toISOString();
    return Array.from(this.tokens.values())
      .filter((t) => !t.revoked_at && t.refresh_expires_at > nowIso)
      .sort((a, b) => b.created_at.localeCompare(a.created_at))
      .map(toPublicOAuthGrant);
  }
}

// ---------------------------------------------------------------------------
// 2. Cloudflare D1 OAuth store (primary persistent backend)
// ---------------------------------------------------------------------------

const d1OAuthInitialized = new WeakSet<D1DatabaseLike>();

async function ensureD1OAuthTables(db: D1DatabaseLike): Promise<void> {
  if (d1OAuthInitialized.has(db)) return;
  // Use separate single-statement prepare().run() calls; D1 exec() fails on multi-line DDL.
  await db
    .prepare(
      'CREATE TABLE IF NOT EXISTS mcp_oauth_clients (client_id TEXT PRIMARY KEY, payload_json TEXT NOT NULL, created_at TEXT NOT NULL)',
    )
    .run();
  await db
    .prepare(
      'CREATE TABLE IF NOT EXISTS mcp_oauth_codes (code_hash TEXT PRIMARY KEY, payload_json TEXT NOT NULL, expires_at TEXT NOT NULL)',
    )
    .run();
  await db
    .prepare(
      'CREATE TABLE IF NOT EXISTS mcp_oauth_tokens (id TEXT PRIMARY KEY, client_id TEXT NOT NULL, access_token_hash TEXT UNIQUE NOT NULL, refresh_token_hash TEXT UNIQUE NOT NULL, payload_json TEXT NOT NULL, refresh_expires_at TEXT NOT NULL, revoked_at TEXT, created_at TEXT NOT NULL)',
    )
    .run();
  d1OAuthInitialized.add(db);
}

export class D1McpOAuthStore implements McpOAuthStore {
  constructor(private readonly db: D1DatabaseLike) {}

  private async withTableSelfHeal<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (!isMissingTableError(err)) throw err;
      d1OAuthInitialized.delete(this.db);
      await ensureD1OAuthTables(this.db);
      return await fn();
    }
  }

  async saveClient(client: StoredOAuthClient): Promise<void> {
    await ensureD1OAuthTables(this.db);
    await this.withTableSelfHeal(async () => {
      await this.db
        .prepare(
          'INSERT INTO mcp_oauth_clients (client_id, payload_json, created_at) VALUES (?, ?, ?) ON CONFLICT(client_id) DO UPDATE SET payload_json = excluded.payload_json',
        )
        .bind(client.client_id, JSON.stringify(client), client.created_at)
        .run();
      const nowIso = new Date().toISOString();
      const countRow = await this.db
        .prepare('SELECT COUNT(*) AS cnt FROM mcp_oauth_clients')
        .first<{ cnt?: number }>();
      const count = Number(countRow?.cnt ?? 0);
      if (count > MAX_OAUTH_CLIENTS) {
        const overflow = count - MAX_OAUTH_CLIENTS;
        await this.db
          .prepare(
            'DELETE FROM mcp_oauth_clients WHERE client_id IN (SELECT c.client_id FROM mcp_oauth_clients c WHERE NOT EXISTS (SELECT 1 FROM mcp_oauth_tokens t WHERE t.client_id = c.client_id AND t.revoked_at IS NULL AND t.refresh_expires_at > ?) ORDER BY c.created_at ASC LIMIT ?)',
          )
          .bind(nowIso, overflow)
          .run();
      }
    });
  }

  async getClient(clientId: string): Promise<StoredOAuthClient | null> {
    return await this.withTableSelfHeal(async () => {
      const row = await this.db
        .prepare('SELECT payload_json FROM mcp_oauth_clients WHERE client_id = ?')
        .bind(clientId)
        .first<{ payload_json?: string }>();
      d1OAuthInitialized.add(this.db);
      return parseJsonSafe<StoredOAuthClient>(row?.payload_json);
    });
  }

  async saveAuthorizationCode(code: StoredOAuthCode): Promise<void> {
    await ensureD1OAuthTables(this.db);
    await this.withTableSelfHeal(async () => {
      const nowIso = new Date().toISOString();
      await this.db
        .prepare('DELETE FROM mcp_oauth_codes WHERE expires_at <= ?')
        .bind(nowIso)
        .run();
      await this.db
        .prepare(
          'INSERT INTO mcp_oauth_codes (code_hash, payload_json, expires_at) VALUES (?, ?, ?) ON CONFLICT(code_hash) DO UPDATE SET payload_json = excluded.payload_json, expires_at = excluded.expires_at',
        )
        .bind(code.code_hash, JSON.stringify(code), code.expires_at)
        .run();
    });
  }

  async consumeAuthorizationCode(codeHash: string): Promise<StoredOAuthCode | null> {
    return await this.withTableSelfHeal(async () => {
      const row = await this.db
        .prepare('DELETE FROM mcp_oauth_codes WHERE code_hash = ? RETURNING payload_json, expires_at')
        .bind(codeHash)
        .first<{ payload_json?: string; expires_at?: string }>();
      d1OAuthInitialized.add(this.db);
      if (!row?.payload_json) return null;
      if (row.expires_at && row.expires_at <= new Date().toISOString()) return null;
      const parsed = parseJsonSafe<StoredOAuthCode>(row.payload_json);
      if (!parsed || parsed.expires_at <= new Date().toISOString()) return null;
      return parsed;
    });
  }

  async saveToken(token: StoredOAuthToken): Promise<void> {
    await ensureD1OAuthTables(this.db);
    await this.withTableSelfHeal(async () => {
      await this.db
        .prepare(
          'INSERT INTO mcp_oauth_tokens (id, client_id, access_token_hash, refresh_token_hash, payload_json, refresh_expires_at, revoked_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .bind(
          token.id,
          token.client_id,
          token.access_token_hash,
          token.refresh_token_hash,
          JSON.stringify(token),
          token.refresh_expires_at,
          token.revoked_at,
          token.created_at,
        )
        .run();
    });
  }

  async getTokenByAccessHash(accessTokenHash: string): Promise<StoredOAuthToken | null> {
    return await this.withTableSelfHeal(async () => {
      const row = await this.db
        .prepare('SELECT payload_json FROM mcp_oauth_tokens WHERE access_token_hash = ?')
        .bind(accessTokenHash)
        .first<{ payload_json?: string }>();
      d1OAuthInitialized.add(this.db);
      return parseJsonSafe<StoredOAuthToken>(row?.payload_json);
    });
  }

  async getTokenByRefreshHash(refreshTokenHash: string): Promise<StoredOAuthToken | null> {
    return await this.withTableSelfHeal(async () => {
      const row = await this.db
        .prepare('SELECT payload_json FROM mcp_oauth_tokens WHERE refresh_token_hash = ?')
        .bind(refreshTokenHash)
        .first<{ payload_json?: string }>();
      d1OAuthInitialized.add(this.db);
      return parseJsonSafe<StoredOAuthToken>(row?.payload_json);
    });
  }

  async rotateAccessToken(params: RotateAccessTokenParams): Promise<StoredOAuthToken | null> {
    return await this.withTableSelfHeal(async () => {
      const row = await this.db
        .prepare('SELECT payload_json FROM mcp_oauth_tokens WHERE id = ? AND revoked_at IS NULL')
        .bind(params.id)
        .first<{ payload_json?: string }>();
      const existing = parseJsonSafe<StoredOAuthToken>(row?.payload_json);
      if (!existing || existing.revoked_at) return null;
      const updated: StoredOAuthToken = {
        ...existing,
        access_token_hash: params.nextAccessTokenHash,
        access_expires_at: params.nextAccessExpiresAt,
        refresh_expires_at: params.nextRefreshExpiresAt,
        last_used_at: params.lastUsedAt,
      };
      const result = await this.db
        .prepare(
          'UPDATE mcp_oauth_tokens SET access_token_hash = ?, payload_json = ?, refresh_expires_at = ? WHERE id = ? AND revoked_at IS NULL',
        )
        .bind(
          updated.access_token_hash,
          JSON.stringify(updated),
          updated.refresh_expires_at,
          params.id,
        )
        .run();
      if (result.meta?.changes === 0) return null;
      return updated;
    });
  }

  async touchTokenLastUsed(id: string, lastUsedAt: string): Promise<void> {
    await this.withTableSelfHeal(async () => {
      const row = await this.db
        .prepare('SELECT payload_json FROM mcp_oauth_tokens WHERE id = ? AND revoked_at IS NULL')
        .bind(id)
        .first<{ payload_json?: string }>();
      const existing = parseJsonSafe<StoredOAuthToken>(row?.payload_json);
      if (!existing || existing.revoked_at) return;
      const updated: StoredOAuthToken = { ...existing, last_used_at: lastUsedAt };
      await this.db
        .prepare('UPDATE mcp_oauth_tokens SET payload_json = ? WHERE id = ? AND revoked_at IS NULL')
        .bind(JSON.stringify(updated), id)
        .run();
    });
  }

  async revokeTokenByHash(tokenHash: string, clientId?: string): Promise<boolean> {
    return await this.withTableSelfHeal(async () => {
      const nowIso = new Date().toISOString();
      const row = clientId
        ? await this.db
            .prepare(
              'SELECT id, payload_json FROM mcp_oauth_tokens WHERE (access_token_hash = ? OR refresh_token_hash = ?) AND client_id = ? AND revoked_at IS NULL',
            )
            .bind(tokenHash, tokenHash, clientId)
            .first<{ id?: string; payload_json?: string }>()
        : await this.db
            .prepare(
              'SELECT id, payload_json FROM mcp_oauth_tokens WHERE (access_token_hash = ? OR refresh_token_hash = ?) AND revoked_at IS NULL',
            )
            .bind(tokenHash, tokenHash)
            .first<{ id?: string; payload_json?: string }>();
      if (!row?.id) return false;
      const existing = parseJsonSafe<StoredOAuthToken>(row.payload_json);
      const updated = existing ? JSON.stringify({ ...existing, revoked_at: nowIso }) : row.payload_json ?? '{}';
      await this.db
        .prepare('UPDATE mcp_oauth_tokens SET revoked_at = ?, payload_json = ? WHERE id = ?')
        .bind(nowIso, updated, row.id)
        .run();
      return true;
    });
  }

  async revokeTokenById(id: string): Promise<boolean> {
    return await this.withTableSelfHeal(async () => {
      const nowIso = new Date().toISOString();
      const row = await this.db
        .prepare('SELECT payload_json FROM mcp_oauth_tokens WHERE id = ? AND revoked_at IS NULL')
        .bind(id)
        .first<{ payload_json?: string }>();
      if (!row?.payload_json) return false;
      const existing = parseJsonSafe<StoredOAuthToken>(row.payload_json);
      const updated = existing ? JSON.stringify({ ...existing, revoked_at: nowIso }) : row.payload_json;
      await this.db
        .prepare('UPDATE mcp_oauth_tokens SET revoked_at = ?, payload_json = ? WHERE id = ?')
        .bind(nowIso, updated, id)
        .run();
      return true;
    });
  }

  async listActiveTokens(): Promise<PublicOAuthGrant[]> {
    return await this.withTableSelfHeal(async () => {
      const nowIso = new Date().toISOString();
      const stmt = this.db
        .prepare(
          'SELECT payload_json FROM mcp_oauth_tokens WHERE revoked_at IS NULL AND refresh_expires_at > ? ORDER BY created_at DESC LIMIT 100',
        )
        .bind(nowIso);
      d1OAuthInitialized.add(this.db);
      if (!stmt.all) return [];
      const res = await stmt.all<{ payload_json?: string }>();
      const out: PublicOAuthGrant[] = [];
      for (const row of res.results ?? []) {
        const parsed = parseJsonSafe<StoredOAuthToken>(row.payload_json);
        if (parsed && !parsed.revoked_at && parsed.refresh_expires_at > nowIso) {
          out.push(toPublicOAuthGrant(parsed));
        }
      }
      return out;
    });
  }
}

// ---------------------------------------------------------------------------
// 3. Durable Object SQLite OAuth store (fallback when CONFIG_DB is unbound)
// ---------------------------------------------------------------------------

export interface OAuthDoRpcPayload {
  op:
    | 'saveClient'
    | 'getClient'
    | 'saveAuthorizationCode'
    | 'consumeAuthorizationCode'
    | 'saveToken'
    | 'getTokenByAccessHash'
    | 'getTokenByRefreshHash'
    | 'rotateAccessToken'
    | 'touchTokenLastUsed'
    | 'revokeTokenByHash'
    | 'revokeTokenById'
    | 'listActiveTokens';
  args?: Record<string, unknown>;
}

export class DurableObjectSqlOAuthStore {
  constructor(private readonly sql: CfSqlStorageLike) {
    this.init();
  }

  init(): void {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS mcp_oauth_clients (
        client_id TEXT PRIMARY KEY,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      )
    `);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS mcp_oauth_codes (
        code_hash TEXT PRIMARY KEY,
        payload_json TEXT NOT NULL,
        expires_at TEXT NOT NULL
      )
    `);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS mcp_oauth_tokens (
        id TEXT PRIMARY KEY,
        client_id TEXT NOT NULL,
        access_token_hash TEXT UNIQUE NOT NULL,
        refresh_token_hash TEXT UNIQUE NOT NULL,
        payload_json TEXT NOT NULL,
        refresh_expires_at TEXT NOT NULL,
        revoked_at TEXT,
        created_at TEXT NOT NULL
      )
    `);
  }

  handleRpcSync(payload: OAuthDoRpcPayload): unknown {
    const args = payload.args ?? {};
    switch (payload.op) {
      case 'saveClient': {
        const client = args.client as StoredOAuthClient;
        this.sql.exec(
          `INSERT INTO mcp_oauth_clients (client_id, payload_json, created_at)
           VALUES (?, ?, ?)
           ON CONFLICT(client_id) DO UPDATE SET payload_json = excluded.payload_json`,
          client.client_id,
          JSON.stringify(client),
          client.created_at,
        );
        const rows = this.sql.exec(`SELECT COUNT(*) AS cnt FROM mcp_oauth_clients`).toArray();
        const count = Number(rows[0]?.cnt ?? 0);
        if (count > MAX_OAUTH_CLIENTS) {
          this.sql.exec(
            `DELETE FROM mcp_oauth_clients
             WHERE client_id IN (
               SELECT c.client_id FROM mcp_oauth_clients c
               WHERE NOT EXISTS (
                 SELECT 1 FROM mcp_oauth_tokens t
                 WHERE t.client_id = c.client_id AND t.revoked_at IS NULL AND t.refresh_expires_at > ?
               )
               ORDER BY c.created_at ASC LIMIT ?
             )`,
            new Date().toISOString(),
            count - MAX_OAUTH_CLIENTS,
          );
        }
        return { ok: true };
      }
      case 'getClient': {
        const rows = this.sql
          .exec(`SELECT payload_json FROM mcp_oauth_clients WHERE client_id = ?`, String(args.clientId ?? ''))
          .toArray();
        return { client: parseJsonSafe<StoredOAuthClient>(rows[0]?.payload_json) };
      }
      case 'saveAuthorizationCode': {
        const code = args.code as StoredOAuthCode;
        this.sql.exec(`DELETE FROM mcp_oauth_codes WHERE expires_at <= ?`, new Date().toISOString());
        this.sql.exec(
          `INSERT INTO mcp_oauth_codes (code_hash, payload_json, expires_at)
           VALUES (?, ?, ?)
           ON CONFLICT(code_hash) DO UPDATE SET payload_json = excluded.payload_json, expires_at = excluded.expires_at`,
          code.code_hash,
          JSON.stringify(code),
          code.expires_at,
        );
        return { ok: true };
      }
      case 'consumeAuthorizationCode': {
        const codeHash = String(args.codeHash ?? '');
        const rows = this.sql
          .exec(`SELECT payload_json, expires_at FROM mcp_oauth_codes WHERE code_hash = ?`, codeHash)
          .toArray();
        this.sql.exec(`DELETE FROM mcp_oauth_codes WHERE code_hash = ?`, codeHash);
        const row = rows[0];
        if (!row) return { code: null };
        const parsed = parseJsonSafe<StoredOAuthCode>(row.payload_json);
        if (!parsed || parsed.expires_at <= new Date().toISOString()) return { code: null };
        return { code: parsed };
      }
      case 'saveToken': {
        const token = args.token as StoredOAuthToken;
        this.sql.exec(
          `INSERT INTO mcp_oauth_tokens
           (id, client_id, access_token_hash, refresh_token_hash, payload_json, refresh_expires_at, revoked_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          token.id,
          token.client_id,
          token.access_token_hash,
          token.refresh_token_hash,
          JSON.stringify(token),
          token.refresh_expires_at,
          token.revoked_at,
          token.created_at,
        );
        return { ok: true };
      }
      case 'getTokenByAccessHash': {
        const rows = this.sql
          .exec(
            `SELECT payload_json FROM mcp_oauth_tokens WHERE access_token_hash = ?`,
            String(args.accessTokenHash ?? ''),
          )
          .toArray();
        return { token: parseJsonSafe<StoredOAuthToken>(rows[0]?.payload_json) };
      }
      case 'getTokenByRefreshHash': {
        const rows = this.sql
          .exec(
            `SELECT payload_json FROM mcp_oauth_tokens WHERE refresh_token_hash = ?`,
            String(args.refreshTokenHash ?? ''),
          )
          .toArray();
        return { token: parseJsonSafe<StoredOAuthToken>(rows[0]?.payload_json) };
      }
      case 'rotateAccessToken': {
        const params = args.params as RotateAccessTokenParams;
        const rows = this.sql
          .exec(`SELECT payload_json FROM mcp_oauth_tokens WHERE id = ? AND revoked_at IS NULL`, params.id)
          .toArray();
        const existing = parseJsonSafe<StoredOAuthToken>(rows[0]?.payload_json);
        if (!existing || existing.revoked_at) return { token: null };
        const updated: StoredOAuthToken = {
          ...existing,
          access_token_hash: params.nextAccessTokenHash,
          access_expires_at: params.nextAccessExpiresAt,
          refresh_expires_at: params.nextRefreshExpiresAt,
          last_used_at: params.lastUsedAt,
        };
        this.sql.exec(
          `UPDATE mcp_oauth_tokens SET access_token_hash = ?, payload_json = ?, refresh_expires_at = ?
           WHERE id = ? AND revoked_at IS NULL`,
          updated.access_token_hash,
          JSON.stringify(updated),
          updated.refresh_expires_at,
          params.id,
        );
        return { token: updated };
      }
      case 'touchTokenLastUsed': {
        const id = String(args.id ?? '');
        const lastUsedAt = String(args.lastUsedAt ?? new Date().toISOString());
        const rows = this.sql
          .exec(`SELECT payload_json FROM mcp_oauth_tokens WHERE id = ? AND revoked_at IS NULL`, id)
          .toArray();
        const existing = parseJsonSafe<StoredOAuthToken>(rows[0]?.payload_json);
        if (!existing || existing.revoked_at) return { ok: false };
        const updated: StoredOAuthToken = { ...existing, last_used_at: lastUsedAt };
        this.sql.exec(
          `UPDATE mcp_oauth_tokens SET payload_json = ? WHERE id = ? AND revoked_at IS NULL`,
          JSON.stringify(updated),
          id,
        );
        return { ok: true };
      }
      case 'revokeTokenByHash': {
        const tokenHash = String(args.tokenHash ?? '');
        const clientId = typeof args.clientId === 'string' ? args.clientId : undefined;
        const rows = clientId
          ? this.sql
              .exec(
                `SELECT id, payload_json FROM mcp_oauth_tokens
                 WHERE (access_token_hash = ? OR refresh_token_hash = ?) AND client_id = ? AND revoked_at IS NULL`,
                tokenHash,
                tokenHash,
                clientId,
              )
              .toArray()
          : this.sql
              .exec(
                `SELECT id, payload_json FROM mcp_oauth_tokens
                 WHERE (access_token_hash = ? OR refresh_token_hash = ?) AND revoked_at IS NULL`,
                tokenHash,
                tokenHash,
              )
              .toArray();
        const row = rows[0];
        if (!row?.id) return { revoked: false };
        const nowIso = new Date().toISOString();
        const existing = parseJsonSafe<StoredOAuthToken>(row.payload_json);
        const updated = existing ? JSON.stringify({ ...existing, revoked_at: nowIso }) : String(row.payload_json ?? '{}');
        this.sql.exec(
          `UPDATE mcp_oauth_tokens SET revoked_at = ?, payload_json = ? WHERE id = ?`,
          nowIso,
          updated,
          String(row.id),
        );
        return { revoked: true };
      }
      case 'revokeTokenById': {
        const id = String(args.id ?? '');
        const rows = this.sql
          .exec(`SELECT payload_json FROM mcp_oauth_tokens WHERE id = ? AND revoked_at IS NULL`, id)
          .toArray();
        const row = rows[0];
        if (!row?.payload_json) return { revoked: false };
        const nowIso = new Date().toISOString();
        const existing = parseJsonSafe<StoredOAuthToken>(row.payload_json);
        const updated = existing ? JSON.stringify({ ...existing, revoked_at: nowIso }) : String(row.payload_json);
        this.sql.exec(
          `UPDATE mcp_oauth_tokens SET revoked_at = ?, payload_json = ? WHERE id = ?`,
          nowIso,
          updated,
          id,
        );
        return { revoked: true };
      }
      case 'listActiveTokens': {
        const nowIso = new Date().toISOString();
        const rows = this.sql
          .exec(
            `SELECT payload_json FROM mcp_oauth_tokens
             WHERE revoked_at IS NULL AND refresh_expires_at > ?
             ORDER BY created_at DESC LIMIT 100`,
            nowIso,
          )
          .toArray();
        const grants: PublicOAuthGrant[] = [];
        for (const row of rows) {
          const parsed = parseJsonSafe<StoredOAuthToken>(row.payload_json);
          if (parsed && !parsed.revoked_at && parsed.refresh_expires_at > nowIso) {
            grants.push(toPublicOAuthGrant(parsed));
          }
        }
        return { grants };
      }
      default:
        throw new Error(`Unsupported OAuth RPC op: ${String(payload.op)}`);
    }
  }
}

export class DurableObjectMcpOAuthStore implements McpOAuthStore {
  constructor(private readonly ns: DurableObjectNamespace) {}

  private async rpc<T>(payload: OAuthDoRpcPayload): Promise<T> {
    const stub = this.ns.get(this.ns.idFromName(RUNTIME_CONFIG_DO_NAME));
    const res = await stub.fetch('https://runtime-config.internal/oauth-store', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`OAuth DO store RPC failed (HTTP ${res.status}): ${text}`);
    }
    return (await res.json()) as T;
  }

  async saveClient(client: StoredOAuthClient): Promise<void> {
    await this.rpc({ op: 'saveClient', args: { client } });
  }

  async getClient(clientId: string): Promise<StoredOAuthClient | null> {
    return (await this.rpc<{ client: StoredOAuthClient | null }>({ op: 'getClient', args: { clientId } })).client;
  }

  async saveAuthorizationCode(code: StoredOAuthCode): Promise<void> {
    await this.rpc({ op: 'saveAuthorizationCode', args: { code } });
  }

  async consumeAuthorizationCode(codeHash: string): Promise<StoredOAuthCode | null> {
    return (
      await this.rpc<{ code: StoredOAuthCode | null }>({
        op: 'consumeAuthorizationCode',
        args: { codeHash },
      })
    ).code;
  }

  async saveToken(token: StoredOAuthToken): Promise<void> {
    await this.rpc({ op: 'saveToken', args: { token } });
  }

  async getTokenByAccessHash(accessTokenHash: string): Promise<StoredOAuthToken | null> {
    return (
      await this.rpc<{ token: StoredOAuthToken | null }>({
        op: 'getTokenByAccessHash',
        args: { accessTokenHash },
      })
    ).token;
  }

  async getTokenByRefreshHash(refreshTokenHash: string): Promise<StoredOAuthToken | null> {
    return (
      await this.rpc<{ token: StoredOAuthToken | null }>({
        op: 'getTokenByRefreshHash',
        args: { refreshTokenHash },
      })
    ).token;
  }

  async rotateAccessToken(params: RotateAccessTokenParams): Promise<StoredOAuthToken | null> {
    return (
      await this.rpc<{ token: StoredOAuthToken | null }>({
        op: 'rotateAccessToken',
        args: { params },
      })
    ).token;
  }

  async touchTokenLastUsed(id: string, lastUsedAt: string): Promise<void> {
    await this.rpc({ op: 'touchTokenLastUsed', args: { id, lastUsedAt } });
  }

  async revokeTokenByHash(tokenHash: string, clientId?: string): Promise<boolean> {
    return (
      await this.rpc<{ revoked: boolean }>({
        op: 'revokeTokenByHash',
        args: { tokenHash, ...(clientId ? { clientId } : {}) },
      })
    ).revoked;
  }

  async revokeTokenById(id: string): Promise<boolean> {
    return (await this.rpc<{ revoked: boolean }>({ op: 'revokeTokenById', args: { id } })).revoked;
  }

  async listActiveTokens(): Promise<PublicOAuthGrant[]> {
    return (await this.rpc<{ grants: PublicOAuthGrant[] }>({ op: 'listActiveTokens' })).grants;
  }
}

export function resolveMcpOAuthStore(
  env: Env,
  overrideStore?: McpOAuthStore,
  fallbackInMemory?: McpOAuthStore,
): McpOAuthStore | null {
  if (overrideStore) return overrideStore;
  if (env.CONFIG_DB) return new D1McpOAuthStore(env.CONFIG_DB);
  if (env.GROUP_QUEUE_DO) return new DurableObjectMcpOAuthStore(env.GROUP_QUEUE_DO);
  return fallbackInMemory ?? null;
}

// ---------------------------------------------------------------------------
// 4. Discovery metadata builders (RFC 9728 + RFC 8414)
// ---------------------------------------------------------------------------

export function getRequestOrigin(request: Request): string {
  const url = new URL(request.url);
  const proto = (request.headers.get('x-forwarded-proto') ?? '').split(',')[0]?.trim();
  if (proto === 'https' || proto === 'http') {
    return `${proto}://${url.host}`;
  }
  return url.origin;
}

export function buildProtectedResourceMetadata(origin: string, resourcePath = '/mcp') {
  const normalizedOrigin = origin.replace(/\/+$/, '');
  const normalizedPath = resourcePath.startsWith('/') ? resourcePath : `/${resourcePath}`;
  return {
    resource: `${normalizedOrigin}${normalizedPath}`,
    authorization_servers: [normalizedOrigin],
    bearer_methods_supported: ['header'],
    scopes_supported: ['mcp', 'mcp:read'],
    resource_name: 'Graphiti Agent Memory MCP',
  };
}

export function buildAuthorizationServerMetadata(origin: string) {
  const issuer = origin.replace(/\/+$/, '');
  return {
    issuer,
    authorization_endpoint: `${issuer}/oauth/authorize`,
    token_endpoint: `${issuer}/oauth/token`,
    registration_endpoint: `${issuer}/oauth/register`,
    revocation_endpoint: `${issuer}/oauth/revoke`,
    response_types_supported: ['code'],
    response_modes_supported: ['query'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    token_endpoint_auth_methods_supported: ['client_secret_post', 'client_secret_basic', 'none'],
    code_challenge_methods_supported: ['S256'],
    scopes_supported: ['mcp', 'mcp:read', 'offline_access'],
    revocation_endpoint_auth_methods_supported: ['client_secret_post', 'client_secret_basic', 'none'],
    authorization_response_iss_parameter_supported: true,
  };
}

// ---------------------------------------------------------------------------
// 5. Validation & scope helpers
// ---------------------------------------------------------------------------

export function validateRedirectUri(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_REDIRECT_URI_LENGTH || trimmed.includes('#')) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.username || parsed.password) return null;
  const proto = parsed.protocol.toLowerCase();
  if (proto === 'https:') {
    if (!parsed.hostname) return null;
    return trimmed;
  }
  if (proto === 'http:') {
    const host = parsed.hostname.toLowerCase();
    if (host === 'localhost' || host === '127.0.0.1' || host === '[::1]') {
      return trimmed;
    }
    return null;
  }
  if (proto === 'cursor:' || proto === 'vscode:') {
    return trimmed;
  }
  return null;
}

export function detectClientAppLabel(redirectUris: string[]): string {
  for (const raw of redirectUris) {
    try {
      const host = new URL(raw).hostname.toLowerCase();
      if (
        host === 'gemini.google.com' ||
        host === 'oauth-redirect.googleusercontent.com' ||
        host === 'oauth-redirect-sandbox.googleusercontent.com' ||
        host === 'oauth-redirect-test.googleusercontent.com'
      ) {
        return 'Google Gemini';
      }
      if (host === 'chatgpt.com' || host === 'chat.openai.com') {
        return 'ChatGPT';
      }
      if (host === 'claude.ai' || host === 'claude.com') {
        return 'Claude';
      }
      if (host === 'antigravity.google') {
        return 'Antigravity';
      }
      if (host === 'localhost' || host === '127.0.0.1' || host === '[::1]') {
        return '本地 MCP 客户端';
      }
    } catch {
      // ignore invalid URL
    }
  }
  const first = redirectUris[0];
  if (first) {
    try {
      return new URL(first).hostname || 'MCP Client';
    } catch {
      // ignore
    }
  }
  return 'MCP Client';
}

export function isValidMcpResource(resource: string | undefined | null, origin: string): boolean {
  if (!resource || !resource.trim()) return true;
  const normalizedOrigin = origin.replace(/\/+$/, '');
  const trimmed = resource.trim().replace(/\/+$/, '');
  return trimmed === normalizedOrigin || trimmed === `${normalizedOrigin}/mcp`;
}

export function normalizeMcpResource(resource: string | undefined | null, origin: string): string {
  const normalizedOrigin = origin.replace(/\/+$/, '');
  if (!resource || !resource.trim()) return `${normalizedOrigin}/mcp`;
  const trimmed = resource.trim().replace(/\/+$/, '');
  if (trimmed === normalizedOrigin) return normalizedOrigin;
  return `${normalizedOrigin}/mcp`;
}

export function normalizeOAuthScopes(
  rawScope: string | undefined | null,
  forceReadonly = false,
): { scope: string; role: OAuthGrantedRole } {
  const tokens = (rawScope ?? '')
    .split(/\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const requestedSet = new Set(tokens);
  const isReadonlyOnly =
    forceReadonly ||
    (requestedSet.has('mcp:read') &&
      !requestedSet.has('mcp') &&
      !requestedSet.has(GEMINI_COMPAT_SCOPE));

  const out: string[] = [];
  if (isReadonlyOnly) {
    out.push('mcp:read');
    if (requestedSet.has('offline_access')) out.push('offline_access');
    return { scope: out.join(' '), role: 'readonly' };
  }

  out.push('mcp');
  if (requestedSet.has('offline_access')) out.push('offline_access');
  if (requestedSet.has(GEMINI_COMPAT_SCOPE)) out.push(GEMINI_COMPAT_SCOPE);
  return { scope: out.join(' '), role: 'admin' };
}

function extractRedirectHost(redirectUri: string): string {
  try {
    return new URL(redirectUri).host || redirectUri;
  } catch {
    return redirectUri;
  }
}

function isBase64UrlString(value: string, minLen: number, maxLen: number): boolean {
  return value.length >= minLen && value.length <= maxLen && /^[A-Za-z0-9_-]+$/.test(value);
}

function isValidCodeVerifier(value: string): boolean {
  return value.length >= 43 && value.length <= 128 && /^[A-Za-z0-9._~-]+$/.test(value);
}

function isSecureRequest(request: Request): boolean {
  try {
    if (new URL(request.url).protocol === 'https:') return true;
  } catch {
    // ignore
  }
  return (request.headers.get('x-forwarded-proto') ?? '').toLowerCase() === 'https';
}

function extractCookieValue(request: Request, cookieName: string): string | null {
  const header = request.headers.get('cookie');
  if (!header) return null;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const name = part.slice(0, idx).trim();
    if (name !== cookieName) continue;
    const raw = part.slice(idx + 1).trim();
    if (!raw) return null;
    try {
      return decodeURIComponent(raw);
    } catch {
      return raw;
    }
  }
  return null;
}

function buildCsrfSetCookie(request: Request, nonce: string): string {
  const secure = isSecureRequest(request) ? '; Secure' : '';
  return `${OAUTH_CSRF_COOKIE}=${encodeURIComponent(nonce)}; Path=/oauth/authorize; Max-Age=600; HttpOnly; SameSite=Lax${secure}`;
}

function buildCsrfClearCookie(request: Request): string {
  const secure = isSecureRequest(request) ? '; Secure' : '';
  return `${OAUTH_CSRF_COOKIE}=; Path=/oauth/authorize; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; SameSite=Lax${secure}`;
}

function appendOAuthRedirectParams(
  redirectUri: string,
  params: Record<string, string | undefined | null>,
): string {
  const pairs: string[] = [];
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === '') continue;
    pairs.push(`${encodeURIComponent(key)}=${encodeURIComponent(value)}`);
  }
  if (pairs.length === 0) return redirectUri;
  const sep = redirectUri.includes('?') ? (redirectUri.endsWith('?') || redirectUri.endsWith('&') ? '' : '&') : '?';
  return `${redirectUri}${sep}${pairs.join('&')}`;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function decodeFormComponent(value: string): string {
  try {
    return decodeURIComponent(value.replace(/\+/g, '%20'));
  } catch {
    return value;
  }
}

async function parseOAuthBody(request: Request): Promise<Record<string, unknown>> {
  const contentType = (request.headers.get('content-type') ?? '').toLowerCase();
  if (contentType.includes('application/json')) {
    const parsed = (await request.json().catch(() => null)) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  }
  const text = await request.text();
  if (!text.trim()) return {};
  if (text.trim().startsWith('{')) {
    const parsed = parseJsonSafe<unknown>(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  }
  const params = new URLSearchParams(text);
  const out: Record<string, unknown> = {};
  for (const [k, v] of params.entries()) {
    out[k] = v;
  }
  return out;
}

function extractClientCredentials(
  request: Request,
  body: Record<string, unknown>,
): { clientId: string; clientSecret: string | null; usedBasic: boolean; conflict: boolean } {
  let basicClientId: string | null = null;
  let basicClientSecret: string | null = null;
  const authHeader = request.headers.get('authorization') ?? '';
  if (authHeader.toLowerCase().startsWith('basic ')) {
    try {
      const decoded = atob(authHeader.slice(6).trim());
      const colonIdx = decoded.indexOf(':');
      if (colonIdx >= 0) {
        basicClientId = decodeFormComponent(decoded.slice(0, colonIdx));
        basicClientSecret = decodeFormComponent(decoded.slice(colonIdx + 1));
      }
    } catch {
      return { clientId: '', clientSecret: null, usedBasic: true, conflict: true };
    }
  }

  const bodyClientId = typeof body.client_id === 'string' ? body.client_id.trim() : '';
  const bodyClientSecret = typeof body.client_secret === 'string' ? body.client_secret : null;

  if (basicClientId && bodyClientId && basicClientId !== bodyClientId) {
    return { clientId: '', clientSecret: null, usedBasic: true, conflict: true };
  }

  return {
    clientId: basicClientId || bodyClientId,
    clientSecret: basicClientSecret !== null ? basicClientSecret : bodyClientSecret,
    usedBasic: basicClientId !== null,
    conflict: false,
  };
}

function oauthJsonError(
  status: 400 | 401 | 403 | 429 | 500 | 503,
  error: string,
  errorDescription: string,
  extraHeaders?: Record<string, string>,
): Response {
  return new Response(
    JSON.stringify({
      error,
      error_description: errorDescription,
    }),
    {
      status,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        Pragma: 'no-cache',
        ...extraHeaders,
      },
    },
  );
}

// ---------------------------------------------------------------------------
// 6. Bearer Access Token Verification (`/mcp` middleware)
// ---------------------------------------------------------------------------

export async function verifyOAuthAccessToken(
  request: Request,
  token: string,
  store: McpOAuthStore | null,
  storedConfig?: StoredRuntimeConfig | null,
): Promise<AuthCheckResult> {
  if (!store || !token.startsWith(OAUTH_ACCESS_TOKEN_PREFIX)) {
    return {
      authorized: false,
      principal: 'unauthenticated',
      role: 'readonly',
      allowedGroups: [],
      blockDestructive: true,
      reason: 'Invalid OAuth access token',
    };
  }
  const hash = await sha256Base64Url(token);
  const record = await store.getTokenByAccessHash(hash);
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  if (!record || record.revoked_at || record.access_expires_at <= nowIso) {
    return {
      authorized: false,
      principal: 'unauthenticated',
      role: 'readonly',
      allowedGroups: [],
      blockDestructive: true,
      reason: 'OAuth access token is invalid, revoked, or expired',
    };
  }

  const origin = getRequestOrigin(request).replace(/\/+$/, '');
  const recordOrigin = (() => {
    try {
      return new URL(record.resource).origin.replace(/\/+$/, '');
    } catch {
      return '';
    }
  })();
  if (recordOrigin && recordOrigin !== origin) {
    return {
      authorized: false,
      principal: 'unauthenticated',
      role: 'readonly',
      allowedGroups: [],
      blockDestructive: true,
      reason: 'OAuth access token audience does not match this server',
    };
  }

  const lastUsedMs = record.last_used_at ? Date.parse(record.last_used_at) : 0;
  if (!lastUsedMs || nowMs - lastUsedMs > LAST_USED_TOUCH_INTERVAL_MS) {
    await store.touchTokenLastUsed(record.id, nowIso).catch(() => undefined);
  }

  return {
    authorized: true,
    principal: `oauth:${record.client_id}`,
    role: record.role,
    allowedGroups: null,
    blockDestructive: record.role === 'readonly' || Boolean(storedConfig?.mcp_block_destructive),
    tokenId: record.id,
    tokenLabel: record.client_name,
  };
}

// ---------------------------------------------------------------------------
// 7. HTML Consent & Error Pages (strictly escaped; NO CSP form-action!)
// ---------------------------------------------------------------------------

function renderOAuthErrorHtml(title: string, message: string): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(title)} · GRAPHITI ASTRA</title>
  <style>
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      display: grid;
      place-items: center;
      padding: 24px;
      background: linear-gradient(135deg, #eef5fc 0%, #f8fbff 60%, #fef2f6 100%);
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Noto Sans SC', sans-serif;
      color: #334866;
    }
    .card {
      width: 100%;
      max-width: 440px;
      padding: 28px 26px;
      border-radius: 20px;
      background: rgba(255, 255, 255, 0.94);
      border: 1px solid rgba(220, 38, 99, 0.22);
      box-shadow: 0 20px 50px -18px rgba(15, 52, 96, 0.16);
    }
    h1 { margin: 0 0 10px; font-size: 19px; color: #0f213e; }
    p { margin: 0; font-size: 14px; line-height: 1.65; color: #4c6282; }
  </style>
</head>
<body>
  <main class="card" role="alert">
    <h1>${escapeHtml(title)}</h1>
    <p>${escapeHtml(message)}</p>
  </main>
</body>
</html>`;
}

interface ConsentPageParams {
  appLabel: string;
  clientName: string;
  clientId: string;
  redirectUri: string;
  redirectHost: string;
  responseType: string;
  state: string;
  scope: string;
  codeChallenge: string;
  codeChallengeMethod: string;
  resource: string;
  csrfToken: string;
  hasPasscodeSession: boolean;
  requiresCredential: boolean;
  passcodeEnabled: boolean;
  apiTokenEnabled: boolean;
  defaultReadonly: boolean;
  errorText?: string;
}

function renderOAuthConsentHtml(params: ConsentPageParams): string {
  const credentialHint =
    params.passcodeEnabled && params.apiTokenEnabled
      ? '请输入控制台访问口令或服务端 API_AUTH_TOKEN'
      : params.passcodeEnabled
        ? '请输入控制台访问口令'
        : '请输入服务端 API_AUTH_TOKEN';

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>授权 ${escapeHtml(params.appLabel)} · GRAPHITI ASTRA</title>
  <style>
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      display: grid;
      place-items: center;
      padding: 24px;
      background:
        radial-gradient(circle at 85% 15%, rgba(53, 197, 235, 0.16), transparent 40%),
        radial-gradient(circle at 12% 85%, rgba(242, 109, 158, 0.12), transparent 36%),
        #eef5fc;
      color: #334866;
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Noto Sans SC', sans-serif;
    }
    .card {
      position: relative;
      overflow: hidden;
      width: 100%;
      max-width: 460px;
      padding: 30px 28px 26px;
      border-radius: 20px;
      background: rgba(255, 255, 255, 0.95);
      border: 1px solid rgba(18, 138, 250, 0.18);
      box-shadow: 0 24px 56px -18px rgba(15, 52, 96, 0.18), 0 4px 14px -4px rgba(18, 138, 250, 0.1);
      display: flex;
      flex-direction: column;
      gap: 16px;
    }
    .card::before {
      content: '';
      position: absolute;
      inset: 0 0 auto 0;
      height: 3.5px;
      background: linear-gradient(90deg, #128afa 0%, #35c5eb 58%, #f26d9e 100%);
    }
    .head { display: flex; flex-direction: column; gap: 8px; }
    .badge {
      align-self: flex-start;
      padding: 4px 12px 4px 10px;
      font-size: 11px;
      font-weight: 800;
      letter-spacing: 0.05em;
      color: #fff;
      background: linear-gradient(95deg, #259fff 0%, #128afa 100%);
      clip-path: polygon(0 0, 100% 0, calc(100% - 8px) 100%, 0 100%);
    }
    h1 { margin: 0; font-size: 20px; color: #0f213e; line-height: 1.35; }
    .sub { margin: 0; font-size: 13px; color: #647996; line-height: 1.55; }
    .meta {
      padding: 12px 14px;
      border-radius: 12px;
      background: #f5f9ff;
      border: 1px solid rgba(18, 138, 250, 0.14);
      font-size: 12.5px;
      display: grid;
      gap: 6px;
    }
    .meta-row { display: flex; justify-content: space-between; gap: 12px; }
    .meta-key { color: #647996; flex-shrink: 0; }
    .meta-val { color: #0f213e; font-weight: 600; word-break: break-all; text-align: right; }
    .notice {
      padding: 10px 12px;
      border-radius: 10px;
      font-size: 12.5px;
      line-height: 1.5;
    }
    .notice.ok { background: #ecfdf5; color: #0f766e; border: 1px solid rgba(13, 148, 136, 0.24); }
    .notice.warn { background: #fffbeb; color: #b45309; border: 1px solid rgba(217, 119, 6, 0.28); }
    .notice.err { background: #fff1f5; color: #dc2663; border: 1px solid rgba(220, 38, 99, 0.24); }
    label.field { display: grid; gap: 6px; font-size: 13px; font-weight: 600; color: #0f213e; }
    input[type="password"] {
      width: 100%;
      padding: 11px 13px;
      border-radius: 10px;
      border: 1px solid rgba(18, 138, 250, 0.28);
      background: #f8fbff;
      font-size: 14px;
      color: #0f213e;
      outline: none;
    }
    input[type="password"]:focus { border-color: #128afa; box-shadow: 0 0 0 3px rgba(18, 138, 250, 0.14); }
    .perm-group { display: grid; gap: 8px; }
    .perm-opt {
      display: flex;
      gap: 9px;
      align-items: flex-start;
      padding: 10px 12px;
      border-radius: 10px;
      border: 1px solid rgba(18, 138, 250, 0.16);
      background: #fbfdff;
      font-size: 12.5px;
      cursor: pointer;
    }
    .perm-opt strong { display: block; color: #0f213e; margin-bottom: 2px; }
    .perm-opt span { color: #647996; }
    .actions { display: flex; gap: 10px; margin-top: 4px; }
    button {
      flex: 1;
      padding: 11px 14px;
      border-radius: 10px;
      font-size: 14px;
      font-weight: 700;
      border: none;
      cursor: pointer;
    }
    .btn-primary {
      color: #fff;
      background: linear-gradient(95deg, #259fff 0%, #128afa 100%);
      box-shadow: 0 10px 20px -10px rgba(18, 138, 250, 0.55);
    }
    .btn-secondary {
      color: #4c6282;
      background: #eef3f9;
      border: 1px solid rgba(15, 33, 62, 0.12);
    }
  </style>
</head>
<body>
  <form class="card" method="POST" action="/oauth/authorize">
    <div class="head">
      <span class="badge">MCP OAUTH 2.1</span>
      <h1>授权「${escapeHtml(params.appLabel)}」接入记忆库</h1>
      <p class="sub">如果你不是刚刚主动发起的连接请求，请直接点击「拒绝授权」。</p>
    </div>

    <div class="meta">
      <div class="meta-row">
        <span class="meta-key">应用标识</span>
        <span class="meta-val">${escapeHtml(params.clientName)}</span>
      </div>
      <div class="meta-row">
        <span class="meta-key">回调域名</span>
        <span class="meta-val">${escapeHtml(params.redirectHost)}</span>
      </div>
      <div class="meta-row">
        <span class="meta-key">访问资源</span>
        <span class="meta-val">${escapeHtml(params.resource)}</span>
      </div>
    </div>

    ${params.errorText ? `<div class="notice err" role="alert">${escapeHtml(params.errorText)}</div>` : ''}

    ${
      params.hasPasscodeSession
        ? '<div class="notice ok">已识别本机控制台免验会话，可直接点击允许授权。</div>'
        : !params.requiresCredential
          ? '<div class="notice warn">当前未设置控制台口令或 API_AUTH_TOKEN，请仅在你本人发起连接时点击「允许授权」。建议随后在控制台设置 API_AUTH_TOKEN。</div>'
          : `<label class="field">${escapeHtml(credentialHint)}<input type="password" name="credential" autocomplete="current-password" placeholder="输入后验证所有者身份" /></label>`
    }

    <div class="perm-group" role="radiogroup" aria-label="授权权限范围">
      <label class="perm-opt">
        <input type="radio" name="permission_mode" value="full" ${params.defaultReadonly ? '' : 'checked'} />
        <div>
          <strong>完整 MCP 工具（29 个）</strong>
          <span>允许读写记忆图谱、学习记录与生图工具（仍受控制台破坏性软锁约束）</span>
        </div>
      </label>
      <label class="perm-opt">
        <input type="radio" name="permission_mode" value="readonly" ${params.defaultReadonly ? 'checked' : ''} />
        <div>
          <strong>仅只读检索（mcp:read）</strong>
          <span>仅允许搜索与召回，禁止写入、修改或删除</span>
        </div>
      </label>
    </div>

    <input type="hidden" name="csrf" value="${escapeHtml(params.csrfToken)}" />
    <input type="hidden" name="client_id" value="${escapeHtml(params.clientId)}" />
    <input type="hidden" name="redirect_uri" value="${escapeHtml(params.redirectUri)}" />
    <input type="hidden" name="response_type" value="${escapeHtml(params.responseType)}" />
    <input type="hidden" name="state" value="${escapeHtml(params.state)}" />
    <input type="hidden" name="scope" value="${escapeHtml(params.scope)}" />
    <input type="hidden" name="code_challenge" value="${escapeHtml(params.codeChallenge)}" />
    <input type="hidden" name="code_challenge_method" value="${escapeHtml(params.codeChallengeMethod)}" />
    <input type="hidden" name="resource" value="${escapeHtml(params.resource)}" />

    <div class="actions">
      <button type="submit" name="action" value="deny" class="btn-secondary">拒绝授权</button>
      <button type="submit" name="action" value="approve" class="btn-primary">允许授权</button>
    </div>
  </form>
</body>
</html>`;
}

function consentHeaders(extra?: Record<string, string>): Headers {
  const headers = new Headers({
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Frame-Options': 'DENY',
    // IMPORTANT: intentionally omit `form-action` so Chrome/Safari multi-hop relay redirects
    // (`oauth-redirect.googleusercontent.com` -> `gemini.google.com`) are never blocked.
    'Content-Security-Policy': "frame-ancestors 'none'",
    'Referrer-Policy': 'same-origin',
    ...extra,
  });
  return headers;
}

function errorHtmlResponse(status: 400 | 403 | 503, title: string, message: string): Response {
  return new Response(renderOAuthErrorHtml(title, message), {
    status,
    headers: consentHeaders(),
  });
}

// ---------------------------------------------------------------------------
// 8. Hono Route Registration
// ---------------------------------------------------------------------------

export function registerMcpOAuthRoutes<T extends { Bindings: Env }>(
  app: Hono<T>,
  getOAuthStore: (env: Env) => McpOAuthStore | null,
  overrides?: ServiceOverrides,
): void {
  // RFC 9728 Protected Resource Metadata
  const handleProtectedResource = (c: { req: { raw: Request } }) => {
    const origin = getRequestOrigin(c.req.raw);
    return new Response(JSON.stringify(buildProtectedResourceMetadata(origin, '/mcp')), {
      status: 200,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'public, max-age=300',
      },
    });
  };
  app.get('/.well-known/oauth-protected-resource', handleProtectedResource);
  app.get('/.well-known/oauth-protected-resource/mcp', handleProtectedResource);
  app.get('/.well-known/oauth-protected-resource/mcp/', handleProtectedResource);

  // RFC 8414 / OIDC Authorization Server Metadata
  const handleAuthServerMetadata = (c: { req: { raw: Request } }) => {
    const origin = getRequestOrigin(c.req.raw);
    return new Response(JSON.stringify(buildAuthorizationServerMetadata(origin)), {
      status: 200,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'public, max-age=300',
      },
    });
  };
  app.get('/.well-known/oauth-authorization-server', handleAuthServerMetadata);
  app.get('/.well-known/oauth-authorization-server/mcp', handleAuthServerMetadata);
  app.get('/.well-known/openid-configuration', handleAuthServerMetadata);

  // RFC 7591 Dynamic Client Registration
  app.post('/oauth/register', async (c) => {
    const store = getOAuthStore(c.env);
    if (!store) {
      return oauthJsonError(503, 'server_error', 'OAuth persistent storage is not configured');
    }

    const clientIp = c.req.header('cf-connecting-ip')?.trim() || 'no-cf-ip';
    const dcrKey = `oauth_dcr:${clientIp}`;
    const rateCheck = await checkPasscodeRateLimit(
      c.env,
      dcrKey,
      overrides?.configStore,
      OAUTH_DCR_MAX_PER_WINDOW,
    );
    if (!rateCheck.allowed) {
      return oauthJsonError(
        429,
        'too_many_requests',
        `Too many client registration requests. Retry after ${rateCheck.retryAfterSeconds}s.`,
        { 'Retry-After': String(rateCheck.retryAfterSeconds) },
      );
    }
    await recordPasscodeFailure(c.env, dcrKey, overrides?.configStore, OAUTH_DCR_MAX_PER_WINDOW);

    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return oauthJsonError(400, 'invalid_client_metadata', 'Request body must be a JSON object');
    }

    const rawRedirectUris = body.redirect_uris;
    if (!Array.isArray(rawRedirectUris) || rawRedirectUris.length === 0 || rawRedirectUris.length > MAX_REDIRECT_URIS) {
      return oauthJsonError(
        400,
        'invalid_redirect_uri',
        `redirect_uris must be an array with 1 to ${MAX_REDIRECT_URIS} valid URIs`,
      );
    }
    const redirectUris: string[] = [];
    for (const item of rawRedirectUris) {
      const validated = typeof item === 'string' ? validateRedirectUri(item) : null;
      if (!validated) {
        return oauthJsonError(400, 'invalid_redirect_uri', 'One or more redirect_uris are invalid or disallowed');
      }
      if (!redirectUris.includes(validated)) redirectUris.push(validated);
    }

    const rawAuthMethod = typeof body.token_endpoint_auth_method === 'string'
      ? body.token_endpoint_auth_method.trim()
      : 'client_secret_post';
    if (
      rawAuthMethod !== 'client_secret_post' &&
      rawAuthMethod !== 'client_secret_basic' &&
      rawAuthMethod !== 'none'
    ) {
      return oauthJsonError(
        400,
        'invalid_client_metadata',
        'Unsupported token_endpoint_auth_method',
      );
    }
    const tokenEndpointAuthMethod: OAuthTokenEndpointAuthMethod = rawAuthMethod;

    const grantTypes = Array.isArray(body.grant_types) && body.grant_types.length > 0
      ? body.grant_types.filter((g): g is string => typeof g === 'string' && (g === 'authorization_code' || g === 'refresh_token'))
      : ['authorization_code', 'refresh_token'];
    if (!grantTypes.includes('authorization_code')) {
      return oauthJsonError(400, 'invalid_client_metadata', 'grant_types must include authorization_code');
    }

    const responseTypes = Array.isArray(body.response_types) && body.response_types.length > 0
      ? body.response_types.filter((r): r is string => typeof r === 'string' && r === 'code')
      : ['code'];
    if (!responseTypes.includes('code')) {
      return oauthJsonError(400, 'invalid_client_metadata', 'response_types must include code');
    }

    const rawName = typeof body.client_name === 'string' ? body.client_name.trim() : '';
    const appLabel = detectClientAppLabel(redirectUris);
    const clientName = (rawName || appLabel).slice(0, 128);
    const rawScope = typeof body.scope === 'string' ? body.scope : 'mcp offline_access';
    const { scope } = normalizeOAuthScopes(rawScope);

    const clientId = generateOAuthSecretValue(OAUTH_CLIENT_ID_PREFIX, 18);
    const clientSecret = tokenEndpointAuthMethod === 'none'
      ? null
      : generateOAuthSecretValue(OAUTH_CLIENT_SECRET_PREFIX, 32);
    const clientSecretHash = clientSecret ? await sha256Base64Url(clientSecret) : null;
    const createdAt = new Date().toISOString();

    await store.saveClient({
      client_id: clientId,
      client_name: clientName,
      client_secret_hash: clientSecretHash,
      redirect_uris: redirectUris,
      grant_types: grantTypes,
      response_types: responseTypes,
      token_endpoint_auth_method: tokenEndpointAuthMethod,
      scope,
      created_at: createdAt,
    });

    const responsePayload: Record<string, unknown> = {
      client_id: clientId,
      client_id_issued_at: Math.floor(Date.now() / 1000),
      client_name: clientName,
      redirect_uris: redirectUris,
      grant_types: grantTypes,
      response_types: responseTypes,
      token_endpoint_auth_method: tokenEndpointAuthMethod,
      scope,
    };
    if (clientSecret) {
      responsePayload.client_secret = clientSecret;
      responsePayload.client_secret_expires_at = 0;
    }

    return new Response(JSON.stringify(responsePayload), {
      status: 201,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        Pragma: 'no-cache',
      },
    });
  });

  // Shared validator for GET/POST /oauth/authorize
  const validateAuthorizeParams = async (
    store: McpOAuthStore,
    origin: string,
    raw: {
      client_id: string;
      redirect_uri: string;
      response_type: string;
      state: string;
      scope: string;
      code_challenge: string;
      code_challenge_method: string;
      resource: string;
    },
  ): Promise<
    | { ok: true; client: StoredOAuthClient; appLabel: string; normalizedResource: string; normalizedScope: string; defaultReadonly: boolean }
    | { ok: false; response: Response }
  > => {
    if (!raw.client_id) {
      return { ok: false, response: errorHtmlResponse(400, '缺少客户端标识', '缺少必需参数 client_id。') };
    }
    const client = await store.getClient(raw.client_id);
    if (!client) {
      return {
        ok: false,
        response: errorHtmlResponse(400, '未识别的客户端', '指定的 client_id 不存在或已过期，请在 AI 应用中重新发起连接。'),
      };
    }
    if (!raw.redirect_uri || !client.redirect_uris.includes(raw.redirect_uri)) {
      return {
        ok: false,
        response: errorHtmlResponse(400, '回调地址不匹配', 'redirect_uri 未与已注册客户端精确匹配，已拒绝跳转。'),
      };
    }
    if (raw.response_type !== 'code') {
      return {
        ok: false,
        response: errorHtmlResponse(400, '不支持的授权类型', '仅支持 response_type=code 授权码流程。'),
      };
    }
    if (raw.state.length > MAX_STATE_LENGTH) {
      return {
        ok: false,
        response: errorHtmlResponse(400, 'state 参数过长', `state 长度不得超过 ${MAX_STATE_LENGTH} 字符。`),
      };
    }
    if (!isValidMcpResource(raw.resource, origin)) {
      return {
        ok: false,
        response: errorHtmlResponse(400, '无效的 resource 参数', '请求的 resource 不属于当前 MCP 服务域名。'),
      };
    }
    if (raw.code_challenge || raw.code_challenge_method || client.token_endpoint_auth_method === 'none') {
      if (raw.code_challenge_method !== 'S256' || !isBase64UrlString(raw.code_challenge, 43, 128)) {
        return {
          ok: false,
          response: errorHtmlResponse(400, 'PKCE 参数无效', '必须使用 code_challenge_method=S256 及有效的 code_challenge。'),
        };
      }
    }

    const scopeInfo = normalizeOAuthScopes(raw.scope || client.scope);
    return {
      ok: true,
      client,
      appLabel: detectClientAppLabel(client.redirect_uris),
      normalizedResource: normalizeMcpResource(raw.resource, origin),
      normalizedScope: scopeInfo.scope,
      defaultReadonly: scopeInfo.role === 'readonly',
    };
  };

  // GET /oauth/authorize — render consent screen
  app.get('/oauth/authorize', async (c) => {
    const store = getOAuthStore(c.env);
    if (!store) {
      return errorHtmlResponse(503, 'OAuth 存储未就绪', '当前 Worker 未配置 CONFIG_DB 或 GROUP_QUEUE_DO。');
    }
    const origin = getRequestOrigin(c.req.raw);
    const raw = {
      client_id: c.req.query('client_id')?.trim() ?? '',
      redirect_uri: c.req.query('redirect_uri')?.trim() ?? '',
      response_type: c.req.query('response_type')?.trim() ?? '',
      state: c.req.query('state') ?? '',
      scope: c.req.query('scope') ?? '',
      code_challenge: c.req.query('code_challenge')?.trim() ?? '',
      code_challenge_method: c.req.query('code_challenge_method')?.trim() ?? '',
      resource: c.req.query('resource')?.trim() ?? '',
    };

    const validated = await validateAuthorizeParams(store, origin, raw);
    if (!validated.ok) return validated.response;

    const resolved = await resolveEffectiveEnv(c.env, overrides?.configStore);
    const passcodeEnabled = Boolean(
      resolved.stored.console_passcode_hash &&
        resolved.stored.console_passcode_salt &&
        resolved.stored.console_passcode_secret,
    );
    const apiTokenEnabled = Boolean(resolved.env.API_AUTH_TOKEN?.trim());
    const sessionCheck = passcodeEnabled
      ? await verifyPasscodeSessionToken(
          extractPasscodeSessionToken(c.req.raw),
          resolved.stored.console_passcode_secret,
        )
      : { valid: false };
    const csrfToken = randomBase64Url(24);
    const headers = consentHeaders({ 'Set-Cookie': buildCsrfSetCookie(c.req.raw, csrfToken) });

    return new Response(
      renderOAuthConsentHtml({
        appLabel: validated.appLabel,
        clientName: validated.client.client_name,
        clientId: validated.client.client_id,
        redirectUri: raw.redirect_uri,
        redirectHost: extractRedirectHost(raw.redirect_uri),
        responseType: raw.response_type,
        state: raw.state,
        scope: validated.normalizedScope,
        codeChallenge: raw.code_challenge,
        codeChallengeMethod: raw.code_challenge_method,
        resource: validated.normalizedResource,
        csrfToken,
        hasPasscodeSession: sessionCheck.valid,
        requiresCredential: !sessionCheck.valid && (passcodeEnabled || apiTokenEnabled),
        passcodeEnabled,
        apiTokenEnabled,
        defaultReadonly: validated.defaultReadonly,
      }),
      { status: 200, headers },
    );
  });

  // POST /oauth/authorize — handle approve / deny
  app.post('/oauth/authorize', async (c) => {
    const store = getOAuthStore(c.env);
    if (!store) {
      return errorHtmlResponse(503, 'OAuth 存储未就绪', '当前 Worker 未配置 CONFIG_DB 或 GROUP_QUEUE_DO。');
    }
    const origin = getRequestOrigin(c.req.raw);
    const form = await parseOAuthBody(c.req.raw);
    const getStr = (k: string): string => (typeof form[k] === 'string' ? (form[k] as string) : '');

    const raw = {
      client_id: getStr('client_id').trim(),
      redirect_uri: getStr('redirect_uri').trim(),
      response_type: getStr('response_type').trim(),
      state: getStr('state'),
      scope: getStr('scope'),
      code_challenge: getStr('code_challenge').trim(),
      code_challenge_method: getStr('code_challenge_method').trim(),
      resource: getStr('resource').trim(),
    };

    const validated = await validateAuthorizeParams(store, origin, raw);
    if (!validated.ok) return validated.response;

    const csrfCookie = extractCookieValue(c.req.raw, OAUTH_CSRF_COOKIE);
    const csrfField = getStr('csrf');
    if (!csrfCookie || !csrfField || !constantTimeEqual(csrfCookie, csrfField)) {
      return errorHtmlResponse(403, '安全校验失败', 'CSRF 令牌缺失或已过期，请返回 AI 应用重新发起授权。');
    }

    const action = getStr('action').trim();
    const clearCookie = buildCsrfClearCookie(c.req.raw);
    if (action === 'deny') {
      const target = appendOAuthRedirectParams(raw.redirect_uri, {
        error: 'access_denied',
        state: raw.state || undefined,
        iss: origin,
      });
      return new Response(null, {
        status: 302,
        headers: {
          Location: target,
          'Set-Cookie': clearCookie,
          'Cache-Control': 'no-store',
          'Referrer-Policy': 'no-referrer',
        },
      });
    }

    if (action !== 'approve') {
      return errorHtmlResponse(400, '无效操作', '未知的授权提交动作。');
    }

    const resolved = await resolveEffectiveEnv(c.env, overrides?.configStore);
    const passcodeEnabled = Boolean(
      resolved.stored.console_passcode_hash &&
        resolved.stored.console_passcode_salt &&
        resolved.stored.console_passcode_secret,
    );
    const expectedApiToken = resolved.env.API_AUTH_TOKEN?.trim() || '';
    const apiTokenEnabled = expectedApiToken.length > 0;
    const sessionCheck = passcodeEnabled
      ? await verifyPasscodeSessionToken(
          extractPasscodeSessionToken(c.req.raw),
          resolved.stored.console_passcode_secret,
        )
      : { valid: false };

    const forceReadonly = getStr('permission_mode') === 'readonly';

    const rerenderWithError = (status: 401 | 429, errorText: string): Response => {
      const nextCsrf = randomBase64Url(24);
      return new Response(
        renderOAuthConsentHtml({
          appLabel: validated.appLabel,
          clientName: validated.client.client_name,
          clientId: validated.client.client_id,
          redirectUri: raw.redirect_uri,
          redirectHost: extractRedirectHost(raw.redirect_uri),
          responseType: raw.response_type,
          state: raw.state,
          scope: validated.normalizedScope,
          codeChallenge: raw.code_challenge,
          codeChallengeMethod: raw.code_challenge_method,
          resource: validated.normalizedResource,
          csrfToken: nextCsrf,
          hasPasscodeSession: false,
          requiresCredential: true,
          passcodeEnabled,
          apiTokenEnabled,
          defaultReadonly: forceReadonly || validated.defaultReadonly,
          errorText,
        }),
        {
          status,
          headers: consentHeaders({ 'Set-Cookie': buildCsrfSetCookie(c.req.raw, nextCsrf) }),
        },
      );
    };

    if (!sessionCheck.valid && (passcodeEnabled || apiTokenEnabled)) {
      const clientIp = c.req.header('cf-connecting-ip')?.trim() || 'no-cf-ip';
      const ipKey = `oauth_auth:${clientIp}`;
      const [ipLimit, globalLimit] = await Promise.all([
        checkPasscodeRateLimit(c.env, ipKey, overrides?.configStore, OAUTH_AUTH_IP_MAX),
        checkPasscodeRateLimit(c.env, OAUTH_GLOBAL_AUTH_KEY, overrides?.configStore, OAUTH_AUTH_GLOBAL_MAX),
      ]);
      const blocked = !ipLimit.allowed ? ipLimit : !globalLimit.allowed ? globalLimit : null;
      if (blocked) {
        return rerenderWithError(
          429,
          `尝试次数过多，请 ${blocked.retryAfterSeconds} 秒后再试。`,
        );
      }

      const credential = getStr('credential').trim();
      let verified = false;
      if (credential) {
        if (passcodeEnabled && resolved.stored.console_passcode_hash && resolved.stored.console_passcode_salt) {
          verified = await verifyConsolePasscode(
            credential,
            resolved.stored.console_passcode_hash,
            resolved.stored.console_passcode_salt,
          );
        }
        if (!verified && apiTokenEnabled) {
          verified = constantTimeEqual(credential, expectedApiToken);
        }
      }

      if (!verified) {
        const [ipFail, globalFail] = await Promise.all([
          recordPasscodeFailure(c.env, ipKey, overrides?.configStore, OAUTH_AUTH_IP_MAX),
          recordPasscodeFailure(c.env, OAUTH_GLOBAL_AUTH_KEY, overrides?.configStore, OAUTH_AUTH_GLOBAL_MAX),
        ]);
        const failLock = !ipFail.allowed ? ipFail : !globalFail.allowed ? globalFail : null;
        if (failLock) {
          return rerenderWithError(
            429,
            `连续验证失败过多，已锁定 ${failLock.retryAfterSeconds} 秒。`,
          );
        }
        return rerenderWithError(
          401,
          `凭据验证失败，请核对后重试（剩余 ${ipFail.remainingAttempts} 次机会）。`,
        );
      }

      await clearPasscodeRateLimit(c.env, ipKey, overrides?.configStore);
    }

    const grantedScopeInfo = normalizeOAuthScopes(validated.normalizedScope, forceReadonly);
    const rawCode = generateOAuthSecretValue(OAUTH_CODE_PREFIX, 32);
    const codeHash = await sha256Base64Url(rawCode);
    const nowMs = Date.now();
    await store.saveAuthorizationCode({
      code_hash: codeHash,
      client_id: validated.client.client_id,
      redirect_uri: raw.redirect_uri,
      code_challenge: raw.code_challenge || null,
      code_challenge_method: raw.code_challenge_method || null,
      scope: grantedScopeInfo.scope,
      role: grantedScopeInfo.role,
      resource: validated.normalizedResource,
      created_at: new Date(nowMs).toISOString(),
      expires_at: new Date(nowMs + OAUTH_CODE_TTL_SECONDS * 1000).toISOString(),
    });

    const target = appendOAuthRedirectParams(raw.redirect_uri, {
      code: rawCode,
      state: raw.state || undefined,
      iss: origin,
    });
    return new Response(null, {
      status: 302,
      headers: {
        Location: target,
        'Set-Cookie': clearCookie,
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
      },
    });
  });

  // POST /oauth/token — authorization_code & persistent refresh_token exchange
  app.post('/oauth/token', async (c) => {
    const store = getOAuthStore(c.env);
    if (!store) {
      return oauthJsonError(503, 'server_error', 'OAuth persistent storage is not configured');
    }
    const origin = getRequestOrigin(c.req.raw);
    const body = await parseOAuthBody(c.req.raw);
    const grantType = typeof body.grant_type === 'string' ? body.grant_type.trim() : '';
    const creds = extractClientCredentials(c.req.raw, body);
    if (creds.conflict || !creds.clientId) {
      return oauthJsonError(401, 'invalid_client', 'Missing or conflicting client credentials');
    }

    const client = await store.getClient(creds.clientId);
    if (!client) {
      return oauthJsonError(401, 'invalid_client', 'Unknown OAuth client');
    }
    if (client.token_endpoint_auth_method !== 'none') {
      if (!creds.clientSecret || !client.client_secret_hash) {
        return oauthJsonError(401, 'invalid_client', 'Client secret is required');
      }
      const presentedHash = await sha256Base64Url(creds.clientSecret);
      if (!constantTimeEqual(presentedHash, client.client_secret_hash)) {
        return oauthJsonError(401, 'invalid_client', 'Invalid client secret');
      }
    }

    if (grantType === 'authorization_code') {
      const code = typeof body.code === 'string' ? body.code.trim() : '';
      const redirectUri = typeof body.redirect_uri === 'string' ? body.redirect_uri.trim() : '';
      const codeVerifier = typeof body.code_verifier === 'string' ? body.code_verifier.trim() : '';
      const resource = typeof body.resource === 'string' ? body.resource.trim() : '';
      if (!code) {
        return oauthJsonError(400, 'invalid_request', 'Missing authorization code');
      }
      const record = await store.consumeAuthorizationCode(await sha256Base64Url(code));
      if (!record) {
        return oauthJsonError(400, 'invalid_grant', 'Authorization code is invalid, expired, or already used');
      }
      if (record.client_id !== client.client_id) {
        return oauthJsonError(400, 'invalid_grant', 'Authorization code was issued to another client');
      }
      if (redirectUri && redirectUri !== record.redirect_uri) {
        return oauthJsonError(400, 'invalid_grant', 'redirect_uri mismatch');
      }
      if (resource) {
        if (!isValidMcpResource(resource, origin)) {
          return oauthJsonError(400, 'invalid_target', 'Invalid resource parameter');
        }
        if (normalizeMcpResource(resource, origin).replace(/\/+$/, '') !== record.resource.replace(/\/+$/, '')) {
          return oauthJsonError(400, 'invalid_grant', 'resource mismatch');
        }
      }
      if (record.code_challenge || client.token_endpoint_auth_method === 'none') {
        if (!record.code_challenge || !isValidCodeVerifier(codeVerifier)) {
          return oauthJsonError(400, 'invalid_grant', 'Missing or invalid PKCE code_verifier');
        }
        const computedChallenge = await sha256Base64Url(codeVerifier);
        if (!constantTimeEqual(computedChallenge, record.code_challenge)) {
          return oauthJsonError(400, 'invalid_grant', 'PKCE code_verifier verification failed');
        }
      }

      const accessToken = generateOAuthSecretValue(OAUTH_ACCESS_TOKEN_PREFIX, 32);
      const refreshToken = generateOAuthSecretValue(OAUTH_REFRESH_TOKEN_PREFIX, 32);
      const [accessTokenHash, refreshTokenHash] = await Promise.all([
        sha256Base64Url(accessToken),
        sha256Base64Url(refreshToken),
      ]);
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      await store.saveToken({
        id: crypto.randomUUID(),
        client_id: client.client_id,
        client_name: client.client_name,
        app_label: detectClientAppLabel(client.redirect_uris),
        access_token_hash: accessTokenHash,
        refresh_token_hash: refreshTokenHash,
        scope: record.scope,
        role: record.role,
        resource: record.resource,
        access_expires_at: new Date(nowMs + OAUTH_ACCESS_TOKEN_TTL_SECONDS * 1000).toISOString(),
        refresh_expires_at: new Date(nowMs + OAUTH_REFRESH_TOKEN_TTL_SECONDS * 1000).toISOString(),
        created_at: nowIso,
        last_used_at: nowIso,
        revoked_at: null,
      });

      return new Response(
        JSON.stringify({
          access_token: accessToken,
          token_type: 'Bearer',
          expires_in: OAUTH_ACCESS_TOKEN_TTL_SECONDS,
          refresh_token: refreshToken,
          scope: record.scope,
        }),
        {
          status: 200,
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
            Pragma: 'no-cache',
          },
        },
      );
    }

    if (grantType === 'refresh_token') {
      const refreshToken = typeof body.refresh_token === 'string' ? body.refresh_token.trim() : '';
      if (!refreshToken) {
        return oauthJsonError(400, 'invalid_request', 'Missing refresh_token');
      }
      const refreshHash = await sha256Base64Url(refreshToken);
      const existing = await store.getTokenByRefreshHash(refreshHash);
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      if (!existing || existing.revoked_at || existing.refresh_expires_at <= nowIso) {
        return oauthJsonError(400, 'invalid_grant', 'Refresh token is invalid, revoked, or expired');
      }
      if (existing.client_id !== client.client_id) {
        return oauthJsonError(400, 'invalid_grant', 'Refresh token belongs to another client');
      }

      const nextAccessToken = generateOAuthSecretValue(OAUTH_ACCESS_TOKEN_PREFIX, 32);
      const nextAccessTokenHash = await sha256Base64Url(nextAccessToken);
      const rotated = await store.rotateAccessToken({
        id: existing.id,
        nextAccessTokenHash,
        nextAccessExpiresAt: new Date(nowMs + OAUTH_ACCESS_TOKEN_TTL_SECONDS * 1000).toISOString(),
        nextRefreshExpiresAt: new Date(nowMs + OAUTH_REFRESH_TOKEN_TTL_SECONDS * 1000).toISOString(),
        lastUsedAt: nowIso,
      });
      if (!rotated) {
        return oauthJsonError(400, 'invalid_grant', 'Refresh token was revoked concurrently');
      }

      // Google Gemini Persistent Linking requires returning the exact same refresh_token
      // with extended expiration rather than rotating it.
      return new Response(
        JSON.stringify({
          access_token: nextAccessToken,
          token_type: 'Bearer',
          expires_in: OAUTH_ACCESS_TOKEN_TTL_SECONDS,
          refresh_token: refreshToken,
          scope: rotated.scope,
        }),
        {
          status: 200,
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
            Pragma: 'no-cache',
          },
        },
      );
    }

    return oauthJsonError(400, 'unsupported_grant_type', `Unsupported grant_type: ${grantType || '(empty)'}`);
  });

  // RFC 7009 Token Revocation
  app.post('/oauth/revoke', async (c) => {
    const store = getOAuthStore(c.env);
    if (!store) {
      return oauthJsonError(503, 'server_error', 'OAuth persistent storage is not configured');
    }
    const body = await parseOAuthBody(c.req.raw);
    const token = typeof body.token === 'string' ? body.token.trim() : '';
    const creds = extractClientCredentials(c.req.raw, body);
    if (creds.conflict) {
      return oauthJsonError(401, 'invalid_client', 'Conflicting client credentials');
    }

    let authenticatedClientId: string | undefined;
    if (creds.clientId || creds.usedBasic) {
      if (!creds.clientId) {
        return oauthJsonError(401, 'invalid_client', 'Invalid client credentials');
      }
      const client = await store.getClient(creds.clientId);
      if (!client) {
        return oauthJsonError(401, 'invalid_client', 'Unknown OAuth client');
      }
      if (client.token_endpoint_auth_method !== 'none') {
        if (!creds.clientSecret || !client.client_secret_hash) {
          return oauthJsonError(401, 'invalid_client', 'Client secret is required');
        }
        const presentedHash = await sha256Base64Url(creds.clientSecret);
        if (!constantTimeEqual(presentedHash, client.client_secret_hash)) {
          return oauthJsonError(401, 'invalid_client', 'Invalid client secret');
        }
      }
      authenticatedClientId = client.client_id;
    }

    if (token) {
      const tokenHash = await sha256Base64Url(token);
      await store.revokeTokenByHash(tokenHash, authenticatedClientId);
    }

    return new Response(JSON.stringify({ revoked: true }), {
      status: 200,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        Pragma: 'no-cache',
      },
    });
  });
}
