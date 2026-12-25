import { beforeEach, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { mintPatToken } from "@repo/platform/engine/lib/pat";
import { db, repos, schema, seedOwner } from "../jobs/_harness";
import { connectedServerRoutes } from "../../../src/modules/system/connected-server.routes";
import { healthRoutes } from "../../../src/modules/health/health.routes";
import { handleApiError } from "../../../src/middleware/error-handler";

/**
 * The tailnet inventory routes, driven through the real router: auth, the
 * permission tag and the admin gate all run for real; only the Tailscale call
 * is stubbed.
 *
 * The detail route is the reason this exists. It is tagged like the rest of the
 * system module but its `:id` names a TAILSCALE DEVICE, and a `server:*` tag
 * reads `:id` as a server row — so every real device id answered
 * "server not found" before reaching the controller, and nothing short of a
 * request through the router could see it.
 */
const ops = vi.hoisted(() => ({ inventory: vi.fn(), detail: vi.fn() }));
vi.mock("@repo/platform/engine/modules/system/tailscale.operations", () => ({
  tailscaleInventory: ops.inventory,
  tailscaleDeviceDetail: ops.detail,
}));

const app = new Hono()
  .onError(handleApiError)
  .route("/api/health", healthRoutes)
  .route("/api/system", connectedServerRoutes);

const suffix = () => Math.random().toString(36).slice(2, 10);

/** A non-admin of the organization: may use servers, may not see the tailnet. */
async function seedMember(orgId: string) {
  const userId = `user_m_${suffix()}`;
  const now = new Date();
  await db.insert(schema.user).values({
    id: userId,
    name: "Member",
    email: `${userId}@test.local`,
    emailVerified: true,
    role: "user",
    autoProvisioned: false,
    createdAt: now,
    updatedAt: now,
  });
  await db
    .insert(schema.member)
    .values({
      id: `mem_${suffix()}`,
      organizationId: orgId,
      userId,
      role: "member",
      createdAt: now,
    });
  const pat = mintPatToken();
  await repos.personalAccessToken.create({
    userId,
    organizationId: orgId,
    name: "member",
    tokenPrefix: pat.tokenPrefix,
    tokenHash: pat.tokenHash,
    readOnly: false,
    scoped: false,
    expiresAt: null,
  });
  return { auth: { Authorization: `Bearer ${pat.token}` } };
}

async function get(path: string, auth: Record<string, string> = {}, orgId?: string) {
  const res = await app.request(`/api/system/tailscale/devices${path}`, {
    headers: { ...auth, ...(orgId ? { "X-Organization-Id": orgId } : {}) },
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

const listed = { connected: true, credentialId: "cred-1", tailnet: "-", devices: [] };
const full = {
  id: "nABC123",
  name: "ovh-ai.example.ts.net",
  hostname: "ovh-ai",
  addresses: ["100.64.81.53"],
  v4: "100.64.81.53",
  os: "linux",
  online: true,
  lastSeen: null,
  tags: [],
  authorized: true,
  blocksIncomingConnections: false,
  isExternal: false,
  sshEnabled: true,
};

beforeEach(() => {
  vi.clearAllMocks();
  ops.inventory.mockResolvedValue(listed);
  ops.detail.mockResolvedValue(full);
});

it("lists the organization's machines for an administrator", async () => {
  const owner = await seedOwner();
  const res = await get("", owner.auth, owner.orgId);
  expect(res.status).toBe(200);
  expect(res.body).toEqual({ data: listed });
  expect(ops.inventory).toHaveBeenCalledTimes(1);
  expect(ops.inventory.mock.calls[0]![0]).toMatchObject({ organizationId: owner.orgId });
});

it("reads one device by id — the id must reach the controller, not be mistaken for a server", async () => {
  const owner = await seedOwner();
  const res = await get("/nABC123", owner.auth, owner.orgId);
  expect(res.status).toBe(200);
  expect(res.body).toEqual({ data: full });
  expect(ops.detail).toHaveBeenCalledTimes(1);
  expect(ops.detail.mock.calls[0]![1]).toBe("nABC123");
});

it("refuses a member of the organization, without asking Tailscale", async () => {
  const owner = await seedOwner();
  const member = await seedMember(owner.orgId);
  expect((await get("", member.auth, owner.orgId)).status).toBe(403);
  expect((await get("/nABC123", member.auth, owner.orgId)).status).toBe(403);
  expect(ops.inventory).not.toHaveBeenCalled();
  expect(ops.detail).not.toHaveBeenCalled();
});

it("refuses an anonymous caller", async () => {
  const owner = await seedOwner();
  expect((await get("", {}, owner.orgId)).status).toBe(401);
  expect(ops.inventory).not.toHaveBeenCalled();
});

it("answers each organization from its own inventory", async () => {
  const first = await seedOwner();
  const second = await seedOwner();
  expect((await get("", first.auth, first.orgId)).status).toBe(200);
  expect((await get("", second.auth, second.orgId)).status).toBe(200);
  expect(ops.inventory.mock.calls.map(([ctx]) => ctx.organizationId)).toEqual([
    first.orgId,
    second.orgId,
  ]);
});
