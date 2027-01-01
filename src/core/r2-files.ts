/**
 * Per-memory-partition Cloudflare R2 file vault (`files/{group_id}/{relative_path}`).
 *
 * Reuses the existing `env.IMAGE_BUCKET` binding under a dedicated `files/` namespace
 * so AI-generated images (`generated/...`, `references/...`, `tasks/...`) remain untouched.
 *
 * Security & Workers Free 10ms CPU invariants:
 * - Partition files are served strictly behind authenticated `/api/files/content` (never `/media/r2/*`).
 * - Strict group_id & relative path validation prevents path traversal, control characters, and nesting DoS.
 * - Safe-inline MIME allowlist blocks HTML/SVG/JS from ever rendering inline.
 * - Streaming upload via Workers `FixedLengthStream` avoids full-file buffering when Content-Length is known.
 */

import type { Env, R2BucketLike, R2ObjectBodyLike, R2ObjectLike } from '../types/env.js';

export const FILES_KEY_PREFIX = 'files/';
export const MAX_R2_FILE_BYTES = 50 * 1024 * 1024; // 50 MiB per file
export const MAX_R2_DELETE_BATCH = 100;
export const MAX_R2_LIST_PAGES = 20;

const MAX_GROUP_ID_LEN = 128;
const MAX_PATH_DEPTH = 12;
const MAX_SEGMENT_LEN = 255;
const MAX_PATH_UTF8_BYTES = 512;
const MAX_CUSTOM_META_PATH_BYTES = 480;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const STRICT_CONTENT_LENGTH_RE = /^\d+$/;

const SAFE_INLINE_PREVIEW_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'application/pdf',
  'text/plain',
  'text/markdown',
  'application/json',
  'audio/mpeg',
  'audio/wav',
  'audio/ogg',
  'video/mp4',
  'video/webm',
]);

const EXT_MIME_MAP: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  svg: 'image/svg+xml',
  ico: 'image/x-icon',
  bmp: 'image/bmp',
  avif: 'image/avif',
  pdf: 'application/pdf',
  txt: 'text/plain',
  log: 'text/plain',
  ini: 'text/plain',
  cfg: 'text/plain',
  conf: 'text/plain',
  env: 'text/plain',
  md: 'text/markdown',
  markdown: 'text/markdown',
  mdx: 'text/markdown',
  json: 'application/json',
  jsonc: 'application/json',
  jsonl: 'application/json',
  csv: 'text/csv',
  tsv: 'text/tab-separated-values',
  xml: 'application/xml',
  yaml: 'application/yaml',
  yml: 'application/yaml',
  toml: 'application/toml',
  html: 'text/html',
  htm: 'text/html',
  css: 'text/css',
  js: 'text/javascript',
  mjs: 'text/javascript',
  cjs: 'text/javascript',
  ts: 'text/plain',
  tsx: 'text/plain',
  jsx: 'text/plain',
  py: 'text/plain',
  go: 'text/plain',
  rs: 'text/plain',
  java: 'text/plain',
  kt: 'text/plain',
  cs: 'text/plain',
  cpp: 'text/plain',
  c: 'text/plain',
  h: 'text/plain',
  sql: 'text/plain',
  sh: 'text/plain',
  bash: 'text/plain',
  ps1: 'text/plain',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  m4a: 'audio/mp4',
  flac: 'audio/flac',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  zip: 'application/zip',
  gz: 'application/gzip',
  tar: 'application/x-tar',
  '7z': 'application/x-7z-compressed',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

const TEXT_ENCODER = new TextEncoder();

export type R2FileSource = 'upload' | 'sync' | 'move' | 'r2';

export interface StoredR2File {
  r2_key: string;
  group_id: string;
  path: string;
  name: string;
  folder: string;
  content_type: string;
  size_bytes: number;
  etag: string | null;
  sha256: string | null;
  mtime_ms: number | null;
  uploaded_at: string | null;
  source: R2FileSource;
}

export interface R2FilePartitionSummary {
  group_id: string;
  file_count: number;
  total_bytes: number;
  latest_uploaded_at: string | null;
}

type FixedLengthStreamConstructor = new (
  expectedLength: number,
) => TransformStream<Uint8Array, Uint8Array>;

function getWorkersFixedLengthStreamCtor(): FixedLengthStreamConstructor | null {
  const ctor = (globalThis as { FixedLengthStream?: unknown }).FixedLengthStream;
  return typeof ctor === 'function' ? (ctor as FixedLengthStreamConstructor) : null;
}

function utf8ByteLength(value: string): number {
  return TEXT_ENCODER.encode(value).byteLength;
}

function truncateUtf8Bytes(value: string, maxBytes: number): string {
  const cleaned = value.replace(/[\r\n\u0000-\u001f\u007f]+/g, ' ').trim();
  if (utf8ByteLength(cleaned) <= maxBytes) return cleaned;
  let out = '';
  let used = 0;
  const limit = Math.max(1, maxBytes - 3);
  for (const ch of cleaned) {
    const len = utf8ByteLength(ch);
    if (used + len > limit) break;
    out += ch;
    used += len;
  }
  return `${out}…`;
}

function requireFileBucket(env: Env): R2BucketLike {
  if (!env.IMAGE_BUCKET) {
    throw new Error('R2 bucket binding (IMAGE_BUCKET) is not configured');
  }
  return env.IMAGE_BUCKET;
}

export function validateR2FileGroupId(raw: string): string {
  if (typeof raw !== 'string') {
    throw new Error('非法的记忆分区名');
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_GROUP_ID_LEN) {
    throw new Error(`记忆分区名长度须在 1–${MAX_GROUP_ID_LEN} 字符之间`);
  }
  if (trimmed === '__all__' || trimmed === '.' || trimmed === '..') {
    throw new Error(`不允许使用保留分区名: ${trimmed}`);
  }
  if (
    CONTROL_CHAR_RE.test(trimmed) ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed.includes('..') ||
    trimmed.includes('?') ||
    trimmed.includes('#') ||
    trimmed.includes('%')
  ) {
    throw new Error('记忆分区名包含非法字符（禁止 / \\ .. ? # % 与控制字符）');
  }
  return trimmed;
}

export function normalizeR2FilePath(raw: string): string {
  if (typeof raw !== 'string') {
    throw new Error('非法的文件路径');
  }
  if (CONTROL_CHAR_RE.test(raw)) {
    throw new Error('文件路径不得包含控制字符');
  }
  const unified = raw.trim().replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');
  if (!unified) {
    throw new Error('文件路径不能为空');
  }
  const rawSegments = unified.split('/');
  const cleanSegments: string[] = [];
  for (const seg of rawSegments) {
    if (!seg) continue;
    if (seg === '.' || seg === '..') {
      throw new Error('文件路径禁止包含 . 或 .. 跳转段');
    }
    if (seg.length > MAX_SEGMENT_LEN) {
      throw new Error(`单个文件名或目录名长度不得超过 ${MAX_SEGMENT_LEN} 字符`);
    }
    cleanSegments.push(seg);
  }
  if (cleanSegments.length === 0) {
    throw new Error('文件路径不能为空');
  }
  if (cleanSegments.length > MAX_PATH_DEPTH) {
    throw new Error(`目录嵌套层级不得超过 ${MAX_PATH_DEPTH} 层`);
  }
  const normalized = cleanSegments.join('/');
  if (utf8ByteLength(normalized) > MAX_PATH_UTF8_BYTES) {
    throw new Error(`文件路径 UTF-8 总长度不得超过 ${MAX_PATH_UTF8_BYTES} 字节`);
  }
  return normalized;
}

function normalizeOptionalPrefix(raw?: string | null): string {
  if (!raw) return '';
  const trimmed = raw.trim().replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');
  if (!trimmed) return '';
  const normalized = normalizeR2FilePath(trimmed);
  return `${normalized}/`;
}

export function buildR2FileKey(groupId: string, relPath: string): string {
  const safeGroup = validateR2FileGroupId(groupId);
  const safePath = normalizeR2FilePath(relPath);
  return `${FILES_KEY_PREFIX}${safeGroup}/${safePath}`;
}

export function parseR2FileKey(key: string): { groupId: string; path: string } | null {
  if (!key || !key.startsWith(FILES_KEY_PREFIX)) return null;
  const rest = key.slice(FILES_KEY_PREFIX.length);
  const slashIdx = rest.indexOf('/');
  if (slashIdx <= 0 || slashIdx >= rest.length - 1) return null;
  const rawGroup = rest.slice(0, slashIdx);
  const rawPath = rest.slice(slashIdx + 1);
  try {
    const groupId = validateR2FileGroupId(rawGroup);
    const path = normalizeR2FilePath(rawPath);
    return { groupId, path };
  } catch {
    return null;
  }
}

export function guessContentType(filename: string, declared?: string | null): string {
  const cleanedDeclared = (declared ?? '').split(';')[0]!.trim().toLowerCase();
  if (cleanedDeclared && cleanedDeclared !== 'application/octet-stream') {
    return cleanedDeclared;
  }
  const base = filename.includes('/') ? filename.slice(filename.lastIndexOf('/') + 1) : filename;
  const dotIdx = base.lastIndexOf('.');
  if (dotIdx > 0 && dotIdx < base.length - 1) {
    const ext = base.slice(dotIdx + 1).toLowerCase();
    const mapped = EXT_MIME_MAP[ext];
    if (mapped) return mapped;
  }
  return cleanedDeclared || 'application/octet-stream';
}

export function isSafeInlinePreviewMime(mime: string): boolean {
  const base = (mime || '').split(';')[0]!.trim().toLowerCase();
  return SAFE_INLINE_PREVIEW_MIMES.has(base);
}

export function buildContentDispositionHeader(filename: string, attachment: boolean): string {
  const mode = attachment ? 'attachment' : 'inline';
  const cleaned = filename.replace(/[\r\n\u0000-\u001f\u007f]+/g, ' ').trim() || 'file';
  const asciiFallback = cleaned
    .replace(/[^\x20-\x7e]/g, '_')
    .replace(/["\\;]/g, '_')
    .slice(0, 180) || 'file';
  const encoded = encodeURIComponent(cleaned).replace(
    /['()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `${mode}; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`;
}

export function normalizeSha256Hex(raw?: string | null): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const lower = raw.trim().toLowerCase();
  return SHA256_HEX_RE.test(lower) ? lower : null;
}

function parseStrictContentLength(header?: string | null): number | null {
  if (!header) return null;
  const trimmed = header.trim();
  if (!STRICT_CONTENT_LENGTH_RE.test(trimmed)) return null;
  const n = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

function normalizeSource(raw?: string | null): R2FileSource {
  if (raw === 'upload' || raw === 'sync' || raw === 'move') return raw;
  return 'r2';
}

function splitPathParts(relPath: string): { name: string; folder: string } {
  const idx = relPath.lastIndexOf('/');
  if (idx < 0) return { name: relPath, folder: '' };
  return { name: relPath.slice(idx + 1), folder: relPath.slice(0, idx) };
}

function toStoredR2File(obj: R2ObjectLike, parsed: { groupId: string; path: string }): StoredR2File {
  const { name, folder } = splitPathParts(parsed.path);
  const rawMtime = obj.customMetadata?.mtime_ms;
  const parsedMtime = rawMtime ? Number.parseInt(rawMtime, 10) : Number.NaN;
  return {
    r2_key: obj.key,
    group_id: parsed.groupId,
    path: parsed.path,
    name,
    folder,
    content_type: guessContentType(name, obj.httpMetadata?.contentType),
    size_bytes: obj.size,
    etag: obj.httpEtag || (obj.etag ? `"${obj.etag}"` : null),
    sha256: normalizeSha256Hex(obj.customMetadata?.sha256),
    mtime_ms: Number.isFinite(parsedMtime) && parsedMtime > 0 ? parsedMtime : null,
    uploaded_at: obj.customMetadata?.uploaded_at || obj.uploaded?.toISOString() || null,
    source: normalizeSource(obj.customMetadata?.source),
  };
}

function buildFileCustomMetadata(params: {
  groupId: string;
  path: string;
  sha256?: string | null;
  mtimeMs?: number | null;
  uploadedAt: string;
  source: R2FileSource;
}): Record<string, string> {
  const meta: Record<string, string> = {
    group_id: truncateUtf8Bytes(params.groupId, 128),
    path: truncateUtf8Bytes(params.path, MAX_CUSTOM_META_PATH_BYTES),
    uploaded_at: params.uploadedAt,
    source: params.source,
  };
  const safeSha = normalizeSha256Hex(params.sha256);
  if (safeSha) {
    meta.sha256 = safeSha;
  }
  if (typeof params.mtimeMs === 'number' && Number.isFinite(params.mtimeMs) && params.mtimeMs > 0) {
    meta.mtime_ms = String(Math.floor(params.mtimeMs));
  }
  return meta;
}

async function readBoundedBytes(params: {
  body: ReadableStream<Uint8Array> | null;
  fallbackArrayBuffer?: () => Promise<ArrayBuffer>;
  maxBytes: number;
}): Promise<Uint8Array> {
  if (!params.body) {
    if (!params.fallbackArrayBuffer) return new Uint8Array(0);
    const ab = await params.fallbackArrayBuffer();
    if (ab.byteLength > params.maxBytes) {
      throw new Error('File exceeds safety limit (50 MiB)');
    }
    return new Uint8Array(ab);
  }
  const reader = params.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > params.maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error('File exceeds safety limit (50 MiB)');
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

export async function listR2FilePartitions(params: {
  env: Env;
  allowedGroups?: string[] | null;
}): Promise<R2FilePartitionSummary[]> {
  const bucket = requireFileBucket(params.env);
  const allowedSet =
    params.allowedGroups && params.allowedGroups.length > 0 ? new Set(params.allowedGroups) : null;

  const map = new Map<string, R2FilePartitionSummary>();
  let cursor: string | undefined;
  for (let page = 0; page < 10; page++) {
    const listed = await bucket.list({
      prefix: FILES_KEY_PREFIX,
      limit: 1000,
      cursor,
      include: ['customMetadata'],
    });
    for (const obj of listed.objects) {
      const parsed = parseR2FileKey(obj.key);
      if (!parsed) continue;
      if (allowedSet && !allowedSet.has(parsed.groupId)) continue;
      const uploadedAt = obj.customMetadata?.uploaded_at || obj.uploaded?.toISOString() || null;
      const existing = map.get(parsed.groupId);
      if (!existing) {
        map.set(parsed.groupId, {
          group_id: parsed.groupId,
          file_count: 1,
          total_bytes: obj.size,
          latest_uploaded_at: uploadedAt,
        });
      } else {
        existing.file_count += 1;
        existing.total_bytes += obj.size;
        if (
          uploadedAt &&
          (!existing.latest_uploaded_at || uploadedAt.localeCompare(existing.latest_uploaded_at) > 0)
        ) {
          existing.latest_uploaded_at = uploadedAt;
        }
      }
    }
    if (!listed.truncated || !listed.cursor) break;
    cursor = listed.cursor;
  }

  return Array.from(map.values()).sort((a, b) => {
    if (a.group_id === 'main') return -1;
    if (b.group_id === 'main') return 1;
    return a.group_id.localeCompare(b.group_id);
  });
}

export async function listR2FilesInGroup(params: {
  env: Env;
  groupId: string;
  prefix?: string | null;
  allowedGroups?: string[] | null;
  limit?: number;
  cursor?: string;
  all?: boolean;
}): Promise<{
  files: StoredR2File[];
  truncated: boolean;
  cursor: string | null;
  total_bytes: number;
}> {
  const bucket = requireFileBucket(params.env);
  const safeGroup = validateR2FileGroupId(params.groupId);
  if (params.allowedGroups && params.allowedGroups.length > 0) {
    if (!params.allowedGroups.includes(safeGroup)) {
      throw new Error(`Permission denied: group_id '${safeGroup}' is outside token allowed_groups scope`);
    }
  }
  const cleanPrefix = normalizeOptionalPrefix(params.prefix);
  const fullPrefix = `${FILES_KEY_PREFIX}${safeGroup}/${cleanPrefix}`;
  const wantAll = Boolean(params.all);
  const limit = wantAll ? 1000 : Math.min(1000, Math.max(1, params.limit ?? 200));

  const files: StoredR2File[] = [];
  let totalBytes = 0;
  let cursor: string | undefined = params.cursor || undefined;
  let truncated = false;
  const maxPages = wantAll ? MAX_R2_LIST_PAGES : 10;

  for (let page = 0; page < maxPages; page++) {
    const remaining = wantAll ? 1000 : limit - files.length;
    if (!wantAll && remaining <= 0) break;
    const listed = await bucket.list({
      prefix: fullPrefix,
      limit: remaining,
      cursor,
      include: ['httpMetadata', 'customMetadata'],
    });
    for (const obj of listed.objects) {
      const parsed = parseR2FileKey(obj.key);
      if (!parsed || parsed.groupId !== safeGroup) continue;
      files.push(toStoredR2File(obj, parsed));
      totalBytes += obj.size;
    }
    truncated = Boolean(listed.truncated);
    cursor = listed.truncated ? listed.cursor : undefined;
    if ((!wantAll && files.length >= limit) || !truncated || !cursor) {
      break;
    }
  }

  files.sort((a, b) => a.path.localeCompare(b.path));
  return {
    files,
    truncated,
    cursor: truncated ? (cursor ?? null) : null,
    total_bytes: totalBytes,
  };
}

export async function uploadR2File(params: {
  env: Env;
  groupId: string;
  path: string;
  body: ReadableStream<Uint8Array> | null;
  fallbackArrayBuffer?: () => Promise<ArrayBuffer>;
  contentLengthHeader?: string | null;
  contentEncoding?: string | null;
  contentType?: string | null;
  sha256?: string | null;
  mtimeMs?: number | null;
  source?: 'upload' | 'sync';
}): Promise<StoredR2File> {
  const bucket = requireFileBucket(params.env);
  const safeGroup = validateR2FileGroupId(params.groupId);
  const safePath = normalizeR2FilePath(params.path);
  const key = `${FILES_KEY_PREFIX}${safeGroup}/${safePath}`;
  const { name } = splitPathParts(safePath);
  const contentType = guessContentType(name, params.contentType);
  const uploadedAt = new Date().toISOString();
  const source: R2FileSource = params.source === 'sync' ? 'sync' : 'upload';

  const encoding = (params.contentEncoding ?? '').trim().toLowerCase();
  const hasTransformEncoding = Boolean(encoding && encoding !== 'identity');
  const declaredLength = hasTransformEncoding
    ? null
    : parseStrictContentLength(params.contentLengthHeader ?? null);

  if (declaredLength !== null && declaredLength > MAX_R2_FILE_BYTES) {
    throw new Error('File exceeds safety limit (50 MiB)');
  }

  const customMetadata = buildFileCustomMetadata({
    groupId: safeGroup,
    path: safePath,
    sha256: params.sha256,
    mtimeMs: params.mtimeMs,
    uploadedAt,
    source,
  });

  const httpMetadata = {
    contentType,
    cacheControl: 'no-store, private',
  };

  let putResult: R2ObjectLike | null = null;
  let finalSizeBytes = 0;

  const FixedLengthCtor = getWorkersFixedLengthStreamCtor();
  if (FixedLengthCtor && params.body && declaredLength !== null) {
    const fixed = new FixedLengthCtor(declaredLength);
    const pipePromise = params.body.pipeTo(fixed.writable);
    try {
      putResult = await bucket.put(key, fixed.readable, { httpMetadata, customMetadata });
      await pipePromise;
    } catch (err) {
      await pipePromise.catch(() => undefined);
      throw err;
    }
    finalSizeBytes = putResult?.size ?? declaredLength;
  } else {
    const bytes = await readBoundedBytes({
      body: params.body,
      fallbackArrayBuffer: params.fallbackArrayBuffer,
      maxBytes: MAX_R2_FILE_BYTES,
    });
    putResult = await bucket.put(key, bytes, { httpMetadata, customMetadata });
    finalSizeBytes = putResult?.size ?? bytes.byteLength;
  }

  const parsed = { groupId: safeGroup, path: safePath };
  if (putResult) {
    return toStoredR2File(
      {
        ...putResult,
        key,
        size: finalSizeBytes,
        httpMetadata: { ...httpMetadata, ...putResult.httpMetadata },
        customMetadata: { ...customMetadata, ...putResult.customMetadata },
      },
      parsed,
    );
  }
  const { folder } = splitPathParts(safePath);
  return {
    r2_key: key,
    group_id: safeGroup,
    path: safePath,
    name,
    folder,
    content_type: contentType,
    size_bytes: finalSizeBytes,
    etag: null,
    sha256: normalizeSha256Hex(params.sha256),
    mtime_ms:
      typeof params.mtimeMs === 'number' && Number.isFinite(params.mtimeMs) && params.mtimeMs > 0
        ? Math.floor(params.mtimeMs)
        : null,
    uploaded_at: uploadedAt,
    source,
  };
}

export async function getR2FileObject(params: {
  env: Env;
  groupId: string;
  path: string;
}): Promise<{ object: R2ObjectBodyLike; meta: StoredR2File } | null> {
  const bucket = requireFileBucket(params.env);
  const safeGroup = validateR2FileGroupId(params.groupId);
  const safePath = normalizeR2FilePath(params.path);
  const key = `${FILES_KEY_PREFIX}${safeGroup}/${safePath}`;
  const object = await bucket.get(key);
  if (!object) return null;
  const meta = toStoredR2File(object, { groupId: safeGroup, path: safePath });
  return { object, meta };
}

export async function moveR2File(params: {
  env: Env;
  groupId: string;
  fromPath: string;
  toPath: string;
  overwrite?: boolean;
}): Promise<StoredR2File> {
  const bucket = requireFileBucket(params.env);
  const safeGroup = validateR2FileGroupId(params.groupId);
  const safeFrom = normalizeR2FilePath(params.fromPath);
  const safeTo = normalizeR2FilePath(params.toPath);
  if (safeFrom === safeTo) {
    throw new Error('源路径与目标路径相同');
  }
  const fromKey = `${FILES_KEY_PREFIX}${safeGroup}/${safeFrom}`;
  const toKey = `${FILES_KEY_PREFIX}${safeGroup}/${safeTo}`;

  const sourceObj = await bucket.get(fromKey);
  if (!sourceObj) {
    throw new Error('Source file not found');
  }

  if (!params.overwrite) {
    if (bucket.head) {
      const existingHead = await bucket.head(toKey);
      if (existingHead) {
        await sourceObj.body?.cancel().catch(() => undefined);
        throw new Error('Target path already exists');
      }
    } else {
      const existingObj = await bucket.get(toKey);
      if (existingObj) {
        await existingObj.body?.cancel().catch(() => undefined);
        await sourceObj.body?.cancel().catch(() => undefined);
        throw new Error('Target path already exists');
      }
    }
  }

  const { name } = splitPathParts(safeTo);
  const uploadedAt = new Date().toISOString();
  const contentType = guessContentType(name, sourceObj.httpMetadata?.contentType);
  const rawMtime = sourceObj.customMetadata?.mtime_ms;
  const parsedMtime = rawMtime ? Number.parseInt(rawMtime, 10) : Number.NaN;
  const customMetadata = buildFileCustomMetadata({
    groupId: safeGroup,
    path: safeTo,
    sha256: sourceObj.customMetadata?.sha256,
    mtimeMs: Number.isFinite(parsedMtime) && parsedMtime > 0 ? parsedMtime : null,
    uploadedAt,
    source: 'move',
  });
  const httpMetadata = {
    contentType,
    cacheControl: 'no-store, private',
  };

  let putResult: R2ObjectLike | null = null;
  let finalSize = sourceObj.size;
  const FixedLengthCtor = getWorkersFixedLengthStreamCtor();
  if (FixedLengthCtor && sourceObj.body) {
    const fixed = new FixedLengthCtor(sourceObj.size);
    const pipePromise = sourceObj.body.pipeTo(fixed.writable);
    try {
      putResult = await bucket.put(toKey, fixed.readable, { httpMetadata, customMetadata });
      await pipePromise;
    } catch (err) {
      await pipePromise.catch(() => undefined);
      throw err;
    }
    finalSize = putResult?.size ?? sourceObj.size;
  } else {
    const bytes = new Uint8Array(await sourceObj.arrayBuffer());
    putResult = await bucket.put(toKey, bytes, { httpMetadata, customMetadata });
    finalSize = putResult?.size ?? bytes.byteLength;
  }

  await bucket.delete(fromKey);
  return toStoredR2File(
    {
      key: toKey,
      size: finalSize,
      etag: putResult?.etag,
      httpEtag: putResult?.httpEtag,
      uploaded: putResult?.uploaded,
      httpMetadata: { ...httpMetadata, ...putResult?.httpMetadata },
      customMetadata: { ...customMetadata, ...putResult?.customMetadata },
    },
    { groupId: safeGroup, path: safeTo },
  );
}

export async function deleteR2Files(params: {
  env: Env;
  groupId: string;
  paths: string[];
}): Promise<{ deleted: string[]; count: number }> {
  const bucket = requireFileBucket(params.env);
  const safeGroup = validateR2FileGroupId(params.groupId);
  if (!Array.isArray(params.paths) || params.paths.length === 0) {
    throw new Error('缺少要删除的文件路径');
  }
  const normalizedSet = new Set<string>();
  for (const raw of params.paths) {
    normalizedSet.add(normalizeR2FilePath(raw));
  }
  if (normalizedSet.size > MAX_R2_DELETE_BATCH) {
    throw new Error(`单次最多批量删除 ${MAX_R2_DELETE_BATCH} 个文件`);
  }
  const deleted = Array.from(normalizedSet);
  const keys = deleted.map((p) => `${FILES_KEY_PREFIX}${safeGroup}/${p}`);
  await bucket.delete(keys.length === 1 ? keys[0]! : keys);
  return { deleted, count: deleted.length };
}
