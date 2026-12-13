/**
 * High-resolution statistical aggregator for Cloud MCPFS benchmarks.
 */

export interface LatencyStats {
  name: string;
  samples: number;
  minMs: number;
  p50Ms: number;
  p90Ms: number;
  p95Ms: number;
  p99Ms: number;
  maxMs: number;
  meanMs: number;
  totalMs: number;
  opsPerSec: number;
  mbPerSec?: number;
  bytesPerOp?: number;
  extra?: Record<string, string | number | boolean>;
}

export function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx]!;
}

export function summarize(
  name: string,
  durationsMs: number[],
  opts?: { bytesPerOp?: number; wallMs?: number; extra?: Record<string, string | number | boolean> },
): LatencyStats {
  const sorted = [...durationsMs].sort((a, b) => a - b);
  const totalMs = sorted.reduce((a, b) => a + b, 0);
  const meanMs = sorted.length > 0 ? totalMs / sorted.length : 0;
  const wall = opts?.wallMs ?? totalMs;
  const opsPerSec = wall > 0 ? (sorted.length / wall) * 1000 : 0;
  const round = (n: number) => Number(n.toFixed(3));
  const out: LatencyStats = {
    name,
    samples: sorted.length,
    minMs: round(sorted[0] ?? 0),
    p50Ms: round(percentile(sorted, 50)),
    p90Ms: round(percentile(sorted, 90)),
    p95Ms: round(percentile(sorted, 95)),
    p99Ms: round(percentile(sorted, 99)),
    maxMs: round(sorted[sorted.length - 1] ?? 0),
    meanMs: round(meanMs),
    totalMs: round(wall),
    opsPerSec: Number(opsPerSec.toFixed(1)),
  };
  if (opts?.bytesPerOp !== undefined) {
    out.bytesPerOp = opts.bytesPerOp;
    out.mbPerSec = Number(((opsPerSec * opts.bytesPerOp) / (1024 * 1024)).toFixed(2));
  }
  if (opts?.extra) out.extra = opts.extra;
  return out;
}

export async function measureAsync(
  name: string,
  iterations: number,
  fn: (i: number) => Promise<void>,
  opts?: { warmup?: number; bytesPerOp?: number; extra?: Record<string, string | number | boolean> },
): Promise<LatencyStats> {
  const warmup = opts?.warmup ?? Math.min(3, Math.floor(iterations / 5));
  for (let i = 0; i < warmup; i++) await fn(-1 - i);
  const times: number[] = [];
  const wallStart = performance.now();
  for (let i = 0; i < iterations; i++) {
    const t0 = performance.now();
    await fn(i);
    times.push(performance.now() - t0);
  }
  const wallMs = performance.now() - wallStart;
  return summarize(name, times, { bytesPerOp: opts?.bytesPerOp, wallMs, extra: opts?.extra });
}

export function measureSync(
  name: string,
  iterations: number,
  fn: (i: number) => void,
  opts?: { warmup?: number; bytesPerOp?: number; extra?: Record<string, string | number | boolean> },
): LatencyStats {
  const warmup = opts?.warmup ?? Math.min(5, Math.floor(iterations / 5));
  for (let i = 0; i < warmup; i++) fn(-1 - i);
  const times: number[] = [];
  const wallStart = performance.now();
  for (let i = 0; i < iterations; i++) {
    const t0 = performance.now();
    fn(i);
    times.push(performance.now() - t0);
  }
  const wallMs = performance.now() - wallStart;
  return summarize(name, times, { bytesPerOp: opts?.bytesPerOp, wallMs, extra: opts?.extra });
}

export function seededBuffer(size: number, seed = 42): Uint8Array {
  const out = new Uint8Array(size);
  let x = seed >>> 0;
  for (let i = 0; i < size; i++) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    out[i] = x & 0xff;
  }
  return out;
}

export function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 ** 3)).toFixed(2)} GiB`;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 ** 2)).toFixed(2)} MiB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${bytes} B`;
}
