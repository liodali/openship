/**
 * Container lifecycle events as an ACCELERATOR for the discovery sweep.
 *
 * The sweep polls every enabled server once a minute; the daemon already knows
 * the instant a container starts, stops, or dies. We listen — and turn a burst
 * of transitions into "sweep that one server now", cutting detection latency
 * from up to 60s to ~2s for the cases that matter (a container coming up should
 * route and certify promptly; going down should retain its vhost promptly).
 *
 * ── What this module deliberately does NOT do ─────────────────────────────────
 * It never classifies events. A `die` is a crash, a `docker stop`, and a
 * redeploy alike, and the event carries no discovery state — so an event only
 * ever triggers the same `sweepServerDiscovery(serverId)` the poll runs, with
 * FRESH inventory (the event exists because state just changed). Every
 * classification rule (missing vs invalid vs stopped, retention vs removal)
 * stays in exactly one place: the scanner. The worst a spurious event can cost
 * is one extra scan.
 *
 * ── The poll stays; the stream is an edge-triggered accelerator ────────────────
 * The stream carries TRANSITIONS, never state: a dropped connection loses them
 * permanently, a container already down before we connected never emits one at
 * all. That is why the sweep stays authoritative and every (re)connect itself
 * triggers a fresh sweep.
 *
 * ── Reconnect / backoff / visible status ─────────────────────────────────────
 * The runtime deliberately does not reconnect on its own (see
 * `watchContainerEvents`). `renewDiscoveryWatchers()` runs at the END of every
 * sweep tick with the enabled server ids: dead subscriptions are re-armed on
 * the next tick (≤60s outage — that cadence IS the backoff), unsupported
 * runtimes (`supports("containerEvents")`) simply never get a watcher and run
 * on the poll alone, and scan health stays visible through the settings row's
 * `lastScanAt`/`lastScanError` exactly as for poll-only servers. A tick the
 * cron SKIPS under CPU/loop pressure still renews leases (renew-only: no
 * runtime setup) — skipped sweeps must never cascade into lease expiries and
 * reconnect churn; only ARMING new subscriptions waits for a clean tick.
 *
 * ── Pressure ─────────────────────────────────────────────────────────────────
 * The debounced sweep consults the process pressure gauge (the same advisory
 * backpressure every background poller honors): a fresh scan is docker lists,
 * SSH vhost reads, and cert probes — under saturation it yields to interactive
 * traffic. The event is RETAINED, not dropped: the pending sweep re-arms at a
 * slower cadence until the gauge clears, then sweeps with fresh inventory. The
 * recurring poll is the convergence backstop; drain (disable/forget/shutdown)
 * still cancels retained work.
 *
 * ── Backlog bound ────────────────────────────────────────────────────────────
 * Events landing DURING an in-flight sweep never stack more sweeps: the
 * per-server queue would serialize them, but serialization is not a bound.
 * At most ONE sweep is in flight and at most ONE rerun is owed — every
 * transition that lands mid-flight coalesces into that rerun, which starts
 * when the in-flight sweep settles, rechecking pressure first (a saturated
 * box defers the owed rerun behind the retry cadence, still retained).
 * Convergence needs the LATEST state, not every intermediate pass.
 *
 * ── The lease ────────────────────────────────────────────────────────────────
 * Each renewal vouches for its subscriptions for LEASE_MS (comfortably more
 * than two poll intervals). A lease nobody renews expires ITSELF — via a timer
 * per renewal, deliberately not a check on the next sweep, because the case
 * that matters most is the one where there is no next sweep (the job died or
 * was removed). One mechanism buys all of:
 *   - no startup hook — the first sweep after boot subscribes;
 *   - discovery disable/forget really is off: an expired subscription is
 *     drained, so it cannot keep sweeping out of band;
 *   - a server whose settings flip disabled loses its accelerator on its own.
 *
 * ── Shutdown ─────────────────────────────────────────────────────────────────
 * `fenceDiscoveryWatchers()` (from API shutdown, BEFORE the job runner, SSH
 * pool, and database close) fences renewals and drains every subscription, so
 * watchers cannot schedule sweeps against resources that are closing.
 */

import { diagnostics as errorDiagnostics } from "@repo/core/diagnostics";
import { safeErrorMessage } from "@repo/core";
import { repos } from "@repo/db";
import type { RuntimeAdapter } from "@repo/adapters";
import { createServerDockerRuntime } from "../../lib/deployment-runtime";
import { trackBackgroundWork } from "../../lib/background-work";
import { isCpuSaturated, isLoopSaturated } from "../../lib/event-loop-pressure";
import { sweepServerDiscovery } from "./discovery-sweep";

/** How long one renewal vouches for a group (container-events: 150s). */
const LEASE_MS = 150_000;
/** Burst coalescing: one `docker stop` emits kill+die+stop; one sweep answers all. */
const DEBOUNCE_MS = 1_500;
/**
 * Pressure-deferral retry cadence: a sweep deferred by CPU/loop saturation is
 * RETAINED — re-armed at this interval until the gauge clears (then swept
 * with fresh inventory). Slower than the burst debounce so a saturated box
 * only pays a gauge read per retry, faster than the 60s poll so convergence
 * stays prompt once pressure passes.
 */
const PRESSURE_RETRY_MS = 15_000;

interface DiscoveryWatcher {
  /** Drains the runtime's event subscription. */
  cleanup: () => void;
  /** The held-open runtime (long-lived loopback/SSH for remote boxes). */
  runtime: RuntimeAdapter;
  leasedUntil: number;
  /**
   * Pending debounced sweep timer for this server. NEVER armed while a sweep
   * is in flight — during flight the only pending marker is `rerunPending`.
   */
  debounce: NodeJS.Timeout | null;
  /**
   * A sweep is queued/running for this server (through the per-server queue —
   * includes waiting behind a cron/operator pass). The backlog bound: at most
   * ONE sweep in flight plus ONE owed rerun; events during flight coalesce
   * into the rerun instead of stacking more full sweeps behind the queue
   * (serialization prevents overlap, it does not bound the backlog).
   */
  sweepInFlight: boolean;
  /**
   * ONE rerun owed: a transition landed while the sweep was in flight. Set
   * only while `sweepInFlight`, consumed (pressure-gated) when it settles.
   */
  rerunPending: boolean;
  /**
   * Self-expiry: armed per renewal, fires if nobody renews. Deliberately a
   * timer, not a check on the next sweep — the case that matters most is the
   * one where there is no next sweep (the job died or was removed).
   */
  expiry: NodeJS.Timeout;
  /** The org the subscription was armed under (sweeps need it). */
  organizationId: string;
}

const watchers = new Map<string, DiscoveryWatcher>();

/**
 * Shutdown fence: once set, renewals become no-ops (no renewal, no re-arm —
 * a sweep draining on the runner must not resurrect subscriptions) and every
 * live subscription drains. Wired from API shutdown BEFORE the job runner,
 * SSH pool, and database close, so watchers cannot schedule sweeps against
 * resources that are closing.
 */
let fenced = false;

function armExpiry(serverId: string, watcher: DiscoveryWatcher): NodeJS.Timeout {
  const timer = setTimeout(() => {
    errorDiagnostics.warn(
      "platform/engine/modules/discovery/discovery-watch",
      `[discovery-watch] watcher lease for ${serverId} expired; draining subscription`,
    );
    drainWatcher(serverId, watcher);
  }, LEASE_MS + 5_000);
  timer.unref?.();
  return timer;
}

/** Burst-coalesced sweep trigger: events schedule, the timer sweeps once.
 *
 *  Pressure-deferred, never dropped: when the gauge fires, the pending sweep
 *  re-arms at PRESSURE_RETRY_MS and retries — the event that requested this
 *  convergence is retained until it can run (drain still cancels it).
 *
 *  Backlog-bounded: a sweep already in flight never gets stacked behind.
 *  Events landing mid-flight coalesce into ONE owed rerun (started when the
 *  in-flight sweep settles, pressure-gated) — the per-server queue would
 *  serialize stacked sweeps, but serialization is not a bound, and
 *  convergence needs the LATEST state, not every intermediate pass.
 */
function scheduleSweep(serverId: string, watcher: DiscoveryWatcher, delayMs: number = DEBOUNCE_MS): void {
  if (watcher.sweepInFlight) {
    watcher.rerunPending = true;
    return;
  }
  if (watcher.debounce) clearTimeout(watcher.debounce);
  watcher.debounce = setTimeout(() => {
    watcher.debounce = null;
    // Advisory backpressure — the same gauge every background poller honors.
    // A fresh scan is docker lists + SSH vhost reads + cert probes: running it
    // under CPU/loop saturation competes with interactive traffic for nothing
    // (the recurring poll is the convergence backstop). The request is NOT
    // dropped: retain the pending sweep by re-arming at the retry cadence.
    if (isCpuSaturated() || isLoopSaturated()) {
      errorDiagnostics.warn(
        "platform/engine/modules/discovery/discovery-watch",
        `[discovery-watch] CPU/loop pressure; deferring the pending sweep for ${serverId}`,
      );
      scheduleSweep(serverId, watcher, PRESSURE_RETRY_MS);
      return;
    }
    startSweep(serverId, watcher);
  }, delayMs);
  watcher.debounce.unref?.();
}

/**
 * Run the FRESH-inventory sweep for one server, marked in flight for the
 * backlog bound. On settle, consume the owed rerun if any — identity-guarded
 * (a drained watcher schedules nothing: a re-armed replacement owns the key,
 * a disabled server gets no rerun — the poll remains its convergence path) —
 * and RECHECKING pressure first, exactly like a fresh event: a rerun landing
 * on a saturated box defers behind the retry cadence, still owed.
 */
function startSweep(serverId: string, watcher: DiscoveryWatcher): void {
  watcher.sweepInFlight = true;
  void trackBackgroundWork(
    sweepServerDiscovery(serverId, watcher.organizationId, { fresh: true })
      .catch((error) => {
        errorDiagnostics.warn(
          "platform/engine/modules/discovery/discovery-watch",
          `[discovery-watch] event-triggered sweep failed for ${serverId}: ${safeErrorMessage(error)}`,
        );
      })
      .finally(() => {
        watcher.sweepInFlight = false;
        if (watchers.get(serverId) !== watcher) return; // drained mid-flight
        if (!watcher.rerunPending) return;
        watcher.rerunPending = false;
        // Pressure recheck BEFORE the rerun (the reviewer's gate): the owed
        // work is retained — handed to the retry timer, never dropped.
        if (isCpuSaturated() || isLoopSaturated()) {
          errorDiagnostics.warn(
            "platform/engine/modules/discovery/discovery-watch",
            `[discovery-watch] CPU/loop pressure; deferring the pending sweep for ${serverId}`,
          );
          scheduleSweep(serverId, watcher, PRESSURE_RETRY_MS);
          return;
        }
        startSweep(serverId, watcher);
      }),
  );
}

async function armWatcher(serverId: string, organizationId: string): Promise<void> {
  const existing = watchers.get(serverId);
  if (existing) {
    existing.leasedUntil = Date.now() + LEASE_MS;
    clearTimeout(existing.expiry);
    existing.expiry = armExpiry(serverId, existing);
    return; // live subscription: just renew the lease
  }

  let runtime: RuntimeAdapter | undefined;
  try {
    runtime = await createServerDockerRuntime(serverId, organizationId);
    if (!runtime.watchContainerEvents || !runtime.supports("containerEvents")) {
      // Unsupported stream (cloud/bare/old edge): the poll alone is the design,
      // not a degradation to report.
      return;
    }
    const cleanup = await runtime.watchContainerEvents({
      onEvent: () => {
        const watcher = watchers.get(serverId);
        if (!watcher) return; // drained mid-burst
        scheduleSweep(serverId, watcher);
      },
      onClose: (err) => {
        // The runtime never self-reconnects; drop THIS instance (clearing its
        // stale expiry timer and runtime) and let the next sweep tick re-arm
        // (≤60s outage — that cadence is the backoff). The re-arm's own arming
        // sweep reads fresh inventory.
        const watcher = watchers.get(serverId);
        if (watcher) dropClosedWatcher(serverId, watcher);
        if (err) {
          errorDiagnostics.warn(
            "platform/engine/modules/discovery/discovery-watch",
            `[discovery-watch] event stream for ${serverId} closed: ${safeErrorMessage(err)}; will re-arm on the next sweep tick`,
          );
        }
      },
    });
    // The fence may have landed WHILE this setup was awaiting (shutdown
    // racing a sweep's renewal): recheck before registering, or one live
    // watcher with an undisposed runtime would survive the shutdown. Drain
    // the just-established subscription here; the finally below disposes the
    // runtime (the watcher was never registered).
    if (fenced) {
      void cleanup();
      return;
    }
    const watcher: DiscoveryWatcher = {
      cleanup,
      runtime,
      leasedUntil: Date.now() + LEASE_MS,
      debounce: null,
      sweepInFlight: false,
      rerunPending: false,
      expiry: undefined as unknown as NodeJS.Timeout,
      organizationId,
    };
    watcher.expiry = armExpiry(serverId, watcher);
    watchers.set(serverId, watcher);
    // A fresh subscription (boot, or reconnect after an outage) missed every
    // transition while it was down: sweep once, with fresh inventory.
    scheduleSweep(serverId, watcher);
  } catch (error) {
    errorDiagnostics.warn(
      "platform/engine/modules/discovery/discovery-watch",
      `[discovery-watch] could not arm event watcher for ${serverId}: ${safeErrorMessage(error)}`,
    );
  } finally {
    // The watch holds the runtime open (long-lived loopback/SSH for remote
    // boxes) — only dispose when the subscription could NOT be established.
    if (runtime && !watchers.has(serverId)) {
      await runtime.dispose?.().catch(() => {});
    }
  }
}

function drainWatcher(serverId: string, watcher: DiscoveryWatcher): void {
  if (watcher.debounce) clearTimeout(watcher.debounce);
  clearTimeout(watcher.expiry);
  try {
    watcher.cleanup();
  } catch (error) {
    errorDiagnostics.warn(
      "platform/engine/modules/discovery/discovery-watch",
      `[discovery-watch] cleanup failed for ${serverId}: ${safeErrorMessage(error)}`,
    );
  }
  void watcher.runtime.dispose?.().catch(() => {});
  // Identity guard: a re-armed replacement may already occupy this key (this
  // call can come from a stale expiry timer that outlived its instance).
  // Never drain the replacement.
  if (watchers.get(serverId) === watcher) watchers.delete(serverId);
}

/**
 * Drop a watcher whose STREAM CLOSED (its cleanup already ran — the contract
 * fires onClose at most once and not after cleanup). Clears the stale expiry
 * timer and disposes the held runtime, with the same identity guard: the old
 * instance must never delete or dispose the re-armed replacement.
 */
function dropClosedWatcher(serverId: string, watcher: DiscoveryWatcher): void {
  if (watcher.debounce) clearTimeout(watcher.debounce);
  clearTimeout(watcher.expiry);
  if (watchers.get(serverId) === watcher) watchers.delete(serverId);
  void watcher.runtime.dispose?.().catch(() => {});
}

/**
 * Renew (or arm) watcher subscriptions for the ENABLED servers; expire leases
 * for everything else. Called at the end of each sweep tick, so:
 *   - no startup hook needed — the first sweep arms;
 *   - a disabled/forgotten server's subscription expires itself within ~2.5min;
 *   - a dead stream re-arms on the next tick (the backoff cadence).
 *
 * `renewOnly` (pressure-skipped ticks): renew the LEASES of live
 * subscriptions and drain the disabled/expired — never ARM new ones. Arming
 * creates a runtime (an SSH/loopback setup); renewal of an existing
 * subscription is pure in-memory. A pressure-skipped tick therefore keeps
 * every live stream connected — skipped sweeps cannot cascade into lease
 * expiries and reconnect churn — while new subscriptions wait for a clean
 * tick. The enabled-set filter still applies: a disabled server is drained
 * even in renew-only mode, because disable must cancel out-of-band sweeps
 * regardless of pressure.
 */
export async function renewDiscoveryWatchers(
  enabledServerIds: string[],
  options?: { renewOnly?: boolean },
): Promise<void> {
  if (fenced) return; // shutdown: renewal would re-arm against closing resources
  const enabled = new Set(enabledServerIds);
  const now = Date.now();

  for (const serverId of enabled) {
    const existing = watchers.get(serverId);
    if (existing) {
      existing.leasedUntil = now + LEASE_MS;
      clearTimeout(existing.expiry);
      existing.expiry = armExpiry(serverId, existing);
      continue; // live subscription: just renew the lease
    }
    if (options?.renewOnly) continue; // pressure: no runtime setup; arm on a clean tick
    const server = await repos.server.get(serverId);
    if (!server?.organizationId) continue; // orphaned/tenant-less: poll alone, reported
    await armWatcher(serverId, server.organizationId);
  }

  const expired: string[] = [];
  for (const [serverId, watcher] of watchers) {
    if (!enabled.has(serverId) || watcher.leasedUntil <= now) {
      drainWatcher(serverId, watcher);
      expired.push(serverId);
    }
  }
  if (expired.length > 0) {
    errorDiagnostics.warn(
      "platform/engine/modules/discovery/discovery-watch",
      `[discovery-watch] expired watcher leases: ${expired.join(", ")}`,
    );
  }
}

/** Stop every watcher (job removal / tests). */
export function stopDiscoveryWatchers(): void {
  for (const [serverId, watcher] of [...watchers]) drainWatcher(serverId, watcher);
}

/**
 * The production shutdown entry: fence renewals FIRST (a sweep still draining
 * on the runner must not re-arm), then drain every subscription, pending
 * debounce, and held runtime. Call BEFORE the job runner, SSH manager, and
 * database close (apps/api/src/server.ts).
 */
export function fenceDiscoveryWatchers(): void {
  fenced = true;
  stopDiscoveryWatchers();
}

/** Clear the shutdown fence (tests; a fresh process is never fenced). */
export function unfenceDiscoveryWatchers(): void {
  fenced = false;
}

/** Test seam. */
export function discoveryWatcherCount(): number {
  return watchers.size;
}
