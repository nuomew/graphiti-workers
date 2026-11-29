/**
 * Compact binary IEEE-754 Float32 vector codec and L2-normalized cosine math
 * for pure MySQL 5.7 MEDIUMBLOB storage inside Cloudflare Workers.
 */

export function normalizeL2(vector: readonly number[] | Float32Array): Float32Array {
  const len = vector.length;
  const out = new Float32Array(len);
  let sumSq = 0;
  for (let i = 0; i < len; i++) {
    const v = vector[i] ?? 0;
    sumSq += v * v;
  }
  if (sumSq === 0) {
    return out;
  }
  const invNorm = 1 / Math.sqrt(sumSq);
  for (let i = 0; i < len; i++) {
    out[i] = (vector[i] ?? 0) * invNorm;
  }
  return out;
}

/**
 * Pack a float vector as L2-normalized little-endian Float32 bytes for MySQL MEDIUMBLOB.
 */
export function encodeVectorBlob(vector: readonly number[] | null | undefined): Uint8Array | null {
  if (!vector || vector.length === 0) return null;
  const normalized = normalizeL2(vector);
  const bytes = new Uint8Array(normalized.length * 4);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < normalized.length; i++) {
    view.setFloat32(i * 4, normalized[i] ?? 0, true);
  }
  return bytes;
}

/**
 * Decode a MySQL MEDIUMBLOB (Uint8Array / Buffer) into a Float32Array.
 */
export function decodeVectorBlob(blob: Uint8Array | Buffer | null | undefined): Float32Array | null {
  if (!blob || blob.byteLength < 4 || blob.byteLength % 4 !== 0) return null;
  const count = blob.byteLength / 4;
  const out = new Float32Array(count);
  const view = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  for (let i = 0; i < count; i++) {
    out[i] = view.getFloat32(i * 4, true);
  }
  return out;
}

export function decodeVectorToArray(blob: Uint8Array | Buffer | null | undefined): number[] | null {
  const f32 = decodeVectorBlob(blob);
  return f32 ? Array.from(f32) : null;
}

/**
 * Cosine similarity between two arbitrary vectors (handles unnormalized inputs safely).
 */
export function cosineSimilarity(
  a: readonly number[] | Float32Array,
  b: readonly number[] | Float32Array,
): number {
  const len = Math.min(a.length, b.length);
  if (len === 0) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < len; i++) {
    const va = a[i] ?? 0;
    const vb = b[i] ?? 0;
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

/**
 * Fast dot product when both vectors are already L2-normalized.
 */
export function dotProductNormalized(a: Float32Array, b: Float32Array): number {
  const len = Math.min(a.length, b.length);
  if (len === 0) return 0;
  let dot = 0;
  for (let i = 0; i < len; i++) {
    dot += (a[i] ?? 0) * (b[i] ?? 0);
  }
  return dot;
}
