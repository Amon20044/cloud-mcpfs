/**
 * FastCDC (Fast Content-Defined Chunking) + SHA-256 content-addressable hashing.
 *
 * Uses a deterministic 256-entry Gear hash table with normalized chunking masks
 * (Xia et al., USENIX ATC '16). Editing bytes in the middle of a multi-megabyte file
 * only changes 1-2 boundary chunks, leaving all surrounding R2 blobs deduplicated.
 *
 * Runs identically in Node.js, Bun, Deno, and Cloudflare Workers (WebCrypto only).
 */

export interface CdcOptions {
  minSize?: number;
  avgSize?: number;
  maxSize?: number;
}

export interface ContentChunk {
  offset: number;
  length: number;
  hash: string;
  data: Uint8Array;
}

export const CDC_MIN_SIZE = 32 * 1024; // 32 KiB
export const CDC_AVG_SIZE = 64 * 1024; // 64 KiB
export const CDC_MAX_SIZE = 256 * 1024; // 256 KiB

// Deterministic xorshift32 Gear table (reproducible across all runtimes & builds)
const GEAR_TABLE = new Uint32Array(256);
{
  let seed = 0x9e3779b9;
  for (let i = 0; i < 256; i++) {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    GEAR_TABLE[i] = seed >>> 0;
  }
}

// Normalized masks around avgSize = 64 KiB (16-bit avg -> MaskS 17 bits, MaskL 15 bits)
function masksForAvg(avgSize: number): { maskS: number; maskL: number } {
  const bits = Math.max(10, Math.min(24, Math.round(Math.log2(avgSize))));
  const maskS = ((1 << (bits + 1)) - 1) >>> 0;
  const maskL = ((1 << (bits - 1)) - 1) >>> 0;
  return { maskS, maskL };
}

/** Find FastCDC cut-points for an arbitrary byte buffer (synchronous, zero-copy slices). */
export function splitFastCdc(
  data: Uint8Array,
  opts: CdcOptions = {},
): { offset: number; length: number; data: Uint8Array }[] {
  const minSize = opts.minSize ?? CDC_MIN_SIZE;
  const avgSize = opts.avgSize ?? CDC_AVG_SIZE;
  const maxSize = opts.maxSize ?? CDC_MAX_SIZE;
  if (data.byteLength === 0) return [];
  if (data.byteLength <= minSize) {
    return [{ offset: 0, length: data.byteLength, data }];
  }

  const { maskS, maskL } = masksForAvg(avgSize);
  const chunks: { offset: number; length: number; data: Uint8Array }[] = [];
  let pos = 0;
  const total = data.byteLength;

  while (pos < total) {
    const remaining = total - pos;
    if (remaining <= minSize) {
      chunks.push({ offset: pos, length: remaining, data: data.subarray(pos, total) });
      break;
    }

    const normalEnd = Math.min(pos + avgSize, total);
    const maxEnd = Math.min(pos + maxSize, total);
    let fp = 0;
    let i = pos + minSize;
    let cut = maxEnd;

    // Region 1: [minSize, avgSize) — stricter mask reduces tiny chunks
    while (i < normalEnd) {
      fp = (((fp << 1) >>> 0) + GEAR_TABLE[data[i]!]!) >>> 0;
      if ((fp & maskS) === 0) {
        cut = i + 1;
        break;
      }
      i++;
    }

    // Region 2: [avgSize, maxSize) — looser mask keeps chunk distribution tight
    if (cut === maxEnd) {
      while (i < maxEnd) {
        fp = (((fp << 1) >>> 0) + GEAR_TABLE[data[i]!]!) >>> 0;
        if ((fp & maskL) === 0) {
          cut = i + 1;
          break;
        }
        i++;
      }
    }

    chunks.push({ offset: pos, length: cut - pos, data: data.subarray(pos, cut) });
    pos = cut;
  }

  return chunks;
}

const HEX = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, "0"));

export function toHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.byteLength; i++) out += HEX[bytes[i]!]!;
  return out;
}

/** Async SHA-256 hex digest using standard WebCrypto (Node 22+ & Cloudflare Workers). */
export async function sha256Hex(data: Uint8Array): Promise<string> {
  const copy = data.byteOffset === 0 && data.byteLength === data.buffer.byteLength
    ? (data.buffer as ArrayBuffer)
    : data.slice().buffer;
  const digest = await crypto.subtle.digest("SHA-256", copy);
  return toHex(new Uint8Array(digest));
}

/** Chunk a file with FastCDC and hash every chunk + whole-file content hash. */
export async function chunkAndHash(
  data: Uint8Array,
  opts?: CdcOptions,
): Promise<{ contentHash: string; chunks: ContentChunk[] }> {
  const rawChunks = splitFastCdc(data, opts);
  const [contentHash, ...chunkHashes] = await Promise.all([
    sha256Hex(data),
    ...rawChunks.map((c) => sha256Hex(c.data)),
  ]);
  return {
    contentHash,
    chunks: rawChunks.map((c, idx) => ({
      offset: c.offset,
      length: c.length,
      hash: chunkHashes[idx]!,
      data: c.data,
    })),
  };
}
