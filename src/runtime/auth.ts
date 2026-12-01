/**
 * Constant-time API authentication & authorization guard compatible with:
 * - Static primary Bearer token (`Authorization: Bearer <API_AUTH_TOKEN>`)
 * - Scoped / read-only API tokens persisted in runtime config (`gw_tok_...`)
 * - Header API key (`X-API-Key: <token>`)
 * - Cloudflare Zero Trust Access (`Cf-Access-Authenticated-User-Email` / MCP Portals)
 */

import type { Env } from '../types/env.js';
import type { ScopedApiTokenEntry, StoredRuntimeConfig } from './config-store.js';

export function constantTimeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  const maxLen = Math.max(ab.length, bb.length);
  let diff = ab.length ^ bb.length;
  for (let i = 0; i < maxLen; i++) {
    diff |= (ab[i] ?? 0) ^ (bb[i] ?? 0);
  }
  return diff === 0;
}

export type AuthRole = 'admin' | 'readwrite' | 'readonly';

export interface AuthCheckResult {
  authorized: boolean;
  principal: string;
  role: AuthRole;
  /** `null` means unrestricted access across all group_ids; non-empty array enforces strict group scoping. */
  allowedGroups: string[] | null;
  blockDestructive: boolean;
  tokenId?: string;
  tokenLabel?: string;
  reason?: string;
}

export const DEFAULT_ADMIN_AUTH: AuthCheckResult = {
  authorized: true,
  principal: 'system-admin',
  role: 'admin',
  allowedGroups: null,
  blockDestructive: false,
};

export function isGroupAllowed(groupId: string, auth?: AuthCheckResult | null): boolean {
  if (!auth?.allowedGroups || auth.allowedGroups.length === 0) return true;
  return auth.allowedGroups.includes(groupId);
}

/**
 * Resolve effective group_ids under a scoped token boundary.
 * - If `auth.allowedGroups` is null/empty, returns `{ groups: requested ?? null, denied: [] }`.
 * - If `requested` is omitted/empty, narrows query scope to `auth.allowedGroups`.
 * - If `requested` contains explicit groups outside `auth.allowedGroups`, reports them in `denied`.
 */
export function resolveScopedGroupFilter(
  requested: string[] | null | undefined,
  auth?: AuthCheckResult | null,
): { groups: string[] | null; denied: string[] } {
  const allowed = auth?.allowedGroups;
  if (!allowed || allowed.length === 0) {
    return { groups: requested && requested.length > 0 ? requested : null, denied: [] };
  }
  const allowedSet = new Set(allowed);
  if (!requested || requested.length === 0) {
    return { groups: [...allowed], denied: [] };
  }
  const permitted: string[] = [];
  const denied: string[] = [];
  for (const g of requested) {
    if (allowedSet.has(g)) permitted.push(g);
    else denied.push(g);
  }
  return { groups: permitted, denied };
}

export function verifyRequestAuth(
  request: Request,
  env: Env,
  storedConfig?: StoredRuntimeConfig | null,
  surface: 'mcp' | 'api' = 'mcp',
): AuthCheckResult {
  const cfUser = request.headers.get('cf-access-authenticated-user-email');
  const expectedToken = env.API_AUTH_TOKEN?.trim() || '';
  const scopedTokens: ScopedApiTokenEntry[] = storedConfig?.scoped_api_tokens ?? [];
  const mcpSoftLock = surface === 'mcp' && Boolean(storedConfig?.mcp_block_destructive);

  if (!expectedToken && scopedTokens.length === 0) {
    return {
      authorized: true,
      principal: cfUser ? `cf-access:${cfUser}` : 'anonymous',
      role: 'admin',
      allowedGroups: null,
      blockDestructive: mcpSoftLock,
    };
  }

  const authHeader = request.headers.get('authorization') ?? '';
  const apiKeyHeader = request.headers.get('x-api-key') ?? '';

  let provided = '';
  if (authHeader.toLowerCase().startsWith('bearer ')) {
    provided = authHeader.slice(7).trim();
  } else if (apiKeyHeader.trim()) {
    provided = apiKeyHeader.trim();
  }

  if (!provided) {
    return {
      authorized: false,
      principal: 'unauthenticated',
      role: 'readonly',
      allowedGroups: [],
      blockDestructive: true,
      reason: 'Missing Authorization Bearer token or X-API-Key header',
    };
  }

  const matchesPrimary = expectedToken.length > 0 && constantTimeEqual(provided, expectedToken);

  let matchedScoped: ScopedApiTokenEntry | null = null;
  for (const entry of scopedTokens) {
    if (constantTimeEqual(provided, entry.token) && !matchedScoped) {
      matchedScoped = entry;
    }
  }

  if (matchesPrimary) {
    return {
      authorized: true,
      principal: cfUser ? `cf-access:${cfUser}` : 'bearer-token',
      role: 'admin',
      allowedGroups: null,
      blockDestructive: mcpSoftLock,
    };
  }

  if (matchedScoped) {
    const allowedGroups =
      matchedScoped.allowed_groups.length > 0 ? [...matchedScoped.allowed_groups] : null;
    return {
      authorized: true,
      principal: `scoped-token:${matchedScoped.id}`,
      role: matchedScoped.role,
      allowedGroups,
      blockDestructive:
        matchedScoped.role === 'readonly' ||
        Boolean(matchedScoped.block_destructive) ||
        mcpSoftLock,
      tokenId: matchedScoped.id,
      tokenLabel: matchedScoped.label,
    };
  }

  return {
    authorized: false,
    principal: 'unauthenticated',
    role: 'readonly',
    allowedGroups: [],
    blockDestructive: true,
    reason: 'Invalid API authentication token',
  };
}
