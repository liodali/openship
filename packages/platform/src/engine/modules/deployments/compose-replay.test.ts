import { describe, expect, it } from "vitest";
import { composeReplayScope } from "./compose-replay";
import type { DeployableService } from "../../lib/deployable-service";

function svc(name: string, image: string): DeployableService {
  // Only the fields composeReplayScope and syncFromCompose's name key touch.
  return { name, image } as DeployableService;
}

// The project's rows: three compose services with their row ids.
const rows = [
  { id: "svc_api", name: "api" },
  { id: "svc_db", name: "db" },
  { id: "svc_worker", name: "worker" },
];

// A snapshot taken at admission: every compose row of the project.
const snapshot = [svc("api", "api:2"), svc("db", "db:2"), svc("worker", "worker:2")];

describe("composeReplayScope", () => {
  it("replays only the services this deployment deploys", () => {
    // The incident: a rollout of db replayed api's row from before api's
    // rollout had written, erasing api's fresh edit.
    const replay = composeReplayScope(snapshot, ["svc_db"], rows);
    expect(replay.map((s) => s.name)).toEqual(["db"]);
  });

  it("replays several targets when the deploy names several", () => {
    const replay = composeReplayScope(snapshot, ["svc_api", "svc_worker"], rows);
    expect(replay.map((s) => s.name)).toEqual(["api", "worker"]);
  });

  it("ignores target ids that name no current row", () => {
    expect(composeReplayScope(snapshot, ["svc_gone"], rows)).toEqual([]);
    // Mixed: the known target still replays.
    const replay = composeReplayScope(snapshot, ["svc_gone", "svc_db"], rows);
    expect(replay.map((s) => s.name)).toEqual(["db"]);
  });

  it("resolves targets by row id, matching by name like syncFromCompose", () => {
    // A service renamed after admission: its row id still targets it under
    // its NEW name, so its row is replayed (the name is the storage key).
    const renamed = [{ id: "svc_db", name: "db-renamed" }];
    const replay = composeReplayScope([svc("db-renamed", "db:2")], ["svc_db"], renamed);
    expect(replay.map((s) => s.name)).toEqual(["db-renamed"]);
  });

  it("never replays a snapshot row that no target names", () => {
    const replay = composeReplayScope(snapshot, ["svc_api"], rows);
    expect(replay.some((s) => s.name === "db" || s.name === "worker")).toBe(false);
  });
});
