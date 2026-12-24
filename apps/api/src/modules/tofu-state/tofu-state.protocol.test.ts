/**
 * The `http` backend protocol contract, tested against a fake store: status
 * codes, bodies, and the lock dance are what OpenTofu relies on, so they are
 * pinned here — the real store's atomicity is exercised in production, where
 * two clients can actually race.
 */

import { describe, expect, it, vi, beforeEach } from "vitest";
import { Hono } from "hono";

/* Upstream's hardened env guard refuses to boot docker-mode without an
 * INTERNAL_TOKEN; stub it before the controller (and its env import) load. */
vi.hoisted(() => {
  process.env.INTERNAL_TOKEN = "tofu-state-protocol-test-internal-token-000000";
});

/* The store: the smallest thing that behaves like the repo. Hoisted because
 * vi.mock's factory is evaluated before the file's imports. */
const store = vi.hoisted(() => ({
  row: null as null | { projectId: string; data: string | null; lockId: string | null; lockInfo: string | null },
  getState: vi.fn(),
  updateState: vi.fn(),
  acquireLock: vi.fn(),
  releaseLock: vi.fn(),
}));

function resetStore() {
  store.row = null;
  store.getState.mockImplementation(async () => store.row);
  store.updateState.mockImplementation(async (projectId: string, data: string) => {
    store.row = { ...(store.row ?? { projectId, lockId: null, lockInfo: null }), projectId, data };
    return store.row;
  });
  store.acquireLock.mockImplementation(async (projectId: string, lockId: string, lockInfo: string) => {
    if (store.row?.lockId === lockId) return { acquired: true, holder: null };
    if (!store.row || store.row.lockId === null) {
      store.row = { ...(store.row ?? { projectId, data: null }), projectId, lockId, lockInfo };
      return { acquired: true, holder: null };
    }
    return { acquired: false, holder: { lockId: store.row.lockId, lockInfo: store.row.lockInfo } };
  });
  store.releaseLock.mockImplementation(async (projectId: string, lockId: string) => {
    if (store.row?.lockId === lockId) {
      store.row = { ...store.row, lockId: null, lockInfo: null };
      return true;
    }
    return false;
  });
}

vi.mock("@repo/db", () => ({ repos: { tofuState: store } }));

import * as ctrl from "./tofu-state.controller";

const app = new Hono();
app.get("/:id", ctrl.get);
app.post("/:id", ctrl.update);
app.post("/:id/lock", ctrl.lock);
app.post("/:id/unlock", ctrl.unlock);

const P = "proj_test";

describe("tofu-state http backend protocol", () => {
  beforeEach(() => {
    resetStore();
  });

  it("serves 404 before anything was pushed", async () => {
    const res = await app.request(`/${P}`);
    expect(res.status).toBe(404);
  });

  it("locks on an empty backend, then takes pushes only with the lock ID", async () => {
    const lock = await app.request(`/${P}/lock`, {
      method: "POST",
      body: JSON.stringify({ ID: "lock-1", Operation: "OperationTypeApply", Who: "ci" }),
    });
    expect(lock.status).toBe(200);

    // A write without (or with the wrong) ID is refused with the holder info.
    const refused = await app.request(`/${P}`, { method: "POST", body: "{}" });
    expect(refused.status).toBe(423);
    const body = JSON.parse(await refused.text());
    expect(body.ID).toBe("lock-1");
    expect(body.Who).toBe("ci");

    // The holder pushes with ?ID= and the state is stored verbatim.
    const state = JSON.stringify({ version: 4, serial: 1, resources: [] });
    const push = await app.request(`/${P}?ID=lock-1`, { method: "POST", body: state });
    expect(push.status).toBe(200);
    const read = await app.request(`/${P}`);
    expect(read.status).toBe(200);
    expect(await read.text()).toBe(state);
  });

  it("refuses a second lock with the holder info, and a mismatched unlock with 409", async () => {
    await app.request(`/${P}/lock`, {
      method: "POST",
      body: JSON.stringify({ ID: "lock-a", Who: "first" }),
    });
    const second = await app.request(`/${P}/lock`, {
      method: "POST",
      body: JSON.stringify({ ID: "lock-b", Who: "second" }),
    });
    expect(second.status).toBe(423);
    expect(JSON.parse(await second.text()).ID).toBe("lock-a");

    const wrong = await app.request(`/${P}/unlock`, {
      method: "POST",
      body: JSON.stringify({ ID: "not-the-holder" }),
    });
    expect(wrong.status).toBe(409);
    // Still locked after the refused unlock.
    expect((await app.request(`/${P}?ID=not-the-holder`, { method: "POST", body: "{}" })).status).toBe(423);

    const right = await app.request(`/${P}/unlock`, {
      method: "POST",
      body: JSON.stringify({ ID: "lock-a" }),
    });
    expect(right.status).toBe(200);
    // Unlocked: pushes without an ID are accepted again.
    expect((await app.request(`/${P}`, { method: "POST", body: "{}" })).status).toBe(200);
  });

  it("re-acquiring with the same ID is a refresh, not a conflict", async () => {
    await app.request(`/${P}/lock`, { method: "POST", body: JSON.stringify({ ID: "lock-1" }) });
    const again = await app.request(`/${P}/lock`, {
      method: "POST",
      body: JSON.stringify({ ID: "lock-1", Who: "ci" }),
    });
    expect(again.status).toBe(200);
  });

  it("a lock on an empty backend still guards the first push", async () => {
    const lock = await app.request(`/${P}/lock`, {
      method: "POST",
      body: JSON.stringify({ ID: "lock-first" }),
    });
    expect(lock.status).toBe(200);
    const bad = await app.request(`/${P}`, { method: "POST", body: "{}" });
    expect(bad.status).toBe(423);
  });
});
