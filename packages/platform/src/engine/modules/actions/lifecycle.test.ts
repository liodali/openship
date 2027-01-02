import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  tick: vi.fn(),
  sync: vi.fn(),
  runners: vi.fn(),
  probe: vi.fn(),
  unsettled: vi.fn(),
  pending: vi.fn(),
  sessions: vi.fn(),
}));
vi.mock("@repo/db", () => ({
  repos: {
    actions: {
      unsettledRunCount: state.unsettled,
      runnerSessions: state.sessions,
      pendingActionDeploymentCount: state.pending,
      pruneDeliveries: async () => {},
      pruneRuns: async () => {},
      settleGitHubObserverDeliveries: async () => 0,
    },
  },
}));
vi.mock("../../native/execution-policy", () => ({ nativeJobsEnabled: () => true }));
vi.mock("../../lib/background-work", () => ({
  trackBackgroundWork: (work: Promise<void>) => work,
}));
vi.mock("./deployment-gate", () => ({ actionDeploymentController: { tick: async () => {} } }));
vi.mock("./execution", () => ({ actionController: { tick: state.tick } }));
vi.mock("./github-sync", () => ({ reconcileGitHubWorkflows: state.sync }));
vi.mock("./github-runners", () => ({ reconcileGitHubRunners: state.runners }));
vi.mock("./cloud-runner", () => ({ ensureConfiguredActionPools: async () => {} }));
vi.mock("./triggers", () => ({
  dispatchActionSchedules: async () => {},
  actionWebhookInbox: { tick: async () => {} },
}));
vi.mock("./storage", () => ({ actionStorageProtocol: () => ({ sweep: async () => {} }) }));
vi.mock("./runner.service", () => ({ probeActionRunnerSweep: state.probe }));
// The pressure gauges keep process-lifetime unref'd timers; stub them so the
// quiescence assertions below count only the controller's own timers.
vi.mock("../../lib/event-loop-pressure", () => ({
  isLoopSaturated: () => false,
  isCpuSaturated: () => false,
  eventLoopLagMaxMs: () => 0,
  processCpuLoad: () => 0,
}));

beforeEach(async () => {
  vi.resetModules();
  vi.resetAllMocks();
  state.sessions.mockResolvedValue([]);
  state.probe.mockResolvedValue({ probed: 0, failed: 0 });
  // Keep the cold module transform outside the fake-clock shutdown assertion.
  await import("./lifecycle");
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("Actions controller shutdown", () => {
  async function running() {
    let finish!: () => void;
    state.tick.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const lifecycle = await import("./lifecycle");
    lifecycle.startActionController();
    await vi.advanceTimersByTimeAsync(0);
    await vi.dynamicImportSettled();
    expect(state.tick).toHaveBeenCalledOnce();
    return { lifecycle, finish };
  }

  it("keeps admission and requested refreshes running during backfill and drains all loops", async () => {
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    state.sync.mockImplementation((_signal, requested) => requested ? undefined : blocked);
    const lifecycle = await import("./lifecycle");
    lifecycle.startActionController();
    await vi.advanceTimersByTimeAsync(0);
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(6000);
    await vi.dynamicImportSettled();
    const stopping = lifecycle.stopActionController();
    release();
    await stopping;
    expect(state.runners.mock.calls.length).toBeGreaterThan(1);
    expect(state.sync.mock.calls.filter(([, requested]) => !requested)).toHaveLength(1);
    expect(state.sync.mock.calls.filter(([, requested]) => requested).length).toBeGreaterThan(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("waits for runner inspection without starting overlapping sweeps", async () => {
    let finish!: () => void;
    state.runners.mockImplementation(() => new Promise<void>((resolve) => { finish = resolve; }));
    const lifecycle = await import("./lifecycle");
    lifecycle.startActionController();
    await vi.advanceTimersByTimeAsync(0);
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(9000);
    await vi.dynamicImportSettled();
    expect(state.runners).toHaveBeenCalledOnce();
    let stopped = false;
    const stopping = lifecycle.stopActionController().then(() => { stopped = true; });
    await vi.advanceTimersByTimeAsync(1);
    expect(stopped).toBe(false);
    finish();
    await stopping;
    expect(vi.getTimerCount()).toBe(0);
  });

  it("bounds process shutdown, stops admission, and leaves the remote execution for recovery", async () => {
    const { lifecycle, finish } = await running();
    let stopped = false;
    const stopping = lifecycle.stopActionController(500).then(() => {
      stopped = true;
    });
    expect(state.tick.mock.calls[0]![0].aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(499);
    expect(stopped).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await stopping;
    finish();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(state.tick).toHaveBeenCalledOnce();
  });

  it("waits for full quiescence during an instance move", async () => {
    const { lifecycle, finish } = await running();
    let stopped = false;
    const stopping = lifecycle.stopActionController().then(() => {
      stopped = true;
    });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(stopped).toBe(false);
    finish();
    await stopping;
    expect(stopped).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("refuses to move active executions or pending cleanup", async () => {
    const { assertActionsTransferReady } = await import("./lifecycle");
    state.unsettled.mockResolvedValue(1);
    await expect(assertActionsTransferReady()).rejects.toMatchObject({
      code: "ACTIONS_INSTANCE_MOVE_BUSY",
    });
    state.unsettled.mockResolvedValue(0);
    state.pending.mockResolvedValue(1);
    await expect(assertActionsTransferReady()).rejects.toMatchObject({
      code: "ACTIONS_INSTANCE_MOVE_BUSY",
    });
    state.pending.mockResolvedValue(0);
    state.sessions.mockResolvedValue([{ id: "github-session", state: "stopping" }]);
    await expect(assertActionsTransferReady()).rejects.toMatchObject({
      code: "ACTIONS_INSTANCE_MOVE_BUSY",
    });
    state.sessions.mockResolvedValue([]);
    await expect(assertActionsTransferReady()).resolves.toBeUndefined();
  });
});

describe("Runner heartbeat scheduling", () => {
  it("schedules the sweep at start and holds the five-minute cadence", async () => {
    const lifecycle = await import("./lifecycle");
    lifecycle.startActionController();
    await vi.advanceTimersByTimeAsync(0);
    await vi.dynamicImportSettled();
    // The first pass probes immediately: checkedAt must be fresh from boot,
    // not five minutes stale on an idle estate.
    expect(state.probe).toHaveBeenCalledOnce();

    // Four minutes of controller passes (~3s apart) stay inside one window.
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    await vi.dynamicImportSettled();
    expect(state.probe).toHaveBeenCalledOnce();

    // Crossing the five-minute boundary fires exactly one more sweep — every
    // intervening 3s pass finds the gate closed.
    await vi.advanceTimersByTimeAsync(90_000);
    await vi.dynamicImportSettled();
    expect(state.probe).toHaveBeenCalledTimes(2);

    // The cadence repeats: a full window later, exactly one more sweep.
    await vi.advanceTimersByTimeAsync(5 * 60_000 + 30_000);
    await vi.dynamicImportSettled();
    expect(state.probe).toHaveBeenCalledTimes(3);
  });

  it("never overlaps sweeps and stops scheduling them on shutdown", async () => {
    let release!: () => void;
    state.probe.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const lifecycle = await import("./lifecycle");
    lifecycle.startActionController();
    await vi.advanceTimersByTimeAsync(0);
    await vi.dynamicImportSettled();
    expect(state.probe).toHaveBeenCalledOnce();

    // The first sweep is still out probing; ten minutes of controller ticks
    // must never start a second, overlapping sweep.
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    await vi.dynamicImportSettled();
    expect(state.probe).toHaveBeenCalledOnce();

    // Shutdown waits for the in-flight sweep to finish...
    let stopped = false;
    const stopping = lifecycle.stopActionController().then(() => {
      stopped = true;
    });
    await vi.advanceTimersByTimeAsync(1);
    expect(stopped).toBe(false);
    release();
    await stopping;
    // ...then no timer survives, and no further sweep ever fires.
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(state.probe).toHaveBeenCalledOnce();
  });
});
