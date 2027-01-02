import { beforeEach, describe, expect, it, vi } from "vitest";

const mock = vi.hoisted(() => ({
  list: vi.fn(),
  record: vi.fn(),
  execution: vi.fn(),
  exec: vi.fn(),
  probe: vi.fn(),
}));
vi.mock("@repo/db", () => ({
  repos: {
    actions: {
      listServerRunnerDestinations: mock.list,
      recordRunnerProbe: mock.record,
    },
  },
}));
// Only the heavy probes are replaced: the sweep must exercise the REAL
// `probeActionRunnerReachability` so these tests see the exact command it runs.
vi.mock("@repo/adapters", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@repo/adapters")>()),
  probeActionCapabilities: mock.probe,
  ensureDockerEmulation: vi.fn(),
}));
vi.mock("../../lib/server-execution", () => ({ withServerExecution: mock.execution }));
vi.mock("../jobs/job-access", () => ({ assertJobServersWritable: async () => {} }));
vi.mock("./access", () => ({ authorizeActionRunners: async () => {} }));

import { probeActionRunnerSweep } from "./runner.service";

/** Route each destination's work through a stub executor that records commands. */
function execThroughStub() {
  mock.execution.mockImplementation(
    async (_org: string, _serverId: string, work: (executor: unknown) => Promise<unknown>) =>
      work({ exec: mock.exec }),
  );
}

describe("runner heartbeat sweep", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mock.record.mockResolvedValue({});
  });

  it("heartbeats reachability only — never the capability probe or a container", async () => {
    mock.list.mockResolvedValue([
      { id: "r1", organizationId: "org", serverId: "s1", name: "One" },
      { id: "r2", organizationId: "org", serverId: "s2", name: "Two" },
    ]);
    mock.exec.mockResolvedValue("");
    execThroughStub();

    const result = await probeActionRunnerSweep();

    expect(result).toEqual({ probed: 2, failed: 0 });
    // The full capability probe would start a temporary CPU-emulation test
    // container on every docker destination, per five-minute pass. The
    // heartbeat must never invoke it.
    expect(mock.probe).not.toHaveBeenCalled();
    for (const [command] of mock.exec.mock.calls) {
      expect(String(command)).not.toContain("docker");
    }
    // Liveness is recorded without rewriting stored capabilities: the omitted
    // key is skipped by the update, so setup/explicit-refresh data survives.
    expect(mock.record).toHaveBeenCalledTimes(2);
    for (const [, id, data] of mock.record.mock.calls) {
      expect(id.startsWith("r")).toBe(true);
      expect(data).toEqual(expect.objectContaining({ error: null }));
      expect(data.checkedAt).toBeInstanceOf(Date);
      expect(data).not.toHaveProperty("capabilities");
    }
  });

  it("records the failure on the runner row and keeps sweeping", async () => {
    mock.list.mockResolvedValue([
      { id: "r1", organizationId: "org", serverId: "s1", name: "One" },
      { id: "r2", organizationId: "org", serverId: "s2", name: "Two" },
    ]);
    mock.exec.mockRejectedValueOnce(new Error("SSH unreachable")).mockResolvedValue("");
    execThroughStub();

    const result = await probeActionRunnerSweep();

    expect(result).toEqual({ probed: 2, failed: 1 });
    const failed = mock.record.mock.calls.find(([, id]) => id === "r1")![2];
    expect(failed.error).toContain("SSH unreachable");
    // Null capabilities bench the unreachable runner in actionRunnerMismatch
    // until the next healthy pass restores its stored capabilities.
    expect(failed.capabilities).toBeNull();
    expect(failed.checkedAt).toBeInstanceOf(Date);
    expect(mock.record).toHaveBeenCalledTimes(2);
    // The reachable runner keeps its stored capabilities — the heartbeat never
    // derives them.
    const healthy = mock.record.mock.calls.find(([, id]) => id === "r2")![2];
    expect(healthy).not.toHaveProperty("capabilities");
    expect(mock.probe).not.toHaveBeenCalled();
  });
});
