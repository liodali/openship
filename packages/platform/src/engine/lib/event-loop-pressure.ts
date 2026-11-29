/**
 * Event-loop pressure gauge.
 *
 * The API process shares ONE event loop between the HTTP server and every
 * background reconciler (actions controller, health-watch sweeps, notification
 * pollers, Bull workers). When the loop is saturated, interactive request
 * latency collapses first: HTTP requests queue behind the background backlog,
 * session lookups and Redis calls overrun their deadlines, and callers see
 * 15–30s responses, 503 "Authorization unavailable", and rate-limit warnings
 * that are actually loop-starvation artifacts.
 *
 * This module measures loop lag with a cheap drift timer: a timer scheduled
 * every INTERVAL_MS records how late it actually fired. Sustained lateness
 * means the loop cannot keep up.
 *
 *   eventLoopLagMaxMs()  — highest lag sample in the window
 *   isLoopSaturated()    — true while most recent samples exceed the threshold
 *
 * Background loops should consult `isLoopSaturated()` and BACK OFF (skip or
 * defer the pass). It is advisory backpressure, not a correctness gate:
 * critical safety work (incident handling, lease expiry, incident writes)
 * must never gate on it. The gauge starts lazily on first read; its timer is
 * unref'd so it never holds the process open.
 */

const INTERVAL_MS = 250;
const WINDOW = 12; // ~3s of samples
/** A gauge tick ≥10x late means the loop is behind. */
const SATURATION_MS = 250;

let timer: ReturnType<typeof setTimeout> | null = null;
const samples: number[] = [];
let last = 0;

function ensureGauge(): void {
  if (timer) return;
  last = performance.now();
  const drift = () => {
    const now = performance.now();
    const lag = now - last - INTERVAL_MS;
    last = now;
    samples.push(lag);
    if (samples.length > WINDOW) samples.shift();
    timer = setTimeout(drift, INTERVAL_MS);
    timer.unref?.();
  };
  timer = setTimeout(drift, INTERVAL_MS);
  timer.unref?.();
}

/** Highest loop-lag sample in the window (ms). 0 until the gauge warms up. */
export function eventLoopLagMaxMs(): number {
  ensureGauge();
  return samples.length ? Math.max(...samples) : 0;
}

/**
 * True while the loop has failed to keep up with the 250ms gauge across at
 * least half the recent window. Reports false during warm-up (first window)
 * so a cold start never reads as saturation.
 */
export function isLoopSaturated(thresholdMs = SATURATION_MS): boolean {
  ensureGauge();
  if (samples.length < WINDOW) return false;
  let late = 0;
  for (const lag of samples) if (lag >= thresholdMs) late++;
  return late >= WINDOW / 2;
}

// ── CPU pressure ────────────────────────────────────────────────────────────
//
// The loop-lag gauge above measures how BLOCKED the loop is. It cannot see the
// failure mode that actually degrades busy deployments: background pollers
// running CONTINUOUSLY at a moderate rate — the loop stays responsive between
// bursts (measured on a pegged box: CPU steady ~55%, lag p50 8ms / p95 209ms,
// only ~4% of samples ≥250ms) while interactive requests queue behind the
// churn and memory churns through GC. Process CPU is the signal that catches
// it: a fixed-period background burn shows up as a metronome-stable CPU%.
//
// A 1s ticker samples process.cpuUsage() deltas and keeps a ~5s window;
// isCpuSaturated() fires when most of the window exceeds the threshold.
// Background loops consult it and SKIP/defer their pass — advisory
// backpressure exactly like isLoopSaturated(), trading background throughput
// for interactive headroom. It self-balances: background work runs while the
// box is idle, defers while the dashboard (or anything else) is consuming
// CPU, resumes when load drops.

const CPU_TICK_MS = 1000;
const CPU_WINDOW = 5;

let cpuTimer: ReturnType<typeof setInterval> | null = null;
const cpuSamples: number[] = [];
let lastCpu: NodeJS.CpuUsage | null = null;

function ensureCpuGauge(): void {
  if (cpuTimer) return;
  lastCpu = process.cpuUsage();
  cpuTimer = setInterval(() => {
    const now = process.cpuUsage();
    const deltaUs = (now.user - lastCpu!.user) + (now.system - lastCpu!.system);
    lastCpu = now;
    cpuSamples.push(deltaUs / (CPU_TICK_MS * 1000)); // fraction of one core
    if (cpuSamples.length > CPU_WINDOW) cpuSamples.shift();
  }, CPU_TICK_MS);
  cpuTimer.unref?.();
}

/** Fraction of one core the process used over the last ~1s (0..1+). */
export function processCpuLoad(): number {
  ensureCpuGauge();
  return cpuSamples.length ? cpuSamples[cpuSamples.length - 1] : 0;
}

/**
 * True while the process has burned more than `thresholdPct` of a single core
 * across most of the recent ~5s window. Warm-up (first window) reports false.
 */
export function isCpuSaturated(thresholdPct = 40): boolean {
  ensureCpuGauge();
  if (cpuSamples.length < CPU_WINDOW) return false;
  let hot = 0;
  for (const load of cpuSamples) if (load >= thresholdPct / 100) hot++;
  return hot >= Math.ceil(CPU_WINDOW / 2);
}
