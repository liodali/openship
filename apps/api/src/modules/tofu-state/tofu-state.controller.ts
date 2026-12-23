/**
 * OpenTofu `http` backend protocol handlers. Status codes ARE the protocol:
 * 200 success, 404 no state yet, 423/409 + holding-lock info when refused,
 * anything else reads as a backend error on the client.
 */

import type { Context } from "hono";
import { repos } from "@repo/db";
import { param } from "../../lib/controller-helpers";

/** The lock ID a client carries — its own lock info JSON has an `ID` field. */
function lockIdFromBody(raw: string | undefined): string | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { ID?: unknown };
    return typeof parsed.ID === "string" && parsed.ID ? parsed.ID : null;
  } catch {
    return null;
  }
}

/** The 423/409 body: the holder's info, always with its ID present. */
function holderBody(lockId: string, lockInfo: string | null): string {
  if (lockInfo) {
    try {
      const parsed = JSON.parse(lockInfo) as Record<string, unknown>;
      if (!parsed.ID) parsed.ID = lockId;
      return JSON.stringify(parsed);
    } catch {
      // stored info was not valid JSON — fall through to the synthesized body
    }
  }
  return JSON.stringify({ ID: lockId });
}

export async function get(c: Context) {
  const row = await repos.tofuState.getState(param(c, "id"));
  if (!row || row.data === null) return c.body(null, 404);
  return c.body(row.data, 200, { "Content-Type": "application/json" });
}

export async function update(c: Context) {
  const projectId = param(c, "id");
  const row = await repos.tofuState.getState(projectId);
  // Locked rows only accept the holder's write — the backend carries its
  // lock ID as the ?ID= query parameter on every update while locked.
  if (row?.lockId && row.lockId !== c.req.query("ID")) {
    return c.body(holderBody(row.lockId, row.lockInfo), 423);
  }
  const data = await c.req.text();
  await repos.tofuState.updateState(projectId, data);
  return c.body(null, 200);
}

export async function purge(c: Context) {
  await repos.tofuState.deleteState(param(c, "id"));
  return c.body(null, 200);
}

export async function lock(c: Context) {
  const raw = await c.req.text();
  const lockId = lockIdFromBody(raw);
  if (!lockId) return c.body(JSON.stringify({ error: "lock request must carry an ID" }), 400);
  const result = await repos.tofuState.acquireLock(param(c, "id"), lockId, raw);
  if (!result.acquired && result.holder) {
    return c.body(holderBody(result.holder.lockId, result.holder.lockInfo), 423);
  }
  return c.body(null, 200);
}

export async function unlock(c: Context) {
  const lockId = lockIdFromBody(await c.req.text());
  if (!lockId) return c.body(JSON.stringify({ error: "unlock request must carry an ID" }), 400);
  const released = await repos.tofuState.releaseLock(param(c, "id"), lockId);
  if (!released) {
    return c.body(
      JSON.stringify({ error: "lock ID mismatch: the state is held by another lock" }),
      409,
    );
  }
  return c.body(null, 200);
}
