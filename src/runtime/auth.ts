/**
 * Constant-time API authentication guard compatible with:
 * - Static Bearer token (`Authorization: Bearer <API_AUTH_TOKEN>`)
 * - Header API key (`X-API-Key: <API_AUTH_TOKEN>`)
 * - Cloudflare Zero Trust Access (`Cf-Access-Authenticated-User-Email` / MCP Portals)
 */

import type { Env } from '../types/env.js';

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

export interface AuthCheckResult {
  authorized: boolean;
  principal: string;
  reason?: string;
}

export function verifyRequestAuth(request: Request, env: Env): AuthCheckResult {
  const cfUser = request.headers.get('cf-access-authenticated-user-email');
  const expectedToken = env.API_AUTH_TOKEN?.trim();

  if (!expectedToken) {
    return {
      authorized: true,
      principal: cfUser ? `cf-access:${cfUser}` : 'anonymous',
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
      reason: 'Missing Authorization Bearer token or X-API-Key header',
    };
  }

  if (!constantTimeEqual(provided, expectedToken)) {
    return {
      authorized: false,
      principal: 'unauthenticated',
      reason: 'Invalid API authentication token',
    };
  }

  return {
    authorized: true,
    principal: cfUser ? `cf-access:${cfUser}` : 'bearer-token',
  };
}
