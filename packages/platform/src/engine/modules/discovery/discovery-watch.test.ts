import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RuntimeAdapter } from "@repo/adapters";

// ── Mocks (top-level handles; the mocked-module binding is never touched) ────

const state = {
  servers: {} as Record<string, { organizationId: string | null } | undefined>,
};

const serverRepo = {
  get: vi.fn(async (serverId: string) => state.servers[serverId]),
};

vi.mock("@repo/db", () => ({
  repos: { server: serverRepo },
}));

const sweep = vi.fn(async () => ({
  serverId: "srv_1",
  failed: [] as Array<"scan" | "reconcile" | "repair">,
}));

vi.mock("./discovery-sweep", () => ({ sweepServerDiscovery: sweep }));
vi.mock("../../lib/background-work", () => ({
  trackBackgroundWork: (p: Promise<unknown>) => p,
}));

const pressure = { cpu: false, loop: false };
vi.mock("../../lib/event-loop-pressure", () => ({
  isCpuSaturated: () => pressure.cpu,
  isLoopSaturated: () => pressure.loop,
}));

interface RuntimeFixture {
  runtime: RuntimeAdapter;
  events: Array<(event: unknown) => void>;
  cleanups: Array<() => void>;
  closed: Array<(err: Error | null) => void>;
}

function runtimeWithEvents(opts: { supported?: boolean } = {}): RuntimeFixture {
  const events: Array<(event: unknown) => void> = [];
  const closed: Array<(err: Error | null) => void> = [];
  const cleanups: Array<() => void> = [];
  const supported = opts.supported ?? true;
  const runtime = {
    supports: (cap: string) => (cap === "containerEvents" ? supported : false),
    watchContainerEvents:
      supported === false
        ? undefined
        : vi.fn(async (handlers: { onEvent: (event: unknown) => void; onClose: (err: Error | null) => void }) => {
            events.push(handlers.onEvent);
            closed.push(handlers.onClose);
            const cleanup = vi.fn();
            cleanups.push(cleanup);
            return cleanup;
          }),
    dispose: vi.fn(async () => {}),
  } as unknown as RuntimeAdapter;
  return { runtime, events, cleanups, closed };
}

const runtimeFixtures = new Map<string, RuntimeFixture>();

const runtimeGates = new Map<string, Promise<void>>();

vi.mock("../../lib/deployment-runtime", () => ({
  createServerDockerRuntime: vi.fn(async (serverId: string) => {
    const gate = runtimeGates.get(serverId);
    if (gate) await gate; // in-flight setup: the fixture is handed out only after release
    const fixture = runtimeFixtures.get(serverId);
    if (!fixture) throw new Error(`no runtime fixture for ${serverId}`);
    return fixture.runtime;
  }),
}));

const { renewDiscoveryWatchers, stopDiscoveryWatchers, fenceDiscoveryWatchers, unfenceDiscoveryWatchers, discoveryWatcherCount } =
  await import("./discovery-watch");

function enable(serverId: string, organizationId: string | null = "org_1", fixture?: RuntimeFixture) {
  state.servers[serverId] = { organizationId };
  runtimeFixtures.set(serverId, fixture ?? runtimeWithEvents());
  return runtimeFixtures.get(serverId)!;
}

beforeEach(() => {
  vi.clearAllMocks();
  unfenceDiscoveryWatchers(); // the fence test poisons later tests otherwise
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  state.servers = {};
  runtimeFixtures.clear();
  runtimeGates.clear();
  pressure.cpu = false;
  pressure.loop = false;
});

afterEach(() => {
  stopDiscoveryWatchers();
  vi.useRealTimers();
});

describe("renewDiscoveryWatchers", () => {
  it("arms a subscription for an enabled server on the first renewal (no startup hook needed)", async () => {
    const fixture = enable("srv_1");
    await renewDiscoveryWatchers(["srv_1"]);
    expect(fixture.runtime.watchContainerEvents).toHaveBeenCalledOnce();
    expect(discoveryWatcherCount()).toBe(1);
  });

  it("a renewal renews the lease instead of re-arming (one subscription per server)", async () => {
    const fixture = enable("srv_1");
    await renewDiscoveryWatchers(["srv_1"]);
    await renewDiscoveryWatchers(["srv_1"]);
    await renewDiscoveryWatchers(["srv_1"]);
    expect(fixture.runtime.watchContainerEvents).toHaveBeenCalledOnce();
  });

  it("an unsupported event stream is simply absent — the poll alone runs, no error", async () => {
    enable("srv_1", "org_1", runtimeWithEvents({ supported: false }));
    await renewDiscoveryWatchers(["srv_1"]);
    expect(discoveryWatcherCount()).toBe(0);
  });

  it("a tenant-less or missing server row never arms", async () => {
    enable("srv_1", null);
    state.servers["srv_2"] = undefined;
    runtimeFixtures.set("srv_2", runtimeWithEvents());
    await renewDiscoveryWatchers(["srv_1", "srv_2"]);
    expect(discoveryWatcherCount()).toBe(0);
  });

  it("coalesces an event burst into ONE debounced sweep", async () => {
    enable("srv_1");
    await renewDiscoveryWatchers(["srv_1"]);
    const [onEvent] = runtimeFixtures.get("srv_1")!.events;
    onEvent({ action: "die" });
    onEvent({ action: "kill" });
    onEvent({ action: "stop" });
    await vi.advanceTimersByTimeAsync(1_400);
    expect(sweep).not.toHaveBeenCalled(); // still inside the debounce window
    await vi.advanceTimersByTimeAsync(200);
    expect(sweep).toHaveBeenCalledExactlyOnceWith("srv_1", "org_1", { fresh: true });
  });

  it("an onClose error drops the watcher and the next renewal re-arms it (the 60s tick is the backoff)", async () => {
    const fixture = enable("srv_1");
    await renewDiscoveryWatchers(["srv_1"]);
    const [onClose] = fixture.closed;
    onClose(new Error("ssh dropped"));
    expect(discoveryWatcherCount()).toBe(0);
    await renewDiscoveryWatchers(["srv_1"]);
    expect(fixture.runtime.watchContainerEvents).toHaveBeenCalledTimes(2);
    expect(discoveryWatcherCount()).toBe(1);
  });

  it("a closed watcher's STALE expiry timer cannot drain its re-armed replacement", async () => {
    // P2: the old instance's expiry timer must be cleared on close AND guarded
    // by instance identity — after reconnect, the old timer firing (t≈155s)
    // must not delete/dispose the replacement (armed at t≈100s, expiring
    // t≈255s). Without the clear+guard, the stale timer kills the replacement.
    const fixture = enable("srv_1");
    await renewDiscoveryWatchers(["srv_1"]);
    await vi.advanceTimersByTimeAsync(100_000); // the old subscription ages
    const [onClose] = fixture.closed;
    onClose(new Error("ssh dropped")); // old expiry timer cleared here
    await renewDiscoveryWatchers(["srv_1"]); // replacement armed at t≈100s
    const replacementCleanup = fixture.cleanups[1];
    await vi.advanceTimersByTimeAsync(60_000); // t≈160s: the OLD deadline passed
    expect(discoveryWatcherCount()).toBe(1); // the replacement survives
    // The closed instance is torn down WITHOUT cleanup() (its stream already
    // ended — onClose is mutually exclusive with cleanup per the contract);
    // its runtime dispose is the teardown evidence.
    expect(fixture.runtime.dispose).toHaveBeenCalledTimes(1); // only the closed instance's runtime
    expect(replacementCleanup).not.toHaveBeenCalled(); // the replacement's subscription is live
    void replacementCleanup;
  });

  it("closing disposes the closed instance's runtime (the held SSH/loopback is not leaked)", async () => {
    const fixture = enable("srv_1");
    await renewDiscoveryWatchers(["srv_1"]);
    const [onClose] = fixture.closed;
    onClose(new Error("transport gone"));
    expect(fixture.runtime.dispose).toHaveBeenCalledTimes(1);
  });

  it("event-triggered sweeps read FRESH inventory, never the poll's cached state", async () => {
    enable("srv_1");
    await renewDiscoveryWatchers(["srv_1"]);
    const [onEvent] = runtimeFixtures.get("srv_1")!.events;
    onEvent({ action: "die" });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(sweep).toHaveBeenCalledWith("srv_1", "org_1", { fresh: true });
  });

  it("a sweep firing under CPU pressure is DEFERRED and RETAINED — it sweeps fresh once the gauge clears", async () => {
    // P2: a bare pressure skip would DROP the event that requested this
    // convergence (a container just stopped — its vhost must be retained).
    // The pending sweep must re-arm and retry until the gauge clears.
    enable("srv_1");
    await renewDiscoveryWatchers(["srv_1"]);
    const [onEvent] = runtimeFixtures.get("srv_1")!.events;
    pressure.cpu = true;
    onEvent({ action: "die" });
    await vi.advanceTimersByTimeAsync(2_000); // the burst debounce fires into the gauge
    expect(sweep).not.toHaveBeenCalled(); // deferred, not swept
    await vi.advanceTimersByTimeAsync(15_000); // a retry cadence later, still saturated
    expect(sweep).not.toHaveBeenCalled(); // STILL retained, still pending
    pressure.cpu = false;
    await vi.advanceTimersByTimeAsync(15_000); // the next retry finds a quiet process
    expect(sweep).toHaveBeenCalledExactlyOnceWith("srv_1", "org_1", { fresh: true });
  });

  it("an event during a pressure deferral still coalesces into ONE pending sweep", async () => {
    enable("srv_1");
    await renewDiscoveryWatchers(["srv_1"]);
    const [onEvent] = runtimeFixtures.get("srv_1")!.events;
    pressure.loop = true;
    onEvent({ action: "die" });
    await vi.advanceTimersByTimeAsync(2_000); // deferred; a retry is pending
    onEvent({ action: "stop" }); // a fresh transition resets the debounce
    await vi.advanceTimersByTimeAsync(1_400);
    expect(sweep).not.toHaveBeenCalled(); // still inside the reset debounce window
    pressure.loop = false;
    await vi.advanceTimersByTimeAsync(200);
    expect(sweep).toHaveBeenCalledExactlyOnceWith("srv_1", "org_1", { fresh: true });
  });

  it("an event burst during an in-flight sweep coalesces into ONE rerun, not a stacked queue entry", async () => {
    // P2 backlog bound: the per-server queue serializes sweeps, but
    // serialization is not a bound — every burst during flight used to arm
    // another debounce and enqueue another FULL sweep behind it. Events
    // during flight must coalesce into the single owed rerun.
    enable("srv_1");
    let releaseSweep: ((value: { serverId: string; failed: Array<"scan" | "reconcile" | "repair"> }) => void) | undefined;
    const gated = new Promise<{ serverId: string; failed: Array<"scan" | "reconcile" | "repair"> }>((resolve) => {
      releaseSweep = resolve;
    });
    sweep.mockImplementationOnce(() => gated); // hold sweep #1 in flight
    await renewDiscoveryWatchers(["srv_1"]); // arming schedules the connect sweep
    const [onEvent] = runtimeFixtures.get("srv_1")!.events;
    await vi.advanceTimersByTimeAsync(2_000); // sweep #1 starts (gated, in the air)
    expect(sweep).toHaveBeenCalledTimes(1);
    onEvent({ action: "die" });
    onEvent({ action: "stop" }); // a burst lands mid-flight
    await vi.advanceTimersByTimeAsync(10_000);
    expect(sweep).toHaveBeenCalledTimes(1); // coalesced into the owed rerun — nothing stacked
    releaseSweep!({ serverId: "srv_1", failed: [] }); // sweep #1 settles
    await vi.advanceTimersByTimeAsync(1); // the finally consumes the rerun (pressure clear → immediate)
    expect(sweep).toHaveBeenCalledTimes(2); // exactly ONE rerun for the whole burst
    await vi.advanceTimersByTimeAsync(30_000); // no hidden follow-up timer
    expect(sweep).toHaveBeenCalledTimes(2);
  });

  it("the owed rerun RECHECKS pressure: a saturated box defers it, retained, until the gauge clears", async () => {
    enable("srv_1");
    let releaseSweep: ((value: { serverId: string; failed: Array<"scan" | "reconcile" | "repair"> }) => void) | undefined;
    const gated = new Promise<{ serverId: string; failed: Array<"scan" | "reconcile" | "repair"> }>((resolve) => {
      releaseSweep = resolve;
    });
    sweep.mockImplementationOnce(() => gated);
    await renewDiscoveryWatchers(["srv_1"]);
    const [onEvent] = runtimeFixtures.get("srv_1")!.events;
    await vi.advanceTimersByTimeAsync(2_000); // sweep #1 in flight
    onEvent({ action: "die" }); // rerun owed
    pressure.cpu = true;
    releaseSweep!({ serverId: "srv_1", failed: [] }); // sweep #1 settles INTO saturation
    await vi.advanceTimersByTimeAsync(1);
    expect(sweep).toHaveBeenCalledTimes(1); // rerun deferred before starting
    await vi.advanceTimersByTimeAsync(14_000);
    expect(sweep).toHaveBeenCalledTimes(1); // still retained inside the retry window
    pressure.cpu = false;
    await vi.advanceTimersByTimeAsync(1_500);
    expect(sweep).toHaveBeenCalledTimes(2); // the owed rerun finally runs — fresh
    expect(sweep).toHaveBeenLastCalledWith("srv_1", "org_1", { fresh: true });
  });

  it("a drained watcher's in-flight sweep schedules no rerun (a stale instance never schedules work)", async () => {
    // Disable/forget (or a fence) mid-flight: the in-flight sweep self-gates
    // on enabled discovery; its completion must not resurrect work for a
    // drained key — and never for a re-armed replacement (stale org id).
    enable("srv_1");
    let releaseSweep: ((value: { serverId: string; failed: Array<"scan" | "reconcile" | "repair"> }) => void) | undefined;
    const gated = new Promise<{ serverId: string; failed: Array<"scan" | "reconcile" | "repair"> }>((resolve) => {
      releaseSweep = resolve;
    });
    sweep.mockImplementationOnce(() => gated);
    await renewDiscoveryWatchers(["srv_1"]);
    const [onEvent] = runtimeFixtures.get("srv_1")!.events;
    await vi.advanceTimersByTimeAsync(2_000); // sweep #1 in flight
    onEvent({ action: "die" }); // rerun owed
    stopDiscoveryWatchers(); // drained mid-flight
    releaseSweep!({ serverId: "srv_1", failed: [] });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(sweep).toHaveBeenCalledTimes(1); // the owed rerun died with the watcher
  });

  it("arming after a reconnect triggers one fresh sweep too (the stream missed transitions)", async () => {
    const fixture = enable("srv_1");
    await renewDiscoveryWatchers(["srv_1"]);
    const [onClose] = fixture.closed;
    onClose(new Error("ssh dropped"));
    sweep.mockClear();
    await renewDiscoveryWatchers(["srv_1"]); // reconnect / re-arm
    await vi.advanceTimersByTimeAsync(2_000); // the arm sweep debounce
    expect(sweep).toHaveBeenCalledTimes(1);
    expect(sweep).toHaveBeenCalledWith("srv_1", "org_1", { fresh: true });
    void fixture;
  });

  it("a fence landing during in-flight SETUP drains the just-built subscription and never registers it", async () => {
    // P2: armWatcher awaited its runtime/stream setup without rechecking the
    // fence, so a shutdown racing a sweep's renewal left ONE live watcher with
    // an undisposed runtime. The fence is rechecked after the awaited setup.
    let releaseSetup: (() => void) | undefined;
    const gated = new Promise<void>((resolve) => {
      releaseSetup = resolve;
    });
    const fixture = enable("srv_1");
    runtimeGates.set("srv_1", gated);
    const renewal = renewDiscoveryWatchers(["srv_1"]); // arm starts, setup gated
    fenceDiscoveryWatchers(); // shutdown lands mid-setup
    releaseSetup!();
    await renewal;
    // Not registered, subscription drained immediately, runtime disposed once
    // (the never-registered watcher's finally path).
    expect(discoveryWatcherCount()).toBe(0);
    expect(fixture.cleanups[0]).toHaveBeenCalledOnce();
    expect(fixture.runtime.dispose).toHaveBeenCalledTimes(1);
    // The fence holds: a later renewal must not re-arm against closing resources.
    runtimeGates.delete("srv_1");
    await renewDiscoveryWatchers(["srv_1"]);
    expect(fixture.runtime.watchContainerEvents).toHaveBeenCalledTimes(1);
    expect(discoveryWatcherCount()).toBe(0);
  });

  it("fenceDiscoveryWatchers drains everything and renewal becomes a no-op", async () => {
    const fixture = enable("srv_1");
    await renewDiscoveryWatchers(["srv_1"]);
    fenceDiscoveryWatchers();
    expect(discoveryWatcherCount()).toBe(0);
    expect(fixture.cleanups[0]).toHaveBeenCalledOnce();
    expect(fixture.runtime.dispose).toHaveBeenCalledTimes(1);
    // A renewal after the fence must NOT re-arm (a draining sweep must not
    // resurrect subscriptions against closing resources).
    await renewDiscoveryWatchers(["srv_1"]);
    expect(fixture.runtime.watchContainerEvents).toHaveBeenCalledTimes(1);
    expect(discoveryWatcherCount()).toBe(0);
  });

  it("a lease nobody renews expires itself and drains the subscription + runtime", async () => {
    const fixture = enable("srv_1");
    await renewDiscoveryWatchers(["srv_1"]);
    await vi.advanceTimersByTimeAsync(160_000); // past LEASE_MS + margin: the self-expiry fires
    expect(discoveryWatcherCount()).toBe(0);
    expect(fixture.cleanups[0]).toHaveBeenCalledOnce();
    expect(fixture.runtime.dispose).toHaveBeenCalledOnce();
  });

  it("a server that left the enabled set expires on the next renewal", async () => {
    const fixture = enable("srv_1");
    await renewDiscoveryWatchers(["srv_1"]);
    await renewDiscoveryWatchers([]); // discovery disabled meanwhile
    expect(discoveryWatcherCount()).toBe(0);
    expect(fixture.cleanups[0]).toHaveBeenCalledOnce();
  });

  it("a renew-only renewal never arms (a pressure-skipped tick sets up no runtime)", async () => {
    const fixture = enable("srv_1");
    await renewDiscoveryWatchers(["srv_1"], { renewOnly: true });
    expect(fixture.runtime.watchContainerEvents).not.toHaveBeenCalled();
    expect(discoveryWatcherCount()).toBe(0);
  });

  it("a renew-only renewal keeps a live lease alive past its expiry (skipped sweeps cannot cascade into reconnects)", async () => {
    // The reconnect-churn regression: if pressure-skipped ticks skipped the
    // lease renewal too, ~3 skipped minutes would expire every subscription
    // (lease 150s vs the 60s tick) — dropping each stream and reconnecting,
    // with a fresh sweep per re-arm, exactly as pressure cleared.
    const fixture = enable("srv_1");
    await renewDiscoveryWatchers(["srv_1"]); // armed on a clean tick
    await vi.advanceTimersByTimeAsync(100_000); // the subscription ages toward its ~155s expiry
    pressure.cpu = true;
    await renewDiscoveryWatchers(["srv_1"], { renewOnly: true }); // the skipped tick renews in-memory
    expect(fixture.runtime.watchContainerEvents).toHaveBeenCalledOnce(); // no re-arm
    await vi.advanceTimersByTimeAsync(60_000); // t≈160s: past the ORIGINAL deadline
    expect(discoveryWatcherCount()).toBe(1); // the renewal extended the lease — still connected
    expect(fixture.cleanups[0]).not.toHaveBeenCalled();
  });

  it("a renew-only renewal still drains a server that left the enabled set (disable cancels under pressure too)", async () => {
    const fixture = enable("srv_1");
    await renewDiscoveryWatchers(["srv_1"]);
    await renewDiscoveryWatchers([], { renewOnly: true }); // disabled during a pressure skip
    expect(discoveryWatcherCount()).toBe(0);
    expect(fixture.cleanups[0]).toHaveBeenCalledOnce();
  });
});

describe("stopDiscoveryWatchers", () => {
  it("drains every subscription and pending debounce", async () => {
    enable("srv_1");
    enable("srv_2");
    await renewDiscoveryWatchers(["srv_1", "srv_2"]);
    const [onEvent] = runtimeFixtures.get("srv_1")!.events;
    onEvent({ action: "die" }); // pending debounced sweep
    stopDiscoveryWatchers();
    expect(discoveryWatcherCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(sweep).not.toHaveBeenCalled(); // the pending burst died with the watcher
  });
});
