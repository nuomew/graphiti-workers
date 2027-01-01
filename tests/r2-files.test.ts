import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { InMemoryMySQL57Driver } from '../src/driver/memory.js';
import {
  buildR2FileKey,
  MAX_R2_FILE_BYTES,
  normalizeR2FilePath,
  parseR2FileKey,
  validateR2FileGroupId,
} from '../src/core/r2-files.js';
import { InMemoryRuntimeConfigStore, saveRuntimeConfig } from '../src/runtime/config-store.js';
import type {
  Env,
  R2BucketLike,
  R2ListOptionsLike,
  R2ObjectBodyLike,
  R2ObjectLike,
  R2ObjectsLike,
  R2PutOptionsLike,
} from '../src/types/env.js';

interface StoredMemObject {
  bytes: Uint8Array;
  etag: string;
  uploaded: Date;
  httpMetadata?: R2PutOptionsLike['httpMetadata'];
  customMetadata?: Record<string, string>;
}

class FakeR2Bucket implements R2BucketLike {
  readonly store = new Map<string, StoredMemObject>();
  private seq = 0;

  private makeObjectLike(key: string, entry: StoredMemObject): R2ObjectLike {
    return {
      key,
      size: entry.bytes.byteLength,
      etag: entry.etag,
      httpEtag: `"${entry.etag}"`,
      uploaded: entry.uploaded,
      httpMetadata: entry.httpMetadata,
      customMetadata: entry.customMetadata,
    };
  }

  async put(
    key: string,
    value: ArrayBuffer | ArrayBufferView | ReadableStream | string,
    options?: R2PutOptionsLike,
  ): Promise<R2ObjectLike | null> {
    let bytes: Uint8Array;
    if (typeof value === 'string') {
      bytes = new TextEncoder().encode(value);
    } else if (value instanceof ArrayBuffer) {
      bytes = new Uint8Array(value.slice(0));
    } else if (ArrayBuffer.isView(value)) {
      bytes = new Uint8Array(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));
    } else {
      const reader = value.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      while (true) {
        const { value: chunk, done } = await reader.read();
        if (done) break;
        const u8 = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
        chunks.push(u8);
        total += u8.byteLength;
      }
      bytes = new Uint8Array(total);
      let off = 0;
      for (const c of chunks) {
        bytes.set(c, off);
        off += c.byteLength;
      }
    }
    this.seq += 1;
    const entry: StoredMemObject = {
      bytes,
      etag: `etag-${this.seq}`,
      uploaded: new Date(),
      httpMetadata: options?.httpMetadata,
      customMetadata: options?.customMetadata,
    };
    this.store.set(key, entry);
    return this.makeObjectLike(key, entry);
  }

  async get(key: string): Promise<R2ObjectBodyLike | null> {
    const entry = this.store.get(key);
    if (!entry) return null;
    const copy = entry.bytes.slice(0);
    return {
      ...this.makeObjectLike(key, entry),
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(copy);
          controller.close();
        },
      }),
      arrayBuffer: async () => copy.buffer.slice(copy.byteOffset, copy.byteOffset + copy.byteLength),
    };
  }

  async head(key: string): Promise<R2ObjectLike | null> {
    const entry = this.store.get(key);
    if (!entry) return null;
    return this.makeObjectLike(key, entry);
  }

  async delete(keys: string | string[]): Promise<void> {
    const list = Array.isArray(keys) ? keys : [keys];
    for (const k of list) {
      this.store.delete(k);
    }
  }

  async list(options?: R2ListOptionsLike): Promise<R2ObjectsLike> {
    const prefix = options?.prefix ?? '';
    const limit = options?.limit ?? 1000;
    const startIdx = options?.cursor ? Number.parseInt(options.cursor, 10) || 0 : 0;
    const matching = Array.from(this.store.entries())
      .filter(([k]) => k.startsWith(prefix))
      .sort(([a], [b]) => a.localeCompare(b));
    const slice = matching.slice(startIdx, startIdx + limit);
    const nextIdx = startIdx + slice.length;
    const truncated = nextIdx < matching.length;
    return {
      objects: slice.map(([k, v]) => this.makeObjectLike(k, v)),
      truncated,
      cursor: truncated ? String(nextIdx) : undefined,
    };
  }
}

const ORIGIN = 'https://files-test.example.com';

function createHarness(options?: { withBucket?: boolean; apiToken?: string }) {
  const bucket = options?.withBucket === false ? undefined : new FakeR2Bucket();
  const configStore = new InMemoryRuntimeConfigStore();
  const driver = new InMemoryMySQL57Driver();
  const env: Env = {
    DEFAULT_GROUP_ID: 'main',
    ...(bucket ? { IMAGE_BUCKET: bucket } : {}),
    ...(options?.apiToken ? { API_AUTH_TOKEN: options.apiToken } : {}),
  };
  const app = createApp({ driver, configStore });
  return { app, env, bucket, configStore };
}

describe('Per-partition R2 File Vault (/api/files/*)', () => {
  it('validates group IDs and relative paths strictly while supporting Unicode and nested folders', () => {
    expect(validateR2FileGroupId('main')).toBe('main');
    expect(validateR2FileGroupId('project-docs_01')).toBe('project-docs_01');
    expect(validateR2FileGroupId('中文分区')).toBe('中文分区');
    expect(() => validateR2FileGroupId('__all__')).toThrow();
    expect(() => validateR2FileGroupId('a/b')).toThrow();
    expect(() => validateR2FileGroupId('a\\b')).toThrow();
    expect(() => validateR2FileGroupId('a..b')).toThrow();
    expect(() => validateR2FileGroupId('a?b')).toThrow();
    expect(() => validateR2FileGroupId('a#b')).toThrow();
    expect(() => validateR2FileGroupId('a%20b')).toThrow();
    expect(() => validateR2FileGroupId('bad\nname')).toThrow();

    expect(normalizeR2FilePath('/docs/设计/说明.md')).toBe('docs/设计/说明.md');
    expect(normalizeR2FilePath('a\\b\\c.txt')).toBe('a/b/c.txt');
    expect(() => normalizeR2FilePath('')).toThrow();
    expect(() => normalizeR2FilePath('../secret.txt')).toThrow();
    expect(() => normalizeR2FilePath('a/./b.txt')).toThrow();
    expect(() => normalizeR2FilePath('a/b/../c.txt')).toThrow();
    expect(() => normalizeR2FilePath('a\x00b.txt')).toThrow();
    expect(() => normalizeR2FilePath('a/b/c/d/e/f/g/h/i/j/k/l/m/n.txt')).toThrow();

    const key = buildR2FileKey('proj-a', 'notes/架构.md');
    expect(key).toBe('files/proj-a/notes/架构.md');
    expect(parseR2FileKey(key)).toEqual({ groupId: 'proj-a', path: 'notes/架构.md' });
    expect(parseR2FileKey('generated/proj-a/123.png')).toBeNull();
  });

  it('uploads per-partition files with SHA-256 & mtime, enforces 50 MiB limit, and stays isolated from generated/', async () => {
    const { app, env, bucket } = createHarness();
    // Seed an AI generated image that must never leak into /api/files
    await bucket!.put('generated/main/9999999999999-20270101-abcd1234.png', new Uint8Array([1, 2, 3]), {
      httpMetadata: { contentType: 'image/png' },
    });

    const sha = 'a'.repeat(64);
    const upRes = await app.fetch(
      new Request(
        `${ORIGIN}/api/files/upload?group_id=proj-a&path=${encodeURIComponent('docs/架构说明.md')}&source=sync`,
        {
          method: 'PUT',
          headers: {
            'Content-Type': 'text/markdown',
            'X-File-Sha256': sha,
            'X-File-Mtime': '1767225600000',
          },
          body: '# 架构说明\nHello R2',
        },
      ),
      env,
    );
    expect(upRes.status).toBe(200);
    const upJson = (await upRes.json()) as { status: string; file: Record<string, unknown> };
    expect(upJson.status).toBe('ok');
    expect(upJson.file.r2_key).toBe('files/proj-a/docs/架构说明.md');
    expect(upJson.file.sha256).toBe(sha);
    expect(upJson.file.mtime_ms).toBe(1767225600000);
    expect(upJson.file.source).toBe('sync');

    // Overwrite same path updates content cleanly
    const overRes = await app.fetch(
      new Request(`${ORIGIN}/api/files/upload?group_id=proj-a&path=${encodeURIComponent('docs/架构说明.md')}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'text/markdown' },
        body: '# 更新后\nUpdated',
      }),
      env,
    );
    expect(overRes.status).toBe(200);

    // Reject oversized Content-Length (> 50 MiB) with 413
    const tooBig = await app.fetch(
      new Request(`${ORIGIN}/api/files/upload?group_id=proj-a&path=big.bin`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(MAX_R2_FILE_BYTES + 1),
        },
        body: new Uint8Array([0]),
      }),
      env,
    );
    expect(tooBig.status).toBe(413);

    // generated/ image is NOT listed under /api/files/partitions or /api/files?group_id=main
    const partsRes = await app.fetch(new Request(`${ORIGIN}/api/files/partitions`), env);
    const partsJson = (await partsRes.json()) as { r2_bound: boolean; partitions: Array<{ group_id: string; file_count: number }> };
    expect(partsJson.r2_bound).toBe(true);
    expect(partsJson.partitions).toEqual([
      expect.objectContaining({ group_id: 'proj-a', file_count: 1 }),
    ]);

    const mainListRes = await app.fetch(new Request(`${ORIGIN}/api/files?group_id=main`), env);
    const mainList = (await mainListRes.json()) as { files: unknown[] };
    expect(mainList.files).toHaveLength(0);
  });

  it('supports prefix filtering, pagination, and enforces scoped token allowed_groups', async () => {
    const { app, env, configStore } = createHarness({ apiToken: 'admin-master-tok' });
    await saveRuntimeConfig(
      env,
      {
        add_scoped_token: {
          id: 'scoped-a',
          label: 'Project A only',
          role: 'readonly',
          allowed_groups: ['proj-a'],
          block_destructive: true,
          token: 'gw_tok_only_a_123456789',
        },
      },
      configStore,
    );

    const adminH = { Authorization: 'Bearer admin-master-tok' };
    for (const [g, p] of [
      ['proj-a', 'a/1.txt'],
      ['proj-a', 'a/2.txt'],
      ['proj-a', 'b/3.txt'],
      ['proj-b', 'secret/4.txt'],
    ] as const) {
      const r = await app.fetch(
        new Request(`${ORIGIN}/api/files/upload?group_id=${g}&path=${encodeURIComponent(p)}`, {
          method: 'PUT',
          headers: adminH,
          body: `content:${g}:${p}`,
        }),
        env,
      );
      expect(r.status).toBe(200);
    }

    // Prefix filter
    const prefRes = await app.fetch(
      new Request(`${ORIGIN}/api/files?group_id=proj-a&prefix=a`, { headers: adminH }),
      env,
    );
    const prefJson = (await prefRes.json()) as { files: Array<{ path: string }> };
    expect(prefJson.files.map((f) => f.path)).toEqual(['a/1.txt', 'a/2.txt']);

    // Pagination (limit=2 -> truncated, next cursor returns remaining)
    const p1Res = await app.fetch(
      new Request(`${ORIGIN}/api/files?group_id=proj-a&limit=2`, { headers: adminH }),
      env,
    );
    const p1 = (await p1Res.json()) as { files: Array<{ path: string }>; truncated: boolean; cursor: string | null };
    expect(p1.files).toHaveLength(2);
    expect(p1.truncated).toBe(true);
    expect(p1.cursor).toBeTruthy();

    const p2Res = await app.fetch(
      new Request(`${ORIGIN}/api/files?group_id=proj-a&limit=2&cursor=${encodeURIComponent(p1.cursor!)}`, { headers: adminH }),
      env,
    );
    const p2 = (await p2Res.json()) as { files: Array<{ path: string }>; truncated: boolean };
    expect(p2.files.map((f) => f.path)).toEqual(['b/3.txt']);
    expect(p2.truncated).toBe(false);

    // Scoped token can read proj-a but NOT proj-b, and cannot upload (readonly)
    const scopedH = { Authorization: 'Bearer gw_tok_only_a_123456789' };
    const scopedParts = await app.fetch(new Request(`${ORIGIN}/api/files/partitions`, { headers: scopedH }), env);
    const spJson = (await scopedParts.json()) as { partitions: Array<{ group_id: string }> };
    expect(spJson.partitions.map((p) => p.group_id)).toEqual(['proj-a']);

    const deniedB = await app.fetch(new Request(`${ORIGIN}/api/files?group_id=proj-b`, { headers: scopedH }), env);
    expect(deniedB.status).toBe(403);

    const deniedWrite = await app.fetch(
      new Request(`${ORIGIN}/api/files/upload?group_id=proj-a&path=x.txt`, {
        method: 'PUT',
        headers: scopedH,
        body: 'nope',
      }),
      env,
    );
    expect(deniedWrite.status).toBe(403);
  });

  it('serves /api/files/content securely behind auth, forces attachment for HTML/SVG, allows inline PNG, and handles 304', async () => {
    const { app, env } = createHarness({ apiToken: 'tok-content-guard' });
    const h = { Authorization: 'Bearer tok-content-guard' };

    await app.fetch(
      new Request(`${ORIGIN}/api/files/upload?group_id=main&path=xss.html`, {
        method: 'PUT',
        headers: { ...h, 'Content-Type': 'text/html' },
        body: '<script>alert(1)</script>',
      }),
      env,
    );
    await app.fetch(
      new Request(`${ORIGIN}/api/files/upload?group_id=main&path=icon.svg`, {
        method: 'PUT',
        headers: { ...h, 'Content-Type': 'image/svg+xml' },
        body: '<svg onload="alert(1)"/>',
      }),
      env,
    );
    await app.fetch(
      new Request(`${ORIGIN}/api/files/upload?group_id=main&path=${encodeURIComponent('图片.png')}`, {
        method: 'PUT',
        headers: { ...h, 'Content-Type': 'image/png' },
        body: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      }),
      env,
    );

    // Unauthenticated rejected with 401
    const unauth = await app.fetch(new Request(`${ORIGIN}/api/files/content?group_id=main&path=xss.html`), env);
    expect(unauth.status).toBe(401);

    // HTML forced attachment + sandbox CSP + nosniff
    const htmlRes = await app.fetch(
      new Request(`${ORIGIN}/api/files/content?group_id=main&path=xss.html`, { headers: h }),
      env,
    );
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get('content-disposition')).toMatch(/^attachment;/);
    expect(htmlRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(htmlRes.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");
    expect(htmlRes.headers.get('cache-control')).toBe('no-store, private');

    // SVG forced attachment
    const svgRes = await app.fetch(
      new Request(`${ORIGIN}/api/files/content?group_id=main&path=icon.svg`, { headers: h }),
      env,
    );
    expect(svgRes.status).toBe(200);
    expect(svgRes.headers.get('content-disposition')).toMatch(/^attachment;/);

    // PNG allowed inline, and supports RFC 5987 filename*=UTF-8''
    const pngRes = await app.fetch(
      new Request(`${ORIGIN}/api/files/content?group_id=main&path=${encodeURIComponent('图片.png')}`, { headers: h }),
      env,
    );
    expect(pngRes.status).toBe(200);
    expect(pngRes.headers.get('content-disposition')).toMatch(/^inline;/);
    expect(pngRes.headers.get('content-disposition')).toContain("filename*=UTF-8''");
    const etag = pngRes.headers.get('etag');
    expect(etag).toBeTruthy();

    // download=1 overrides inline
    const pngDl = await app.fetch(
      new Request(`${ORIGIN}/api/files/content?group_id=main&path=${encodeURIComponent('图片.png')}&download=1`, { headers: h }),
      env,
    );
    expect(pngDl.headers.get('content-disposition')).toMatch(/^attachment;/);

    // If-None-Match -> 304
    const notMod = await app.fetch(
      new Request(`${ORIGIN}/api/files/content?group_id=main&path=${encodeURIComponent('图片.png')}`, {
        headers: { ...h, 'If-None-Match': etag! },
      }),
      env,
    );
    expect(notMod.status).toBe(304);
  });

  it('supports move/rename with 409 collision check, batch delete, and blocks destructive actions on restricted tokens', async () => {
    const { app, env, configStore } = createHarness({ apiToken: 'admin-ops-tok' });
    await saveRuntimeConfig(
      env,
      {
        add_scoped_token: {
          id: 'rw-nodel',
          label: 'No delete RW',
          role: 'readwrite',
          allowed_groups: ['main'],
          block_destructive: true,
          token: 'gw_tok_nodel_1234567890',
        },
      },
      configStore,
    );
    const adminH = { Authorization: 'Bearer admin-ops-tok', 'Content-Type': 'application/json' };
    const nodelH = { Authorization: 'Bearer gw_tok_nodel_1234567890', 'Content-Type': 'application/json' };

    for (const p of ['one.txt', 'two.txt', 'three.txt']) {
      await app.fetch(
        new Request(`${ORIGIN}/api/files/upload?group_id=main&path=${p}`, {
          method: 'PUT',
          headers: { Authorization: 'Bearer admin-ops-tok' },
          body: `data-${p}`,
        }),
        env,
      );
    }

    // Collision -> 409
    const colRes = await app.fetch(
      new Request(`${ORIGIN}/api/files/move`, {
        method: 'POST',
        headers: adminH,
        body: JSON.stringify({ group_id: 'main', from_path: 'one.txt', to_path: 'two.txt', overwrite: false }),
      }),
      env,
    );
    expect(colRes.status).toBe(409);

    // Overwrite blocked on non-destructive token -> 403
    const deniedOverwrite = await app.fetch(
      new Request(`${ORIGIN}/api/files/move`, {
        method: 'POST',
        headers: nodelH,
        body: JSON.stringify({ group_id: 'main', from_path: 'one.txt', to_path: 'two.txt', overwrite: true }),
      }),
      env,
    );
    expect(deniedOverwrite.status).toBe(403);

    // Delete blocked on non-destructive token -> 403
    const deniedDel = await app.fetch(
      new Request(`${ORIGIN}/api/files`, {
        method: 'DELETE',
        headers: nodelH,
        body: JSON.stringify({ group_id: 'main', paths: ['one.txt'] }),
      }),
      env,
    );
    expect(deniedDel.status).toBe(403);

    // Non-overwriting rename succeeds
    const moveRes = await app.fetch(
      new Request(`${ORIGIN}/api/files/move`, {
        method: 'POST',
        headers: adminH,
        body: JSON.stringify({ group_id: 'main', from_path: 'one.txt', to_path: 'nested/one-renamed.txt' }),
      }),
      env,
    );
    expect(moveRes.status).toBe(200);
    expect(((await moveRes.json()) as { file: { path: string } }).file.path).toBe('nested/one-renamed.txt');

    // Batch delete removes multiple files
    const delRes = await app.fetch(
      new Request(`${ORIGIN}/api/files`, {
        method: 'DELETE',
        headers: adminH,
        body: JSON.stringify({ group_id: 'main', paths: ['two.txt', 'nested/one-renamed.txt'] }),
      }),
      env,
    );
    expect(delRes.status).toBe(200);
    expect(((await delRes.json()) as { count: number }).count).toBe(2);

    const rem = await app.fetch(
      new Request(`${ORIGIN}/api/files?group_id=main`, { headers: adminH }),
      env,
    );
    expect(((await rem.json()) as { files: Array<{ path: string }> }).files.map((f) => f.path)).toEqual(['three.txt']);
  });

  it('degrades gracefully when R2 IMAGE_BUCKET is unbound', async () => {
    const { app, env } = createHarness({ withBucket: false });
    const partsRes = await app.fetch(new Request(`${ORIGIN}/api/files/partitions`), env);
    expect(partsRes.status).toBe(200);
    expect(await partsRes.json()).toEqual({ r2_bound: false, partitions: [] });

    const listRes = await app.fetch(new Request(`${ORIGIN}/api/files?group_id=main`), env);
    expect(listRes.status).toBe(200);
    expect(((await listRes.json()) as { r2_bound: boolean }).r2_bound).toBe(false);

    const upRes = await app.fetch(
      new Request(`${ORIGIN}/api/files/upload?group_id=main&path=a.txt`, { method: 'PUT', body: 'hi' }),
      env,
    );
    expect(upRes.status).toBe(503);

    const delRes = await app.fetch(
      new Request(`${ORIGIN}/api/files?group_id=main&path=a.txt`, { method: 'DELETE' }),
      env,
    );
    expect(delRes.status).toBe(503);
  });
});
