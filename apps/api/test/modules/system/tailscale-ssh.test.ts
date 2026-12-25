import { afterEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { repos } from "@repo/db";
import { createShip } from "@repo/sdk/native";
import { OpenshipClient } from "@repo/sdk/client";
import { seedOwner } from "../jobs/_harness";
import { getPlatformKernel } from "@repo/platform/engine/lib/platform";
import { buildSshConfig, sshManager } from "@repo/platform/engine/lib/ssh-manager";
import { serverResourceRoutes } from "../../../src/modules/system/server-resource.routes";
import { serverManagementRoutes } from "../../../src/modules/system/server-management.routes";
import { handleApiError } from "../../../src/middleware/error-handler";
import { healthRoutes } from "../../../src/modules/health/health.routes";

/**
 * Tailscale SSH as an authentication method: the destination's tailscaled is the
 * SSH server, tailnet identity is the credential, and Openship sends none.
 *
 * Only the socket is faked here. Everything above it is real — the HTTP route,
 * buildSshConfig, the executor factory, the SSH executor and its connect path —
 * because that is where a credential-free config can be refused by a guard that
 * assumed every connection carries a key or a password. Mocking the connectivity
 * check is what hid exactly that.
 */
const wire = vi.hoisted(() => ({
  connects: [] as Array<Record<string, unknown>>,
  commands: [] as string[],
}));
vi.mock("ssh2", async () => {
  const { EventEmitter } = await import("node:events");
  const { Readable } = await import("node:stream");
  return {
    Client: class extends EventEmitter {
      connect(config: Record<string, unknown>) {
        wire.connects.push(config);
        queueMicrotask(() => this.emit("ready"));
        return this;
      }
      exec(command: string, callback: (error: Error | undefined, stream: unknown) => void) {
        wire.commands.push(command);
        // Just enough of a channel for the executor and for the Docker bridge
        // that a server read also opens: a no-op sink for anything written to it.
        const channel = Object.assign(new EventEmitter(), {
          stderr: new Readable({ read() {} }),
          write: () => true,
          pipe: () => channel,
          destroy: () => channel,
          close() {
            channel.emit("close", 0);
          },
        });
        callback(undefined, channel);
        queueMicrotask(() => {
          if (/echo ok$/.test(command)) {
            channel.emit("data", Buffer.from("ok\n"));
            channel.emit("exit", 0);
            channel.emit("close", 0);
            return;
          }
          // Anything else (the Docker bridge's probe) ends at once, without a daemon behind it.
          channel.emit("exit", 1);
          channel.emit("close", 1);
        });
        return channel;
      }
      end() {
        this.emit("close");
      }
    },
  };
});

const app = new Hono()
  .onError(handleApiError)
  .route("/api/health", healthRoutes)
  .route("/api/system", serverResourceRoutes)
  .route("/api/system", serverManagementRoutes);

/** The founding admin's organization — the one that owns this box. */
let boxOwner: Awaited<ReturnType<typeof seedOwner>> | undefined;
async function clients() {
  const owner = (boxOwner ??= await seedOwner({ instanceAdmin: true }));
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
afterEach(() => {
  vi.clearAllMocks();
  wire.connects = [];
  wire.commands = [];
});

/** The connection opened by the executor offers none of these, not even as an
 *  empty value: ssh2 would then try it as a method. */
function expectCredentialFree(config: Record<string, unknown>) {
  for (const method of ["password", "privateKey", "passphrase", "agent"]) {
    expect(config[method], method).toBeUndefined();
  }
}

/** A tailnet literal: resolves without DNS and satisfies the tailnet policy. */
const peer = "100.64.0.1";
const tailscale = {
  sshHost: peer,
  sshAuthMethod: "tailscale",
  connectionNetwork: "tailscale",
} as const;

describe("Tailscale SSH authentication", () => {
  it("dials the tailnet address on port 22 with no credential of any kind", async () => {
    const { owner } = await clients();
    const config = await buildSshConfig({
      ...tailscale,
      organizationId: owner.orgId,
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
    const { owner } = await clients();
    await expect(
      buildSshConfig({ sshHost: peer, sshAuthMethod: "tailscale", organizationId: owner.orgId }),
    ).rejects.toMatchObject({
      code: "INVALID_SSH_AUTH_METHOD",
    });
    await expect(
      buildSshConfig({ ...tailscale, organizationId: owner.orgId, sshTransport: "cloudflare" }),
    ).rejects.toThrow();
    await expect(
      buildSshConfig({
        ...tailscale,
        organizationId: owner.orgId,
        sshJumpHost: "bastion.example.test",
      }),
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
      await expect(client.create({ sshHost: peer, sshAuthMethod: "tailscale" })).rejects.toThrow(
        /only available on a Tailscale connection/,
      );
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

  it("tests a connection through the real executor with nothing but the socket faked", async () => {
    const { native, remote } = await clients();
    for (const client of [native, remote]) {
      wire.connects = [];
      const result = await client.testConnection({ ...tailscale, sshPort: 2222 });
      expect(result).toMatchObject({ ok: true });
      // The executor factory built an executor for a config with no credential,
      // and the connection it opened carried none.
      expect(wire.connects).toHaveLength(1);
      expect(wire.connects[0]).toMatchObject({ host: peer, port: 22, username: "root" });
      expectCredentialFree(wire.connects[0]!);
      // It is the one connection allowed to ask the server for nothing, so it
      // keeps ssh2's own method order.
      expect(wire.connects[0]).not.toHaveProperty("authHandler");
      expect(wire.commands.at(-1)).toMatch(/echo ok$/);
    }
  });

  it("presents a real password first for an ordinary login on the tailnet — never nothing", async () => {
    // ssh2 asks every server to authenticate it with nothing before trying the
    // password. A Tailscale SSH server would say yes, signing in the controller's
    // identity without ever seeing this password. So nothing is never offered
    // outside Tailscale SSH; the password the operator typed is what gets sent.
    const { native, remote } = await clients();
    for (const client of [native, remote]) {
      wire.connects = [];
      const result = await client.testConnection({
        sshHost: peer,
        sshAuthMethod: "password",
        sshPassword: "a-real-password",
        connectionNetwork: "tailscale",
      });
      expect(result).toMatchObject({ ok: true });
      const offered: unknown[] = [];
      const authHandler = wire.connects[0]!.authHandler as (
        left: string[],
        partial: boolean,
        done: (value: unknown) => void,
      ) => unknown;
      expect(authHandler).toBeTypeOf("function");
      for (let attempt = 0; attempt < 4; attempt++) {
        const next = authHandler(["publickey", "password"], false, () => {});
        if (next === false) break;
        offered.push(next);
      }
      expect(offered).toEqual(["password"]);
    }
  });

  it("runs a saved server's commands the same way — the path deployments and terminals take", async () => {
    const { native } = await clients();
    const server = await native.create(tailscale);
    wire.connects = [];
    const out = await sshManager.withExecutor(server.id, (executor) => executor.exec("echo ok"));
    expect(out.trim()).toBe("ok");
    expect(wire.connects).toHaveLength(1);
    expect(wire.connects[0]).toMatchObject({ host: peer, port: 22, username: "root" });
    expectCredentialFree(wire.connects[0]!);
    sshManager.invalidate(server.id);
  });
});

describe("the controller's tailnet identity belongs to the organization that owns the box", () => {
  it("is not lent to another organization, at creation or when building its config", async () => {
    const { native, remote } = await clients();
    const other = await seedOwner();
    const before = (await repos.server.listByOrganization(other.orgId)).length;
    await expect(
      buildSshConfig({ ...tailscale, organizationId: other.orgId }),
    ).rejects.toMatchObject({
      code: "OPERATOR_SSH_ACCESS_REQUIRED",
      message: expect.stringContaining("tailnet identity"),
    });
    for (const client of [native, remote]) {
      // The SDK for the foreign organization.
      const user = (await repos.user.findById(other.userId))!;
      const ship = createShip({
        platform: getPlatformKernel(),
        identity: {
          resolve: async () => ({
            user: { id: user.id, email: user.email, name: user.name },
            sessionId: "tailscale-ssh-foreign",
          }),
        },
      });
      const foreign = (await ship.scope({ identity: "verified", organizationId: other.orgId }))
        .servers;
      await expect(foreign.create(tailscale)).rejects.toMatchObject({
        code: "OPERATOR_SSH_ACCESS_REQUIRED",
      });
    }
    const response = await app.request("/api/system/servers", {
      method: "POST",
      headers: { ...other.auth, "Content-Type": "application/json" },
      body: JSON.stringify(tailscale),
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: "OPERATOR_SSH_ACCESS_REQUIRED" });
    expect((await repos.server.listByOrganization(other.orgId)).length).toBe(before);
  });
});
