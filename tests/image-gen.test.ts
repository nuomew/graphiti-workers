import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import {
  assertSafeExternalUrl,
  detectRasterImageFormat,
  isSafeGeneratedImageKey,
  listGeneratedImagesInR2,
  resolveSophNetApiMode,
  validateReferenceImageInput,
} from '../src/core/image-gen.js';
import { InMemoryMySQL57Driver } from '../src/driver/memory.js';
import { InMemoryRuntimeConfigStore } from '../src/runtime/config-store.js';
import type {
  Env,
  R2BucketLike,
  R2ListOptionsLike,
  R2ObjectBodyLike,
  R2ObjectLike,
  R2ObjectsLike,
  R2PutOptionsLike,
} from '../src/types/env.js';

// Minimal valid 1x1 PNG (67 bytes) for real magic-byte verification
const SAMPLE_PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
  0x42, 0x60, 0x82,
]);

// Minimal JPEG SOI + APP0 signature (>= 12 bytes)
const SAMPLE_JPEG_BYTES = new Uint8Array([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0xff, 0xd9,
]);

class InMemoryR2Bucket implements R2BucketLike {
  readonly store = new Map<
    string,
    {
      bytes: Uint8Array;
      etag: string;
      uploaded: Date;
      httpMetadata?: R2PutOptionsLike['httpMetadata'];
      customMetadata?: Record<string, string>;
    }
  >();

  async put(
    key: string,
    value: ArrayBuffer | ArrayBufferView | ReadableStream | string,
    options?: R2PutOptionsLike,
  ): Promise<R2ObjectLike> {
    let bytes: Uint8Array;
    if (typeof value === 'string') {
      bytes = new TextEncoder().encode(value);
    } else if (value instanceof ArrayBuffer) {
      bytes = new Uint8Array(value);
    } else if (ArrayBuffer.isView(value)) {
      bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength).slice();
    } else {
      const buf = await new Response(value).arrayBuffer();
      bytes = new Uint8Array(buf);
    }
    const etag = `etag-${key.length}-${bytes.byteLength}-${this.store.size + 1}`;
    const uploaded = new Date();
    this.store.set(key, {
      bytes,
      etag,
      uploaded,
      httpMetadata: options?.httpMetadata,
      customMetadata: options?.customMetadata,
    });
    return {
      key,
      size: bytes.byteLength,
      etag,
      httpEtag: `"${etag}"`,
      uploaded,
      httpMetadata: options?.httpMetadata,
      customMetadata: options?.customMetadata,
    };
  }

  async get(key: string): Promise<R2ObjectBodyLike | null> {
    const entry = this.store.get(key);
    if (!entry) return null;
    const copy = entry.bytes.slice();
    return {
      key,
      size: copy.byteLength,
      etag: entry.etag,
      httpEtag: `"${entry.etag}"`,
      uploaded: entry.uploaded,
      httpMetadata: entry.httpMetadata,
      customMetadata: entry.customMetadata,
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(copy);
          controller.close();
        },
      }),
      async arrayBuffer() {
        return copy.buffer.slice(copy.byteOffset, copy.byteOffset + copy.byteLength);
      },
    };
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
    const matched = Array.from(this.store.entries())
      .filter(([k]) => k.startsWith(prefix))
      .sort(([a], [b]) => a.localeCompare(b));
    const slice = matched.slice(startIdx, startIdx + limit);
    const truncated = startIdx + limit < matched.length;
    return {
      objects: slice.map(([key, entry]) => ({
        key,
        size: entry.bytes.byteLength,
        etag: entry.etag,
        httpEtag: `"${entry.etag}"`,
        uploaded: entry.uploaded,
        httpMetadata: entry.httpMetadata,
        customMetadata: entry.customMetadata,
      })),
      truncated,
      cursor: truncated ? String(startIdx + limit) : undefined,
    };
  }
}

async function callMcp(
  app: ReturnType<typeof createApp>,
  env: Env,
  body: Record<string, unknown>,
  token?: string,
) {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  const req = new Request('https://worker.example.com/mcp', {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
  const res = await app.fetch(req, env);
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

describe('SophNet Vision Image Generation & Cloudflare R2 Storage', () => {
  it('routes models cleanly between async_task, volces_sync, and bailian_sync and verifies magic bytes + full SSRF guards', () => {
    expect(resolveSophNetApiMode('Qwen-Image-Plus')).toBe('async_task');
    expect(resolveSophNetApiMode('Qwen-Image')).toBe('async_task');
    expect(resolveSophNetApiMode('Qwen-Image-Edit-2509')).toBe('async_task');
    expect(resolveSophNetApiMode('Z-Image-Turbo')).toBe('async_task');
    expect(resolveSophNetApiMode('Wan2.6-T2I')).toBe('async_task');
    expect(resolveSophNetApiMode('doubao-seedream-5-0-260128')).toBe('volces_sync');
    expect(resolveSophNetApiMode('doubao-seedream-4-5-251128')).toBe('volces_sync');
    // Exact lowercase Bailian passthrough IDs route to bailian_sync (/image-edit)
    expect(resolveSophNetApiMode('qwen-image-plus')).toBe('bailian_sync');
    expect(resolveSophNetApiMode('qwen-image')).toBe('bailian_sync');
    expect(resolveSophNetApiMode('z-image-turbo')).toBe('bailian_sync');
    expect(resolveSophNetApiMode('qwen-image-2.0-pro')).toBe('bailian_sync');
    expect(resolveSophNetApiMode('wan2.7-image-pro')).toBe('bailian_sync');
    expect(resolveSophNetApiMode('Qwen-Image-Plus', 'bailian_sync')).toBe('bailian_sync');

    expect(detectRasterImageFormat(SAMPLE_PNG_BYTES)).toEqual({ mimeType: 'image/png', ext: 'png' });
    expect(detectRasterImageFormat(SAMPLE_JPEG_BYTES)).toEqual({
      mimeType: 'image/jpeg',
      ext: 'jpg',
    });
    // Must reject SVG / HTML payloads
    expect(detectRasterImageFormat(new TextEncoder().encode('<svg onload=alert(1)></svg>'))).toBeNull();
    expect(detectRasterImageFormat(new TextEncoder().encode('<html><body>xss</body></html>'))).toBeNull();

    // Must block SSRF targets including trailing FQDN dots, RFC 2544, and IPv6 transition/reserved ranges
    expect(() => assertSafeExternalUrl('http://cdn.example.com/a.png')).toThrow(/https/i);
    expect(() => assertSafeExternalUrl('https://127.0.0.1/a.png')).toThrow(/SSRF/i);
    expect(() => assertSafeExternalUrl('https://169.254.169.254/latest/meta-data')).toThrow(/SSRF/i);
    expect(() => assertSafeExternalUrl('https://10.0.0.5/a.png')).toThrow(/SSRF/i);
    expect(() => assertSafeExternalUrl('https://198.18.0.1/a.png')).toThrow(/SSRF/i);
    expect(() => assertSafeExternalUrl('https://localhost/a.png')).toThrow(/SSRF/i);
    expect(() => assertSafeExternalUrl('https://localhost./a.png')).toThrow(/SSRF/i);
    expect(() => assertSafeExternalUrl('https://foo.localhost./a.png')).toThrow(/SSRF/i);
    expect(() => assertSafeExternalUrl('https://metadata.google.internal./computeMetadata/v1/')).toThrow(/SSRF/i);
    expect(() => assertSafeExternalUrl('https://foo.local./a.png')).toThrow(/SSRF/i);
    expect(() => assertSafeExternalUrl('https://[::1]/a.png')).toThrow(/SSRF/i);
    expect(() => assertSafeExternalUrl('https://[::127.0.0.1]/a.png')).toThrow(/SSRF/i);
    expect(() => assertSafeExternalUrl('https://[::ffff:127.0.0.1]/a.png')).toThrow(/SSRF/i);
    expect(() => assertSafeExternalUrl('https://[::ffff:0:127.0.0.1]/a.png')).toThrow(/SSRF/i);
    expect(() => assertSafeExternalUrl('https://[64:ff9b::169.254.169.254]/a.png')).toThrow(/SSRF/i);
    expect(() => assertSafeExternalUrl('https://[2002:7f00:1::]/a.png')).toThrow(/SSRF/i);
    expect(() => assertSafeExternalUrl('https://[ff02::1]/a.png')).toThrow(/SSRF/i);
    expect(() => assertSafeExternalUrl('https://2130706433/a.png')).toThrow(/SSRF/i);
    expect(assertSafeExternalUrl('https://cdn.sophnet.com/output/img.png').hostname).toBe(
      'cdn.sophnet.com',
    );

    // Supports both reverse-timestamp keys and legacy YYYY/MM/DD keys; rejects traversal & SVG
    expect(
      isSafeGeneratedImageKey('generated/main/8203790000000-20261202-550e8400-e29b-41d4-a716-446655440000.png'),
    ).toBe(true);
    expect(isSafeGeneratedImageKey('generated/main/2026/12/02/550e8400-e29b-41d4-a716-446655440000.png')).toBe(true);
    expect(isSafeGeneratedImageKey('generated/../secret.png')).toBe(false);
    expect(isSafeGeneratedImageKey('other/main/2026/12/02/abc12345.png')).toBe(false);
    expect(isSafeGeneratedImageKey('generated/main/2026/12/02/abc12345.svg')).toBe(false);
  });

  it('executes SophNet async_task via MCP generate_image, polls to completion, archives to R2, and serves permanent direct /media/r2/* securely', async () => {
    const driver = new InMemoryMySQL57Driver();
    const bucket = new InMemoryR2Bucket();
    const configStore = new InMemoryRuntimeConfigStore();
    const calls: Array<{ url: string; method: string; body?: unknown; auth?: string | null }> = [];
    let pollCount = 0;

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? 'GET';
      const headers = new Headers(init?.headers);
      const parsedBody =
        typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
      calls.push({ url, method, body: parsedBody, auth: headers.get('authorization') });

      if (url.endsWith('/imagegenerator/task') && method === 'POST') {
        return Response.json({
          output: { taskId: 'img-task-9988', taskStatus: 'PENDING' },
        });
      }
      if (url.endsWith('/imagegenerator/task/img-task-9988') && method === 'GET') {
        pollCount++;
        if (pollCount === 1) {
          return Response.json({
            requestId: 'req-1',
            output: { taskId: 'img-task-9988', taskStatus: 'RUNNING' },
          });
        }
        return Response.json({
          requestId: 'req-2',
          output: {
            taskId: 'img-task-9988',
            taskStatus: 'SUCCEEDED',
            results: [
              {
                orig_prompt: '一幅精致的水墨山水画',
                url: 'https://cdn.sophnet.com/temp/generated-1.png',
              },
            ],
          },
          usage: { imageCount: 1 },
        });
      }
      if (url === 'https://cdn.sophnet.com/temp/generated-1.png') {
        return new Response(SAMPLE_PNG_BYTES, {
          status: 200,
          headers: { 'Content-Type': 'image/png' },
        });
      }
      return new Response('Not Found', { status: 404 });
    };

    const app = createApp({
      driver,
      configStore,
      imageFetch: mockFetch,
      imageSleep: async () => {},
    });
    const env: Env = {
      DEFAULT_GROUP_ID: 'main',
      API_AUTH_TOKEN: 'master-admin-token-xyz',
      IMAGE_API_KEY: 'sophnet-live-secret-9999',
      IMAGE_BUCKET: bucket,
    };

    const res = await callMcp(
      app,
      env,
      {
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: {
          name: 'generate_image',
          arguments: {
            prompt: '一幅美丽的山水画，水墨风格',
            negative_prompt: '模糊，低质量',
            model: 'Qwen-Image-Plus',
            size: '1024*1024',
            watermark: false,
            prompt_extend: true,
            wait: true,
            include_image_content: true,
          },
        },
      },
      'master-admin-token-xyz',
    );

    expect(res.status).toBe(200);
    const resultObj = res.json.result as {
      isError?: boolean;
      content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
    };
    expect(resultObj.isError).toBe(false);
    expect(resultObj.content).toHaveLength(2);
    expect(resultObj.content[1]?.type).toBe('image');
    expect(resultObj.content[1]?.mimeType).toBe('image/png');
    expect(resultObj.content[1]?.data).toBeTruthy();

    const payload = JSON.parse(resultObj.content[0]!.text!) as {
      status: string;
      api_mode: string;
      task_id: string;
      primary_url: string;
      primary_r2_key: string;
      images: Array<{ r2_key: string; url: string; url_mode: string; size_bytes: number; inline_base64?: string }>;
    };
    expect(payload.status).toBe('succeeded');
    expect(payload.api_mode).toBe('async_task');
    expect(payload.task_id).toBe('img-task-9988');
    expect(payload.images).toHaveLength(1);
    expect(payload.images[0]?.url_mode).toBe('worker_direct');
    expect(payload.images[0]?.inline_base64).toBeUndefined();
    expect(payload.primary_r2_key).toMatch(/^generated\/main\/\d{13}-\d{8}-[0-9a-f-]+\.png$/);
    expect(payload.primary_url).toBe(`https://worker.example.com/media/r2/${payload.primary_r2_key}`);
    expect(payload.primary_url).not.toContain('?exp=');
    expect(payload.primary_url).not.toContain('sig=');
    const generatedKeys1 = Array.from(bucket.store.keys()).filter((k) => k.startsWith('generated/'));
    expect(generatedKeys1).toHaveLength(1);
    expect(bucket.store.has('tasks/main/img-task-9988.json')).toBe(true);

    // Verify exact SophNet request payload & auth header
    expect(calls[0]?.url).toBe('https://www.sophnet.com/api/open-apis/projects/easyllms/imagegenerator/task');
    expect(calls[0]?.auth).toBe('Bearer sophnet-live-secret-9999');
    expect(calls[0]?.body).toEqual({
      model: 'Qwen-Image-Plus',
      input: {
        prompt: '一幅美丽的山水画，水墨风格',
        negative_prompt: '模糊，低质量',
      },
      parameters: {
        size: '1024*1024',
        prompt_extend: true,
        watermark: false,
      },
    });

    // Permanent Worker direct URL must be accessible WITHOUT Authorization header & carry strict anti-XSS + immutable cache headers
    const directRes = await app.fetch(new Request(payload.primary_url), env);
    expect(directRes.status).toBe(200);
    expect(directRes.headers.get('content-type')).toBe('image/png');
    expect(directRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(directRes.headers.get('content-security-policy')).toContain('sandbox');
    expect(directRes.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    const etag = directRes.headers.get('etag');
    expect(etag).toBeTruthy();

    // Conditional 304 ETag caching
    const cachedRes = await app.fetch(
      new Request(payload.primary_url, { headers: { 'If-None-Match': etag! } }),
      env,
    );
    expect(cachedRes.status).toBe(304);

    // Legacy URLs carrying query params (`?exp=...&sig=...`) remain backward-compatible and never expire
    const legacyQueryRes = await app.fetch(
      new Request(`${payload.primary_url}?exp=1700000000&sig=${'a'.repeat(64)}`),
      env,
    );
    expect(legacyQueryRes.status).toBe(200);

    // Unknown valid UUID key returns 404; invalid key format returns 400
    const missingRes = await app.fetch(
      new Request(
        'https://worker.example.com/media/r2/generated/main/8203790000001-20261202-00000000-0000-4000-8000-000000000099.png',
      ),
      env,
    );
    expect(missingRes.status).toBe(404);
    const badKeyRes = await app.fetch(
      new Request('https://worker.example.com/media/r2/generated/main/invalid.png'),
      env,
    );
    expect(badKeyRes.status).toBe(400);

    // MCP list_generated_images must find the archived image with size metadata preserved
    const listRes = await callMcp(
      app,
      env,
      {
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: {
          name: 'list_generated_images',
          arguments: { group_id: 'main', limit: 10 },
        },
      },
      'master-admin-token-xyz',
    );
    const listPayload = JSON.parse(
      ((listRes.json.result as { content: Array<{ text: string }> }).content[0]!.text),
    ) as { count: number; images: Array<{ r2_key: string; url: string; model: string; size: string | null }> };
    expect(listPayload.count).toBe(1);
    expect(listPayload.images[0]?.r2_key).toBe(payload.primary_r2_key);
    expect(listPayload.images[0]?.url).toBe(payload.primary_url);
    expect(listPayload.images[0]?.model).toBe('Qwen-Image-Plus');
    expect(listPayload.images[0]?.size).toBe('1024*1024');
  });

  it('supports wait=false + check_image_task handoff, Volces Seedream sync (omitting output_format on 4-5), Bailian sync, and R2 custom public domain', async () => {
    const driver = new InMemoryMySQL57Driver();
    const bucket = new InMemoryR2Bucket();
    const capturedBodies: Record<string, unknown>[] = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (typeof init?.body === 'string') {
        capturedBodies.push(JSON.parse(init.body) as Record<string, unknown>);
      }
      if (url.endsWith('/imagegenerator/task')) {
        return Response.json({ output: { taskId: 'async-defer-1', taskStatus: 'PENDING' } });
      }
      if (url.endsWith('/imagegenerator/task/async-defer-1')) {
        return Response.json({
          output: {
            taskId: 'async-defer-1',
            taskStatus: 'SUCCEEDED',
            results: [{ orig_prompt: 'defer cat', url: 'https://cdn.sophnet.com/cat.jpg' }],
          },
        });
      }
      if (url.endsWith('/imagegenerator')) {
        return Response.json({
          data: [{ url: 'https://cdn.sophnet.com/seedream.png' }],
        });
      }
      if (url.endsWith('/image-edit')) {
        return Response.json({
          output: {
            choices: [
              {
                message: {
                  content: [{ image: 'https://cdn.sophnet.com/bailian.png' }],
                },
              },
            ],
          },
        });
      }
      if (url === 'https://cdn.sophnet.com/cat.jpg') {
        return new Response(SAMPLE_JPEG_BYTES, { status: 200 });
      }
      return new Response(SAMPLE_PNG_BYTES, { status: 200 });
    };

    const app = createApp({ driver, imageFetch: mockFetch, imageSleep: async () => {} });
    const env: Env = {
      DEFAULT_GROUP_ID: 'studio',
      IMAGE_API_KEY: 'soph-key-abc123456',
      IMAGE_R2_PUBLIC_BASE_URL: 'https://img.example.com',
      IMAGE_BUCKET: bucket,
    };

    // 1. wait=false returns pending task_id, then check_image_task archives JPEG into R2 with public domain URL
    const submitRes = await callMcp(app, env, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'generate_image', arguments: { prompt: 'cute cat', wait: false } },
    });
    const submitJson = JSON.parse(
      ((submitRes.json.result as { content: Array<{ text: string }> }).content[0]!.text),
    ) as { status: string; task_id: string };
    expect(submitJson.status).toBe('pending');
    expect(submitJson.task_id).toBe('async-defer-1');

    const checkRes = await callMcp(app, env, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'check_image_task', arguments: { task_id: 'async-defer-1' } },
    });
    const checkJson = JSON.parse(
      ((checkRes.json.result as { content: Array<{ text: string }> }).content[0]!.text),
    ) as { status: string; primary_url: string; images: Array<{ content_type: string; url_mode: string }> };
    expect(checkJson.status).toBe('succeeded');
    expect(checkJson.images[0]?.content_type).toBe('image/jpeg');
    expect(checkJson.images[0]?.url_mode).toBe('r2_public_domain');
    expect(checkJson.primary_url).toMatch(/^https:\/\/img\.example\.com\/generated\/studio\/.*\.jpg$/);

    // Repeating check_image_task on the same task_id must be idempotent (no duplicate R2 objects)
    const repeatCheckRes = await callMcp(app, env, {
      jsonrpc: '2.0',
      id: 20,
      method: 'tools/call',
      params: { name: 'check_image_task', arguments: { task_id: 'async-defer-1' } },
    });
    const repeatJson = JSON.parse(
      ((repeatCheckRes.json.result as { content: Array<{ text: string }> }).content[0]!.text),
    ) as { status: string; primary_url: string };
    expect(repeatJson.status).toBe('succeeded');
    expect(repeatJson.primary_url).toBe(checkJson.primary_url);
    const generatedKeys2 = Array.from(bucket.store.keys()).filter((k) => k.startsWith('generated/'));
    expect(generatedKeys2).toHaveLength(1);
    expect(bucket.store.has('tasks/studio/async-defer-1.json')).toBe(true);

    // 2. Volces Seedream 4.5 must drop output_format per SophNet doc rule
    const volcesRes = await callMcp(app, env, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'generate_image',
        arguments: {
          prompt: 'editorial portrait',
          model: 'doubao-seedream-4-5-251128',
          size: '2K',
          output_format: 'png',
          watermark: false,
        },
      },
    });
    const volcesJson = JSON.parse(
      ((volcesRes.json.result as { content: Array<{ text: string }> }).content[0]!.text),
    ) as { status: string; api_mode: string };
    expect(volcesJson.status).toBe('succeeded');
    expect(volcesJson.api_mode).toBe('volces_sync');
    const volcesBody = capturedBodies.find((b) => b.model === 'doubao-seedream-4-5-251128');
    expect(volcesBody).toBeDefined();
    expect(volcesBody).not.toHaveProperty('output_format');

    // 3. Bailian sync passthrough (`qwen-image-2.0-pro`)
    const bailianRes = await callMcp(app, env, {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'generate_image',
        arguments: {
          prompt: 'flower shop with wooden door',
          model: 'qwen-image-2.0-pro',
          size: '1024*1024',
        },
      },
    });
    const bailianJson = JSON.parse(
      ((bailianRes.json.result as { content: Array<{ text: string }> }).content[0]!.text),
    ) as { status: string; api_mode: string };
    expect(bailianJson.status).toBe('succeeded');
    expect(bailianJson.api_mode).toBe('bailian_sync');
    const bailianBody = capturedBodies.find((b) => b.model === 'qwen-image-2.0-pro');
    expect(bailianBody).toEqual({
      model: 'qwen-image-2.0-pro',
      input: {
        messages: [
          {
            role: 'user',
            content: [{ text: 'flower shop with wooden door' }],
          },
        ],
      },
      parameters: {
        size: '1024*1024',
        watermark: false,
      },
    });
    const allGenKeys = Array.from(bucket.store.keys()).filter((k) => k.startsWith('generated/'));
    expect(allGenKeys).toHaveLength(3);
  });

  it('blocks SVG spoofing, redirect-to-private-IP SSRF, redacts literal SophNet API keys, and enforces scoped token / readonly / destructive boundaries', async () => {
    const driver = new InMemoryMySQL57Driver();
    const bucket = new InMemoryR2Bucket();
    const configStore = new InMemoryRuntimeConfigStore();

    // Seed scoped tokens
    await configStore.save({
      api_auth_token: 'admin-master-token-999',
      add_scoped_token: {
        label: 'readonly-agent',
        role: 'readonly',
        allowed_groups: ['proj-a'],
        token: 'gw_tok_readonlyagenttoken1234567890',
      },
    });
    await configStore.save({
      add_scoped_token: {
        label: 'proj-a-writer',
        role: 'readwrite',
        allowed_groups: ['proj-a'],
        block_destructive: true,
        token: 'gw_tok_projawritertoken123456789012',
      },
    });

    const literalSecretKey = 'soph_custom_opaque_secret_777888';

    // Mock fetch simulating SVG spoofing, redirect SSRF, and secret-leaking upstream error
    let scenario: 'svg' | 'redirect-ssrf' | 'secret-error' | 'ok' = 'svg';
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/imagegenerator')) {
        if (scenario === 'secret-error') {
          return Response.json(
            { code: 'AuthError', message: `Rejected key ${literalSecretKey}` },
            { status: 401 },
          );
        }
        return Response.json({
          data: [
            {
              url:
                scenario === 'redirect-ssrf'
                  ? 'https://cdn.sophnet.com/redirect-hop'
                  : 'https://cdn.sophnet.com/payload.png',
            },
          ],
        });
      }
      if (url === 'https://cdn.sophnet.com/redirect-hop') {
        // Use https://127.0.0.1 so SSRF hostname check (not just http:// protocol check) is exercised
        return new Response(null, {
          status: 302,
          headers: { Location: 'https://127.0.0.1:8443/internal-secret' },
        });
      }
      if (scenario === 'svg') {
        return new Response('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>', {
          status: 200,
          headers: { 'Content-Type': 'image/png' },
        });
      }
      return new Response(SAMPLE_PNG_BYTES, { status: 200, headers: { 'Content-Type': 'image/png' } });
    };

    const app = createApp({ driver, configStore, imageFetch: mockFetch, imageSleep: async () => {} });
    const env: Env = {
      DEFAULT_GROUP_ID: 'main',
      IMAGE_API_KEY: literalSecretKey,
      IMAGE_BUCKET: bucket,
    };

    // 1. SVG spoof rejected before writing to R2
    const svgRes = await callMcp(
      app,
      env,
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'generate_image', arguments: { prompt: 'xss test', model: 'doubao-seedream-5-0-260128' } },
      },
      'admin-master-token-999',
    );
    const svgResult = svgRes.json.result as { isError?: boolean; content: Array<{ text: string }> };
    expect(svgResult.isError).toBe(true);
    expect(svgResult.content[0]?.text).toContain('magic-byte');
    expect(bucket.store.size).toBe(0);

    // 2. 302 redirect to https://127.0.0.1 blocked specifically by SSRF policy
    scenario = 'redirect-ssrf';
    const ssrfRes = await callMcp(
      app,
      env,
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'generate_image', arguments: { prompt: 'ssrf test', model: 'doubao-seedream-5-0-260128' } },
      },
      'admin-master-token-999',
    );
    const ssrfResult = ssrfRes.json.result as { isError?: boolean; content: Array<{ text: string }> };
    expect(ssrfResult.isError).toBe(true);
    expect(ssrfResult.content[0]?.text).toMatch(/SSRF/i);
    expect(bucket.store.size).toBe(0);

    // 3. Literal SophNet API key is redacted from error text
    scenario = 'secret-error';
    const errRes = await callMcp(
      app,
      env,
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'generate_image', arguments: { prompt: 'err test', model: 'doubao-seedream-5-0-260128' } },
      },
      'admin-master-token-999',
    );
    const errResult = errRes.json.result as { isError?: boolean; content: Array<{ text: string }> };
    expect(errResult.isError).toBe(true);
    expect(errResult.content[0]?.text).not.toContain(literalSecretKey);
    expect(errResult.content[0]?.text).toContain('****');

    // 4. Scoped & readonly permissions
    scenario = 'ok';
    const readonlyGen = await callMcp(
      app,
      env,
      {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'generate_image', arguments: { prompt: 'blocked', group_id: 'proj-a' } },
      },
      'gw_tok_readonlyagenttoken1234567890',
    );
    const readonlyResult = readonlyGen.json.result as { isError?: boolean; content: Array<{ text: string }> };
    expect(readonlyResult.isError).toBe(true);
    expect(readonlyResult.content[0]?.text).toContain('Permission denied');

    // proj-a writer cannot write to proj-b
    const wrongGroupGen = await callMcp(
      app,
      env,
      {
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: {
          name: 'generate_image',
          arguments: { prompt: 'cross group', model: 'doubao-seedream-5-0-260128', group_id: 'proj-b' },
        },
      },
      'gw_tok_projawritertoken123456789012',
    );
    const wrongGroupResult = wrongGroupGen.json.result as { isError?: boolean; content: Array<{ text: string }> };
    expect(wrongGroupResult.isError).toBe(true);
    expect(wrongGroupResult.content[0]?.text).toContain('Permission denied');

    // proj-a writer CAN generate into proj-a
    const okGroupGen = await callMcp(
      app,
      env,
      {
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: {
          name: 'generate_image',
          arguments: { prompt: 'proj-a banner', model: 'doubao-seedream-5-0-260128', group_id: 'proj-a' },
        },
      },
      'gw_tok_projawritertoken123456789012',
    );
    const okGroupPayload = JSON.parse(
      ((okGroupGen.json.result as { content: Array<{ text: string }> }).content[0]!.text),
    ) as { primary_r2_key: string };
    expect(okGroupPayload.primary_r2_key).toContain('generated/proj-a/');

    // block_destructive token CANNOT delete image via REST DELETE /api/images
    const delDenied = await app.fetch(
      new Request(
        `https://worker.example.com/api/images?key=${encodeURIComponent(okGroupPayload.primary_r2_key)}`,
        {
          method: 'DELETE',
          headers: { Authorization: 'Bearer gw_tok_projawritertoken123456789012' },
        },
      ),
      env,
    );
    expect(delDenied.status).toBe(403);

    // Admin CAN delete image via REST DELETE /api/images
    const delOk = await app.fetch(
      new Request(
        `https://worker.example.com/api/images?key=${encodeURIComponent(okGroupPayload.primary_r2_key)}`,
        {
          method: 'DELETE',
          headers: { Authorization: 'Bearer admin-master-token-999' },
        },
      ),
      env,
    );
    expect(delOk.status).toBe(200);
    expect(bucket.store.size).toBe(0);
  });

  it('persists image settings in D1/runtime config without echoing plaintext keys and probes R2 via POST /api/config/test-image', async () => {
    const configStore = new InMemoryRuntimeConfigStore();
    const bucket = new InMemoryR2Bucket();
    const app = createApp({ configStore });
    const env: Env = {
      DEFAULT_GROUP_ID: 'main',
      IMAGE_BUCKET: bucket,
    };

    // Reject javascript: public URL with 400 Bad Request
    const badUrlRes = await app.fetch(
      new Request('https://worker.example.com/api/config', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ image_r2_public_base_url: 'javascript:alert(1)' }),
      }),
      env,
    );
    expect(badUrlRes.status).toBe(400);

    // Save SophNet config
    const saveRes = await app.fetch(
      new Request('https://worker.example.com/api/config', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          image_api_base_url: 'https://www.sophnet.com/api/open-apis/projects/easyllms/',
          image_api_key: 'sophnet-console-key-1234',
          image_model: 'Z-Image-Turbo',
          image_r2_public_base_url: 'https://img.example.com/',
        }),
      }),
      env,
    );
    expect(saveRes.status).toBe(200);
    const saveText = await saveRes.text();
    expect(saveText).not.toContain('sophnet-console-key-1234');
    const saveJson = JSON.parse(saveText) as {
      config: {
        image_api_base_url: string;
        has_image_api_key: boolean;
        image_api_key_source: string;
        image_api_key_hint: string;
        image_model: string;
        image_r2_public_base_url: string;
        r2_bucket_bound: boolean;
      };
    };
    expect(saveJson.config.image_api_base_url).toBe(
      'https://www.sophnet.com/api/open-apis/projects/easyllms',
    );
    expect(saveJson.config.has_image_api_key).toBe(true);
    expect(saveJson.config.image_api_key_source).toBe('console');
    expect(saveJson.config.image_api_key_hint).toBe('••••1234');
    expect(saveJson.config.image_model).toBe('Z-Image-Turbo');
    expect(saveJson.config.image_r2_public_base_url).toBe('https://img.example.com');
    expect(saveJson.config.r2_bucket_bound).toBe(true);

    // Zero-cost probe succeeds
    const probeRes = await app.fetch(
      new Request('https://worker.example.com/api/config/test-image', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      }),
      env,
    );
    expect(probeRes.status).toBe(200);
    const probeJson = (await probeRes.json()) as {
      ok: boolean;
      r2: { bound: boolean; ok: boolean };
      sophnet: { ok: boolean; model: string };
      public_url_mode: string;
    };
    expect(probeJson.ok).toBe(true);
    expect(probeJson.r2.bound).toBe(true);
    expect(probeJson.r2.ok).toBe(true);
    expect(probeJson.sophnet.ok).toBe(true);
    expect(probeJson.sophnet.model).toBe('Z-Image-Turbo');
    expect(probeJson.public_url_mode).toBe('r2_public_domain');

    // Clear key works cleanly
    const clearRes = await app.fetch(
      new Request('https://worker.example.com/api/config', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ clear_image_api_key: true }),
      }),
      env,
    );
    expect(clearRes.status).toBe(200);
    const clearJson = (await clearRes.json()) as {
      config: { has_image_api_key: boolean; image_api_key_source: string };
    };
    expect(clearJson.config.has_image_api_key).toBe(false);
    expect(clearJson.config.image_api_key_source).toBe('none');
  });

  it('validates Qwen-Image-Edit-2509 reference_images, enforces 20 MiB download cap, rejects non-raster R2 MIME (415), and serves permanent Worker direct URLs under console passcode gate', async () => {
    const bucket = new InMemoryR2Bucket();
    const configStore = new InMemoryRuntimeConfigStore();
    let capturedEditBody: Record<string, unknown> | null = null;
    let oversizedMode = false;

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/imagegenerator/task') && init?.method === 'POST') {
        capturedEditBody = JSON.parse(String(init.body)) as Record<string, unknown>;
        return Response.json({
          output: {
            taskId: 'edit-task-1',
            taskStatus: 'SUCCEEDED',
            results: [
              {
                orig_prompt: 'oil painting style',
                url: oversizedMode
                  ? 'https://cdn.sophnet.com/too-big.png'
                  : 'https://cdn.sophnet.com/edited.png',
              },
            ],
          },
        });
      }
      if (url === 'https://cdn.sophnet.com/too-big.png') {
        return new Response(SAMPLE_PNG_BYTES, {
          status: 200,
          headers: {
            'Content-Type': 'image/png',
            'Content-Length': String(25 * 1024 * 1024),
          },
        });
      }
      return new Response(SAMPLE_PNG_BYTES, {
        status: 200,
        headers: { 'Content-Type': 'image/png' },
      });
    };

    // Note: no MySQL driver injected — REST /api/images/* must work independently of MySQL DB setup
    const app = createApp({ configStore, imageFetch: mockFetch, imageSleep: async () => {} });
    const env: Env = {
      DEFAULT_GROUP_ID: 'art',
      IMAGE_API_KEY: 'sophnet-edit-key-4242',
      IMAGE_BUCKET: bucket,
    };

    // Enable console access passcode
    const passRes = await app.fetch(
      new Request('https://worker.example.com/api/passcode', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ passcode: 'secret-passcode-99', remember_days: 7 }),
      }),
      env,
    );
    expect(passRes.status).toBe(200);
    const passJson = (await passRes.json()) as { session_token: string };
    const sessionHeader = { 'X-Console-Passcode-Session': passJson.session_token };

    // 1. Qwen-Image-Edit-2509 without reference_images must fail fast (400)
    const missingRefRes = await app.fetch(
      new Request('https://worker.example.com/api/images/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...sessionHeader },
        body: JSON.stringify({
          prompt: '油画风格',
          model: 'Qwen-Image-Edit-2509',
        }),
      }),
      env,
    );
    expect(missingRefRes.status).toBe(400);

    // 2. Oversized Content-Length (> 20 MiB) rejected without storing in R2
    oversizedMode = true;
    const bigRes = await app.fetch(
      new Request('https://worker.example.com/api/images/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...sessionHeader },
        body: JSON.stringify({
          prompt: '油画风格',
          model: 'Qwen-Image-Edit-2509',
          reference_images: ['https://cdn.example.com/source.jpg'],
          wait: true,
        }),
      }),
      env,
    );
    expect(bigRes.status).toBe(400);
    expect(bucket.store.size).toBe(0);

    // 3. Valid I2I request stores image in R2 and returns permanent Worker direct URL accessible without passcode cookie
    oversizedMode = false;
    const okEditRes = await app.fetch(
      new Request('https://worker.example.com/api/images/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...sessionHeader },
        body: JSON.stringify({
          prompt: '将图片风格改为油画风格',
          model: 'Qwen-Image-Edit-2509',
          reference_images: ['https://cdn.example.com/source.jpg'],
          size: '1280*1280',
          wait: true,
        }),
      }),
      env,
    );
    expect(okEditRes.status).toBe(200);
    expect(capturedEditBody).toMatchObject({
      model: 'Qwen-Image-Edit-2509',
      input: {
        prompt: '将图片风格改为油画风格',
        images: ['https://cdn.example.com/source.jpg'],
      },
    });
    const okEditJson = (await okEditRes.json()) as {
      generation_mode: string;
      primary_url: string;
      primary_r2_key: string;
      images: Array<{ url_mode: string }>;
    };
    expect(okEditJson.generation_mode).toBe('image_to_image');
    expect(okEditJson.primary_url).toBe(`https://worker.example.com/media/r2/${okEditJson.primary_r2_key}`);
    expect(okEditJson.primary_url).not.toContain('?exp=');
    expect(okEditJson.primary_url).not.toContain('sig=');
    expect(okEditJson.images[0]?.url_mode).toBe('worker_direct');

    // Permanent Worker direct URL loads directly without passcode cookie, while management endpoints stay passcode-protected
    const directLoad = await app.fetch(new Request(okEditJson.primary_url), env);
    expect(directLoad.status).toBe(200);
    expect(directLoad.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    const unauthGallery = await app.fetch(new Request('https://worker.example.com/api/images'), env);
    expect(unauthGallery.status).toBe(401);
    const unauthDel = await app.fetch(
      new Request(`https://worker.example.com/api/images?key=${encodeURIComponent(okEditJson.primary_r2_key)}`, {
        method: 'DELETE',
      }),
      env,
    );
    expect(unauthDel.status).toBe(401);

    // 4. Directly planted non-raster object in R2 must be rejected with 415 Unsupported Media Type (even anonymously)
    const badKey = 'generated/art/2026/12/02/550e8400-e29b-41d4-a716-446655440099.png';
    await bucket.put(badKey, '<svg onload=alert(1)/>', {
      httpMetadata: { contentType: 'image/svg+xml' },
    });
    const badMimeRes = await app.fetch(new Request(`https://worker.example.com/media/r2/${badKey}`), env);
    expect(badMimeRes.status).toBe(415);

    // 5. Path traversal attempt on /media/r2/* rejected with 400
    const travRes = await app.fetch(new Request('https://worker.example.com/media/r2/generated/..%2Fsecret.png'), env);
    expect(travRes.status).toBe(400);

    // 6. R2 object missing httpMetadata.contentType must fail-closed with 415
    const missingMimeKey = 'generated/art/8203790000001-20261202-550e8400-e29b-41d4-a716-446655440098.png';
    await bucket.put(missingMimeKey, '<svg onload=alert(1)/>');
    const missingMimeRes = await app.fetch(
      new Request(`https://worker.example.com/media/r2/${missingMimeKey}`),
      env,
    );
    expect(missingMimeRes.status).toBe(415);

    // 7. POST /api/config/test-image rejects embedded credentials in image_r2_public_base_url
    const credProbeRes = await app.fetch(
      new Request('https://worker.example.com/api/config/test-image', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...sessionHeader },
        body: JSON.stringify({
          image_r2_public_base_url: 'https://admin:supersecret@img.example.com',
        }),
      }),
      env,
    );
    expect(credProbeRes.status).toBe(200);
    const credProbeText = await credProbeRes.text();
    expect(credProbeText).not.toContain('supersecret');
    const credProbeJson = JSON.parse(credProbeText) as { ok: boolean; sophnet: { ok: boolean } };
    expect(credProbeJson.ok).toBe(false);
    expect(credProbeJson.sophnet.ok).toBe(false);
  });

  it('prevents non-ASCII/case-folded group privilege escalation across /api/images and MCP tools', async () => {
    const driver = new InMemoryMySQL57Driver();
    const bucket = new InMemoryR2Bucket();
    const configStore = new InMemoryRuntimeConfigStore();

    await configStore.save({
      api_auth_token: 'master-token-9999',
      add_scoped_token: {
        label: 'cjk-daily-token',
        role: 'readwrite',
        allowed_groups: ['日常'],
        block_destructive: false,
        token: 'gw_tok_cjkdailytoken1234567890123456',
      },
    });
    await configStore.save({
      add_scoped_token: {
        label: 'uppercase-proja-token',
        role: 'readwrite',
        allowed_groups: ['ProjA'],
        block_destructive: false,
        token: 'gw_tok_upperproja1234567890123456789',
      },
    });

    const mainKey = 'generated/main/8203790000010-20261202-550e8400-e29b-41d4-a716-446655440001.png';
    const projaKey = 'generated/proja/8203790000011-20261202-550e8400-e29b-41d4-a716-446655440002.png';
    await bucket.put(mainKey, SAMPLE_PNG_BYTES, {
      httpMetadata: { contentType: 'image/png' },
      customMetadata: { group_id: 'main', prompt: 'private main' },
    });
    await bucket.put(projaKey, SAMPLE_PNG_BYTES, {
      httpMetadata: { contentType: 'image/png' },
      customMetadata: { group_id: 'proja', prompt: 'private proja' },
    });

    const app = createApp({ driver, configStore });
    const env: Env = { DEFAULT_GROUP_ID: 'main', IMAGE_BUCKET: bucket };

    // Non-ASCII scoped token (`["日常"]`) MUST NOT list or delete `main` images
    const cjkList = await app.fetch(
      new Request('https://worker.example.com/api/images', {
        headers: { Authorization: 'Bearer gw_tok_cjkdailytoken1234567890123456' },
      }),
      env,
    );
    expect(cjkList.status).toBe(200);
    expect(((await cjkList.json()) as { images: unknown[] }).images).toHaveLength(0);

    const cjkDel = await app.fetch(
      new Request(`https://worker.example.com/api/images?key=${encodeURIComponent(mainKey)}`, {
        method: 'DELETE',
        headers: { Authorization: 'Bearer gw_tok_cjkdailytoken1234567890123456' },
      }),
      env,
    );
    expect(cjkDel.status).toBe(403);
    expect(bucket.store.has(mainKey)).toBe(true);

    // Uppercase scoped token (`["ProjA"]`) MUST NOT list or delete lowercase `proja` images
    const upperList = await app.fetch(
      new Request('https://worker.example.com/api/images', {
        headers: { Authorization: 'Bearer gw_tok_upperproja1234567890123456789' },
      }),
      env,
    );
    expect(upperList.status).toBe(200);
    expect(((await upperList.json()) as { images: unknown[] }).images).toHaveLength(0);

    const upperDel = await app.fetch(
      new Request(`https://worker.example.com/api/images?key=${encodeURIComponent(projaKey)}`, {
        method: 'DELETE',
        headers: { Authorization: 'Bearer gw_tok_upperproja1234567890123456789' },
      }),
      env,
    );
    expect(upperDel.status).toBe(403);
    expect(bucket.store.has(projaKey)).toBe(true);

    // Also verify MCP list_generated_images isolates both non-ASCII and uppercase scoped tokens
    const cjkMcpList = await callMcp(
      app,
      env,
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_generated_images', arguments: {} } },
      'gw_tok_cjkdailytoken1234567890123456',
    );
    const cjkMcpPayload = JSON.parse(
      ((cjkMcpList.json.result as { content: Array<{ text: string }> }).content[0]!.text),
    ) as { count: number };
    expect(cjkMcpPayload.count).toBe(0);

    const upperMcpList = await callMcp(
      app,
      env,
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_generated_images', arguments: {} } },
      'gw_tok_upperproja1234567890123456789',
    );
    const upperMcpPayload = JSON.parse(
      ((upperMcpList.json.result as { content: Array<{ text: string }> }).content[0]!.text),
    ) as { count: number };
    expect(upperMcpPayload.count).toBe(0);
  });

  it('orders newest R2 images first without dropping paginated items, rejects UNKNOWN/HTTP-200 business errors, upstream 302s, and chunked >20 MiB streams', async () => {
    const driver = new InMemoryMySQL57Driver();
    const bucket = new InMemoryR2Bucket();

    // Seed 5 objects across two groups with strictly ascending reverse-timestamp keys (newest smallest revTs)
    const keys = [
      'generated/alpha/8203790000001-20261202-00000000-0000-4000-8000-000000000005.png', // newest alpha
      'generated/alpha/8203790000002-20261202-00000000-0000-4000-8000-000000000004.png',
      'generated/alpha/8203790000003-20261202-00000000-0000-4000-8000-000000000003.png',
      'generated/beta/8203790000004-20261202-00000000-0000-4000-8000-000000000002.png',
      'generated/alpha/8203790000005-20261202-00000000-0000-4000-8000-000000000001.png', // oldest alpha
    ];
    for (let i = 0; i < keys.length; i++) {
      const grp = keys[i]!.includes('/beta/') ? 'beta' : 'alpha';
      await bucket.put(keys[i]!, SAMPLE_PNG_BYTES, {
        httpMetadata: { contentType: 'image/png' },
        customMetadata: {
          group_id: grp,
          prompt: `img-${5 - i}`,
          created_at: `2026-12-02T10:00:0${5 - i}.000Z`,
        },
      });
    }

    let mode: 'unknown' | 'biz-error' | 'upstream-302' | 'stream-oom' = 'unknown';
    let pollCalls = 0;
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (mode === 'upstream-302') {
        return new Response(null, { status: 302, headers: { Location: 'https://evil.example.com/steal' } });
      }
      if (url.endsWith('/imagegenerator/task')) {
        return Response.json({ output: { taskId: 'task-edge-1', taskStatus: 'PENDING' } });
      }
      if (url.endsWith('/imagegenerator/task/task-edge-1')) {
        pollCalls++;
        if (mode === 'unknown') {
          return Response.json({ output: { taskId: 'task-edge-1', taskStatus: 'UNKNOWN' } });
        }
        return Response.json({
          code: 'InvalidTask',
          message: 'Upstream business error inside HTTP 200',
        });
      }
      if (url.endsWith('/imagegenerator')) {
        if (mode === 'biz-error') {
          return Response.json({ code: 'QuotaExceeded', message: 'Insufficient balance' });
        }
        return Response.json({ data: [{ url: 'https://cdn.sophnet.com/chunked-huge.png' }] });
      }
      if (url === 'https://cdn.sophnet.com/chunked-huge.png') {
        // Stream > 20 MiB valid-PNG-header payload WITHOUT Content-Length header to exercise streaming byte-limit abort
        const firstChunk = new Uint8Array(1024 * 1024); // 1 MiB with valid PNG magic header
        firstChunk.set(SAMPLE_PNG_BYTES, 0);
        const zeroChunk = new Uint8Array(1024 * 1024); // 1 MiB
        let sent = 0;
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (sent >= 22) {
              controller.close();
              return;
            }
            controller.enqueue(sent === 0 ? firstChunk : zeroChunk);
            sent++;
          },
        });
        return new Response(stream, { status: 200, headers: { 'Content-Type': 'image/png' } });
      }
      return new Response('Not Found', { status: 404 });
    };

    const app = createApp({ driver, imageFetch: mockFetch, imageSleep: async () => {} });
    const env: Env = {
      DEFAULT_GROUP_ID: 'alpha',
      IMAGE_API_KEY: 'sophnet-edge-key-8888',
      IMAGE_BUCKET: bucket,
    };

    // 1. Paginate alpha with limit=2 across 2 pages — newest first, zero dropped items
    const page1Res = await app.fetch(
      new Request('https://worker.example.com/api/images?group_id=alpha&limit=2'),
      env,
    );
    const page1 = (await page1Res.json()) as {
      images: Array<{ r2_key: string; prompt: string }>;
      truncated: boolean;
      cursor: string | null;
    };
    expect(page1.images.map((i) => i.prompt)).toEqual(['img-5', 'img-4']);
    expect(page1.truncated).toBe(true);
    expect(page1.cursor).toBeTruthy();

    const page2Res = await app.fetch(
      new Request(
        `https://worker.example.com/api/images?group_id=alpha&limit=2&cursor=${encodeURIComponent(page1.cursor!)}`,
      ),
      env,
    );
    const page2 = (await page2Res.json()) as {
      images: Array<{ r2_key: string; prompt: string }>;
      truncated: boolean;
    };
    expect(page2.images.map((i) => i.prompt)).toEqual(['img-3', 'img-1']);
    expect(page2.truncated).toBe(false);

    // 2. UNKNOWN status fails fast on 1st poll and surfaces task_id
    mode = 'unknown';
    pollCalls = 0;
    const unknownRes = await callMcp(app, env, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'generate_image', arguments: { prompt: 'test unknown', wait: true } },
    });
    const unknownOut = unknownRes.json.result as { isError?: boolean; content: Array<{ text: string }> };
    expect(unknownOut.isError).toBe(true);
    expect(pollCalls).toBe(1);
    expect(unknownOut.content[0]?.text).toContain('UNKNOWN');
    expect(unknownOut.content[0]?.text).toContain('task-edge-1');

    // 3. HTTP 200 business error on sync Volces endpoint fails cleanly with upstream error code
    mode = 'biz-error';
    const bizErrRes = await callMcp(app, env, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'generate_image',
        arguments: { prompt: 'biz err', model: 'doubao-seedream-5-0-260128' },
      },
    });
    const bizOut = bizErrRes.json.result as { isError?: boolean; content: Array<{ text: string }> };
    expect(bizOut.isError).toBe(true);
    expect(bizOut.content[0]?.text).toContain('QuotaExceeded');

    // 4. Upstream API 302 redirect is refused by SSRF policy
    mode = 'upstream-302';
    const redirRes = await callMcp(app, env, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'generate_image',
        arguments: { prompt: 'redir', model: 'doubao-seedream-5-0-260128' },
      },
    });
    const redirOut = redirRes.json.result as { isError?: boolean; content: Array<{ text: string }> };
    expect(redirOut.isError).toBe(true);
    expect(redirOut.content[0]?.text).toMatch(/redirect/i);

    // 5. Missing Content-Length streaming > 20 MiB aborts safely
    mode = 'stream-oom';
    const streamRes = await callMcp(app, env, {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'generate_image',
        arguments: { prompt: 'huge stream', model: 'doubao-seedream-5-0-260128' },
      },
    });
    const streamOut = streamRes.json.result as { isError?: boolean; content: Array<{ text: string }> };
    expect(streamOut.isError).toBe(true);
    expect(streamOut.content[0]?.text).toMatch(/safety limit/i);
  });

  it('keeps /mcp GET/DELETE 405 and DB-independent image MCP tools operational even before MySQL 5.7 is configured', async () => {
    const bucket = new InMemoryR2Bucket();
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/image-edit')) {
        return Response.json({
          output: { choices: [{ message: { content: [{ image: 'https://cdn.sophnet.com/nodb.png' }] } }] },
        });
      }
      return new Response(SAMPLE_PNG_BYTES, { status: 200, headers: { 'Content-Type': 'image/png' } });
    };

    // Intentionally omit MySQL driver and MYSQL_URI
    const app = createApp({ imageFetch: mockFetch, imageSleep: async () => {} });
    const env: Env = {
      DEFAULT_GROUP_ID: 'main',
      IMAGE_API_KEY: 'sophnet-nodb-key-5555',
      IMAGE_BUCKET: bucket,
    };

    // 1. GET & DELETE /mcp MUST return 405 Allow: POST even without MySQL
    const getMcp = await app.fetch(new Request('https://worker.example.com/mcp', { method: 'GET' }), env);
    expect(getMcp.status).toBe(405);
    expect(getMcp.headers.get('Allow')).toBe('POST');

    const delMcp = await app.fetch(new Request('https://worker.example.com/mcp', { method: 'DELETE' }), env);
    expect(delMcp.status).toBe(405);

    // 2. POST /mcp generate_image with lowercase `qwen-image-plus` routes to bailian_sync and persists to R2
    const genRes = await callMcp(app, env, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'generate_image', arguments: { prompt: 'no db test', model: 'qwen-image-plus' } },
    });
    expect(genRes.status).toBe(200);
    const genPayload = JSON.parse(
      ((genRes.json.result as { content: Array<{ text: string }> }).content[0]!.text),
    ) as { status: string; api_mode: string; primary_r2_key: string };
    expect(genPayload.status).toBe('succeeded');
    expect(genPayload.api_mode).toBe('bailian_sync');
    expect(bucket.store.size).toBe(1);

    // 3. DB-backed tools (including those probing svc.engine.embedder) gracefully report MySQL not configured
    const dbBackedCalls: Array<{ id: number; name: string; arguments: Record<string, unknown> }> = [
      { id: 2, name: 'search_nodes', arguments: { query: 'test' } },
      { id: 3, name: 'recall_guardrails', arguments: { task: 'verify db-less embedder guard' } },
      { id: 4, name: 'search_skills', arguments: { query: 'verify db-less skill search' } },
      {
        id: 5,
        name: 'record_pitfall',
        arguments: {
          slug: 'db-less-check',
          title: 'DB-less check',
          symptom: 's',
          root_cause: 'r',
          anti_pattern: 'a',
          correct_pattern: 'c',
        },
      },
    ];
    for (const tc of dbBackedCalls) {
      const res = await callMcp(app, env, {
        jsonrpc: '2.0',
        id: tc.id,
        method: 'tools/call',
        params: { name: tc.name, arguments: tc.arguments },
      });
      const out = res.json.result as { isError?: boolean; content: Array<{ text: string }> };
      expect(out.isError).toBe(true);
      const errText = out.content[0]?.text ?? '';
      expect(errText).toContain('MySQL 5.7 database is not configured');
      expect(errText).not.toMatch(/TypeError|is not a function/i);
    }

    // 4. GET /api/status reports image_gen_configured & r2_bound accurately
    const statusRes = await app.fetch(new Request('https://worker.example.com/api/status'), env);
    expect(statusRes.status).toBe(200);
    const statusJson = (await statusRes.json()) as {
      image_gen_configured: boolean;
      r2_bound: boolean;
      image_model: string;
    };
    expect(statusJson.image_gen_configured).toBe(true);
    expect(statusJson.r2_bound).toBe(true);
    expect(statusJson.image_model).toBe('Qwen-Image-Plus');
  });

  it('covers multi-group lossless pagination, numeric error codes, check_image_task size persistence, >512 KiB inline omission, and UTF-8 emoji metadata truncation', async () => {
    const driver = new InMemoryMySQL57Driver();
    const bucket = new InMemoryR2Bucket();

    // Seed mixed objects across alpha, beta (disallowed), and gamma to test multi-group cursor pagination
    const seedEntries: Array<{ key: string; group: string; prompt: string }> = [
      { key: 'generated/alpha/8999999999991-20261202-aaaa0001.png', group: 'alpha', prompt: 'alpha-1' },
      { key: 'generated/alpha/8999999999992-20261202-aaaa0002.png', group: 'alpha', prompt: 'alpha-2' },
      { key: 'generated/alpha/8999999999993-20261202-aaaa0003.png', group: 'alpha', prompt: 'alpha-3' },
      { key: 'generated/beta/8999999999990-20261202-bbbb0001.png', group: 'beta', prompt: 'beta-secret-1' },
      { key: 'generated/beta/8999999999991-20261202-bbbb0002.png', group: 'beta', prompt: 'beta-secret-2' },
      { key: 'generated/gamma/8999999999991-20261202-cccc0001.png', group: 'gamma', prompt: 'gamma-1' },
      { key: 'generated/gamma/8999999999992-20261202-cccc0002.png', group: 'gamma', prompt: 'gamma-2' },
    ];
    for (const s of seedEntries) {
      await bucket.put(s.key, SAMPLE_PNG_BYTES, {
        httpMetadata: { contentType: 'image/png' },
        customMetadata: {
          group_id: s.group,
          model: 'Qwen-Image-Plus',
          prompt: s.prompt,
          created_at: '2026-12-02T10:00:00.000Z',
        },
      });
    }

    const env: Env = {
      DEFAULT_GROUP_ID: 'alpha',
      IMAGE_API_KEY: 'sophnet-reg-key-7777',
      IMAGE_BUCKET: bucket,
    };

    // 1. Multi-group allowedGroups=['alpha','gamma'] lossless cursor pagination skips 'beta' and drops zero items
    const collected: string[] = [];
    let cursor: string | undefined = undefined;
    let pages = 0;
    do {
      const page = await listGeneratedImagesInR2({
        options: { env },
        allowedGroups: ['alpha', 'gamma'],
        limit: 2,
        cursor,
      });
      collected.push(...page.images.map((i) => i.prompt ?? ''));
      cursor = page.cursor ?? undefined;
      pages += 1;
    } while (cursor && pages < 10);

    expect(collected).toEqual(['alpha-1', 'alpha-2', 'alpha-3', 'gamma-1', 'gamma-2']);
    expect(collected.some((p) => p.includes('beta'))).toBe(false);

    // 2. Build a 600 KiB valid PNG payload (> 512 KiB inline cap, < 2 MiB) for inline omission check
    const oversizedPng = new Uint8Array(600 * 1024);
    oversizedPng.set(SAMPLE_PNG_BYTES, 0);

    let scenario: 'numeric-err' | 'task-size' | 'large-inline' = 'numeric-err';
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (scenario === 'numeric-err' && url.endsWith('/imagegenerator')) {
        return Response.json({ code: 40001, message: 'Rate limit exceeded' });
      }
      if (scenario === 'task-size' && url.includes('/imagegenerator/task/task-size-99')) {
        return Response.json({
          output: {
            taskId: 'task-size-99',
            taskStatus: 'SUCCEEDED',
            results: [{ url: 'https://cdn.sophnet.com/sized.png' }],
          },
        });
      }
      if (scenario === 'large-inline' && url.endsWith('/imagegenerator')) {
        return Response.json({
          data: [{ url: 'https://cdn.sophnet.com/big-2mb.png' }],
        });
      }
      if (url === 'https://cdn.sophnet.com/big-2mb.png') {
        return new Response(oversizedPng, { status: 200, headers: { 'Content-Type': 'image/png' } });
      }
      return new Response(SAMPLE_PNG_BYTES, { status: 200, headers: { 'Content-Type': 'image/png' } });
    };

    const app = createApp({ driver, imageFetch: mockFetch, imageSleep: async () => {} });

    // 3. Non-zero numeric business error code triggers clean failure
    scenario = 'numeric-err';
    const numErrRes = await callMcp(app, env, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'generate_image',
        arguments: { prompt: 'num code', model: 'doubao-seedream-5-0-260128' },
      },
    });
    const numErrOut = numErrRes.json.result as { isError?: boolean; content: Array<{ text: string }> };
    expect(numErrOut.isError).toBe(true);
    expect(numErrOut.content[0]?.text).toContain('40001');
    expect(numErrOut.content[0]?.text).toContain('Rate limit exceeded');

    // 4. check_image_task persists explicit `size` into R2 customMetadata and surfaces it via list_generated_images
    scenario = 'task-size';
    const sizeRes = await callMcp(app, env, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'check_image_task',
        arguments: {
          task_id: 'task-size-99',
          group_id: 'sized-group',
          model: 'Qwen-Image-Plus',
          prompt: 'size check',
          size: '1328*1328',
        },
      },
    });
    const sizePayload = JSON.parse(
      ((sizeRes.json.result as { content: Array<{ text: string }> }).content[0]!.text),
    ) as { primary_r2_key: string; images: Array<{ size: string | null }> };
    expect(sizePayload.images[0]?.size).toBe('1328*1328');
    expect(bucket.store.get(sizePayload.primary_r2_key)?.customMetadata?.size).toBe('1328*1328');

    const listedSized = await listGeneratedImagesInR2({ options: { env }, groupId: 'sized-group', limit: 5 });
    expect(listedSized.images[0]?.size).toBe('1328*1328');

    // 5. > 512 KiB image with include_image_content=true archives to R2, omits inline image block, and preserves valid UTF-8 Emoji truncation
    scenario = 'large-inline';
    const longEmojiPrompt = '🌸🎨霓虹夜色少女✨'.repeat(40);
    const largeRes = await callMcp(app, env, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'generate_image',
        arguments: {
          prompt: longEmojiPrompt,
          model: 'doubao-seedream-5-0-260128',
          group_id: 'emoji-group',
          include_image_content: true,
        },
      },
    });
    const largeContent = (largeRes.json.result as { content: Array<{ type: string; text?: string }> }).content;
    expect(largeContent.some((c) => c.type === 'image')).toBe(false);
    const largePayload = JSON.parse(largeContent[0]!.text!) as {
      primary_r2_key: string;
      images: Array<{ size_bytes: number; inline_image_omitted_reason?: string }>;
    };
    expect(largePayload.images[0]?.size_bytes).toBeGreaterThan(512 * 1024);
    expect(largePayload.images[0]?.inline_image_omitted_reason).toContain('512 KiB');

    const storedPrompt = bucket.store.get(largePayload.primary_r2_key)?.customMetadata?.prompt ?? '';
    expect(new TextEncoder().encode(storedPrompt).byteLength).toBeLessThanOrEqual(300);
    expect(storedPrompt.endsWith('…')).toBe(true);
    // Verify zero lone UTF-16 surrogates (every high surrogate is paired with a low surrogate)
    for (let i = 0; i < storedPrompt.length; i += 1) {
      const code = storedPrompt.charCodeAt(i);
      if (code >= 0xd800 && code <= 0xdbff) {
        const next = storedPrompt.charCodeAt(i + 1);
        expect(next >= 0xdc00 && next <= 0xdfff).toBe(true);
        i += 1;
      } else {
        expect(code >= 0xdc00 && code <= 0xdfff).toBe(false);
      }
    }
  });

  it('enforces Workers Free 10ms CPU stepped multi-request archiving (default wait=false, 2-poll cap, 1 image/request for n=3, sync n=1 clamp, and FixedLengthStream zero-copy put)', async () => {
    const driver = new InMemoryMySQL57Driver();
    const bucket = new InMemoryR2Bucket();
    let pollCalls = 0;
    let downloadCalls = 0;
    let taskMode: 'running-forever' | 'multi-3' = 'running-forever';
    let capturedBailianBody: Record<string, unknown> | null = null;

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/imagegenerator/task')) {
        return Response.json({
          output: { taskId: taskMode === 'multi-3' ? 'task-multi-3' : 'task-step-1', taskStatus: 'PENDING' },
        });
      }
      if (url.includes('/imagegenerator/task/task-step-1')) {
        pollCalls += 1;
        return Response.json({ output: { taskId: 'task-step-1', taskStatus: 'RUNNING' } });
      }
      if (url.includes('/imagegenerator/task/task-multi-3')) {
        pollCalls += 1;
        return Response.json({
          output: {
            taskId: 'task-multi-3',
            taskStatus: 'SUCCEEDED',
            results: [
              { url: 'https://cdn.sophnet.com/m0.png' },
              { url: 'https://cdn.sophnet.com/m1.png' },
              { url: 'https://cdn.sophnet.com/m2.png' },
            ],
          },
        });
      }
      if (url.endsWith('/image-edit')) {
        capturedBailianBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        return Response.json({
          output: { choices: [{ message: { content: [{ image: 'https://cdn.sophnet.com/sync-1.png' }] } }] },
        });
      }
      if (url.startsWith('https://cdn.sophnet.com/')) {
        downloadCalls += 1;
        // Return a multi-chunk stream with exact Content-Length to exercise FixedLengthStream zero-copy path
        const partA = SAMPLE_PNG_BYTES.slice(0, 16);
        const partB = SAMPLE_PNG_BYTES.slice(16);
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(partA);
            controller.enqueue(partB);
            controller.close();
          },
        });
        return new Response(stream, {
          status: 200,
          headers: {
            'Content-Type': 'image/png',
            'Content-Length': String(SAMPLE_PNG_BYTES.byteLength),
          },
        });
      }
      return new Response('Not Found', { status: 404 });
    };

    const app = createApp({ driver, imageFetch: mockFetch, imageSleep: async () => {} });
    const env: Env = {
      DEFAULT_GROUP_ID: 'free10ms',
      IMAGE_API_KEY: 'sophnet-free10ms-key',
      IMAGE_BUCKET: bucket,
    };

    // 1. Default generate_image omits wait -> defaults to wait=false (0 inline polls, returns pending immediately)
    pollCalls = 0;
    const submitRes = await callMcp(app, env, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'generate_image', arguments: { prompt: 'default stepped' } },
    });
    const submitPayload = JSON.parse(
      ((submitRes.json.result as { content: Array<{ text: string }> }).content[0]!.text),
    ) as { status: string; task_id: string; generation_mode: string; archived_count: number; total_count: number };
    expect(submitPayload.status).toBe('pending');
    expect(submitPayload.task_id).toBe('task-step-1');
    expect(submitPayload.generation_mode).toBe('text_to_image');
    expect(submitPayload.archived_count).toBe(0);
    expect(submitPayload.total_count).toBe(1);
    expect(pollCalls).toBe(0);

    // 2. Explicit wait=true caps inline polling at MAX_INLINE_POLL_ATTEMPTS (2) then hands off to check_image_task
    pollCalls = 0;
    const cappedRes = await callMcp(app, env, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'generate_image', arguments: { prompt: 'capped poll', wait: true } },
    });
    const cappedPayload = JSON.parse(
      ((cappedRes.json.result as { content: Array<{ text: string }> }).content[0]!.text),
    ) as { status: string; task_status: string };
    expect(cappedPayload.status).toBe('pending');
    expect(cappedPayload.task_status).toBe('RUNNING');
    expect(pollCalls).toBe(2);

    // 3. Multi-image async task (n=3) archives strictly 1 image per check_image_task request + FixedLengthStream zero-copy put
    let fixedLengthStreamUsed = 0;
    const origFLS = (globalThis as { FixedLengthStream?: unknown }).FixedLengthStream;
    class MockFixedLengthStream extends TransformStream<Uint8Array, Uint8Array> {
      constructor(expectedLength: number) {
        let seen = 0;
        super({
          transform(chunk, controller) {
            seen += chunk.byteLength;
            controller.enqueue(chunk);
          },
          flush() {
            if (seen !== expectedLength) {
              throw new Error(`Expected ${expectedLength} bytes, got ${seen}`);
            }
          },
        });
        fixedLengthStreamUsed += 1;
      }
    }
    (globalThis as { FixedLengthStream?: unknown }).FixedLengthStream = MockFixedLengthStream;

    // Seed 55 legacy YYYY/MM/DD objects (ASCII '2' sorts BEFORE reverse-timestamp '8')
    // to prove O(1) tasks/{group}/{taskId}.json manifest never hides new archives behind R2 list pages
    for (let i = 0; i < 55; i += 1) {
      const legacyKey = `generated/free10ms/2026/12/01/00000000-0000-4000-8000-${String(i).padStart(12, '0')}.png`;
      await bucket.put(legacyKey, SAMPLE_PNG_BYTES, {
        httpMetadata: { contentType: 'image/png' },
        customMetadata: { group_id: 'free10ms', prompt: `legacy-${i}` },
      });
    }
    const countTaskGenerated = () =>
      Array.from(bucket.store.entries()).filter(
        ([k, v]) => k.startsWith('generated/free10ms/') && v.customMetadata?.task_id === 'task-multi-3',
      ).length;

    try {
      taskMode = 'multi-3';
      pollCalls = 0;
      downloadCalls = 0;

      // Step A: submit n=3
      const multiSubmit = await callMcp(app, env, {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'generate_image', arguments: { prompt: 'three cats', n: 3 } },
      });
      const multiSubmitJson = JSON.parse(
        ((multiSubmit.json.result as { content: Array<{ text: string }> }).content[0]!.text),
      ) as { status: string; task_id: string; total_count: number; remaining_count: number };
      expect(multiSubmitJson.status).toBe('pending');
      expect(multiSubmitJson.task_id).toBe('task-multi-3');
      expect(multiSubmitJson.total_count).toBe(3);
      expect(multiSubmitJson.remaining_count).toBe(3);

      // Step B: check #1 archives ONLY image 0 (1/3) and writes private O(1) tasks/ manifest
      const step1 = await callMcp(app, env, {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'check_image_task', arguments: { task_id: 'task-multi-3', prompt: 'three cats' } },
      });
      const step1Json = JSON.parse(
        ((step1.json.result as { content: Array<{ text: string }> }).content[0]!.text),
      ) as { status: string; task_status: string; archived_count: number; total_count: number; remaining_count: number };
      expect(step1Json.status).toBe('pending');
      expect(step1Json.task_status).toBe('ARCHIVING');
      expect(step1Json.archived_count).toBe(1);
      expect(step1Json.total_count).toBe(3);
      expect(step1Json.remaining_count).toBe(2);
      expect(downloadCalls).toBe(1);
      expect(countTaskGenerated()).toBe(1);
      expect(bucket.store.has('tasks/free10ms/task-multi-3.json')).toBe(true);

      // Private tasks/ manifest MUST NEVER be served via /media/r2/* or deleted via /api/images
      const manifestPublicRes = await app.fetch(
        new Request('https://worker.example.com/media/r2/tasks/free10ms/task-multi-3.json'),
        env,
      );
      expect(manifestPublicRes.status).toBe(400);
      const manifestDeleteRes = await app.fetch(
        new Request('https://worker.example.com/api/images?key=tasks%2Ffree10ms%2Ftask-multi-3.json', {
          method: 'DELETE',
        }),
        env,
      );
      expect(manifestDeleteRes.status).toBe(400);

      // Step C: check #2 archives ONLY image 1 (2/3)
      const step2 = await callMcp(app, env, {
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'check_image_task', arguments: { task_id: 'task-multi-3', prompt: 'three cats' } },
      });
      const step2Json = JSON.parse(
        ((step2.json.result as { content: Array<{ text: string }> }).content[0]!.text),
      ) as { status: string; task_status: string; archived_count: number; remaining_count: number };
      expect(step2Json.status).toBe('pending');
      expect(step2Json.task_status).toBe('ARCHIVING');
      expect(step2Json.archived_count).toBe(2);
      expect(step2Json.remaining_count).toBe(1);
      expect(downloadCalls).toBe(2);
      expect(countTaskGenerated()).toBe(2);

      // Step D: check #3 archives ONLY image 2 (3/3 -> succeeded)
      const step3 = await callMcp(app, env, {
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: { name: 'check_image_task', arguments: { task_id: 'task-multi-3', prompt: 'three cats' } },
      });
      const step3Json = JSON.parse(
        ((step3.json.result as { content: Array<{ text: string }> }).content[0]!.text),
      ) as {
        status: string;
        task_status: string;
        archived_count: number;
        total_count: number;
        remaining_count: number;
        images: Array<{ image_index?: number }>;
      };
      expect(step3Json.status).toBe('succeeded');
      expect(step3Json.task_status).toBe('SUCCEEDED');
      expect(step3Json.archived_count).toBe(3);
      expect(step3Json.total_count).toBe(3);
      expect(step3Json.remaining_count).toBe(0);
      expect(step3Json.images.map((i) => i.image_index)).toEqual([0, 1, 2]);
      expect(downloadCalls).toBe(3);
      expect(countTaskGenerated()).toBe(3);
      expect(fixedLengthStreamUsed).toBe(3);

      // Step E: check #4 is fully idempotent via O(1) manifest with 0 upstream poll or download calls
      const pollsBefore = pollCalls;
      const step4 = await callMcp(app, env, {
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: { name: 'check_image_task', arguments: { task_id: 'task-multi-3' } },
      });
      const step4Json = JSON.parse(
        ((step4.json.result as { content: Array<{ text: string }> }).content[0]!.text),
      ) as { status: string; images: unknown[] };
      expect(step4Json.status).toBe('succeeded');
      expect(step4Json.images).toHaveLength(3);
      expect(pollCalls).toBe(pollsBefore);
      expect(downloadCalls).toBe(3);
    } finally {
      (globalThis as { FixedLengthStream?: unknown }).FixedLengthStream = origFLS;
    }

    // 4. Synchronous Bailian call with n=4 clamps upstream parameters.n to 1 with 10ms CPU note
    const syncMulti = await callMcp(app, env, {
      jsonrpc: '2.0',
      id: 8,
      method: 'tools/call',
      params: { name: 'generate_image', arguments: { prompt: 'sync clamp', model: 'qwen-image-2.0-pro', n: 4 } },
    });
    const syncMultiJson = JSON.parse(
      ((syncMulti.json.result as { content: Array<{ text: string }> }).content[0]!.text),
    ) as { status: string; archived_count: number; notes?: string[] };
    expect(syncMultiJson.status).toBe('succeeded');
    expect(syncMultiJson.archived_count).toBe(1);
    expect((capturedBailianBody as { parameters?: { n?: number } } | null)?.parameters?.n).toBe(1);
    expect(syncMultiJson.notes?.some((n) => n.includes('10ms'))).toBe(true);
  });

  it('supports text_to_image & image_to_image modes with POST /api/images/reference binary upload, O(1) base64 guards, auto model switching, and 503/test-image defaults', async () => {
    const driver = new InMemoryMySQL57Driver();
    const bucket = new InMemoryR2Bucket();
    const configStore = new InMemoryRuntimeConfigStore();
    await configStore.save({
      api_auth_token: 'admin-key-ref-1',
      add_scoped_token: {
        label: 'ro-ref-token',
        role: 'readonly',
        allowed_groups: ['studio'],
        block_destructive: true,
        token: 'gw_tok_readonlyrefcheck123456789012',
      },
    });

    let capturedTaskBody: Record<string, unknown> | null = null;
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/imagegenerator/task')) {
        capturedTaskBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        return Response.json({ output: { taskId: 'i2i-auto-1', taskStatus: 'PENDING' } });
      }
      return new Response('Not Found', { status: 404 });
    };

    const app = createApp({ driver, configStore, imageFetch: mockFetch, imageSleep: async () => {} });
    const env: Env = {
      DEFAULT_GROUP_ID: 'studio',
      IMAGE_API_KEY: 'sophnet-ref-key-1',
      IMAGE_MODEL: 'Qwen-Image-Plus', // T2I-only default
      IMAGE_BUCKET: bucket,
    };
    const adminAuth = { Authorization: 'Bearer admin-key-ref-1' };

    // 1. Readonly token cannot upload reference images (403)
    const roUpload = await app.fetch(
      new Request('https://worker.example.com/api/images/reference?group_id=studio', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer gw_tok_readonlyrefcheck123456789012',
          'Content-Type': 'image/png',
        },
        body: SAMPLE_PNG_BYTES,
      }),
      env,
    );
    expect(roUpload.status).toBe(403);

    // 2. SVG spoof upload rejected by magic-byte verification (400) & >10 MiB Content-Length rejected (413)
    const svgUpload = await app.fetch(
      new Request('https://worker.example.com/api/images/reference?group_id=studio', {
        method: 'POST',
        headers: { ...adminAuth, 'Content-Type': 'image/png' },
        body: '<svg onload=alert(1)/>',
      }),
      env,
    );
    expect(svgUpload.status).toBe(400);

    const bigUpload = await app.fetch(
      new Request('https://worker.example.com/api/images/reference?group_id=studio', {
        method: 'POST',
        headers: {
          ...adminAuth,
          'Content-Type': 'image/png',
          'Content-Length': String(11 * 1024 * 1024),
        },
        body: SAMPLE_PNG_BYTES,
      }),
      env,
    );
    expect(bigUpload.status).toBe(413);

    // 3. Valid binary PNG upload stores under references/studio/... and serves permanent direct URL without polluting gallery
    const okUpload = await app.fetch(
      new Request('https://worker.example.com/api/images/reference?group_id=studio', {
        method: 'POST',
        headers: { ...adminAuth, 'Content-Type': 'image/png' },
        body: SAMPLE_PNG_BYTES,
      }),
      env,
    );
    expect(okUpload.status).toBe(200);
    const uploaded = (await okUpload.json()) as { r2_key: string; url: string; url_mode: string };
    expect(uploaded.r2_key).toMatch(/^references\/studio\/\d{13}-\d{8}-[0-9a-f-]+\.png$/);
    expect(uploaded.url).toBe(`https://worker.example.com/media/r2/${uploaded.r2_key}`);
    expect(uploaded.url_mode).toBe('worker_direct');

    // Reference URL is directly fetchable via Worker permanent direct link with security headers + Content-Length
    const refDirectRes = await app.fetch(new Request(uploaded.url), env);
    expect(refDirectRes.status).toBe(200);
    expect(refDirectRes.headers.get('content-length')).toBe(String(SAMPLE_PNG_BYTES.byteLength));
    expect(refDirectRes.headers.get('x-content-type-options')).toBe('nosniff');

    // Uploaded references MUST NOT appear in generated gallery listing
    const galleryRes = await app.fetch(
      new Request('https://worker.example.com/api/images?group_id=studio', { headers: adminAuth }),
      env,
    );
    expect(((await galleryRes.json()) as { images: unknown[] }).images).toHaveLength(0);

    // 4. Calling generate_image with reference_images and omitted model auto-switches from T2I-only Qwen-Image-Plus to Qwen-Image-Edit-2509
    const autoI2I = await app.fetch(
      new Request('https://worker.example.com/api/images/generate', {
        method: 'POST',
        headers: { ...adminAuth, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prompt: '转为清透水彩风格',
          mode: 'image_to_image',
          reference_images: [uploaded.url],
          group_id: 'studio',
        }),
      }),
      env,
    );
    expect(autoI2I.status).toBe(200);
    const autoI2IJson = (await autoI2I.json()) as {
      status: string;
      generation_mode: string;
      model: string;
      notes?: string[];
    };
    expect(autoI2IJson.status).toBe('pending');
    expect(autoI2IJson.generation_mode).toBe('image_to_image');
    expect(autoI2IJson.model).toBe('Qwen-Image-Edit-2509');
    expect(autoI2IJson.notes?.some((n) => n.includes('Qwen-Image-Edit-2509'))).toBe(true);
    expect(capturedTaskBody).toMatchObject({
      model: 'Qwen-Image-Edit-2509',
      input: { prompt: '转为清透水彩风格', images: [uploaded.url] },
    });

    // 5. Mode & model mismatches fail cleanly (400)
    const conflictT2I = await app.fetch(
      new Request('https://worker.example.com/api/images/generate', {
        method: 'POST',
        headers: { ...adminAuth, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prompt: 'conflict',
          mode: 'text_to_image',
          reference_images: [uploaded.url],
        }),
      }),
      env,
    );
    expect(conflictT2I.status).toBe(400);

    const explicitT2IWithRef = await app.fetch(
      new Request('https://worker.example.com/api/images/generate', {
        method: 'POST',
        headers: { ...adminAuth, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prompt: 'explicit t2i with ref',
          model: 'Qwen-Image-Plus',
          reference_images: [uploaded.url],
        }),
      }),
      env,
    );
    expect(explicitT2IWithRef.status).toBe(400);

    // 6. O(1) inline base64 validator blocks SVG spoof, MIME/magic-byte mismatch, invalid tail chars, and >700 KB payloads
    const fakeSvgBase64 = `data:image/png;base64,${btoa('<svg xmlns="http://www.w3.org/2000/svg"/>')}`;
    expect(() => validateReferenceImageInput(fakeSvgBase64)).toThrow(/magic-byte/i);
    const jpegWithPngMime = `data:image/png;base64,${btoa(String.fromCharCode(...SAMPLE_JPEG_BYTES))}`;
    expect(() => validateReferenceImageInput(jpegWithPngMime)).toThrow(/does not match magic-byte format/i);
    const validSmallPngUri = `data:image/png;base64,${btoa(String.fromCharCode(...SAMPLE_PNG_BYTES))}`;
    expect(validateReferenceImageInput(validSmallPngUri)).toBe(validSmallPngUri);
    const upperCasePngUri = `DATA:IMAGE/PNG;BASE64,${btoa(String.fromCharCode(...SAMPLE_PNG_BYTES))}`;
    expect(validateReferenceImageInput(upperCasePngUri)).toBe(upperCasePngUri);
    const badTailPngUri = `${validSmallPngUri}<script>`;
    expect(() => validateReferenceImageInput(badTailPngUri)).toThrow(/invalid base64 characters/i);
    const hugeDataUri = `data:image/png;base64,${'A'.repeat(700_001)}`;
    expect(() => validateReferenceImageInput(hugeDataUri)).toThrow(/10ms CPU limit/i);

    // 7. POST /api/config/test-image with blank public domain reports `worker_direct`; missing IMAGE_BUCKET on /media/r2/* returns 503
    const probeRes = await app.fetch(
      new Request('https://worker.example.com/api/config/test-image', {
        method: 'POST',
        headers: { ...adminAuth, 'Content-Type': 'application/json' },
        body: JSON.stringify({ image_r2_public_base_url: '' }),
      }),
      env,
    );
    expect(probeRes.status).toBe(200);
    expect(((await probeRes.json()) as { public_url_mode: string }).public_url_mode).toBe('worker_direct');

    const noBucketRes = await app.fetch(
      new Request(uploaded.url),
      { DEFAULT_GROUP_ID: 'studio' },
    );
    expect(noBucketRes.status).toBe(503);
  });

  it('hardens concurrent image_index deduplication, FixedLengthStream fault/gzip/mismatch/tiny-chunk edges, and /api/images/reference + /generate negative security matrices', async () => {
    const driver = new InMemoryMySQL57Driver();
    const bucket = new InMemoryR2Bucket();
    const configStore = new InMemoryRuntimeConfigStore();
    await configStore.save({
      api_auth_token: 'admin-hard-key-1',
      add_scoped_token: {
        label: 'scoped-alpha-rw',
        role: 'readwrite',
        allowed_groups: ['alpha'],
        block_destructive: true,
        token: 'gw_tok_scopedalpharw123456789012345',
      },
    });

    // 1. Pre-seed duplicate image_index=0 (2 copies) + image_index=1 (1 copy) WITHOUT manifest
    // Total stored objects = 3, but distinct indices = {0, 1} -> MUST NOT declare succeeded before archiving index 2
    await bucket.put(
      'generated/alpha/8203790000010-20261202-00000000-0000-4000-8000-0000000000a1.png',
      SAMPLE_PNG_BYTES,
      {
        httpMetadata: { contentType: 'image/png' },
        customMetadata: {
          group_id: 'alpha',
          task_id: 'task-dedup-3',
          image_index: '0',
          total_count: '3',
          model: 'Qwen-Image-Plus',
        },
      },
    );
    await bucket.put(
      'generated/alpha/8203790000011-20261202-00000000-0000-4000-8000-0000000000a2.png',
      SAMPLE_PNG_BYTES,
      {
        httpMetadata: { contentType: 'image/png' },
        customMetadata: {
          group_id: 'alpha',
          task_id: 'task-dedup-3',
          image_index: '0',
          total_count: '3',
          model: 'Qwen-Image-Plus',
        },
      },
    );
    await bucket.put(
      'generated/alpha/8203790000012-20261202-00000000-0000-4000-8000-0000000000a3.png',
      SAMPLE_PNG_BYTES,
      {
        httpMetadata: { contentType: 'image/png' },
        customMetadata: {
          group_id: 'alpha',
          task_id: 'task-dedup-3',
          image_index: '1',
          total_count: '3',
          model: 'Qwen-Image-Plus',
        },
      },
    );

    const downloadedUrls: string[] = [];
    let streamCase: 'tiny-chunks' | 'gzip-encoded' | 'length-mismatch' = 'tiny-chunks';
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/imagegenerator/task/task-dedup-3')) {
        return Response.json({
          output: {
            taskId: 'task-dedup-3',
            taskStatus: 'SUCCEEDED',
            results: [
              { url: 'https://cdn.sophnet.com/dedup-0.png' },
              { url: 'https://cdn.sophnet.com/dedup-1.png' },
              { url: 'https://cdn.sophnet.com/dedup-2.png' },
            ],
          },
        });
      }
      if (url.endsWith('/imagegenerator')) {
        return Response.json({ data: [{ url: `https://cdn.sophnet.com/${streamCase}.png` }] });
      }
      downloadedUrls.push(url);
      if (url.endsWith('dedup-2.png') || url.endsWith('tiny-chunks.png')) {
        // 4B + 4B + 4B + remainder chunks with exact Content-Length
        const chunks = [
          SAMPLE_PNG_BYTES.slice(0, 4),
          SAMPLE_PNG_BYTES.slice(4, 8),
          SAMPLE_PNG_BYTES.slice(8, 12),
          SAMPLE_PNG_BYTES.slice(12),
        ];
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            for (const c of chunks) controller.enqueue(c);
            controller.close();
          },
        });
        return new Response(stream, {
          status: 200,
          headers: {
            'Content-Type': 'image/png',
            'Content-Length': String(SAMPLE_PNG_BYTES.byteLength),
          },
        });
      }
      if (url.endsWith('gzip-encoded.png')) {
        // Compressed Content-Length header smaller than decompressed body (Workers auto-decompression)
        return new Response(SAMPLE_PNG_BYTES, {
          status: 200,
          headers: {
            'Content-Type': 'image/png',
            'Content-Encoding': 'gzip',
            'Content-Length': '20',
          },
        });
      }
      if (url.endsWith('length-mismatch.png')) {
        // Declares 40 bytes without Content-Encoding, actually streams 67 bytes
        return new Response(SAMPLE_PNG_BYTES, {
          status: 200,
          headers: {
            'Content-Type': 'image/png',
            'Content-Length': '40',
          },
        });
      }
      return new Response('Not Found', { status: 404 });
    };

    const app = createApp({ driver, configStore, imageFetch: mockFetch, imageSleep: async () => {} });
    const env: Env = {
      DEFAULT_GROUP_ID: 'alpha',
      IMAGE_API_KEY: 'sophnet-hard-key-1',
      IMAGE_BUCKET: bucket,
    };
    const adminAuth = { Authorization: 'Bearer admin-hard-key-1' };
    const scopedAuth = { Authorization: 'Bearer gw_tok_scopedalpharw123456789012345' };

    let flsCount = 0;
    const origFLS = (globalThis as { FixedLengthStream?: unknown }).FixedLengthStream;
    class TestFixedLengthStream extends TransformStream<Uint8Array, Uint8Array> {
      constructor(expectedLength: number) {
        let seen = 0;
        super({
          transform(chunk, controller) {
            seen += chunk.byteLength;
            controller.enqueue(chunk);
          },
          flush() {
            if (seen !== expectedLength) {
              throw new Error(`Expected ${expectedLength} bytes, got ${seen}`);
            }
          },
        });
        flsCount += 1;
      }
    }
    (globalThis as { FixedLengthStream?: unknown }).FixedLengthStream = TestFixedLengthStream;

    try {
      // 1a. Duplicate image_index=0 does NOT cause early completion; downloads missing image_index=2 via tiny chunks + FixedLengthStream
      const dedupRes = await callMcp(
        app,
        env,
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'check_image_task', arguments: { task_id: 'task-dedup-3', group_id: 'alpha' } },
        },
        'admin-hard-key-1',
      );
      const dedupPayload = JSON.parse(
        ((dedupRes.json.result as { content: Array<{ text: string }> }).content[0]!.text),
      ) as { status: string; images: Array<{ image_index?: number }> };
      expect(dedupPayload.status).toBe('succeeded');
      expect(dedupPayload.images.map((i) => i.image_index)).toEqual([0, 1, 2]);
      expect(downloadedUrls).toEqual(['https://cdn.sophnet.com/dedup-2.png']);
      expect(flsCount).toBe(1);

      // 1b. Content-Encoding: gzip bypasses FixedLengthStream and persists cleanly
      streamCase = 'gzip-encoded';
      const flsBeforeGzip = flsCount;
      const gzipRes = await callMcp(
        app,
        env,
        {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'generate_image', arguments: { prompt: 'gzip test', model: 'doubao-seedream-5-0-260128' } },
        },
        'admin-hard-key-1',
      );
      const gzipPayload = JSON.parse(
        ((gzipRes.json.result as { content: Array<{ text: string }> }).content[0]!.text),
      ) as { status: string; images: Array<{ size_bytes: number }> };
      expect(gzipPayload.status).toBe('succeeded');
      expect(gzipPayload.images[0]?.size_bytes).toBe(SAMPLE_PNG_BYTES.byteLength);
      expect(flsCount).toBe(flsBeforeGzip);

      // 1c. Stream exceeding declared Content-Length (while <= 20 MiB) rejects as length mismatch (NOT safety limit)
      streamCase = 'length-mismatch';
      const mismatchRes = await callMcp(
        app,
        env,
        {
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'generate_image', arguments: { prompt: 'mismatch', model: 'doubao-seedream-5-0-260128' } },
        },
        'admin-hard-key-1',
      );
      const mismatchOut = mismatchRes.json.result as { isError?: boolean; content: Array<{ text: string }> };
      expect(mismatchOut.isError).toBe(true);
      expect(mismatchOut.content[0]?.text).toMatch(/length mismatch/i);

      // 1d. bucket.put rejecting immediately during FixedLengthStream transfer fails cleanly without deadlock
      const failingBucket: R2BucketLike = {
        put: async () => {
          throw new Error('Simulated R2 write outage');
        },
        get: async () => null,
        delete: async () => {},
        list: async () => ({ objects: [], truncated: false }),
      };
      streamCase = 'tiny-chunks';
      const failPutRes = await callMcp(
        app,
        { ...env, IMAGE_BUCKET: failingBucket },
        {
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: { name: 'generate_image', arguments: { prompt: 'r2 fail', model: 'doubao-seedream-5-0-260128' } },
        },
        'admin-hard-key-1',
      );
      const failPutOut = failPutRes.json.result as { isError?: boolean; content: Array<{ text: string }> };
      expect(failPutOut.isError).toBe(true);
      expect(failPutOut.content[0]?.text).toContain('Simulated R2 write outage');

      // 2. POST /api/images/reference full negative security matrix
      // 2a. Unauthenticated -> 401
      const unauthRef = await app.fetch(
        new Request('https://worker.example.com/api/images/reference', {
          method: 'POST',
          headers: { 'Content-Type': 'image/png' },
          body: SAMPLE_PNG_BYTES,
        }),
        env,
      );
      expect(unauthRef.status).toBe(401);

      // 2b. Cross-group scoped token -> 403
      const crossGroupRef = await app.fetch(
        new Request('https://worker.example.com/api/images/reference?group_id=beta', {
          method: 'POST',
          headers: { ...scopedAuth, 'Content-Type': 'image/png' },
          body: SAMPLE_PNG_BYTES,
        }),
        env,
      );
      expect(crossGroupRef.status).toBe(403);

      // 2c. Non-canonical group_id -> 400
      const badGroupRef = await app.fetch(
        new Request('https://worker.example.com/api/images/reference?group_id=ProjA', {
          method: 'POST',
          headers: { ...adminAuth, 'Content-Type': 'image/png' },
          body: SAMPLE_PNG_BYTES,
        }),
        env,
      );
      expect(badGroupRef.status).toBe(400);

      // 2d. Disallowed MIME type -> 415
      const svgMimeRef = await app.fetch(
        new Request('https://worker.example.com/api/images/reference?group_id=alpha', {
          method: 'POST',
          headers: { ...adminAuth, 'Content-Type': 'image/svg+xml' },
          body: SAMPLE_PNG_BYTES,
        }),
        env,
      );
      expect(svgMimeRef.status).toBe(415);

      // 2e. Empty body -> 400
      const emptyRef = await app.fetch(
        new Request('https://worker.example.com/api/images/reference?group_id=alpha', {
          method: 'POST',
          headers: { ...adminAuth, 'Content-Type': 'image/png' },
          body: new Uint8Array(0),
        }),
        env,
      );
      expect(emptyRef.status).toBe(400);

      // 2f. Missing IMAGE_BUCKET -> 503
      const noBucketRef = await app.fetch(
        new Request('https://worker.example.com/api/images/reference?group_id=alpha', {
          method: 'POST',
          headers: { ...adminAuth, 'Content-Type': 'image/png' },
          body: SAMPLE_PNG_BYTES,
        }),
        { DEFAULT_GROUP_ID: 'alpha' },
      );
      expect(noBucketRef.status).toBe(503);

      // 2g. Declared Content-Length smaller than actual body (while <= 10 MiB) -> 400 (NOT 413)
      const shortDeclaredRef = await app.fetch(
        new Request('https://worker.example.com/api/images/reference?group_id=alpha', {
          method: 'POST',
          headers: { ...adminAuth, 'Content-Type': 'image/png', 'Content-Length': '30' },
          body: SAMPLE_PNG_BYTES,
        }),
        env,
      );
      expect(shortDeclaredRef.status).toBe(400);

      // 2h. Chunked > 10 MiB stream without Content-Length -> 413
      const makeOversizedRefStream = () => {
        const first = new Uint8Array(1024 * 1024);
        first.set(SAMPLE_PNG_BYTES, 0);
        const zero = new Uint8Array(1024 * 1024);
        let chunksSent = 0;
        return new ReadableStream<Uint8Array>({
          pull(controller) {
            if (chunksSent >= 11) {
              controller.close();
              return;
            }
            controller.enqueue(chunksSent === 0 ? first : zero);
            chunksSent += 1;
          },
        });
      };
      const chunkedBigRef = await app.fetch(
        new Request('https://worker.example.com/api/images/reference?group_id=alpha', {
          method: 'POST',
          headers: { ...adminAuth, 'Content-Type': 'image/png' },
          body: makeOversizedRefStream(),
          // @ts-expect-error Node/Undici fetch requires duplex for streaming Request bodies
          duplex: 'half',
        }),
        env,
      );
      expect(chunkedBigRef.status).toBe(413);

      // 2i. Spoofed small Content-Length: 100 with > 10 MiB stream -> 400 (length mismatch) or 413
      const spoofedBigRef = await app.fetch(
        new Request('https://worker.example.com/api/images/reference?group_id=alpha', {
          method: 'POST',
          headers: { ...adminAuth, 'Content-Type': 'image/png', 'Content-Length': '100' },
          body: makeOversizedRefStream(),
          // @ts-expect-error Node/Undici fetch requires duplex for streaming Request bodies
          duplex: 'half',
        }),
        env,
      );
      expect([400, 413]).toContain(spoofedBigRef.status);

      // 2j. Valid upload + DELETE /api/images revokes references/ object (and respects block_destructive)
      const validRefRes = await app.fetch(
        new Request('https://worker.example.com/api/images/reference?group_id=alpha', {
          method: 'POST',
          headers: { ...scopedAuth, 'Content-Type': 'image/png' },
          body: SAMPLE_PNG_BYTES,
        }),
        env,
      );
      expect(validRefRes.status).toBe(200);
      const validRefJson = (await validRefRes.json()) as { r2_key: string; url: string };
      expect(validRefJson.r2_key.startsWith('references/alpha/')).toBe(true);

      const delRefDenied = await app.fetch(
        new Request(`https://worker.example.com/api/images?key=${encodeURIComponent(validRefJson.r2_key)}`, {
          method: 'DELETE',
          headers: scopedAuth,
        }),
        env,
      );
      expect(delRefDenied.status).toBe(403);

      const delRefOk = await app.fetch(
        new Request(`https://worker.example.com/api/images?key=${encodeURIComponent(validRefJson.r2_key)}`, {
          method: 'DELETE',
          headers: adminAuth,
        }),
        env,
      );
      expect(delRefOk.status).toBe(200);
      expect(bucket.store.has(validRefJson.r2_key)).toBe(false);

      // 3. POST /api/images/generate oversized Content-Length (>1.2 MB) -> 413 & malformed JSON -> 400
      const hugeGenBodyRes = await app.fetch(
        new Request('https://worker.example.com/api/images/generate', {
          method: 'POST',
          headers: {
            ...adminAuth,
            'Content-Type': 'application/json',
            'Content-Length': String(1_300_000),
          },
          body: JSON.stringify({ prompt: 'too big header' }),
        }),
        env,
      );
      expect(hugeGenBodyRes.status).toBe(413);

      const malformedGenRes = await app.fetch(
        new Request('https://worker.example.com/api/images/generate', {
          method: 'POST',
          headers: { ...adminAuth, 'Content-Type': 'application/json' },
          body: '{"prompt": invalid json',
        }),
        env,
      );
      expect(malformedGenRes.status).toBe(400);
    } finally {
      (globalThis as { FixedLengthStream?: unknown }).FixedLengthStream = origFLS;
    }
  });

  it('configures IMAGE_BUCKET in wrangler.jsonc for R2 auto-deploy, preserves Dashboard bindings across rebuilds via keep_bindings, and auto-detects IMAGE_BUCKET at runtime', async () => {
    // 1. Parse wrangler.jsonc (strip comments outside string literals) and check R2 auto-deploy + keep_bindings
    const rawConfig = readFileSync(resolve(process.cwd(), 'wrangler.jsonc'), 'utf8');
    let stripped = '';
    let inString = false;
    let escaped = false;
    for (let i = 0; i < rawConfig.length; i++) {
      const ch = rawConfig[i]!;
      const next = rawConfig[i + 1];
      if (inString) {
        stripped += ch;
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
        stripped += ch;
      } else if (ch === '/' && next === '/') {
        while (i < rawConfig.length && rawConfig[i] !== '\n') i++;
        stripped += '\n';
      } else if (ch === '/' && next === '*') {
        i += 2;
        while (i < rawConfig.length && !(rawConfig[i] === '*' && rawConfig[i + 1] === '/')) i++;
        i++;
      } else {
        stripped += ch;
      }
    }
    const parsedConfig = JSON.parse(stripped) as {
      name?: string;
      r2_buckets?: Array<{ binding?: string; bucket_name?: string }>;
      unsafe?: { metadata?: { keep_bindings?: string[] } };
    };
    expect(parsedConfig.name).toBe('graphiti-workers');
    expect(parsedConfig.r2_buckets).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          binding: 'IMAGE_BUCKET',
          bucket_name: 'graphiti-generated-images',
        }),
      ]),
    );
    expect(parsedConfig.unsafe?.metadata?.keep_bindings).toEqual(
      expect.arrayContaining(['secret_text', 'secret_key', 'r2_bucket', 'hyperdrive']),
    );

    // 2. Runtime behavior without IMAGE_BUCKET (default-off state)
    const driver = new InMemoryMySQL57Driver();
    const configStore = new InMemoryRuntimeConfigStore();
    const app = createApp({ driver, configStore });
    const envWithoutR2: Env = { DEFAULT_GROUP_ID: 'main' };

    const statusOff = await app.fetch(new Request('https://worker.example.com/api/status'), envWithoutR2);
    expect(statusOff.status).toBe(200);
    const statusOffJson = (await statusOff.json()) as { r2_bound: boolean; image_gen_configured: boolean };
    expect(statusOffJson.r2_bound).toBe(false);
    expect(statusOffJson.image_gen_configured).toBe(false);

    const cfgOff = await app.fetch(new Request('https://worker.example.com/api/config'), envWithoutR2);
    expect(cfgOff.status).toBe(200);
    const cfgOffJson = (await cfgOff.json()) as { r2_bucket_bound: boolean };
    expect(cfgOffJson.r2_bucket_bound).toBe(false);

    const imagesOff = await app.fetch(new Request('https://worker.example.com/api/images'), envWithoutR2);
    expect(imagesOff.status).toBe(200);
    const imagesOffJson = (await imagesOff.json()) as { r2_bound: boolean; images: unknown[]; message?: string };
    expect(imagesOffJson.r2_bound).toBe(false);
    expect(imagesOffJson.images).toEqual([]);
    expect(imagesOffJson.message).toContain('IMAGE_BUCKET');

    const probeOff = await app.fetch(
      new Request('https://worker.example.com/api/config/test-image', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ image_api_key: 'sk-test-probe-only' }),
      }),
      envWithoutR2,
    );
    expect(probeOff.status).toBe(200);
    const probeOffJson = (await probeOff.json()) as {
      ok: boolean;
      r2: { bound: boolean; ok: boolean; error?: string };
      sophnet: { ok: boolean };
    };
    expect(probeOffJson.ok).toBe(false);
    expect(probeOffJson.r2.bound).toBe(false);
    expect(probeOffJson.r2.ok).toBe(false);
    expect(probeOffJson.r2.error).toContain('IMAGE_BUCKET');
    expect(probeOffJson.sophnet.ok).toBe(true);

    const refOff = await app.fetch(
      new Request('https://worker.example.com/api/images/reference?group_id=main', {
        method: 'POST',
        headers: { 'Content-Type': 'image/png' },
        body: SAMPLE_PNG_BYTES,
      }),
      envWithoutR2,
    );
    expect(refOff.status).toBe(503);

    // 3. Once user binds IMAGE_BUCKET in Dashboard (and rebuilds preserve it), runtime auto-detects it immediately
    const bucket = new InMemoryR2Bucket();
    const envWithR2: Env = {
      DEFAULT_GROUP_ID: 'main',
      IMAGE_BUCKET: bucket,
      IMAGE_API_KEY: 'sk-test-probe-only',
    };

    const statusOn = await app.fetch(new Request('https://worker.example.com/api/status'), envWithR2);
    expect(statusOn.status).toBe(200);
    const statusOnJson = (await statusOn.json()) as { r2_bound: boolean; image_gen_configured: boolean };
    expect(statusOnJson.r2_bound).toBe(true);
    expect(statusOnJson.image_gen_configured).toBe(true);

    const cfgOn = await app.fetch(new Request('https://worker.example.com/api/config'), envWithR2);
    expect(cfgOn.status).toBe(200);
    const cfgOnJson = (await cfgOn.json()) as { r2_bucket_bound: boolean };
    expect(cfgOnJson.r2_bucket_bound).toBe(true);

    const imagesOn = await app.fetch(new Request('https://worker.example.com/api/images'), envWithR2);
    expect(imagesOn.status).toBe(200);
    const imagesOnJson = (await imagesOn.json()) as { r2_bound: boolean; images: unknown[] };
    expect(imagesOnJson.r2_bound).toBe(true);
    expect(imagesOnJson.images).toEqual([]);

    const probeOn = await app.fetch(
      new Request('https://worker.example.com/api/config/test-image', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      }),
      envWithR2,
    );
    expect(probeOn.status).toBe(200);
    const probeOnJson = (await probeOn.json()) as { ok: boolean; r2: { bound: boolean; ok: boolean } };
    expect(probeOnJson.ok).toBe(true);
    expect(probeOnJson.r2.bound).toBe(true);
    expect(probeOnJson.r2.ok).toBe(true);
  });
});
