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

const capabilities = {
  os: "linux",
  architecture: "x64",
  docker: true,
  git: true,
  node: true,
  distribution: "ubuntu",
  version: "22.04",
} as const;

describe("runner heartbeat sweep", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mock.record.mockResolvedValue({});
  });

  it("heartbeats reachability only — never the capability probe or a container", async () => {
    mock.list.mockResolvedValue([
      { id: "r1", organizationId: "org", serverId: "s1", name: "One", capabilities },
      { id: "r2", organizationId: "org", serverId: "s2", name: "Two", capabilities },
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
      { id: "r1", organizationId: "org", serverId: "s1", name: "One", capabilities },
      { id: "r2", organizationId: "org", serverId: "s2", name: "Two", capabilities },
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

  it("restores benched capabilities on recovery — a benched runner is schedulable again", async () => {
    const benched = {
      id: "r1",
      organizationId: "org",
      serverId: "s1",
      name: "One",
      capabilities: null,
    };
    mock.list.mockResolvedValue([benched]);
    // Pass 1: benched destination, full probe fails — stays benched. (A benched
    // row takes the recovery branch, so the FULL probe is the failing seam.)
    mock.probe.mockRejectedValueOnce(new Error("SSH unreachable"));
    execThroughStub();
    await probeActionRunnerSweep();
    expect(mock.probe).toHaveBeenCalledTimes(1);
    expect(mock.record.mock.calls[0]![2].capabilities).toBeNull();
    expect(mock.record.mock.calls[0]![2].error).toContain("SSH unreachable");

    // Pass 2: the destination answers again, but capabilities are still gone.
    // A lightweight pass would clear the error yet leave the runner rejected
    // forever (actionRunnerMismatch(null) benches it) — the heartbeat must
    // re-run the FULL probe to restore admission.
    mock.probe.mockResolvedValue(capabilities);
    await probeActionRunnerSweep();
    expect(mock.probe).toHaveBeenCalledTimes(2); // recovery ran the full probe
    const recovered = mock.record.mock.calls[1]![2];
    expect(recovered.capabilities).toEqual(capabilities);
    expect(recovered.error).toBeNull();
    expect(recovered.checkedAt).toBeInstanceOf(Date);

    // Pass 3: capabilities exist — the heartbeat is lightweight again.
    mock.list.mockResolvedValue([{ ...benched, capabilities }]);
    await probeActionRunnerSweep();
    expect(mock.probe).toHaveBeenCalledTimes(2); // no further full probes
    expect(mock.record.mock.calls[2]![2]).not.toHaveProperty("capabilities");
    expect(mock.record.mock.calls[2]![2]).toEqual(expect.objectContaining({ error: null }));
  });

  it("a failed recovery stays failed — the full probe error is recorded like any other", async () => {
    mock.list.mockResolvedValue([
      { id: "r1", organizationId: "org", serverId: "s1", name: "One", capabilities: null },
    ]);
    mock.probe.mockRejectedValue(new Error("uname: not found"));
    execThroughStub();

    const result = await probeActionRunnerSweep();

    expect(result).toEqual({ probed: 1, failed: 1 });
    const data = mock.record.mock.calls[0]![2];
    expect(data.error).toContain("uname: not found");
    expect(data.capabilities).toBeNull();
    expect(data.checkedAt).toBeInstanceOf(Date);
  });
});
