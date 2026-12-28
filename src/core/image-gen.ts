/**
 * SophNet Vision Image Generation client + Cloudflare R2 persistence & Worker direct media delivery.
 *
 * Implements the official SophNet image generation endpoints documented at
 * `https://www.sophnet.com/docs/component/vision_model.html` across both generation modes:
 * - Text-to-Image (`text_to_image` / T2I): text prompt only
 * - Image-to-Image (`image_to_image` / I2I): 1–3 reference images + text prompt
 *
 * Supported official SophNet endpoints:
 * 1. Aggregated async task API (recommended):
 *    - POST `{baseUrl}/imagegenerator/task`
 *    - GET  `{baseUrl}/imagegenerator/task/{taskId}`
 *    Models: `Qwen-Image`, `Qwen-Image-Plus`, `Z-Image-Turbo`, `Wan2.6-T2I` (T2I),
 *            `Qwen-Image-Edit-2509` (I2I)
 * 2. Volces Seedream synchronous passthrough API:
 *    - POST `{baseUrl}/imagegenerator`
 *    Models: `doubao-seedream-5-0-260128`, `doubao-seedream-4-5-251128`, `doubao-seedream-4-0-250828` (T2I & I2I)
 * 3. Bailian synchronous passthrough API:
 *    - POST `{baseUrl}/image-edit`
 *    Models: `wan2.7-image-pro`, `wan2.7-image`, `qwen-image-3.0-pro`, `qwen-image-2.0-pro`,
 *            `qwen-image-2.0` (T2I & I2I), `qwen-image-plus`, `qwen-image`, `z-image-turbo` (T2I)
 *
 * Workers Free 10ms CPU & Security invariants:
 * - Multi-request stepped execution for Workers Free 10ms CPU budget:
 *   * Async models default to `wait: false` (submit returns `task_id` immediately in <1ms CPU);
 *     even when `wait: true`, inline polling is hard-capped at 2 short attempts.
 *   * `check_image_task` archives at most 1 image per request (`MAX_ARCHIVE_IMAGES_PER_REQUEST = 1`),
 *     tracking `image_index` / `total_count` in R2 metadata so multi-image tasks (`n=2..4`) archive
 *     across separate requests without exceeding CPU or subrequest limits.
 *   * Streaming first-chunk magic-byte check + zero-copy `FixedLengthStream` R2 put when Content-Length
 *     is known (avoiding full-image V8 buffer copies).
 *   * Reference images prefer HTTPS URLs (upload via `POST /api/images/reference` in a separate request);
 *     inline base64 data URIs are O(1) prefix+magic-byte validated and tightly capped (`<= 1.5 MB` chars).
 * - Strict canonical lowercase R2 group IDs (`/^[a-z0-9_-]{1,64}$/`) — zero lossy slug folding or silent `'main'` fallback.
 * - Full SSRF protection on external API, reference & download URLs: HTTPS-only, strips trailing FQDN dots,
 *   full 8-hextet IPv6 parsing, RFC 1918/2544/link-local/CGNAT IPv4 blocking, manual redirect hop checks,
 *   and `redirect: 'manual'` on all upstream API calls.
 * - Magic-byte raster image verification (`image/png`, `image/jpeg`, `image/webp`, `image/gif` only).
 * - Zero secret echoing: every upstream error strips both generic credential patterns and the literal API key.
 */

import { redactErrorSecrets } from '../runtime/config-store.js';
import {
  type Env,
  getImageApiBaseUrl,
  getImageModel,
  type R2BucketLike,
  type R2ObjectLike,
  type R2PutOptionsLike,
} from '../types/env.js';

export type SophNetImageApiMode = 'auto' | 'async_task' | 'volces_sync' | 'bailian_sync';
export type ResolvedSophNetImageApiMode = 'async_task' | 'volces_sync' | 'bailian_sync';
export type ImageGenerationMode = 'auto' | 'text_to_image' | 'image_to_image';
export type ResolvedImageGenerationMode = 'text_to_image' | 'image_to_image';

export const MAX_IMAGE_BYTES = 20 * 1024 * 1024; // 20 MiB hard cap per generated image
export const MAX_REFERENCE_UPLOAD_BYTES = 10 * 1024 * 1024; // 10 MiB hard cap per binary reference upload
export const MAX_UPSTREAM_JSON_BYTES = 2 * 1024 * 1024; // 2 MiB cap for upstream JSON payloads (10ms CPU guard)
export const MAX_REFERENCE_DATA_URI_CHARS = 700_000; // ~700 KB chars (~500 KiB binary) for inline base64 ref (use POST /api/images/reference for larger files)
export const MAX_TOTAL_REFERENCE_CHARS = 1_000_000; // 1 MB combined inline base64 chars cap (10ms CPU guard)
export const MAX_B64_DECODE_CHARS = 1_000_000; // Guard V8 base64 decode CPU budget on inline upstream b64_json
export const MAX_IMAGES_PER_REQUEST = 4;
export const MAX_ARCHIVE_IMAGES_PER_REQUEST = 1; // Workers Free 10ms CPU: archive at most 1 image per HTTP request
export const MAX_INLINE_POLL_ATTEMPTS = 2; // Even with wait=true, cap inline polling to 2 attempts before handing off
export const MAX_INLINE_MCP_IMAGE_BYTES = 512 * 1024; // 512 KiB cap for optional MCP base64 preview (<0.5ms CPU via native Buffer)
export const DEFAULT_POLL_INTERVAL_MS = 2_500;
export const DEFAULT_MAX_WAIT_MS = 5_000;
export const DEFAULT_I2I_MODEL = 'Qwen-Image-Edit-2509';
export const DEFAULT_T2I_MODEL = 'Qwen-Image-Plus';
const MAX_REDIRECT_HOPS = 3;
const REVERSE_TS_CEILING = 9_999_999_999_999;
const GENERATED_KEY_PREFIX = 'generated/';
const REFERENCE_KEY_PREFIX = 'references/';
const TASK_STATE_KEY_PREFIX = 'tasks/';
const UTF8_DECODER = new TextDecoder();

/**
 * Strict canonical group ID allowed for R2 partitioning & scoped token enforcement.
 * Lowercase ASCII only so case/symbol folding can never collide two distinct groups.
 */
export const CANONICAL_R2_GROUP_RE = /^[a-z0-9_-]{1,64}$/;

/**
 * Accepts both the new reverse-timestamp key format (`generated/{group}/{13-digit-revTs}-{YYYYMMDD}-{uuid}.{ext}`)
 * and the legacy date-path format (`generated/{group}/{YYYY}/{MM}/{DD}/{uuid}.{ext}`).
 */
const SAFE_GENERATED_KEY_RE =
  /^generated\/([a-z0-9_-]{1,64})\/(?:\d{13}-\d{8}-[0-9a-f-]{8,64}|\d{4}\/\d{2}\/\d{2}\/[0-9a-f-]{8,64})\.(?:png|jpg|webp|gif)$/;

/**
 * Media delivery allowlist for `GET /media/r2/*`: serves both generated images (`generated/...`)
 * and uploaded I2I reference images (`references/...`) without leaking reference files into the gallery.
 */
const SAFE_MEDIA_KEY_RE =
  /^(?:generated|references)\/([a-z0-9_-]{1,64})\/(?:\d{13}-\d{8}-[0-9a-f-]{8,64}|\d{4}\/\d{2}\/\d{2}\/[0-9a-f-]{8,64})\.(?:png|jpg|webp|gif)$/;

// Exact lowercase model IDs documented under Bailian synchronous passthrough (`POST /image-edit`)
const BAILIAN_SYNC_EXACT_MODELS = new Set([
  'wan2.7-image-pro',
  'wan2.7-image',
  'qwen-image-3.0-pro',
  'qwen-image-2.0-pro',
  'qwen-image-2.0',
  'qwen-image-plus',
  'qwen-image',
  'z-image-turbo',
]);

// Official SophNet text-to-image-only models (reject reference_images or auto-switch when default)
const T2I_ONLY_MODELS_LOWER = new Set([
  'qwen-image',
  'qwen-image-plus',
  'z-image-turbo',
  'wan2.6-t2i',
]);

// Official SophNet image-to-image-only models (require 1-3 reference_images)
const I2I_ONLY_MODELS_LOWER = new Set(['qwen-image-edit-2509']);

export interface GenerateImageInput {
  prompt: string;
  mode?: ImageGenerationMode;
  model?: string;
  negative_prompt?: string;
  reference_images?: string[];
  size?: string;
  n?: number;
  seed?: number;
  prompt_extend?: boolean;
  watermark?: boolean;
  save_to_jpeg?: boolean;
  output_format?: 'png' | 'jpeg' | 'webp';
  api_mode?: SophNetImageApiMode;
  group_id?: string;
  wait?: boolean;
  include_image_content?: boolean;
}

export interface StoredGeneratedImage {
  r2_key: string;
  url: string;
  storage_backend: 'r2';
  url_mode: 'r2_public_domain' | 'worker_direct';
  content_type: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';
  size_bytes: number;
  size: string | null;
  model: string;
  group_id: string;
  prompt: string;
  orig_prompt: string | null;
  task_id: string | null;
  image_index?: number;
  created_at: string;
  inline_base64?: string;
  inline_image_omitted_reason?: string;
}

export interface UploadedReferenceImage {
  r2_key: string;
  url: string;
  storage_backend: 'r2';
  url_mode: 'r2_public_domain' | 'worker_direct';
  content_type: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';
  size_bytes: number;
  group_id: string;
  created_at: string;
}

export interface GenerateImageOutcome {
  status: 'succeeded' | 'pending';
  provider: 'sophnet';
  api_mode: ResolvedSophNetImageApiMode;
  generation_mode: ResolvedImageGenerationMode;
  model: string;
  group_id: string;
  task_id: string | null;
  task_status: string;
  primary_url: string | null;
  primary_r2_key: string | null;
  images: StoredGeneratedImage[];
  archived_count: number;
  total_count: number;
  remaining_count: number;
  message: string;
  notes?: string[];
}

export interface ListedR2Image {
  r2_key: string;
  url: string;
  content_type: string;
  size_bytes: number;
  size: string | null;
  group_id: string;
  model: string | null;
  prompt: string | null;
  task_id: string | null;
  created_at: string | null;
}

export interface ImageGenRuntimeOptions {
  env: Env;
  requestOrigin?: string;
  fetchImpl?: typeof fetch;
  sleepImpl?: (ms: number) => Promise<void>;
  pollIntervalMs?: number;
  maxWaitMs?: number;
  maxPollAttempts?: number;
  /** Override for unit tests running against mock/local servers; production always leaves this false. */
  allowInsecureDownloadUrl?: boolean;
}

interface UpstreamImageCandidate {
  url?: string;
  b64Json?: string;
  origPrompt?: string | null;
}

interface DetectedRasterImage {
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';
  ext: 'png' | 'jpg' | 'webp' | 'gif';
}

export function sanitizeSecretError(err: unknown, apiKey?: string): string {
  const raw = err instanceof Error ? err.message : String(err);
  let cleaned = redactErrorSecrets(raw);
  const trimmedKey = apiKey?.trim();
  if (trimmedKey && trimmedKey.length >= 4) {
    cleaned = cleaned.split(trimmedKey).join('****');
  }
  return cleaned;
}

export function resolveSophNetApiMode(
  model: string,
  requestedMode: SophNetImageApiMode = 'auto',
): ResolvedSophNetImageApiMode {
  if (requestedMode !== 'auto') return requestedMode;
  const trimmed = model.trim();
  const lower = trimmed.toLowerCase();
  if (lower.startsWith('doubao-seedream')) {
    return 'volces_sync';
  }
  // Exact match preserves uppercase aggregated models (`Qwen-Image-Plus`, `Qwen-Image`, `Z-Image-Turbo`)
  // while routing official lowercase Bailian passthrough IDs (`qwen-image-plus`, `qwen-image`, `z-image-turbo`)
  // and versioned Bailian models (`wan2.7-image*`, `qwen-image-2.0*`, `qwen-image-3.0*`) to `/image-edit`.
  if (
    BAILIAN_SYNC_EXACT_MODELS.has(trimmed) ||
    lower.startsWith('wan2.7-image') ||
    lower.startsWith('qwen-image-2.0') ||
    lower.startsWith('qwen-image-3.0')
  ) {
    return 'bailian_sync';
  }
  return 'async_task';
}

/**
 * Strictly validate an R2 group ID without lossy case/symbol folding or silent `'main'` fallback.
 */
export function assertCanonicalR2GroupId(groupId: string): string {
  const trimmed = groupId.trim();
  if (!CANONICAL_R2_GROUP_RE.test(trimmed)) {
    throw new Error(
      `Invalid R2 group_id '${trimmed}': only lowercase letters, digits, underscores, and hyphens (1-64 chars) are allowed`,
    );
  }
  return trimmed;
}

/**
 * Extract canonical R2 group whitelist from a scoped token's `allowedGroups` without lossy folding.
 * Non-canonical entries (e.g., uppercase or non-ASCII) are excluded rather than collapsed into `'main'`.
 */
export function resolveAllowedR2GroupSet(allowedGroups?: string[] | null): Set<string> | null {
  if (!allowedGroups || allowedGroups.length === 0) return null;
  const set = new Set<string>();
  for (const g of allowedGroups) {
    if (CANONICAL_R2_GROUP_RE.test(g)) {
      set.add(g);
    }
  }
  return set;
}

export function isSafeGeneratedImageKey(key: string): boolean {
  return SAFE_GENERATED_KEY_RE.test(key);
}

export function isSafeMediaImageKey(key: string): boolean {
  return SAFE_MEDIA_KEY_RE.test(key);
}

export function extractGroupFromImageKey(key: string): string | null {
  const match = SAFE_MEDIA_KEY_RE.exec(key);
  return match?.[1] ?? null;
}

/**
 * Resolve explicit or inferred generation mode (`text_to_image` vs `image_to_image`) and
 * align/validate the target SophNet model so callers never accidentally send reference images
 * to a T2I-only model or omit reference images on `Qwen-Image-Edit-2509`.
 */
export function resolveGenerationModeAndModel(params: {
  requestedMode?: ImageGenerationMode;
  explicitModel?: string;
  configuredModel: string;
  referenceCount: number;
}): {
  generationMode: ResolvedImageGenerationMode;
  model: string;
  notes: string[];
} {
  const requestedMode = params.requestedMode ?? 'auto';
  const refCount = params.referenceCount;

  if (requestedMode === 'text_to_image' && refCount > 0) {
    throw new Error(
      'text_to_image mode does not accept reference_images; set mode="image_to_image" (or "auto") to use reference images.',
    );
  }
  if (requestedMode === 'image_to_image' && refCount === 0) {
    throw new Error('image_to_image mode requires 1–3 reference_images');
  }

  const generationMode: ResolvedImageGenerationMode =
    requestedMode === 'auto' ? (refCount > 0 ? 'image_to_image' : 'text_to_image') : requestedMode;

  const explicit = params.explicitModel?.trim() || '';
  const notes: string[] = [];

  if (explicit) {
    const lower = explicit.toLowerCase();
    if (generationMode === 'text_to_image' && I2I_ONLY_MODELS_LOWER.has(lower)) {
      throw new Error(`Model ${explicit} requires 1–3 reference_images (image_to_image mode)`);
    }
    if (generationMode === 'image_to_image' && T2I_ONLY_MODELS_LOWER.has(lower)) {
      throw new Error(
        `Model ${explicit} only supports text_to_image (T2I). For reference-image generation (image_to_image), use ${DEFAULT_I2I_MODEL}, doubao-seedream-5-0-260128, qwen-image-2.0-pro, or wan2.7-image-pro.`,
      );
    }
    return { generationMode, model: explicit, notes };
  }

  const fallback = params.configuredModel.trim() || DEFAULT_T2I_MODEL;
  const fallbackLower = fallback.toLowerCase();
  if (generationMode === 'image_to_image' && T2I_ONLY_MODELS_LOWER.has(fallbackLower)) {
    notes.push(
      `Auto-switched model from T2I-only '${fallback}' to '${DEFAULT_I2I_MODEL}' for image_to_image mode.`,
    );
    return { generationMode, model: DEFAULT_I2I_MODEL, notes };
  }
  if (generationMode === 'text_to_image' && I2I_ONLY_MODELS_LOWER.has(fallbackLower)) {
    notes.push(
      `Auto-switched model from I2I-only '${fallback}' to '${DEFAULT_T2I_MODEL}' for text_to_image mode.`,
    );
    return { generationMode, model: DEFAULT_T2I_MODEL, notes };
  }

  return { generationMode, model: fallback, notes };
}

/**
 * Detect raster image format strictly from magic bytes (never trusting file extensions or headers).
 */
export function detectRasterImageFormat(bytes: Uint8Array): DetectedRasterImage | null {
  if (bytes.length < 12) return null;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return { mimeType: 'image/png', ext: 'png' };
  }
  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { mimeType: 'image/jpeg', ext: 'jpg' };
  }
  // WebP: RIFF....WEBP
  if (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return { mimeType: 'image/webp', ext: 'webp' };
  }
  // GIF87a / GIF89a
  if (
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return { mimeType: 'image/gif', ext: 'gif' };
  }
  return null;
}

function isBlockedIpv4Octets(a: number, b: number, c: number, d: number): boolean {
  if ([a, b, c, d].some((n) => !Number.isFinite(n) || n < 0 || n > 255)) return true;
  if (a === 0 || a === 10 || a === 127) return true; // Current network, RFC 1918, Loopback
  if (a === 169 && b === 254) return true; // Link-local / Cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC 1918
  if (a === 192 && b === 168) return true; // RFC 1918
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT (RFC 6598)
  if (a === 198 && (b === 18 || b === 19)) return true; // Benchmarking (RFC 2544)
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // IETF protocol / TEST-NET-1
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // Multicast & Reserved
  return false;
}

function parseIpv4Dotted(raw: string): [number, number, number, number] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(raw);
  if (!m) return null;
  const parts = m.slice(1).map((s) => Number.parseInt(s, 10));
  if (parts.some((n) => !Number.isFinite(n) || n < 0 || n > 255)) return null;
  return parts as [number, number, number, number];
}

/**
 * Expand a full or compressed IPv6 literal (with optional trailing dotted IPv4) into 8 16-bit hextets.
 * Returns null if malformed (callers must fail-closed on null).
 */
function parseIpv6Hextets(raw: string): number[] | null {
  let addr = raw.trim().toLowerCase();
  // Strip optional zone ID (e.g. %eth0)
  const zoneIdx = addr.indexOf('%');
  if (zoneIdx !== -1) addr = addr.slice(0, zoneIdx);

  // Convert trailing embedded IPv4 (e.g. ::ffff:127.0.0.1 or ::127.0.0.1) to two 16-bit hex groups
  if (addr.includes('.')) {
    const lastColon = addr.lastIndexOf(':');
    if (lastColon === -1) return null;
    const ipv4 = parseIpv4Dotted(addr.slice(lastColon + 1));
    if (!ipv4) return null;
    const hi = ((ipv4[0] << 8) | ipv4[1]).toString(16);
    const lo = ((ipv4[2] << 8) | ipv4[3]).toString(16);
    addr = `${addr.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const doubleColonParts = addr.split('::');
  if (doubleColonParts.length > 2) return null;

  const parseGroups = (seg: string): number[] | null => {
    if (!seg) return [];
    const tokens = seg.split(':');
    const nums: number[] = [];
    for (const tok of tokens) {
      if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
      nums.push(Number.parseInt(tok, 16));
    }
    return nums;
  };

  if (doubleColonParts.length === 1) {
    const groups = parseGroups(doubleColonParts[0]!);
    return groups && groups.length === 8 ? groups : null;
  }

  const left = parseGroups(doubleColonParts[0]!);
  const right = parseGroups(doubleColonParts[1]!);
  if (!left || !right) return null;
  const fillCount = 8 - (left.length + right.length);
  if (fillCount < 1) return null;
  return [...left, ...new Array<number>(fillCount).fill(0), ...right];
}

function isBlockedIpv6(raw: string): boolean {
  const h = parseIpv6Hextets(raw);
  if (!h) return true; // Fail-closed on malformed IPv6

  const [h0, h1, h2, h3, h4, h5, h6, h7] = h as [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  const allFirstSixZero = h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0;

  // ::/128 (unspecified), ::1/128 (loopback), ::/96 (deprecated IPv4-compatible, e.g. ::127.0.0.1)
  if (allFirstSixZero) return true;
  // ::ffff:0:0/96 (IPv4-mapped IPv6) -> check embedded IPv4
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0xffff) {
    return isBlockedIpv4Octets((h6 >> 8) & 0xff, h6 & 0xff, (h7 >> 8) & 0xff, h7 & 0xff);
  }
  // ::ffff:0:0:0/96 (RFC 2765 IPv4-translated)
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0xffff && h5 === 0) return true;
  // 64:ff9b::/96 & 64:ff9b:1::/48 (RFC 6052 / 8215 NAT64)
  if (h0 === 0x0064 && h1 === 0xff9b) return true;
  // 100::/64 (RFC 6666 Discard-Only)
  if (h0 === 0x0100 && h1 === 0 && h2 === 0 && h3 === 0) return true;
  // 2001::/32 (Teredo) & 2001:db8::/32 (Documentation)
  if (h0 === 0x2001 && (h1 === 0x0000 || h1 === 0x0db8)) return true;
  // 2002::/16 (6to4 — can embed arbitrary private IPv4)
  if (h0 === 0x2002) return true;
  // fc00::/7 (Unique Local Address)
  if ((h0 & 0xfe00) === 0xfc00) return true;
  // fe80::/10 (Link-local) & fec0::/10 (Site-local)
  if ((h0 & 0xffc0) === 0xfe80 || (h0 & 0xffc0) === 0xfec0) return true;
  // ff00::/8 (Multicast)
  if ((h0 & 0xff00) === 0xff00) return true;

  return false;
}

function isPrivateOrBlockedHostname(hostname: string): boolean {
  // Strip IPv6 brackets and trailing FQDN root dots (`localhost.` -> `localhost`)
  const host = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '');
  if (!host || host.includes('..') || /\s/.test(host)) return true;
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host === 'metadata.google.internal'
  ) {
    return true;
  }

  // Block integer / octal / hex single-token IP representations (e.g., 2130706433, 0x7f000001)
  if (/^(?:0x[0-9a-f]+|0[0-7]+|\d+)$/i.test(host)) {
    return true;
  }

  // IPv6 check (contains ':')
  if (host.includes(':')) {
    return isBlockedIpv6(host);
  }

  // IPv4 dotted-quad check
  const ipv4 = parseIpv4Dotted(host);
  if (ipv4) {
    return isBlockedIpv4Octets(ipv4[0], ipv4[1], ipv4[2], ipv4[3]);
  }

  return false;
}

export function assertSafeExternalUrl(rawUrl: string, allowInsecure = false): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('Invalid external URL format');
  }
  if (parsed.username || parsed.password) {
    throw new Error('External URL must not contain embedded credentials');
  }
  if (allowInsecure) {
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      throw new Error('External URL must use http:// or https://');
    }
    return parsed;
  }
  if (parsed.protocol !== 'https:') {
    throw new Error('External image URL must use https://');
  }
  if (isPrivateOrBlockedHostname(parsed.hostname)) {
    throw new Error('External image URL target host is blocked by SSRF policy');
  }
  return parsed;
}

const DATA_URI_IMAGE_PREFIX_RE = /^data:(image\/(?:png|jpeg|jpg|webp|gif));base64,$/i;
const BASE64_CHUNK_CHARS_RE = /^[A-Za-z0-9+/=\s]+$/;

interface NativeBufferLike {
  from(input: string, encoding: 'base64'): Uint8Array;
  from(input: Uint8Array): { toString(encoding: 'base64'): string };
}

function getNativeBuffer(): NativeBufferLike | null {
  const ctor = (globalThis as { Buffer?: unknown }).Buffer;
  return typeof ctor === 'function' ? (ctor as unknown as NativeBufferLike) : null;
}

/**
 * O(1) CPU-safe reference image validator designed for Workers Free 10ms CPU limits:
 * - Prefers `https://` URLs (including permanent R2 Worker links from `POST /api/images/reference`).
 * - For inline `data:image/...;base64,...`, checks length cap (`<= 700 KB` chars), case-insensitive
 *   prefix header, cross-checks declared MIME against decoded first-18-byte raster magic bytes,
 *   and validates head + tail character slices in O(1) time without scanning the entire string.
 */
export function validateReferenceImageInput(item: string, allowInsecure = false): string {
  const trimmed = item.trim();
  if (!trimmed) {
    throw new Error('Reference image entry cannot be empty');
  }
  if (/^data:/i.test(trimmed)) {
    if (trimmed.length > MAX_REFERENCE_DATA_URI_CHARS) {
      throw new Error(
        `Inline base64 reference image exceeds ${MAX_REFERENCE_DATA_URI_CHARS}-char Workers Free 10ms CPU limit; upload via POST /api/images/reference first and pass the returned HTTPS URL`,
      );
    }
    const commaIdx = trimmed.indexOf(',');
    if (commaIdx < 20 || commaIdx > 64) {
      throw new Error('Reference data URI must be a base64-encoded PNG/JPEG/WebP/GIF image');
    }
    const header = trimmed.slice(0, commaIdx + 1);
    const headerMatch = DATA_URI_IMAGE_PREFIX_RE.exec(header);
    if (!headerMatch) {
      throw new Error('Reference data URI must be a base64-encoded PNG/JPEG/WebP/GIF image');
    }
    const declaredMime =
      headerMatch[1]!.toLowerCase() === 'image/jpg' ? 'image/jpeg' : headerMatch[1]!.toLowerCase();

    const payloadStart = commaIdx + 1;
    const headRaw = trimmed.slice(payloadStart, payloadStart + 64);
    const tailRaw = trimmed.slice(Math.max(payloadStart, trimmed.length - 64));
    if (!BASE64_CHUNK_CHARS_RE.test(headRaw) || !BASE64_CHUNK_CHARS_RE.test(tailRaw)) {
      throw new Error('Reference data URI contains invalid base64 characters');
    }
    // Decode only the first 24 non-whitespace base64 chars (18 bytes) to verify true raster magic bytes in O(1) CPU
    const headBase64 = headRaw.replace(/\s+/g, '');
    if (headBase64.length < 16) {
      throw new Error('Reference base64 image payload is too short to be a valid raster image');
    }
    const aligned = headBase64.slice(0, Math.min(24, Math.floor(headBase64.length / 4) * 4));
    let headBytes: Uint8Array;
    try {
      const bin = atob(aligned);
      headBytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) {
        headBytes[i] = bin.charCodeAt(i);
      }
    } catch {
      throw new Error('Reference data URI contains invalid base64 payload');
    }
    const detected = detectRasterImageFormat(headBytes);
    if (!detected) {
      throw new Error(
        'Reference base64 image failed raster magic-byte verification (only PNG, JPEG, WebP, and GIF are permitted)',
      );
    }
    if (detected.mimeType !== declaredMime) {
      throw new Error(
        `Reference data URI MIME '${declaredMime}' does not match magic-byte format '${detected.mimeType}'`,
      );
    }
    return trimmed;
  }
  assertSafeExternalUrl(trimmed, allowInsecure);
  return trimmed;
}

function bytesToBase64(bytes: Uint8Array): string {
  const nativeBuf = getNativeBuffer();
  if (nativeBuf) {
    return nativeBuf.from(bytes).toString('base64');
  }
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

function base64ToBytes(rawBase64: string): Uint8Array {
  const commaIdx = /^data:/i.test(rawBase64) ? rawBase64.indexOf(',') : -1;
  const payload = commaIdx >= 0 ? rawBase64.slice(commaIdx + 1) : rawBase64;
  if (payload.length > MAX_B64_DECODE_CHARS) {
    throw new Error(
      `Inline base64 image payload (${payload.length} chars) exceeds ${MAX_B64_DECODE_CHARS}-char Workers Free 10ms CPU limit; use URL-based delivery`,
    );
  }
  const trimmed = payload.trim();
  if (!trimmed) {
    throw new Error('Empty base64 image payload');
  }
  const estimatedBytes = Math.ceil((trimmed.length * 3) / 4);
  if (estimatedBytes > MAX_IMAGE_BYTES + 1024) {
    throw new Error(`Decoded image exceeds maximum size limit (${MAX_IMAGE_BYTES} bytes)`);
  }
  const nativeBuf = getNativeBuffer();
  if (nativeBuf) {
    const decoded = nativeBuf.from(trimmed, 'base64');
    if (decoded.byteLength === 0) {
      throw new Error('Empty base64 image payload');
    }
    if (decoded.byteLength > MAX_IMAGE_BYTES) {
      throw new Error(`Decoded image exceeds maximum size limit (${MAX_IMAGE_BYTES} bytes)`);
    }
    return new Uint8Array(decoded.buffer, decoded.byteOffset, decoded.byteLength);
  }
  const stripped = trimmed.replace(/\s+/g, '');
  const binary = atob(stripped);
  if (binary.length > MAX_IMAGE_BYTES) {
    throw new Error(`Decoded image exceeds maximum size limit (${MAX_IMAGE_BYTES} bytes)`);
  }
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

/**
 * Build a permanent accessible URL for a stored R2 generated image.
 * Uses the optional `IMAGE_R2_PUBLIC_BASE_URL` custom domain when configured;
 * otherwise defaults directly to the permanent Worker media URL (`/media/r2/generated/...`).
 */
export function buildAccessibleImageUrl(params: {
  key: string;
  env: Env;
  requestOrigin?: string;
}): {
  url: string;
  urlMode: 'r2_public_domain' | 'worker_direct';
} {
  const publicBase = params.env.IMAGE_R2_PUBLIC_BASE_URL?.trim().replace(/\/+$/, '');
  if (publicBase && /^https?:\/\//i.test(publicBase)) {
    return {
      url: `${publicBase}/${params.key}`,
      urlMode: 'r2_public_domain',
    };
  }
  const origin = params.requestOrigin?.trim().replace(/\/+$/, '') || '';
  return {
    url: `${origin}/media/r2/${params.key}`,
    urlMode: 'worker_direct',
  };
}

async function readBoundedResponseBytes(res: Response, maxBytes: number): Promise<Uint8Array> {
  const contentLengthHeader = res.headers.get('content-length');
  if (contentLengthHeader) {
    const declared = Number.parseInt(contentLengthHeader, 10);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await res.body?.cancel().catch(() => {});
      throw new Error(`Payload size (${declared} bytes) exceeds ${maxBytes}-byte safety limit`);
    }
  }

  if (!res.body) {
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      throw new Error(`Payload size (${buf.byteLength} bytes) exceeds ${maxBytes}-byte safety limit`);
    }
    return buf;
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`Payload download exceeded ${maxBytes}-byte safety limit`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

async function readBoundedUpstreamJson(res: Response): Promise<Record<string, unknown>> {
  const bytes = await readBoundedResponseBytes(res, MAX_UPSTREAM_JSON_BYTES);
  const text = UTF8_DECODER.decode(bytes);
  if (!text.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

async function fetchSophNetApi(
  url: string,
  init: RequestInit,
  fetchImpl: typeof fetch,
  apiKey: string,
  contextLabel: string,
): Promise<{ res: Response; raw: Record<string, unknown> }> {
  let res: Response;
  try {
    res = await fetchImpl(url, {
      ...init,
      redirect: 'manual',
    });
  } catch (err) {
    throw new Error(`${contextLabel} failed: ${sanitizeSecretError(err, apiKey)}`);
  }

  if (res.status >= 300 && res.status < 400) {
    await res.body?.cancel().catch(() => {});
    throw new Error(
      `${contextLabel} refused unexpected HTTP ${res.status} redirect by SSRF policy`,
    );
  }

  const raw = await readBoundedUpstreamJson(res);
  if (!res.ok) {
    const detail = extractUpstreamErrorMessage(raw, `HTTP ${res.status} ${res.statusText}`);
    throw new Error(
      `${contextLabel} error (HTTP ${res.status}): ${sanitizeSecretError(detail, apiKey)}`,
    );
  }
  return { res, raw };
}

function parseStrictContentLength(header: string | null): number | null {
  if (!header) return null;
  const trimmed = header.trim();
  if (!/^\d{1,12}$/.test(trimmed)) return null;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

type FixedLengthStreamConstructor = new (expectedLength: number) => TransformStream<Uint8Array, Uint8Array>;

function getWorkersFixedLengthStreamCtor(): FixedLengthStreamConstructor | null {
  const ctor = (globalThis as { FixedLengthStream?: unknown }).FixedLengthStream;
  return typeof ctor === 'function' ? (ctor as FixedLengthStreamConstructor) : null;
}

/**
 * Open an external image HTTP response with full SSRF + redirect-hop enforcement without
 * buffering the whole file into V8 memory (caller streams directly into R2 after checking magic bytes).
 */
async function openExternalImageResponseSafely(
  rawUrl: string,
  fetchImpl: typeof fetch,
  allowInsecure = false,
): Promise<Response> {
  let currentUrl = assertSafeExternalUrl(rawUrl, allowInsecure);
  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
    const res = await fetchImpl(currentUrl.toString(), {
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(30_000),
    });

    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel().catch(() => {});
      const location = res.headers.get('location');
      if (!location) {
        throw new Error(`Image download redirect (HTTP ${res.status}) missing Location header`);
      }
      if (hop === MAX_REDIRECT_HOPS) {
        throw new Error('Image download exceeded maximum redirect hops');
      }
      currentUrl = assertSafeExternalUrl(new URL(location, currentUrl).toString(), allowInsecure);
      continue;
    }

    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new Error(`Failed to download generated image (HTTP ${res.status})`);
    }

    return res;
  }
  throw new Error('Image download failed after redirect checks');
}

/**
 * Verify PNG/JPEG/WebP/GIF magic bytes on the very first chunk(s) (>= 12 bytes) and stream
 * directly into R2 using Workers `FixedLengthStream` whenever Content-Length is known (zero full-buffer
 * V8 copy -> <1ms CPU on Workers Free). Falls back safely to bounded chunk merge when chunked or
 * when an inline base64 preview (`<= 512 KiB`) is explicitly requested.
 */
async function verifyAndPersistImageStreamToR2(params: {
  bucket: R2BucketLike;
  body: ReadableStream<Uint8Array> | null;
  fallbackArrayBuffer?: () => Promise<ArrayBuffer>;
  declaredLength: number | null;
  maxBytes: number;
  buildKey: (detected: DetectedRasterImage) => string;
  buildPutOptions: (detected: DetectedRasterImage) => R2PutOptionsLike;
  captureBytesForInlinePreview?: boolean;
}): Promise<{
  r2Key: string;
  detected: DetectedRasterImage;
  sizeBytes: number;
  inlineBytes?: Uint8Array;
}> {
  const { bucket, body, declaredLength, maxBytes } = params;
  if (declaredLength !== null && declaredLength > maxBytes) {
    await body?.cancel().catch(() => {});
    throw new Error(`Payload size (${declaredLength} bytes) exceeds ${maxBytes}-byte safety limit`);
  }

  if (!body) {
    if (!params.fallbackArrayBuffer) {
      throw new Error('Empty image payload stream');
    }
    const buf = new Uint8Array(await params.fallbackArrayBuffer());
    if (buf.byteLength > maxBytes) {
      throw new Error(`Payload size (${buf.byteLength} bytes) exceeds ${maxBytes}-byte safety limit`);
    }
    const detected = detectRasterImageFormat(buf);
    if (!detected) {
      throw new Error(
        'Image payload failed raster magic-byte verification (only PNG, JPEG, WebP, and GIF are permitted)',
      );
    }
    const r2Key = params.buildKey(detected);
    await bucket.put(r2Key, buf, params.buildPutOptions(detected));
    return {
      r2Key,
      detected,
      sizeBytes: buf.byteLength,
      ...(params.captureBytesForInlinePreview && buf.byteLength <= MAX_INLINE_MCP_IMAGE_BYTES
        ? { inlineBytes: buf }
        : {}),
    };
  }

  const reader = body.getReader();
  const headChunks: Uint8Array[] = [];
  let headTotal = 0;

  try {
    while (headTotal < 12) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      headTotal += value.byteLength;
      if (headTotal > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`Payload download exceeded ${maxBytes}-byte safety limit`);
      }
      if (declaredLength !== null && headTotal > declaredLength) {
        await reader.cancel().catch(() => {});
        throw new Error(`Payload stream length mismatch (${headTotal} > ${declaredLength})`);
      }
      headChunks.push(value);
    }
  } catch (err) {
    reader.releaseLock();
    throw err;
  }

  const magicProbe = new Uint8Array(Math.min(headTotal, 16));
  let probeOffset = 0;
  for (const chunk of headChunks) {
    if (probeOffset >= magicProbe.byteLength) break;
    const take = Math.min(chunk.byteLength, magicProbe.byteLength - probeOffset);
    magicProbe.set(chunk.subarray(0, take), probeOffset);
    probeOffset += take;
  }

  const detected = detectRasterImageFormat(magicProbe);
  if (!detected) {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
    throw new Error(
      'Image payload failed raster magic-byte verification (only PNG, JPEG, WebP, and GIF are permitted)',
    );
  }

  let r2Key: string;
  let putOptions: R2PutOptionsLike;
  try {
    r2Key = params.buildKey(detected);
    putOptions = params.buildPutOptions(detected);
  } catch (err) {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
    throw err;
  }

  const needInlineBuffer =
    Boolean(params.captureBytesForInlinePreview) &&
    (declaredLength === null || declaredLength <= MAX_INLINE_MCP_IMAGE_BYTES);
  const FixedLengthCtor = getWorkersFixedLengthStreamCtor();

  // Fast zero-copy streaming path on Cloudflare Workers runtime (keeps 10ms CPU headroom for multi-MB images)
  if (
    !needInlineBuffer &&
    declaredLength !== null &&
    declaredLength >= headTotal &&
    FixedLengthCtor
  ) {
    let fixed: TransformStream<Uint8Array, Uint8Array>;
    try {
      fixed = new FixedLengthCtor(declaredLength);
    } catch (err) {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
      throw err;
    }
    const writer = fixed.writable.getWriter();

    const pumpPromise = (async () => {
      let written = 0;
      try {
        for (const chunk of headChunks) {
          written += chunk.byteLength;
          if (written > maxBytes) {
            throw new Error(`Payload download exceeded ${maxBytes}-byte safety limit`);
          }
          if (written > declaredLength) {
            throw new Error(`Payload stream length mismatch (${written} > ${declaredLength})`);
          }
          await writer.write(chunk);
        }
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          written += value.byteLength;
          if (written > maxBytes) {
            await reader.cancel().catch(() => {});
            throw new Error(`Payload download exceeded ${maxBytes}-byte safety limit`);
          }
          if (written > declaredLength) {
            await reader.cancel().catch(() => {});
            throw new Error(`Payload stream length mismatch (${written} > ${declaredLength})`);
          }
          await writer.write(value);
        }
        if (written !== declaredLength) {
          throw new Error(`Payload stream length mismatch (${written} != ${declaredLength})`);
        }
        await writer.close();
      } catch (err) {
        await reader.cancel().catch(() => {});
        await writer.abort(err).catch(() => {});
        throw err;
      } finally {
        writer.releaseLock();
        reader.releaseLock();
      }
    })();

    // Guard against backpressure hang if bucket.put() rejects before consuming fixed.readable
    const putPromise = bucket.put(r2Key, fixed.readable, putOptions).catch(async (err) => {
      await writer.abort(err).catch(() => {});
      await reader.cancel().catch(() => {});
      throw err;
    });

    const [putSettled, pumpSettled] = await Promise.allSettled([putPromise, pumpPromise]);
    if (pumpSettled.status === 'rejected') {
      throw pumpSettled.reason;
    }
    if (putSettled.status === 'rejected') {
      throw putSettled.reason;
    }
    return {
      r2Key,
      detected,
      sizeBytes: declaredLength,
    };
  }

  // Fallback path (chunked streams without Content-Length, Content-Encoded responses, Node tests, or inline preview)
  const allChunks = [...headChunks];
  let total = headTotal;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`Payload download exceeded ${maxBytes}-byte safety limit`);
      }
      if (declaredLength !== null && total > declaredLength) {
        await reader.cancel().catch(() => {});
        throw new Error(`Payload stream length mismatch (${total} > ${declaredLength})`);
      }
      allChunks.push(value);
    }
    if (declaredLength !== null && total !== declaredLength) {
      throw new Error(`Payload stream length mismatch (${total} != ${declaredLength})`);
    }
  } finally {
    reader.releaseLock();
  }

  const merged = allChunks.length === 1 ? allChunks[0]! : new Uint8Array(total);
  if (allChunks.length > 1) {
    let offset = 0;
    for (const chunk of allChunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
  }

  await bucket.put(r2Key, merged, putOptions);
  return {
    r2Key,
    detected,
    sizeBytes: merged.byteLength,
    ...(params.captureBytesForInlinePreview && merged.byteLength <= MAX_INLINE_MCP_IMAGE_BYTES
      ? { inlineBytes: merged }
      : {}),
  };
}

function requireImageBucket(env: Env): R2BucketLike {
  if (!env.IMAGE_BUCKET) {
    throw new Error(
      'R2 storage is disabled by default (`IMAGE_BUCKET` is not bound). Create an R2 bucket in Cloudflare Dashboard and bind it to this Worker under Settings → Bindings as `IMAGE_BUCKET` (auto-detected at runtime and preserved across rebuilds), or uncomment `r2_buckets` in wrangler.jsonc.',
    );
  }
  return env.IMAGE_BUCKET;
}

function requireImageApiKey(env: Env): string {
  const apiKey = env.IMAGE_API_KEY?.trim();
  if (!apiKey) {
    throw new Error(
      'SophNet image API key (`IMAGE_API_KEY`) is not configured. Please set it in Web Console → Settings → AI Image & R2 Storage or via `wrangler secret put IMAGE_API_KEY`.',
    );
  }
  return apiKey;
}

function utf8CodePointByteLength(cp: number): number {
  if (cp <= 0x7f) return 1;
  if (cp <= 0x7ff) return 2;
  if (cp <= 0xffff) return 3;
  return 4;
}

/**
 * Truncate metadata value by UTF-8 byte budget in O(n) zero-allocation code-point math
 * without splitting surrogate pairs or multi-byte characters.
 */
function truncateMetadataByUtf8Bytes(value: string, maxBytes: number): string {
  const cleaned = value.replace(/[\r\n\u0000-\u001f\u007f]+/g, ' ').trim();
  let totalBytes = 0;
  for (const ch of cleaned) {
    totalBytes += utf8CodePointByteLength(ch.codePointAt(0)!);
  }
  if (totalBytes <= maxBytes) return cleaned;
  let out = '';
  let used = 0;
  // Reserve 3 bytes for UTF-8 ellipsis (`…`)
  const limit = Math.max(1, maxBytes - 3);
  for (const ch of cleaned) {
    const len = utf8CodePointByteLength(ch.codePointAt(0)!);
    if (used + len > limit) break;
    out += ch;
    used += len;
  }
  return `${out}…`;
}

function buildReverseTimestampKey(
  prefix: typeof GENERATED_KEY_PREFIX | typeof REFERENCE_KEY_PREFIX,
  groupId: string,
  now: Date,
  ext: string,
): string {
  const revTs = String(Math.max(0, REVERSE_TS_CEILING - now.getTime())).padStart(13, '0');
  const yyyy = String(now.getUTCFullYear());
  const mm = String(now.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(now.getUTCDate()).padStart(2, '0');
  const objectId = crypto.randomUUID();
  return `${prefix}${groupId}/${revTs}-${yyyy}${mm}${dd}-${objectId}.${ext}`;
}

/**
 * Upload a single reference image binary stream directly into R2 (`references/{group}/...`)
 * in its own dedicated lightweight request (<1ms CPU on Workers Free) and return a permanent
 * Worker HTTPS URL ready to pass into `generate_image(mode="image_to_image", reference_images=[url])`.
 */
export async function uploadReferenceImageToR2(params: {
  body: ReadableStream<Uint8Array> | null;
  fallbackArrayBuffer?: () => Promise<ArrayBuffer>;
  contentLengthHeader?: string | null;
  groupId?: string;
  options: ImageGenRuntimeOptions;
}): Promise<UploadedReferenceImage> {
  const bucket = requireImageBucket(params.options.env);
  const safeGroup = assertCanonicalR2GroupId(
    params.groupId || params.options.env.DEFAULT_GROUP_ID || 'main',
  );
  const now = new Date();
  const createdAt = now.toISOString();
  const declaredLength = parseStrictContentLength(params.contentLengthHeader ?? null);

  const persisted = await verifyAndPersistImageStreamToR2({
    bucket,
    body: params.body,
    fallbackArrayBuffer: params.fallbackArrayBuffer,
    declaredLength,
    maxBytes: MAX_REFERENCE_UPLOAD_BYTES,
    buildKey: (detected) => buildReverseTimestampKey(REFERENCE_KEY_PREFIX, safeGroup, now, detected.ext),
    buildPutOptions: (detected) => ({
      httpMetadata: {
        contentType: detected.mimeType,
        cacheControl: 'public, max-age=31536000, immutable',
      },
      customMetadata: {
        kind: 'reference',
        group_id: safeGroup,
        created_at: createdAt,
      },
    }),
  });

  const { url, urlMode } = buildAccessibleImageUrl({
    key: persisted.r2Key,
    env: params.options.env,
    requestOrigin: params.options.requestOrigin,
  });

  return {
    r2_key: persisted.r2Key,
    url,
    storage_backend: 'r2',
    url_mode: urlMode,
    content_type: persisted.detected.mimeType,
    size_bytes: persisted.sizeBytes,
    group_id: safeGroup,
    created_at: createdAt,
  };
}

/**
 * Persist a single upstream image candidate into Cloudflare R2 using first-chunk magic-byte
 * verification and zero-copy streaming (`FixedLengthStream` on Workers) to stay safely within
 * the Workers Free 10ms CPU limit.
 */
async function persistSingleCandidateToR2(params: {
  candidate: UpstreamImageCandidate;
  imageIndex: number;
  totalCount: number;
  generationMode: ResolvedImageGenerationMode;
  model: string;
  prompt: string;
  size?: string;
  groupId: string;
  taskId: string | null;
  includeInlineBase64: boolean;
  options: ImageGenRuntimeOptions;
}): Promise<StoredGeneratedImage> {
  const bucket = requireImageBucket(params.options.env);
  const fetchImpl = params.options.fetchImpl ?? fetch;
  const allowInsecure = Boolean(params.options.allowInsecureDownloadUrl);
  const safeGroup = assertCanonicalR2GroupId(params.groupId);
  const now = new Date();
  const createdAt = now.toISOString();
  const normalizedSize = params.size?.trim() ? truncateMetadataByUtf8Bytes(params.size, 32) : null;

  const buildCustomMetadata = (): Record<string, string> => {
    // Keep total UTF-8 customMetadata safely under 1 KB (well below R2 2 KB/8 KB metadata caps)
    const meta: Record<string, string> = {
      provider: 'sophnet',
      mode: params.generationMode,
      model: truncateMetadataByUtf8Bytes(params.model, 128),
      group_id: safeGroup,
      prompt: truncateMetadataByUtf8Bytes(params.prompt, 300),
      created_at: createdAt,
    };
    if (normalizedSize) {
      meta.size = normalizedSize;
    }
    if (params.taskId) {
      meta.task_id = truncateMetadataByUtf8Bytes(params.taskId, 128);
      meta.image_index = String(params.imageIndex);
      meta.total_count = String(params.totalCount);
    }
    return meta;
  };

  let r2Key: string;
  let detected: DetectedRasterImage;
  let sizeBytes: number;
  let inlineBytes: Uint8Array | undefined;

  if (params.candidate.b64Json) {
    const bytes = base64ToBytes(params.candidate.b64Json);
    const fmt = detectRasterImageFormat(bytes);
    if (!fmt) {
      throw new Error(
        'Upstream image payload failed raster magic-byte verification (only PNG, JPEG, WebP, and GIF are permitted)',
      );
    }
    detected = fmt;
    r2Key = buildReverseTimestampKey(GENERATED_KEY_PREFIX, safeGroup, now, detected.ext);
    await bucket.put(r2Key, bytes, {
      httpMetadata: {
        contentType: detected.mimeType,
        cacheControl: 'public, max-age=31536000, immutable',
      },
      customMetadata: buildCustomMetadata(),
    });
    sizeBytes = bytes.byteLength;
    if (params.includeInlineBase64 && bytes.byteLength <= MAX_INLINE_MCP_IMAGE_BYTES) {
      inlineBytes = bytes;
    }
  } else if (params.candidate.url) {
    const res = await openExternalImageResponseSafely(params.candidate.url, fetchImpl, allowInsecure);
    const contentEncoding = (res.headers.get('content-encoding') ?? '').trim().toLowerCase();
    // Workers auto-decompresses gzip/br responses while preserving pre-decompression Content-Length;
    // bypass FixedLengthStream whenever Content-Encoding is active to prevent byte-length mismatches.
    const declaredLength =
      contentEncoding && contentEncoding !== 'identity'
        ? null
        : parseStrictContentLength(res.headers.get('content-length'));
    const persisted = await verifyAndPersistImageStreamToR2({
      bucket,
      body: res.body,
      fallbackArrayBuffer: () => res.arrayBuffer(),
      declaredLength,
      maxBytes: MAX_IMAGE_BYTES,
      buildKey: (fmt) => buildReverseTimestampKey(GENERATED_KEY_PREFIX, safeGroup, now, fmt.ext),
      buildPutOptions: (fmt) => ({
        httpMetadata: {
          contentType: fmt.mimeType,
          cacheControl: 'public, max-age=31536000, immutable',
        },
        customMetadata: buildCustomMetadata(),
      }),
      captureBytesForInlinePreview: params.includeInlineBase64,
    });
    r2Key = persisted.r2Key;
    detected = persisted.detected;
    sizeBytes = persisted.sizeBytes;
    inlineBytes = persisted.inlineBytes;
  } else {
    throw new Error('SophNet returned no valid downloadable image result');
  }

  const { url, urlMode } = buildAccessibleImageUrl({
    key: r2Key,
    env: params.options.env,
    requestOrigin: params.options.requestOrigin,
  });

  const record: StoredGeneratedImage = {
    r2_key: r2Key,
    url,
    storage_backend: 'r2',
    url_mode: urlMode,
    content_type: detected.mimeType,
    size_bytes: sizeBytes,
    size: normalizedSize,
    model: params.model,
    group_id: safeGroup,
    prompt: params.prompt,
    orig_prompt: params.candidate.origPrompt ?? null,
    task_id: params.taskId,
    image_index: params.imageIndex,
    created_at: createdAt,
  };

  if (params.includeInlineBase64) {
    if (inlineBytes) {
      record.inline_base64 = bytesToBase64(inlineBytes);
    } else {
      record.inline_image_omitted_reason = `Image (${sizeBytes} bytes) exceeds 512 KiB Workers Free 10ms CPU inline preview limit; open url directly.`;
    }
  }

  return record;
}

function extractAsyncResults(raw: Record<string, unknown>): UpstreamImageCandidate[] {
  const output = (raw.output ?? {}) as Record<string, unknown>;
  const results = Array.isArray(output.results) ? output.results : [];
  const candidates: UpstreamImageCandidate[] = [];
  for (const item of results) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const url = typeof rec.url === 'string' && rec.url.trim() ? rec.url.trim() : undefined;
    const b64Json =
      typeof rec.b64_json === 'string' && rec.b64_json.trim() ? rec.b64_json.trim() : undefined;
    const origPrompt = typeof rec.orig_prompt === 'string' ? rec.orig_prompt : null;
    if (url || b64Json) {
      candidates.push({ url, b64Json, origPrompt });
    }
    if (candidates.length >= MAX_IMAGES_PER_REQUEST) break;
  }
  return candidates;
}

function extractVolcesResults(raw: Record<string, unknown>): UpstreamImageCandidate[] {
  const data = Array.isArray(raw.data) ? raw.data : [];
  const candidates: UpstreamImageCandidate[] = [];
  for (const item of data) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const url = typeof rec.url === 'string' && rec.url.trim() ? rec.url.trim() : undefined;
    const b64Json =
      typeof rec.b64_json === 'string' && rec.b64_json.trim() ? rec.b64_json.trim() : undefined;
    if (url || b64Json) {
      candidates.push({ url, b64Json, origPrompt: null });
    }
    if (candidates.length >= MAX_IMAGES_PER_REQUEST) break;
  }
  return candidates.length > 0 ? candidates : extractAsyncResults(raw);
}

function extractBailianResults(raw: Record<string, unknown>): UpstreamImageCandidate[] {
  const output = (raw.output ?? {}) as Record<string, unknown>;
  const choices = Array.isArray(output.choices) ? output.choices : [];
  const candidates: UpstreamImageCandidate[] = [];
  for (const choice of choices) {
    if (!choice || typeof choice !== 'object') continue;
    const message = (choice as Record<string, unknown>).message as Record<string, unknown> | undefined;
    const content = Array.isArray(message?.content) ? message.content : [];
    for (const part of content) {
      if (!part || typeof part !== 'object') continue;
      const rec = part as Record<string, unknown>;
      const imageVal =
        typeof rec.image === 'string' && rec.image.trim()
          ? rec.image.trim()
          : typeof rec.url === 'string' && rec.url.trim()
            ? rec.url.trim()
            : undefined;
      if (imageVal) {
        if (imageVal.startsWith('data:image/')) {
          candidates.push({ b64Json: imageVal, origPrompt: null });
        } else {
          candidates.push({ url: imageVal, origPrompt: null });
        }
      }
      if (candidates.length >= MAX_IMAGES_PER_REQUEST) break;
    }
    if (candidates.length >= MAX_IMAGES_PER_REQUEST) break;
  }
  return candidates.length > 0 ? candidates : extractAsyncResults(raw);
}

function isNonSuccessBusinessCode(value: unknown): boolean {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value !== 0;
  }
  if (typeof value === 'string') {
    const normalized = value.trim().toUpperCase();
    return normalized.length > 0 && normalized !== '0' && normalized !== 'OK' && normalized !== 'SUCCESS';
  }
  return false;
}

function formatBusinessCode(value: unknown): string {
  if (!isNonSuccessBusinessCode(value)) return '';
  return String(value).trim();
}

function hasUpstreamBusinessError(raw: Record<string, unknown>): boolean {
  const output = (raw.output ?? {}) as Record<string, unknown>;
  const errorObj = (raw.error ?? {}) as Record<string, unknown>;
  const hasCode =
    isNonSuccessBusinessCode(output.code) ||
    isNonSuccessBusinessCode(raw.code) ||
    isNonSuccessBusinessCode(errorObj.code);
  const hasErrorObj =
    typeof raw.error === 'string'
      ? raw.error.trim().length > 0
      : typeof errorObj.message === 'string' && errorObj.message.trim().length > 0;
  return hasCode || hasErrorObj;
}

function extractUpstreamErrorMessage(raw: Record<string, unknown>, fallbackStatus: string): string {
  const output = (raw.output ?? {}) as Record<string, unknown>;
  const errorObj = (raw.error ?? {}) as Record<string, unknown>;
  const code =
    formatBusinessCode(output.code) ||
    formatBusinessCode(raw.code) ||
    formatBusinessCode(errorObj.code) ||
    '';
  const msg =
    (typeof output.message === 'string' && output.message) ||
    (typeof raw.message === 'string' && raw.message) ||
    (typeof errorObj.message === 'string' && errorObj.message) ||
    (typeof raw.error === 'string' && raw.error) ||
    fallbackStatus;
  return code ? `${code}: ${msg}` : msg;
}

interface PersistedTaskArchiveManifest {
  task_id: string;
  group_id: string;
  total_count: number;
  generation_mode: ResolvedImageGenerationMode;
  images_by_index: Record<
    string,
    {
      r2_key: string;
      content_type: StoredGeneratedImage['content_type'];
      size_bytes: number;
      size: string | null;
      model: string;
      prompt: string;
      orig_prompt: string | null;
      created_at: string;
    }
  >;
}

function buildTaskStateKey(groupId: string, taskId: string): string {
  return `${TASK_STATE_KEY_PREFIX}${groupId}/${taskId}.json`;
}

async function saveTaskArchiveManifest(
  bucket: R2BucketLike,
  groupId: string,
  taskId: string,
  totalCount: number,
  generationMode: ResolvedImageGenerationMode,
  imagesByIndex: Map<number, StoredGeneratedImage>,
): Promise<void> {
  const mapObj: PersistedTaskArchiveManifest['images_by_index'] = {};
  for (const [idx, img] of imagesByIndex.entries()) {
    mapObj[String(idx)] = {
      r2_key: img.r2_key,
      content_type: img.content_type,
      size_bytes: img.size_bytes,
      size: img.size,
      model: img.model,
      prompt: img.prompt,
      orig_prompt: img.orig_prompt,
      created_at: img.created_at,
    };
  }
  const manifest: PersistedTaskArchiveManifest = {
    task_id: taskId,
    group_id: groupId,
    total_count: totalCount,
    generation_mode: generationMode,
    images_by_index: mapObj,
  };
  await bucket.put(buildTaskStateKey(groupId, taskId), JSON.stringify(manifest), {
    httpMetadata: { contentType: 'application/json' },
    customMetadata: {
      kind: 'task_archive_manifest',
      group_id: groupId,
      task_id: truncateMetadataByUtf8Bytes(taskId, 128),
    },
  });
}

/**
 * Load already-archived image progress for an async `task_id` in O(1) via private R2 manifest
 * (`tasks/{groupId}/{taskId}.json`, immune to >50 objects or legacy `2026/...` key ordering),
 * deduplicating strictly by `image_index` so concurrent calls never miscount duplicates as
 * completion. Falls back to bounded listing of `generated/{groupId}/` only for legacy objects
 * written before task manifests existed.
 */
async function findArchivedImagesByTaskId(
  bucket: R2BucketLike,
  groupId: string,
  taskId: string,
  options: ImageGenRuntimeOptions,
): Promise<{
  imagesByIndex: Map<number, StoredGeneratedImage>;
  expectedTotal: number | null;
  generationMode: ResolvedImageGenerationMode | null;
}> {
  const imagesByIndex = new Map<number, StoredGeneratedImage>();
  let expectedTotal: number | null = null;
  let generationMode: ResolvedImageGenerationMode | null = null;

  // Fast O(1) path: read private R2 task manifest (`tasks/{groupId}/{taskId}.json`)
  const manifestObj = await bucket.get(buildTaskStateKey(groupId, taskId));
  if (manifestObj) {
    try {
      const text = UTF8_DECODER.decode(await manifestObj.arrayBuffer());
      const parsed = JSON.parse(text) as Partial<PersistedTaskArchiveManifest>;
      if (typeof parsed.total_count === 'number' && parsed.total_count > 0) {
        expectedTotal = parsed.total_count;
      }
      if (parsed.generation_mode === 'text_to_image' || parsed.generation_mode === 'image_to_image') {
        generationMode = parsed.generation_mode;
      }
      if (parsed.images_by_index && typeof parsed.images_by_index === 'object') {
        for (const [rawIdx, entry] of Object.entries(parsed.images_by_index)) {
          if (!/^\d+$/.test(rawIdx) || !entry || !isSafeGeneratedImageKey(entry.r2_key)) continue;
          const idx = Number.parseInt(rawIdx, 10);
          const { url, urlMode } = buildAccessibleImageUrl({
            key: entry.r2_key,
            env: options.env,
            requestOrigin: options.requestOrigin,
          });
          imagesByIndex.set(idx, {
            r2_key: entry.r2_key,
            url,
            storage_backend: 'r2',
            url_mode: urlMode,
            content_type: entry.content_type || 'image/png',
            size_bytes: entry.size_bytes,
            size: entry.size ?? null,
            model: entry.model || getImageModel(options.env),
            group_id: groupId,
            prompt: entry.prompt || '(archived task)',
            orig_prompt: entry.orig_prompt ?? null,
            task_id: taskId,
            image_index: idx,
            created_at: entry.created_at || new Date().toISOString(),
          });
        }
      }
    } catch {
      // Corrupt manifest falls through to bounded legacy scan below
    }
    if (imagesByIndex.size > 0) {
      if (expectedTotal === null) expectedTotal = imagesByIndex.size;
      return { imagesByIndex, expectedTotal, generationMode };
    }
  }

  // Legacy fallback (objects archived before O(1) manifest existed): bounded 2-page scan deduplicated by image_index
  let cursor: string | undefined;
  let fallbackAutoIdx = 0;
  for (let page = 0; page < 2; page++) {
    const listed = await bucket.list({
      prefix: `${GENERATED_KEY_PREFIX}${groupId}/`,
      limit: 100,
      cursor,
      include: ['httpMetadata', 'customMetadata'],
    });
    for (const obj of listed.objects) {
      if (!isSafeGeneratedImageKey(obj.key) || obj.customMetadata?.task_id !== taskId) continue;
      const rawIdx = obj.customMetadata?.image_index;
      const parsedIdx =
        rawIdx !== undefined && /^\d+$/.test(rawIdx) ? Number.parseInt(rawIdx, 10) : fallbackAutoIdx++;

      const rawTotal = obj.customMetadata?.total_count;
      if (rawTotal && /^\d+$/.test(rawTotal)) {
        const parsedTotal = Number.parseInt(rawTotal, 10);
        if (parsedTotal > 0) {
          expectedTotal = expectedTotal === null ? parsedTotal : Math.max(expectedTotal, parsedTotal);
        }
      }
      const rawMode = obj.customMetadata?.mode;
      if (rawMode === 'text_to_image' || rawMode === 'image_to_image') {
        generationMode = rawMode;
      }

      // Deduplicate strictly by image_index so concurrent duplicate writes never inflate archived_count
      if (imagesByIndex.has(parsedIdx)) continue;

      const { url, urlMode } = buildAccessibleImageUrl({
        key: obj.key,
        env: options.env,
        requestOrigin: options.requestOrigin,
      });
      const mime = (obj.httpMetadata?.contentType ?? 'image/png') as StoredGeneratedImage['content_type'];
      imagesByIndex.set(parsedIdx, {
        r2_key: obj.key,
        url,
        storage_backend: 'r2',
        url_mode: urlMode,
        content_type: mime,
        size_bytes: obj.size,
        size: obj.customMetadata?.size ?? null,
        model: obj.customMetadata?.model || getImageModel(options.env),
        group_id: obj.customMetadata?.group_id || groupId,
        prompt: obj.customMetadata?.prompt || '(archived task)',
        orig_prompt: null,
        task_id: taskId,
        image_index: parsedIdx,
        created_at: obj.customMetadata?.created_at || obj.uploaded?.toISOString() || new Date().toISOString(),
      });
    }
    if (!listed.truncated || !listed.cursor) break;
    cursor = listed.cursor;
  }

  if (imagesByIndex.size > 0 && expectedTotal === null) {
    expectedTotal = imagesByIndex.size;
  }

  return { imagesByIndex, expectedTotal, generationMode };
}

function sortedImagesFromMap(imagesByIndex: Map<number, StoredGeneratedImage>): StoredGeneratedImage[] {
  return Array.from(imagesByIndex.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([, img]) => img);
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Query an existing SophNet async image generation task (`GET /imagegenerator/task/{taskId}`).
 * To stay strictly within Cloudflare Workers Free 10ms CPU limits, each call performs at most
 * 1 upstream query and streams at most 1 unarchived image into R2 (`MAX_ARCHIVE_IMAGES_PER_REQUEST = 1`).
 * Progress is tracked in O(1) via private R2 manifest `tasks/{groupId}/{taskId}.json` deduplicated by `image_index`.
 */
export async function checkSophNetImageTask(
  params: {
    task_id: string;
    group_id?: string;
    model?: string;
    prompt?: string;
    size?: string;
    generation_mode?: ResolvedImageGenerationMode;
    include_image_content?: boolean;
    skip_archived_lookup?: boolean;
  },
  options: ImageGenRuntimeOptions,
): Promise<GenerateImageOutcome> {
  const bucket = requireImageBucket(options.env);
  const apiKey = requireImageApiKey(options.env);
  const baseUrl = getImageApiBaseUrl(options.env);
  assertSafeExternalUrl(baseUrl, Boolean(options.allowInsecureDownloadUrl));
  const fetchImpl = options.fetchImpl ?? fetch;
  const taskId = params.task_id.trim();
  if (!taskId || !/^[A-Za-z0-9._:-]{1,128}$/.test(taskId) || taskId.includes('..')) {
    throw new Error('Invalid SophNet task_id format');
  }
  const groupId = assertCanonicalR2GroupId(params.group_id || options.env.DEFAULT_GROUP_ID || 'main');
  const modelLabel = params.model?.trim() || getImageModel(options.env);
  const fallbackMode: ResolvedImageGenerationMode =
    params.generation_mode ??
    (I2I_ONLY_MODELS_LOWER.has(modelLabel.toLowerCase()) ? 'image_to_image' : 'text_to_image');

  // Inspect existing archived progress in O(1) via private R2 task manifest (supports idempotency & stepped n>1)
  const existingState = params.skip_archived_lookup
    ? { imagesByIndex: new Map<number, StoredGeneratedImage>(), expectedTotal: null, generationMode: null }
    : await findArchivedImagesByTaskId(bucket, groupId, taskId, options);

  if (
    existingState.imagesByIndex.size > 0 &&
    existingState.expectedTotal !== null &&
    existingState.imagesByIndex.size >= existingState.expectedTotal
  ) {
    const existingList = sortedImagesFromMap(existingState.imagesByIndex);
    return {
      status: 'succeeded',
      provider: 'sophnet',
      api_mode: 'async_task',
      generation_mode: existingState.generationMode ?? fallbackMode,
      model: existingList[0]!.model,
      group_id: groupId,
      task_id: taskId,
      task_status: 'SUCCEEDED',
      primary_url: existingList[0]!.url,
      primary_r2_key: existingList[0]!.r2_key,
      images: existingList,
      archived_count: existingList.length,
      total_count: existingList.length,
      remaining_count: 0,
      message: `Task '${taskId}' was already archived in Cloudflare R2 (${existingList.length} image(s)).`,
    };
  }

  const { raw } = await fetchSophNetApi(
    `${baseUrl}/imagegenerator/task/${encodeURIComponent(taskId)}`,
    {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${apiKey}`,
      },
      signal: AbortSignal.timeout(20_000),
    },
    fetchImpl,
    apiKey,
    'SophNet task query',
  );

  const output = (raw.output ?? {}) as Record<string, unknown>;
  const rawStatus = output.taskStatus ?? output.task_status;
  const taskStatus = typeof rawStatus === 'string' && rawStatus.trim()
    ? rawStatus.trim().toUpperCase()
    : 'UNKNOWN';

  if (
    taskStatus === 'FAILED' ||
    taskStatus === 'CANCELED' ||
    taskStatus === 'CANCELLED' ||
    (taskStatus !== 'SUCCEEDED' && hasUpstreamBusinessError(raw))
  ) {
    const detail = extractUpstreamErrorMessage(raw, `Task ${taskStatus}`);
    throw new Error(`SophNet image task ${taskStatus}: ${sanitizeSecretError(detail, apiKey)}`);
  }

  if (taskStatus === 'UNKNOWN') {
    const detail = extractUpstreamErrorMessage(
      raw,
      `Task '${taskId}' returned UNKNOWN status or invalid payload`,
    );
    throw new Error(`SophNet image task UNKNOWN: ${sanitizeSecretError(detail, apiKey)}`);
  }

  if (taskStatus !== 'SUCCEEDED') {
    const partialList = sortedImagesFromMap(existingState.imagesByIndex);
    return {
      status: 'pending',
      provider: 'sophnet',
      api_mode: 'async_task',
      generation_mode: existingState.generationMode ?? fallbackMode,
      model: modelLabel,
      group_id: groupId,
      task_id: taskId,
      task_status: taskStatus,
      primary_url: partialList[0]?.url ?? null,
      primary_r2_key: partialList[0]?.r2_key ?? null,
      images: partialList,
      archived_count: partialList.length,
      total_count: existingState.expectedTotal ?? 0,
      remaining_count: existingState.expectedTotal
        ? Math.max(0, existingState.expectedTotal - partialList.length)
        : 0,
      message: `Image task '${taskId}' is currently ${taskStatus}. Call check_image_task again shortly to fetch and archive to R2.`,
    };
  }

  const candidates = extractAsyncResults(raw).slice(0, MAX_IMAGES_PER_REQUEST);
  if (candidates.length === 0) {
    throw new Error('SophNet returned no valid downloadable image results');
  }
  const totalCount = candidates.length;
  const resolvedMode = existingState.generationMode ?? fallbackMode;
  const resolvedPrompt = params.prompt?.trim() || candidates[0]?.origPrompt || '(async task result)';

  const pendingIndices: number[] = [];
  for (let idx = 0; idx < totalCount; idx++) {
    if (!existingState.imagesByIndex.has(idx)) {
      pendingIndices.push(idx);
    }
  }

  const mergedByIndex = new Map<number, StoredGeneratedImage>(existingState.imagesByIndex);
  const indicesToArchiveNow = pendingIndices.slice(0, MAX_ARCHIVE_IMAGES_PER_REQUEST);
  for (const idx of indicesToArchiveNow) {
    const stored = await persistSingleCandidateToR2({
      candidate: candidates[idx]!,
      imageIndex: idx,
      totalCount,
      generationMode: resolvedMode,
      model: modelLabel,
      prompt: resolvedPrompt,
      size: params.size,
      groupId,
      taskId,
      includeInlineBase64: Boolean(params.include_image_content) && mergedByIndex.size === 0,
      options,
    });
    mergedByIndex.set(idx, stored);
  }

  // Persist O(1) private task manifest so subsequent stepped calls & idempotent replays never depend on R2 list ordering
  await saveTaskArchiveManifest(bucket, groupId, taskId, totalCount, resolvedMode, mergedByIndex);

  const combinedImages = sortedImagesFromMap(mergedByIndex);
  const archivedCount = mergedByIndex.size;
  const remainingCount = Math.max(0, totalCount - archivedCount);

  if (remainingCount > 0) {
    return {
      status: 'pending',
      provider: 'sophnet',
      api_mode: 'async_task',
      generation_mode: resolvedMode,
      model: modelLabel,
      group_id: groupId,
      task_id: taskId,
      task_status: 'ARCHIVING',
      primary_url: combinedImages[0]?.url ?? null,
      primary_r2_key: combinedImages[0]?.r2_key ?? null,
      images: combinedImages,
      archived_count: archivedCount,
      total_count: totalCount,
      remaining_count: remainingCount,
      message: `Archived ${archivedCount}/${totalCount} image(s) to R2 within Workers Free 10ms CPU budget. Call check_image_task(task_id="${taskId}") again to archive the next image.`,
    };
  }

  return {
    status: 'succeeded',
    provider: 'sophnet',
    api_mode: 'async_task',
    generation_mode: resolvedMode,
    model: modelLabel,
    group_id: groupId,
    task_id: taskId,
    task_status: 'SUCCEEDED',
    primary_url: combinedImages[0]?.url ?? null,
    primary_r2_key: combinedImages[0]?.r2_key ?? null,
    images: combinedImages,
    archived_count: archivedCount,
    total_count: totalCount,
    remaining_count: 0,
    message: `Generated ${archivedCount} image(s) via SophNet and archived to Cloudflare R2.`,
  };
}

/**
 * Generate one or more images via SophNet vision API (supporting both text_to_image and
 * image_to_image modes) and persist them into Cloudflare R2.
 *
 * Workers Free 10ms CPU protection:
 * - Async models default to `wait: false` (submit-only in <1ms CPU, returning `task_id` for
 *   stepped `check_image_task` calls that archive at most 1 image per request).
 * - Even when `wait: true`, inline polling is capped at `MAX_INLINE_POLL_ATTEMPTS` (2 attempts)
 *   before handing off remaining work to `check_image_task`.
 * - Synchronous models archive 1 image per request (multi-image sync calls clamp `n=1` with a note).
 */
export async function generateImageToR2(
  input: GenerateImageInput,
  options: ImageGenRuntimeOptions,
): Promise<GenerateImageOutcome> {
  // Fail fast before spending upstream image credits if R2 bucket or API key is missing
  requireImageBucket(options.env);
  const apiKey = requireImageApiKey(options.env);
  const baseUrl = getImageApiBaseUrl(options.env);
  assertSafeExternalUrl(baseUrl, Boolean(options.allowInsecureDownloadUrl));

  const fetchImpl = options.fetchImpl ?? fetch;
  const sleepImpl = options.sleepImpl ?? defaultSleep;
  const prompt = input.prompt.trim();
  if (!prompt) {
    throw new Error('prompt is required');
  }

  const groupId = assertCanonicalR2GroupId(input.group_id || options.env.DEFAULT_GROUP_ID || 'main');

  const validatedRefs = (input.reference_images ?? []).map((item) =>
    validateReferenceImageInput(item, Boolean(options.allowInsecureDownloadUrl)),
  );
  if (validatedRefs.length > 3) {
    throw new Error('At most 3 reference_images are supported');
  }
  const totalRefChars = validatedRefs.reduce((sum, s) => sum + s.length, 0);
  if (totalRefChars > MAX_TOTAL_REFERENCE_CHARS) {
    throw new Error(
      `Combined reference_images payload exceeds ${MAX_TOTAL_REFERENCE_CHARS}-char Workers Free 10ms CPU limit; upload reference images via POST /api/images/reference first and pass HTTPS URLs`,
    );
  }

  const { generationMode, model, notes } = resolveGenerationModeAndModel({
    requestedMode: input.mode,
    explicitModel: input.model,
    configuredModel: getImageModel(options.env),
    referenceCount: validatedRefs.length,
  });
  const apiMode = resolveSophNetApiMode(model, input.api_mode ?? 'auto');

  // ---------------------------------------------------------------------------
  // Path A: Volces Seedream synchronous passthrough (`POST /imagegenerator`)
  // ---------------------------------------------------------------------------
  if (apiMode === 'volces_sync') {
    const body: Record<string, unknown> = {
      model,
      prompt,
    };
    if (input.size?.trim()) body.size = input.size.trim();
    if (input.watermark !== undefined) body.watermark = input.watermark;
    if (validatedRefs.length === 1) {
      body.image = validatedRefs[0];
    } else if (validatedRefs.length > 1) {
      body.image = validatedRefs;
    }
    // Official SophNet doc constraint: doubao-seedream-4-5 and 4-0 reject `output_format`
    const isSeedreamLegacy = /doubao-seedream-4-[05]/i.test(model);
    if (input.output_format) {
      if (isSeedreamLegacy) {
        notes.push(`Omitted output_format because ${model} does not accept it per SophNet docs.`);
      } else {
        body.output_format = input.output_format;
      }
    }
    if (input.n !== undefined && input.n > 1) {
      notes.push(
        'Volces Seedream passthrough generates 1 image per call (Workers Free 10ms CPU safe); call generate_image multiple times for additional images.',
      );
    }

    const { raw } = await fetchSophNetApi(
      `${baseUrl}/imagegenerator`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(60_000),
      },
      fetchImpl,
      apiKey,
      'SophNet Volces image request',
    );

    const candidates = extractVolcesResults(raw);
    if (candidates.length === 0 && hasUpstreamBusinessError(raw)) {
      const detail = extractUpstreamErrorMessage(raw, 'Upstream error');
      throw new Error(`SophNet Volces image error: ${sanitizeSecretError(detail, apiKey)}`);
    }
    if (candidates.length === 0) {
      throw new Error('SophNet returned no valid downloadable image results');
    }

    const stored = await persistSingleCandidateToR2({
      candidate: candidates[0]!,
      imageIndex: 0,
      totalCount: 1,
      generationMode,
      model,
      prompt,
      size: input.size,
      groupId,
      taskId: null,
      includeInlineBase64: Boolean(input.include_image_content),
      options,
    });

    return {
      status: 'succeeded',
      provider: 'sophnet',
      api_mode: 'volces_sync',
      generation_mode: generationMode,
      model,
      group_id: groupId,
      task_id: null,
      task_status: 'SUCCEEDED',
      primary_url: stored.url,
      primary_r2_key: stored.r2_key,
      images: [stored],
      archived_count: 1,
      total_count: 1,
      remaining_count: 0,
      message: `Generated 1 image via SophNet (${model}) and archived to Cloudflare R2.`,
      ...(notes.length > 0 ? { notes } : {}),
    };
  }

  // ---------------------------------------------------------------------------
  // Path B: Bailian synchronous passthrough (`POST /image-edit`)
  // ---------------------------------------------------------------------------
  if (apiMode === 'bailian_sync') {
    const contentItems: Array<Record<string, string>> = [
      ...validatedRefs.map((img) => ({ image: img })),
      { text: prompt },
    ];
    const parameters: Record<string, unknown> = {};
    if (input.size?.trim()) parameters.size = input.size.trim();
    // Enforce 1 image per synchronous request to respect Workers Free 10ms CPU budget & avoid wasted credits
    if (input.n !== undefined && input.n > 1) {
      parameters.n = 1;
      notes.push(
        'Clamped n=1 on synchronous Bailian model to stay within Workers Free 10ms CPU limit; call generate_image multiple times or use an async model (Qwen-Image-Plus / Qwen-Image-Edit-2509) for multi-image stepped archiving.',
      );
    } else if (input.n !== undefined) {
      parameters.n = input.n;
    }
    if (input.watermark !== undefined) parameters.watermark = input.watermark;
    if (input.negative_prompt?.trim()) parameters.negative_prompt = input.negative_prompt.trim();
    if (input.seed !== undefined) parameters.seed = input.seed;
    if (input.prompt_extend !== undefined) parameters.prompt_extend = input.prompt_extend;

    const body: Record<string, unknown> = {
      model,
      input: {
        messages: [
          {
            role: 'user',
            content: contentItems,
          },
        ],
      },
      ...(Object.keys(parameters).length > 0 ? { parameters } : {}),
    };

    const { raw } = await fetchSophNetApi(
      `${baseUrl}/image-edit`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(60_000),
      },
      fetchImpl,
      apiKey,
      'SophNet Bailian image request',
    );

    const candidates = extractBailianResults(raw);
    if (candidates.length === 0 && hasUpstreamBusinessError(raw)) {
      const detail = extractUpstreamErrorMessage(raw, 'Upstream error');
      throw new Error(`SophNet Bailian image error: ${sanitizeSecretError(detail, apiKey)}`);
    }
    if (candidates.length === 0) {
      throw new Error('SophNet returned no valid downloadable image results');
    }

    const stored = await persistSingleCandidateToR2({
      candidate: candidates[0]!,
      imageIndex: 0,
      totalCount: 1,
      generationMode,
      model,
      prompt,
      size: input.size,
      groupId,
      taskId: null,
      includeInlineBase64: Boolean(input.include_image_content),
      options,
    });

    return {
      status: 'succeeded',
      provider: 'sophnet',
      api_mode: 'bailian_sync',
      generation_mode: generationMode,
      model,
      group_id: groupId,
      task_id: null,
      task_status: 'SUCCEEDED',
      primary_url: stored.url,
      primary_r2_key: stored.r2_key,
      images: [stored],
      archived_count: 1,
      total_count: 1,
      remaining_count: 0,
      message: `Generated 1 image via SophNet (${model}) and archived to Cloudflare R2.`,
      ...(notes.length > 0 ? { notes } : {}),
    };
  }

  // ---------------------------------------------------------------------------
  // Path C: Official recommended aggregated async API (`POST /imagegenerator/task`)
  // ---------------------------------------------------------------------------
  const requestedCount = Math.min(MAX_IMAGES_PER_REQUEST, Math.max(1, input.n ?? 1));
  const inputPayload: Record<string, unknown> = { prompt };
  if (input.negative_prompt?.trim()) {
    inputPayload.negative_prompt = input.negative_prompt.trim();
  }
  if (validatedRefs.length > 0) {
    inputPayload.images = validatedRefs;
  }

  const parameters: Record<string, unknown> = {};
  if (input.size?.trim()) parameters.size = input.size.trim();
  if (input.n !== undefined) parameters.n = requestedCount;
  if (input.seed !== undefined) parameters.seed = input.seed;
  if (input.prompt_extend !== undefined) parameters.prompt_extend = input.prompt_extend;
  if (input.watermark !== undefined) parameters.watermark = input.watermark;
  if (input.save_to_jpeg !== undefined) parameters.save_to_jpeg = input.save_to_jpeg;

  const createBody: Record<string, unknown> = {
    model,
    input: inputPayload,
    ...(Object.keys(parameters).length > 0 ? { parameters } : {}),
  };

  const { raw: createRaw } = await fetchSophNetApi(
    `${baseUrl}/imagegenerator/task`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(createBody),
      signal: AbortSignal.timeout(25_000),
    },
    fetchImpl,
    apiKey,
    'SophNet create image task',
  );

  const createOutput = (createRaw.output ?? {}) as Record<string, unknown>;
  const taskId = String(
    createOutput.taskId ?? createOutput.task_id ?? createRaw.taskId ?? createRaw.task_id ?? '',
  ).trim();
  const initialStatus = String(
    createOutput.taskStatus ?? createOutput.task_status ?? (taskId ? 'PENDING' : 'UNKNOWN'),
  ).toUpperCase();

  if (
    initialStatus === 'FAILED' ||
    initialStatus === 'CANCELED' ||
    initialStatus === 'CANCELLED' ||
    (!taskId && hasUpstreamBusinessError(createRaw))
  ) {
    const detail = extractUpstreamErrorMessage(createRaw, `Task ${initialStatus}`);
    throw new Error(`SophNet image task ${initialStatus}: ${sanitizeSecretError(detail, apiKey)}`);
  }

  if (initialStatus === 'SUCCEEDED') {
    const immediateCandidates = extractAsyncResults(createRaw).slice(0, MAX_IMAGES_PER_REQUEST);
    if (immediateCandidates.length > 0) {
      const totalCount = immediateCandidates.length;
      const firstStored = await persistSingleCandidateToR2({
        candidate: immediateCandidates[0]!,
        imageIndex: 0,
        totalCount,
        generationMode,
        model,
        prompt,
        size: input.size,
        groupId,
        taskId: taskId || null,
        includeInlineBase64: Boolean(input.include_image_content),
        options,
      });
      if (taskId && !taskId.includes('..') && /^[A-Za-z0-9._:-]{1,128}$/.test(taskId)) {
        await saveTaskArchiveManifest(
          requireImageBucket(options.env),
          groupId,
          taskId,
          totalCount,
          generationMode,
          new Map([[0, firstStored]]),
        );
      }
      const remaining = Math.max(0, totalCount - 1);
      if (remaining > 0 && taskId) {
        return {
          status: 'pending',
          provider: 'sophnet',
          api_mode: 'async_task',
          generation_mode: generationMode,
          model,
          group_id: groupId,
          task_id: taskId,
          task_status: 'ARCHIVING',
          primary_url: firstStored.url,
          primary_r2_key: firstStored.r2_key,
          images: [firstStored],
          archived_count: 1,
          total_count: totalCount,
          remaining_count: remaining,
          message: `Archived 1/${totalCount} image(s) within Workers Free 10ms CPU budget. Call check_image_task(task_id="${taskId}") to archive remaining image(s).`,
          ...(notes.length > 0 ? { notes } : {}),
        };
      }
      return {
        status: 'succeeded',
        provider: 'sophnet',
        api_mode: 'async_task',
        generation_mode: generationMode,
        model,
        group_id: groupId,
        task_id: taskId || null,
        task_status: 'SUCCEEDED',
        primary_url: firstStored.url,
        primary_r2_key: firstStored.r2_key,
        images: [firstStored],
        archived_count: 1,
        total_count: 1,
        remaining_count: 0,
        message: `Generated 1 image via SophNet (${model}) and archived to Cloudflare R2.`,
        ...(notes.length > 0 ? { notes } : {}),
      };
    }
  }

  if (!taskId) {
    const detail = extractUpstreamErrorMessage(createRaw, 'Missing output.taskId in response');
    throw new Error(
      `SophNet create image task invalid response: ${sanitizeSecretError(detail, apiKey)}`,
    );
  }

  // Workers Free 10ms CPU protection: default to stepped submission (`wait: false`) so request #1
  // returns immediately after task creation and subsequent `check_image_task` calls poll & archive 1-by-1.
  const shouldInlineWait = input.wait === true;
  if (!shouldInlineWait) {
    return {
      status: 'pending',
      provider: 'sophnet',
      api_mode: 'async_task',
      generation_mode: generationMode,
      model,
      group_id: groupId,
      task_id: taskId,
      task_status: initialStatus,
      primary_url: null,
      primary_r2_key: null,
      images: [],
      archived_count: 0,
      total_count: requestedCount,
      remaining_count: requestedCount,
      message: `SophNet ${generationMode} task '${taskId}' submitted (${initialStatus}) in Workers Free 10ms stepped mode. Call check_image_task(task_id="${taskId}") after 3–5s to poll and archive to R2 (1 image per request).`,
      ...(notes.length > 0 ? { notes } : {}),
    };
  }

  // Even when `wait: true` is explicitly requested, cap inline polling to `MAX_INLINE_POLL_ATTEMPTS`
  // so a single Worker request never accumulates excessive CPU or subrequests.
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const maxWaitMs = options.maxWaitMs ?? DEFAULT_MAX_WAIT_MS;
  const maxAttempts = Math.min(
    MAX_INLINE_POLL_ATTEMPTS,
    Math.max(1, options.maxPollAttempts ?? MAX_INLINE_POLL_ATTEMPTS),
  );
  const deadline = Date.now() + maxWaitMs;
  let lastStatus = initialStatus;

  for (let attempt = 0; attempt < maxAttempts && Date.now() < deadline; attempt++) {
    const remainingMs = deadline - Date.now();
    if (remainingMs > 0) {
      await sleepImpl(Math.min(pollIntervalMs, remainingMs));
    }
    try {
      const polled = await checkSophNetImageTask(
        {
          task_id: taskId,
          group_id: groupId,
          model,
          prompt,
          size: input.size,
          generation_mode: generationMode,
          include_image_content: input.include_image_content,
          skip_archived_lookup: true,
        },
        options,
      );
      if (polled.status === 'succeeded' || polled.task_status === 'ARCHIVING') {
        return notes.length > 0 ? { ...polled, notes: [...notes, ...(polled.notes ?? [])] } : polled;
      }
      lastStatus = polled.task_status;
    } catch (err) {
      const safeMsg = sanitizeSecretError(err, apiKey);
      // Surface the created task_id so callers can resume via check_image_task on transient poll errors
      throw new Error(`${safeMsg} (task_id="${taskId}")`);
    }
  }

  return {
    status: 'pending',
    provider: 'sophnet',
    api_mode: 'async_task',
    generation_mode: generationMode,
    model,
    group_id: groupId,
    task_id: taskId,
    task_status: lastStatus,
    primary_url: null,
    primary_r2_key: null,
    images: [],
    archived_count: 0,
    total_count: requestedCount,
    remaining_count: requestedCount,
    message: `SophNet image task '${taskId}' is still ${lastStatus} after ${maxAttempts} short poll(s) (Workers Free 10ms CPU guard). Call check_image_task(task_id="${taskId}") to continue in a separate request.`,
    ...(notes.length > 0 ? { notes } : {}),
  };
}

/**
 * List generated images stored in Cloudflare R2 (newest first via reverse-timestamp key prefix),
 * strictly honoring scoped token `allowedGroups` without lossy folding or dropped page tails.
 */
export async function listGeneratedImagesInR2(params: {
  groupId?: string | null;
  allowedGroups?: string[] | null;
  limit?: number;
  cursor?: string;
  options: ImageGenRuntimeOptions;
}): Promise<{
  images: ListedR2Image[];
  truncated: boolean;
  cursor: string | null;
}> {
  const bucket = requireImageBucket(params.options.env);
  const limit = Math.min(100, Math.max(1, params.limit ?? 24));
  const allowedSet = resolveAllowedR2GroupSet(params.allowedGroups);

  // Scoped token with non-empty allowedGroups that contains zero canonical R2 groups has zero R2 access
  if (allowedSet !== null && allowedSet.size === 0) {
    return { images: [], truncated: false, cursor: null };
  }

  let canonicalRequestedGroup: string | null = null;
  if (params.groupId && params.groupId !== '__all__') {
    canonicalRequestedGroup = assertCanonicalR2GroupId(params.groupId);
    if (allowedSet !== null && !allowedSet.has(canonicalRequestedGroup)) {
      throw new Error(
        `Permission denied: group_id '${canonicalRequestedGroup}' is outside token allowed_groups scope`,
      );
    }
  }

  const prefix = canonicalRequestedGroup
    ? `${GENERATED_KEY_PREFIX}${canonicalRequestedGroup}/`
    : allowedSet && allowedSet.size === 1
      ? `${GENERATED_KEY_PREFIX}${Array.from(allowedSet)[0]}/`
      : GENERATED_KEY_PREFIX;

  const filteredObjects: R2ObjectLike[] = [];
  let cursor: string | undefined = params.cursor || undefined;
  let truncated = false;

  // Request at most `remaining = limit - filteredObjects.length` per R2 list page so we always
  // consume the entire returned page and never drop trailing objects when stopping at `limit`.
  for (let page = 0; page < 10; page++) {
    const remaining = limit - filteredObjects.length;
    if (remaining <= 0) break;
    const listed = await bucket.list({
      prefix,
      limit: remaining,
      cursor,
      include: ['httpMetadata', 'customMetadata'],
    });
    for (const obj of listed.objects) {
      if (!isSafeGeneratedImageKey(obj.key)) continue;
      if (allowedSet !== null) {
        const objGroup = extractGroupFromImageKey(obj.key);
        if (!objGroup || !allowedSet.has(objGroup)) continue;
      }
      filteredObjects.push(obj);
    }
    truncated = Boolean(listed.truncated);
    cursor = listed.truncated ? listed.cursor : undefined;
    if (filteredObjects.length >= limit || !truncated || !cursor) {
      break;
    }
  }

  // Sort newest first inside the returned page for uniform display across mixed legacy/new keys
  filteredObjects.sort((a, b) => {
    const aTime = a.customMetadata?.created_at || a.uploaded?.toISOString() || '';
    const bTime = b.customMetadata?.created_at || b.uploaded?.toISOString() || '';
    return bTime.localeCompare(aTime);
  });

  const images: ListedR2Image[] = [];
  for (const obj of filteredObjects) {
    const { url } = buildAccessibleImageUrl({
      key: obj.key,
      env: params.options.env,
      requestOrigin: params.options.requestOrigin,
    });
    images.push({
      r2_key: obj.key,
      url,
      content_type: obj.httpMetadata?.contentType || 'image/png',
      size_bytes: obj.size,
      size: obj.customMetadata?.size ?? null,
      group_id: obj.customMetadata?.group_id || extractGroupFromImageKey(obj.key) || 'main',
      model: obj.customMetadata?.model ?? null,
      prompt: obj.customMetadata?.prompt ?? null,
      task_id: obj.customMetadata?.task_id ?? null,
      created_at: obj.customMetadata?.created_at || obj.uploaded?.toISOString() || null,
    });
  }

  return {
    images,
    truncated,
    cursor: truncated ? (cursor ?? null) : null,
  };
}

/**
 * Delete a generated or uploaded reference image from Cloudflare R2 after validating key safety
 * and strict canonical group scope (never deletes private task manifests).
 */
export async function deleteGeneratedImageInR2(params: {
  key: string;
  env: Env;
  allowedGroups?: string[] | null;
}): Promise<{ deleted: boolean; key: string; group_id: string }> {
  const bucket = requireImageBucket(params.env);
  const key = params.key.trim();
  if (!isSafeMediaImageKey(key)) {
    throw new Error('Invalid R2 image key');
  }
  const groupId = extractGroupFromImageKey(key);
  if (!groupId) {
    throw new Error('Invalid R2 image key');
  }
  const allowedSet = resolveAllowedR2GroupSet(params.allowedGroups);
  if (allowedSet !== null && !allowedSet.has(groupId)) {
    throw new Error(`Permission denied: image group '${groupId}' is outside token scope`);
  }
  await bucket.delete(key);
  return { deleted: true, key, group_id: groupId };
}
