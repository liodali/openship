import { afterEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { repos } from "@repo/db";
import { connOk } from "@repo/core";
import { createShip } from "@repo/sdk/native";
import { OpenshipClient } from "@repo/sdk/client";
import { seedOwner } from "../jobs/_harness";
import { getPlatformKernel } from "@repo/platform/engine/lib/platform";
import { buildSshConfig } from "@repo/platform/engine/lib/ssh-manager";
import * as connectivity from "@repo/platform/engine/lib/connectivity";
import { serverResourceRoutes } from "../../../src/modules/system/server-resource.routes";
import { serverManagementRoutes } from "../../../src/modules/system/server-management.routes";
import { handleApiError } from "../../../src/middleware/error-handler";
import { healthRoutes } from "../../../src/modules/health/health.routes";

/**
 * Tailscale SSH as an authentication method: the destination's tailscaled is the
 * SSH server, tailnet identity is the credential, and Openship sends none. What
 * is worth pinning is therefore what must NOT be there — no password, no key,
 * no agent — and that the one setting that is fixed (port 22, the only port
 * Tailscale SSH listens on) cannot be saved as anything else.
 */
const app = new Hono()
  .onError(handleApiError)
  .route("/api/health", healthRoutes)
  .route("/api/system", serverResourceRoutes)
  .route("/api/system", serverManagementRoutes);

let foundingOwner: Awaited<ReturnType<typeof seedOwner>> | undefined;
async function clients() {
  const owner = (foundingOwner ??= await seedOwner());
  const user = (await repos.user.findById(owner.userId))!;
  const ship = createShip({
    platform: getPlatformKernel(),
    identity: {
      resolve: async () => ({
        user: { id: user.id, email: user.email, name: user.name },
        sessionId: "tailscale-ssh-test",
      }),
    },
  });
  const native = (await ship.scope({ identity: "verified", organizationId: owner.orgId })).servers;
  const remote = new OpenshipClient({
    baseUrl: "http://openship.test",
    token: owner.token,
    organizationId: owner.orgId,
    fetch: ((url, init) => app.request(url as string, init)) as typeof fetch,
  }).servers;
  return { native, remote, owner };
}
afterEach(() => vi.restoreAllMocks());

/** A tailnet literal: resolves without DNS and satisfies the tailnet policy. */
const peer = "100.64.0.1";
const tailscale = {
  sshHost: peer,
  sshAuthMethod: "tailscale",
  connectionNetwork: "tailscale",
} as const;

describe("Tailscale SSH authentication", () => {
  it("dials the tailnet address on port 22 with no credential of any kind", async () => {
    const config = await buildSshConfig({
      ...tailscale,
      sshPort: 2222,
      sshPassword: "ignored",
      sshPrivateKey: "ignored",
    });
    expect(config).toMatchObject({
      host: peer,
      port: 22,
      connectionNetwork: "tailscale",
      tailscaleSsh: true,
      username: "root",
    });
    // Whatever a stale row still holds, nothing is offered to the server.
    expect(config).not.toHaveProperty("password");
    expect(config).not.toHaveProperty("privateKey");
    expect(config).not.toHaveProperty("privateKeyPassphrase");
    expect(config).not.toHaveProperty("sshAgent");
    expect(config).not.toHaveProperty("useSystemSsh");
  });

  it("needs the Tailscale connection — at the sink, not only when saving", async () => {
    await expect(
      buildSshConfig({ sshHost: peer, sshAuthMethod: "tailscale" }),
    ).rejects.toMatchObject({ code: "INVALID_SSH_AUTH_METHOD" });
    await expect(buildSshConfig({ ...tailscale, sshTransport: "cloudflare" })).rejects.toThrow();
    await expect(
      buildSshConfig({ ...tailscale, sshJumpHost: "bastion.example.test" }),
    ).rejects.toThrow();
  });

  it("saves, reads and dials a server with no stored secret, over HTTP and the native SDK", async () => {
    const { native, remote } = await clients();
    for (const [writer, reader] of [
      [native, remote],
      [remote, native],
    ]) {
      const server = await writer!.create({ name: "Tailscale SSH server", ...tailscale });
      expect(server).toMatchObject({
        sshAuthMethod: "tailscale",
        connectionNetwork: "tailscale",
        sshPort: 22,
      });
      expect(server).not.toHaveProperty("sshPassword");
      expect(await reader!.get(server.id)).toMatchObject({
        sshAuthMethod: "tailscale",
        connectionNetwork: "tailscale",
      });
      const row = (await repos.server.get(server.id))!;
      expect(row.sshPassword).toBeNull();
      expect(row.sshPrivateKey).toBeNull();
      expect(row.sshKeyPath).toBeNull();
      expect(await buildSshConfig(row)).toMatchObject({ host: peer, port: 22, tailscaleSsh: true });
    }
  });

  it("refuses settings that would misdescribe the connection, and saves none of them", async () => {
    const { native, remote, owner } = await clients();
    const before = (await repos.server.listByOrganization(owner.orgId)).length;
    for (const client of [native, remote]) {
      // Tailscale SSH only exists on a Tailscale connection.
      await expect(client.create({ sshHost: peer, sshAuthMethod: "tailscale" })).rejects.toThrow(
        /only available on a Tailscale connection/,
      );
      // It listens on 22 of the tailnet address, never on another port.
      await expect(client.create({ ...tailscale, sshPort: 2222 })).rejects.toThrow(/port 22/);
      await expect(client.create({ ...tailscale, sshTransport: "cloudflare" })).rejects.toThrow();
      await expect(
        client.create({ ...tailscale, sshJumpHost: "bastion.example.test" }),
      ).rejects.toThrow();
    }
    const response = await app.request("/api/system/servers", {
      method: "POST",
      headers: { ...owner.auth, "Content-Type": "application/json" },
      body: JSON.stringify({ ...tailscale, sshPort: 2222 }),
    });
    expect(response.status).toBe(400);
    expect((await repos.server.listByOrganization(owner.orgId)).length).toBe(before);
  });

  it("cannot be switched off the Tailscale connection while it stays the authentication", async () => {
    const { native } = await clients();
    const server = await native.create(tailscale);
    await expect(native.update(server.id, { connectionNetwork: "default" })).rejects.toThrow(
      /only available on a Tailscale connection/,
    );
    expect(await native.get(server.id)).toMatchObject({
      connectionNetwork: "tailscale",
      sshAuthMethod: "tailscale",
    });
    // Leaving Tailscale means choosing an ordinary credential in the same edit.
    await native.update(server.id, {
      connectionNetwork: "default",
      sshAuthMethod: "password",
      sshPassword: "a-password",
    });
    expect(await native.get(server.id)).toMatchObject({
      connectionNetwork: "default",
      sshAuthMethod: "password",
    });
  });

  it("tests a connection with the same credential-free configuration it will dial", async () => {
    const check = vi.spyOn(connectivity, "runConnectivityCheck").mockResolvedValue(connOk(1));
    const { native, remote } = await clients();
    for (const client of [native, remote]) {
      await client.testConnection({ ...tailscale, sshPort: 2222 });
      const config = check.mock.calls.at(-1)?.[1] as Record<string, unknown>;
      expect(check.mock.calls.at(-1)?.[0]).toBe("ssh");
      expect(config).toMatchObject({ host: peer, port: 22, tailscaleSsh: true });
      expect(config).not.toHaveProperty("password");
      expect(config).not.toHaveProperty("privateKey");
    }
  });
});
