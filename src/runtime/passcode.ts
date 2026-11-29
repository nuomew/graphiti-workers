/**
 * Console access passcode hashing (PBKDF2-SHA256) and locally-stored
 * time-bounded session token signing (HMAC-SHA256, 1-30 days).
 *
 * Security invariants:
 * - Plaintext passcodes are never persisted or echoed.
 * - Passcode hash, random salt, and HMAC signing secret live only in the
 *   Worker's Durable Object runtime config store (never MySQL or cloud memory).
 * - Session tokens are issued to the browser and kept strictly in local
 *   storage (`localStorage`); clearing browser cache or switching machines
 *   removes the local token and forces re-verification.
 * - Changing or disabling the passcode rotates/clears the HMAC signing secret,
 *   immediately revoking all previously issued local tokens on other devices.
 */

import { constantTimeEqual } from './auth.js';

export const PASSCODE_SESSION_HEADER = 'x-console-passcode-session';
export const PASSCODE_SESSION_COOKIE = 'graphiti_console_passcode';
export const MIN_PASSCODE_REMEMBER_DAYS = 1;
export const MAX_PASSCODE_REMEMBER_DAYS = 30;
export const DEFAULT_PASSCODE_REMEMBER_DAYS = 7;

const PBKDF2_ITERATIONS = 60_000;
const PBKDF2_HASH_BITS = 256;
const MS_PER_DAY = 86_400_000;
const TOKEN_VERSION = 'v1';

interface PasscodeSessionPayload {
  iat: number;
  exp: number;
  days: number;
}

export function clampPasscodeRememberDays(
  value: number | undefined | null,
  fallback = DEFAULT_PASSCODE_REMEMBER_DAYS,
): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback;
  }
  const rounded = Math.trunc(value);
  return Math.min(MAX_PASSCODE_REMEMBER_DAYS, Math.max(MIN_PASSCODE_REMEMBER_DAYS, rounded));
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function fromBase64Url(input: string): Uint8Array<ArrayBuffer> | null {
  if (!input || !/^[A-Za-z0-9_-]+$/.test(input)) return null;
  const padLen = (4 - (input.length % 4)) % 4;
  const base64 = input.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat(padLen);
  try {
    const binary = atob(base64);
    const buffer = new ArrayBuffer(binary.length);
    const out = new Uint8Array(buffer);
    for (let i = 0; i < binary.length; i++) {
      out[i] = binary.charCodeAt(i);
    }
    return out;
  } catch {
    return null;
  }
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

export function generatePasscodeSecret(): string {
  return randomBase64Url(32);
}

export async function hashConsolePasscode(
  passcode: string,
  existingSalt?: string,
): Promise<{ hash: string; salt: string }> {
  const salt = existingSalt || randomBase64Url(16);
  const saltBytes = fromBase64Url(salt);
  if (!saltBytes || saltBytes.byteLength === 0) {
    throw new Error('Invalid passcode salt');
  }

  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    utf8ToBuffer(passcode),
    { name: 'PBKDF2' },
    false,
    ['deriveBits'],
  );

  const derivedBits = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt: saltBytes,
      iterations: PBKDF2_ITERATIONS,
      hash: 'SHA-256',
    },
    keyMaterial,
    PBKDF2_HASH_BITS,
  );

  return {
    hash: toBase64Url(new Uint8Array(derivedBits)),
    salt,
  };
}

export async function verifyConsolePasscode(
  passcode: string,
  expectedHash: string,
  salt: string,
): Promise<boolean> {
  if (!passcode || !expectedHash || !salt) return false;
  try {
    const { hash } = await hashConsolePasscode(passcode, salt);
    return constantTimeEqual(hash, expectedHash);
  } catch {
    return false;
  }
}

async function signHmacSha256(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    utf8ToBuffer(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, utf8ToBuffer(message));
  return toBase64Url(new Uint8Array(sig));
}

export async function issuePasscodeSessionToken(
  secret: string,
  rememberDays: number,
  nowMs: number = Date.now(),
): Promise<{ token: string; expiresAt: string; rememberDays: number }> {
  const days = clampPasscodeRememberDays(rememberDays);
  const payload: PasscodeSessionPayload = {
    iat: nowMs,
    exp: nowMs + days * MS_PER_DAY,
    days,
  };
  const payloadPart = toBase64Url(utf8ToBuffer(JSON.stringify(payload)));
  const signingInput = `${TOKEN_VERSION}.${payloadPart}`;
  const sigPart = await signHmacSha256(secret, signingInput);
  return {
    token: `${signingInput}.${sigPart}`,
    expiresAt: new Date(payload.exp).toISOString(),
    rememberDays: days,
  };
}

export interface PasscodeSessionVerification {
  valid: boolean;
  expiresAt: string | null;
  rememberDays: number | null;
}

export async function verifyPasscodeSessionToken(
  token: string | null | undefined,
  secret: string | undefined,
  nowMs: number = Date.now(),
): Promise<PasscodeSessionVerification> {
  if (!token || !secret) {
    return { valid: false, expiresAt: null, rememberDays: null };
  }
  const parts = token.trim().split('.');
  if (parts.length !== 3) {
    return { valid: false, expiresAt: null, rememberDays: null };
  }
  const [version, payloadPart, sigPart] = parts;
  if (version !== TOKEN_VERSION || !payloadPart || !sigPart) {
    return { valid: false, expiresAt: null, rememberDays: null };
  }

  try {
    const expectedSig = await signHmacSha256(secret, `${version}.${payloadPart}`);
    if (!constantTimeEqual(sigPart, expectedSig)) {
      return { valid: false, expiresAt: null, rememberDays: null };
    }

    const payloadBytes = fromBase64Url(payloadPart);
    if (!payloadBytes) {
      return { valid: false, expiresAt: null, rememberDays: null };
    }
    const parsed = JSON.parse(new TextDecoder().decode(payloadBytes)) as Partial<PasscodeSessionPayload>;
    if (
      typeof parsed.iat !== 'number' ||
      typeof parsed.exp !== 'number' ||
      typeof parsed.days !== 'number' ||
      !Number.isFinite(parsed.iat) ||
      !Number.isFinite(parsed.exp) ||
      !Number.isFinite(parsed.days)
    ) {
      return { valid: false, expiresAt: null, rememberDays: null };
    }

    // Enforce bounded 1-30 day validity window and reject expired tokens
    if (
      parsed.days < MIN_PASSCODE_REMEMBER_DAYS ||
      parsed.days > MAX_PASSCODE_REMEMBER_DAYS ||
      parsed.exp <= nowMs ||
      parsed.exp - parsed.iat > MAX_PASSCODE_REMEMBER_DAYS * MS_PER_DAY + 1_000
    ) {
      return { valid: false, expiresAt: null, rememberDays: null };
    }

    return {
      valid: true,
      expiresAt: new Date(parsed.exp).toISOString(),
      rememberDays: parsed.days,
    };
  } catch {
    return { valid: false, expiresAt: null, rememberDays: null };
  }
}

export function extractPasscodeSessionHeader(request: Request): string | null {
  const raw = request.headers.get(PASSCODE_SESSION_HEADER)?.trim();
  return raw && raw.length > 0 ? raw : null;
}

export function extractPasscodeSessionCookie(request: Request): string | null {
  const cookieHeader = request.headers.get('cookie');
  if (!cookieHeader) return null;
  const parts = cookieHeader.split(';');
  for (const part of parts) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const name = part.slice(0, idx).trim();
    if (name !== PASSCODE_SESSION_COOKIE) continue;
    const val = part.slice(idx + 1).trim();
    if (!val) return null;
    try {
      return decodeURIComponent(val);
    } catch {
      return val;
    }
  }
  return null;
}

/**
 * Reads the local-only exemption token from either the HttpOnly browser cookie
 * or the explicit `X-Console-Passcode-Session` header.
 */
export function extractPasscodeSessionToken(request: Request): string | null {
  return extractPasscodeSessionCookie(request) ?? extractPasscodeSessionHeader(request);
}

function isSecureRequest(request: Request): boolean {
  try {
    const url = new URL(request.url);
    if (url.protocol === 'https:') return true;
  } catch {
    // Ignore malformed URL
  }
  return (request.headers.get('x-forwarded-proto') ?? '').toLowerCase() === 'https';
}

export function buildPasscodeSetCookieHeader(
  request: Request,
  token: string,
  rememberDays: number,
): string {
  const days = clampPasscodeRememberDays(rememberDays);
  const maxAge = days * 86_400;
  const secure = isSecureRequest(request) ? '; Secure' : '';
  return `${PASSCODE_SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; Max-Age=${maxAge}; HttpOnly; SameSite=Lax${secure}`;
}

export function buildPasscodeClearCookieHeader(request: Request): string {
  const secure = isSecureRequest(request) ? '; Secure' : '';
  return `${PASSCODE_SESSION_COOKIE}=; Path=/; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; SameSite=Lax${secure}`;
}

/**
 * Standalone edge-rendered HTML passcode gate returned with HTTP 401 when an
 * unverified browser tries to open the Web Console (`/` or any SPA page).
 * Prevents leaking any console shell, navigation, or empty placeholder views.
 */
export function renderPasscodeGateHtml(rememberDays: number): string {
  const days = clampPasscodeRememberDays(rememberDays);
  return `<!doctype html>
<html lang="zh-CN" data-theme="light">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta name="color-scheme" content="light" />
  <title>GRAPHITI ASTRA · 云端记忆工作台 · 口令验证</title>
  <link rel="preconnect" href="https://fonts.googleapis.com" />
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
  <link href="https://fonts.googleapis.com/css2?family=Inter:wght@500;600;700;800&family=Noto+Sans+SC:wght@500;700&family=Plus+Jakarta+Sans:wght@700;800&display=swap" rel="stylesheet" />
  <style>
    :root {
      color-scheme: light;
      --bg: #eef5fc;
      --card: rgba(255, 255, 255, 0.92);
      --input: #f8fbff;
      --border: rgba(18, 138, 250, 0.18);
      --text-strong: #0f213e;
      --text: #334866;
      --muted: #647996;
      --azure: #128afa;
      --rose: #dc2663;
      --rose-soft: #fff1f5;
    }
    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      width: 100%;
      min-height: 100%;
      background: var(--bg);
      color: var(--text);
      font-family: 'Inter', 'Noto Sans SC', -apple-system, BlinkMacSystemFont, sans-serif;
      display: flex;
      align-items: center;
      padding: 24px;
      overflow-x: hidden;
    }
    .backdrop {
      position: fixed;
      inset: 0;
      background:
        linear-gradient(95deg, rgba(244, 249, 255, 0.92) 0%, rgba(244, 249, 255, 0.78) 44%, rgba(244, 249, 255, 0.08) 72%, rgba(244, 249, 255, 0) 100%),
        url('/assets/schale-hero.jpg?v=7') right center / cover no-repeat;
      z-index: 0;
    }
    .shell {
      position: relative;
      z-index: 2;
      width: 100%;
      max-width: 1180px;
      margin: 0 auto;
      display: flex;
      align-items: center;
      justify-content: flex-start;
    }
    .card {
      position: relative;
      overflow: hidden;
      width: 100%;
      max-width: 440px;
      padding: 34px 30px 28px;
      border-radius: 20px;
      background: var(--card);
      backdrop-filter: blur(22px) saturate(150%);
      border: 1px solid rgba(18, 138, 250, 0.18);
      box-shadow:
        0 24px 56px -18px rgba(15, 52, 96, 0.18),
        0 4px 14px -4px rgba(18, 138, 250, 0.1);
      display: flex;
      flex-direction: column;
      gap: 20px;
    }
    .card::before {
      content: '';
      position: absolute;
      inset: 0 0 auto 0;
      height: 3.5px;
      background: linear-gradient(90deg, #128afa 0%, #35c5eb 58%, #f26d9e 100%);
    }
    .hero {
      display: flex;
      flex-direction: column;
      align-items: center;
      text-align: center;
      gap: 10px;
    }
    .avatar {
      width: 78px;
      height: 78px;
      border-radius: 50%;
      overflow: hidden;
      border: 2.5px solid #ffffff;
      box-shadow: 0 0 0 2px rgba(18, 138, 250, 0.28), 0 10px 22px -8px rgba(18, 138, 250, 0.35);
    }
    .avatar img {
      width: 100%;
      height: 100%;
      object-fit: cover;
      display: block;
    }
    .chips { display: flex; gap: 8px; flex-wrap: wrap; justify-content: center; align-items: center; }
    .skew-tag {
      display: inline-flex;
      align-items: center;
      padding: 4px 14px 4px 10px;
      font-family: 'Plus Jakarta Sans', sans-serif;
      font-size: 11px;
      font-weight: 800;
      letter-spacing: 0.06em;
      color: #ffffff;
      background: linear-gradient(95deg, #259fff 0%, #128afa 100%);
      clip-path: polygon(0 0, 100% 0, calc(100% - 8px) 100%, 0 100%);
    }
    .chip {
      padding: 3px 10px;
      border-radius: 999px;
      font-size: 11.5px;
      font-weight: 600;
      border: 1px solid rgba(18, 138, 250, 0.22);
      background: #eff7ff;
      color: #0e6ecf;
    }
    h1 {
      margin: 2px 0 0;
      font-family: 'Plus Jakarta Sans', 'Noto Sans SC', sans-serif;
      font-size: 20px;
      font-weight: 800;
      color: var(--text-strong);
      letter-spacing: -0.01em;
    }
    p { margin: 0; font-size: 12.5px; line-height: 1.65; color: var(--muted); }
    form { display: flex; flex-direction: column; gap: 12px; }
    label { font-size: 12.5px; font-weight: 600; color: var(--text-strong); }
    .input-wrap { position: relative; display: flex; align-items: center; }
    input {
      width: 100%;
      height: 44px;
      padding: 0 52px 0 14px;
      border-radius: 12px;
      border: 1px solid var(--border);
      background: var(--input);
      color: var(--text-strong);
      font-size: 14px;
      outline: none;
      transition: border-color 150ms ease, box-shadow 150ms ease, background-color 150ms ease;
    }
    input:focus {
      background: #ffffff;
      border-color: var(--azure);
      box-shadow: 0 0 0 3.5px rgba(18, 138, 250, 0.14);
    }
    .toggle-btn {
      position: absolute;
      right: 6px;
      height: 32px;
      padding: 0 10px;
      border-radius: 8px;
      border: none;
      background: transparent;
      color: var(--muted);
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
    }
    .toggle-btn:hover { color: var(--azure); background: #eff7ff; }
    .submit-btn {
      height: 44px;
      border: none;
      border-radius: 12px;
      background: linear-gradient(135deg, #27a2ff 0%, #128afa 100%);
      color: #ffffff;
      font-family: inherit;
      font-size: 13.5px;
      font-weight: 700;
      cursor: pointer;
      white-space: nowrap;
      box-shadow: 0 8px 20px -6px rgba(18, 138, 250, 0.5);
      transition: transform 180ms ease, box-shadow 180ms ease, filter 180ms ease;
    }
    .submit-btn:hover:not(:disabled) {
      transform: translateY(-1px);
      filter: brightness(1.04);
      box-shadow: 0 12px 24px -6px rgba(18, 138, 250, 0.56);
    }
    .submit-btn:active:not(:disabled) { transform: translateY(0); }
    .submit-btn:disabled { opacity: 0.55; cursor: not-allowed; }
    .error {
      display: none;
      padding: 10px 13px;
      border-radius: 10px;
      font-size: 12.5px;
      font-weight: 600;
      background: var(--rose-soft);
      border: 1px solid rgba(220, 38, 99, 0.25);
      color: var(--rose);
    }
    .error.show { display: block; }
    @media (max-width: 860px) {
      .shell { justify-content: center; }
      .backdrop {
        background:
          linear-gradient(180deg, rgba(244, 249, 255, 0.55) 0%, rgba(244, 249, 255, 0.92) 60%),
          url('/assets/schale-hero.jpg?v=7') 78% top / cover no-repeat;
      }
    }
  </style>
</head>
<body>
  <div class="backdrop" aria-hidden="true"></div>
  <div class="shell">
    <main class="card" role="dialog" aria-modal="true" aria-labelledby="gate-title">
      <div class="hero">
        <div class="avatar"><img src="/assets/schale-avatar.jpg?v=7" alt="Astra" /></div>
        <div class="chips">
          <span class="skew-tag">SCHALE ACCESS</span>
          <span class="chip">本机 ${days} 天免验证</span>
        </div>
        <h1 id="gate-title">GRAPHITI ASTRA 控制台已锁定</h1>
        <p>未通过口令验证禁止访问控制台。验证成功后仅在本机浏览器保留 ${days} 天免验证凭证，清理缓存或更换电脑均需重新验证。</p>
      </div>
      <form id="passcode-form" method="post" novalidate>
        <label for="passcode-input">访问口令</label>
        <div class="input-wrap">
          <input id="passcode-input" name="passcode" type="password" autocomplete="current-password" autocapitalize="none" autocorrect="off" spellcheck="false" enterkeyhint="done" placeholder="请输入访问口令..." required autofocus />
          <button id="toggle-vis" class="toggle-btn" type="button" aria-pressed="false">显示</button>
        </div>
        <div id="gate-error" class="error" role="alert"></div>
        <button id="submit-btn" class="submit-btn" type="submit">验证并进入工作台（本机 ${days} 天免验证）</button>
      </form>
    </main>
  </div>
  <script>
    (function () {
      var form = document.getElementById('passcode-form');
      var input = document.getElementById('passcode-input');
      var errBox = document.getElementById('gate-error');
      var btn = document.getElementById('submit-btn');
      var toggle = document.getElementById('toggle-vis');
      toggle.addEventListener('click', function () {
        var showing = input.type === 'text';
        input.type = showing ? 'password' : 'text';
        toggle.setAttribute('aria-pressed', showing ? 'false' : 'true');
        toggle.textContent = showing ? '显示' : '隐藏';
      });
      input.addEventListener('input', function () {
        errBox.classList.remove('show');
        errBox.textContent = '';
      });
      form.addEventListener('submit', async function (e) {
        e.preventDefault();
        var code = (input.value || '').trim();
        if (!code) {
          errBox.textContent = '✘ 请输入访问口令后再继续。';
          errBox.classList.add('show');
          input.focus();
          return;
        }
        btn.disabled = true;
        btn.textContent = '验证中...';
        errBox.classList.remove('show');
        try {
          var res = await fetch('/api/passcode/verify', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ passcode: code })
          });
          var data = await res.json().catch(function () { return {}; });
          if (!res.ok) {
            throw new Error(data.error || '访问口令错误，请重新输入');
          }
          try {
            if (data.session_token && data.expires_at) {
              localStorage.setItem('graphiti_console_passcode_session', JSON.stringify({
                token: data.session_token,
                expiresAt: data.expires_at,
                rememberDays: data.remember_days || ${days}
              }));
            }
          } catch (_) {}
          window.location.reload();
        } catch (err) {
          errBox.textContent = '✘ ' + (err && err.message ? err.message : '验证失败，请重试');
          errBox.classList.add('show');
          btn.disabled = false;
          btn.textContent = '验证并进入控制台（本机 ${days} 天免验证）';
          input.focus();
          input.select();
        }
      });
    })();
  </script>
</body>
</html>`;
}
