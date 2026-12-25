import "../jobs/_env";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { serverResourceRoutes } from "../../../src/modules/system/server-resource.routes";
import { serverManagementRoutes } from "../../../src/modules/system/server-management.routes";
import { handleApiError } from "../../../src/middleware/error-handler";
import { toAdapterRow } from "@repo/platform/engine/modules/backup-destinations/hydrate-server";
import { repos } from "@repo/db";
import { seedBackupDestination } from "../../helpers/seed";
import { seedOwner } from "../jobs/_harness";
import { createExecutor } from "@repo/adapters";
import { createShip } from "@repo/sdk/native";
import { getPlatformKernel } from "@repo/platform/engine/lib/platform";

/** Only the socket is faked: what reaches it goes through the real executor. */
const wire = vi.hoisted(() => ({ connects: [] as unknown[] }));
vi.mock("ssh2", async () => {
  const { EventEmitter } = await import("node:events");
  return {
    Client: class extends EventEmitter {
      connect(config: unknown) {
        wire.connects.push(config);
        queueMicrotask(() => this.emit("ready"));
        return this;
      }
      end() {
        this.emit("close");
      }
    },
  };
});
import { env } from "@repo/platform/engine/config/env";
import { buildSshConfig } from "@repo/platform/engine/lib/ssh-manager";
import { clearBoxOwningOrgCache } from "@repo/platform/engine/lib/box-org";

let owner: Awaited<ReturnType<typeof seedOwner>>;
let other: Awaited<ReturnType<typeof seedOwner>>;
let directory: string;
const oldRoots = env.SSH_KEY_PATH_ROOTS;
const oldCloud = env.CLOUD_MODE;
beforeAll(async () => {
  owner = await seedOwner({ instanceAdmin: true });
  other = await seedOwner();
  directory = await mkdtemp(join(tmpdir(), "openship-audit-ssh-"));
  await writeFile(join(directory, "test-key"), "synthetic operator key; never used to connect");
  env.SSH_KEY_PATH_ROOTS = directory;
  clearBoxOwningOrgCache();
});
afterEach(() => {
  env.CLOUD_MODE = oldCloud;
  vi.unstubAllEnvs();
});
afterAll(async () => {
  env.SSH_KEY_PATH_ROOTS = oldRoots;
  clearBoxOwningOrgCache();
  await rm(directory, { recursive: true, force: true });
});
const settings = (organizationId: string) => ({
  organizationId,
  sshHost: "ssh.example.test",
  sshUser: "root",
  sshAuthMethod: "key",
  sshKeyPath: join(directory, "test-key"),
});
const app = new Hono()
  .onError(handleApiError)
  .route("/api/system", serverResourceRoutes)
  .route("/api/system", serverManagementRoutes);
/** Tailscale SSH sends no credential: the identity that gets signed in is this
 *  control plane's own tailnet membership. It is an operator credential. */
const tailscale = (organizationId: string) => ({
  organizationId,
  sshHost: "100.64.0.1",
  sshUser: "root",
  sshAuthMethod: "tailscale",
  connectionNetwork: "tailscale",
});
/** The same destination calling itself an ordinary password connection. */
const disguised = {
  sshHost: "100.64.0.1",
  sshUser: "root",
  sshAuthMethod: "password",
  sshPassword: "any-value-at-all",
  connectionNetwork: "tailscale",
};
type Seeded = Awaited<ReturnType<typeof seedOwner>>;
async function foreignClient(seeded: Seeded) {
  const user = (await repos.user.findById(seeded.userId))!;
  const ship = createShip({
    platform: getPlatformKernel(),
    identity: {
      resolve: async () => ({
        user: { id: user.id, email: user.email, name: user.name },
        sessionId: "operator-ssh-boundary",
      }),
    },
  });
  return (await ship.scope({ identity: "verified", organizationId: seeded.orgId })).servers;
}

describe("control-plane SSH credentials", () => {
  it("does not lend the operator's key file to another tenant's server", async () => {
    await expect(buildSshConfig(settings(other.orgId))).rejects.toMatchObject({
      code: "OPERATOR_SSH_ACCESS_REQUIRED",
    });
  });
  it("keeps the host-owning organization's configured key working", async () => {
    expect(await buildSshConfig(settings(owner.orgId))).toMatchObject({
      privateKey: "synthetic operator key; never used to connect",
    });
  });
  it("allows other tenants to use their own uploaded key", async () => {
    expect(
      await buildSshConfig({
        ...settings(other.orgId),
        sshKeyPath: null,
        sshPrivateKey: "tenant's own key",
      }),
    ).toMatchObject({ privateKey: "tenant's own key" });
  });
  it("never exposes operator files to Cloud tenants, including the founding account", async () => {
    env.CLOUD_MODE = true;
    vi.stubEnv("OPENSHIP_NATIVE", "true");
    vi.stubEnv("OPENSHIP_NATIVE_ALLOW_HOST_EXECUTION", "true");
    await expect(buildSshConfig(settings(owner.orgId))).rejects.toMatchObject({
      code: "OPERATOR_SSH_ACCESS_REQUIRED",
    });
  });
  it("does not lend the operator's tailnet identity to another tenant's server", async () => {
    await expect(buildSshConfig(tailscale(other.orgId))).rejects.toMatchObject({
      code: "OPERATOR_SSH_ACCESS_REQUIRED",
      message: expect.stringContaining("tailnet identity"),
    });
  });
  it("keeps it working for the host-owning organization", async () => {
    expect(await buildSshConfig(tailscale(owner.orgId))).toMatchObject({
      tailscaleSsh: true,
      port: 22,
    });
  });
  it("is not lent by calling the connection something else — the reported bypass", async () => {
    // A Tailscale connection declared as "password" with any value attached. The
    // label is irrelevant: reaching that network already rides on the operator's
    // tailnet membership, and a Tailscale SSH server signs the identity in
    // without ever looking at the password.
    await expect(
      buildSshConfig({ ...disguised, organizationId: other.orgId }),
    ).rejects.toMatchObject({
      code: "OPERATOR_SSH_ACCESS_REQUIRED",
      message: expect.stringContaining("tailnet identity"),
    });
    const before = (await repos.server.listByOrganization(other.orgId)).length;
    const response = await app.request("/api/system/servers", {
      method: "POST",
      headers: { ...other.auth, "content-type": "application/json" },
      body: JSON.stringify(disguised),
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: "OPERATOR_SSH_ACCESS_REQUIRED" });
    await expect((await foreignClient(other)).create(disguised)).rejects.toMatchObject({
      code: "OPERATOR_SSH_ACCESS_REQUIRED",
    });
    expect((await repos.server.listByOrganization(other.orgId)).length).toBe(before);
  });
  it("cannot reach a tailnet address through the default connection either: the dial itself refuses", async () => {
    // No Tailscale connection declared at all — just a tailnet address typed as
    // the host. Saving it is allowed like any other address; using it is not.
    const config = await buildSshConfig({
      organizationId: other.orgId,
      sshHost: "100.64.0.1",
      sshPort: 22,
      sshUser: "root",
      sshAuthMethod: "password",
      sshPassword: "any-value-at-all",
    });
    expect(config).toMatchObject({
      host: "100.64.0.1",
      password: "any-value-at-all",
      tailnetAuthorized: false,
    });
    wire.connects = [];
    const executor = createExecutor(config!);
    try {
      await expect(executor.exec("echo ok")).rejects.toThrow(/on a Tailscale tailnet/);
    } finally {
      await executor.dispose();
    }
    expect(wire.connects).toHaveLength(0);
  });
  it("marks the host-owning organization's connections as allowed to use the tailnet", async () => {
    const config = await buildSshConfig({
      organizationId: owner.orgId,
      sshHost: "192.0.2.10",
      sshAuthMethod: "password",
      sshPassword: "pw",
    });
    expect(config?.tailnetAuthorized).toBe(true);
  });
  it("never lends the tailnet identity to Cloud tenants either, founding account included", async () => {
    env.CLOUD_MODE = true;
    vi.stubEnv("OPENSHIP_NATIVE", "true");
    vi.stubEnv("OPENSHIP_NATIVE_ALLOW_HOST_EXECUTION", "true");
    // The ownership gate answers first — before the capability one — so a
    // Cloud tenant is refused in terms of the identity, not of the feature.
    await expect(buildSshConfig(tailscale(owner.orgId))).rejects.toMatchObject({
      code: "OPERATOR_SSH_ACCESS_REQUIRED",
      message: expect.stringContaining("tailnet identity"),
    });
  });
  it.each([
    { sshAuthMethod: "agent" },
    { sshAuthMethod: "tailscale", connectionNetwork: "tailscale" },
    { sshAuthMethod: "password", sshTransport: "cloudflare" },
    { sshAuthMethod: "password", sshJumpHost: "bastion.example.test" },
  ])(
    "rejects another workspace's operator-dependent connection at creation: %j",
    async (connection) => {
      const response = await app.request("/api/system/servers", {
        method: "POST",
        headers: { ...other.auth, "content-type": "application/json" },
        body: JSON.stringify({ sshHost: "ssh.example.test", ...connection }),
      });
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: "OPERATOR_SSH_ACCESS_REQUIRED" });
    },
  );
  it("also rejects a retained server-backed backup before reading the operator key", async () => {
    const server = await repos.server.create(settings(other.orgId));
    const row = await seedBackupDestination(other.orgId, {
      kind: "openship_server",
      serverId: server.id,
    });
    await expect(toAdapterRow(row)).rejects.toMatchObject({ code: "OPERATOR_SSH_ACCESS_REQUIRED" });
  });
  it("does not lend the tailnet identity through a backup either", async () => {
    const server = await repos.server.create({ ...tailscale(other.orgId), sshPort: 1234 });
    const row = await seedBackupDestination(other.orgId, {
      kind: "openship_server",
      serverId: server.id,
    });
    await expect(toAdapterRow(row)).rejects.toMatchObject({ code: "OPERATOR_SSH_ACCESS_REQUIRED" });
  });
});

describe("a server-backed backup after the server switches to Tailscale SSH", () => {
  it("keeps working for the host-owning organization, with no credential to decrypt", async () => {
    const server = await repos.server.create({ ...tailscale(owner.orgId), sshPort: 1234 });
    const row = await seedBackupDestination(owner.orgId, {
      kind: "openship_server",
      serverId: server.id,
    });
    const hydrated = await toAdapterRow(row);
    expect(hydrated).toMatchObject({
      kind: "openship_server",
      sshHost: "100.64.0.1",
      // Tailscale SSH listens on 22, not on the port the machine's sshd uses.
      sshPort: 22,
      sshUser: "root",
      sftpTailscaleSsh: true,
      sftpPasswordEnc: null,
      sftpPrivateKeyEnc: null,
      sftpKeyPassphraseEnc: null,
    });
  });
  it("refuses a server that carries Tailscale SSH outside a Tailscale connection", async () => {
    const server = await repos.server.create({
      ...tailscale(owner.orgId),
      connectionNetwork: "default",
    });
    const row = await seedBackupDestination(owner.orgId, {
      kind: "openship_server",
      serverId: server.id,
    });
    await expect(toAdapterRow(row)).rejects.toThrow(/outside a Tailscale connection/);
  });
});
