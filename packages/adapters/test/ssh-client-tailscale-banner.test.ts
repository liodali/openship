import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * `connectSshClient` is the one place every SSH connection is opened — the
 * executor, the host channel and the Docker bridge all go through it. Tailscale
 * SSH refuses a connection the tailnet policy does not allow by sending the
 * reason as an SSH banner and closing, with no error; before this, that read as
 * "check the network / open the port" and sent operators after a firewall that
 * was never involved.
 */

const h = vi.hoisted(() => ({
  script: "close" as "close" | "ready" | "auth-error" | "timeout",
  banner: "",
  connects: 0,
  /** The host the most recent connection actually dialed. */
  lastDialHost: "",
  /** The authHandler handed to ssh2 for the most recent connection. */
  authHandler: undefined as unknown,
}));
const dns = vi.hoisted(() => ({ lookup: vi.fn() }));
vi.mock("node:dns/promises", () => dns);
vi.mock("ssh2", () => ({
  Client: class FakeClient extends EventEmitter {
    connect(config: { authHandler?: unknown; host?: unknown }) {
      h.connects += 1;
      h.authHandler = config.authHandler;
      h.lastDialHost = String((config as { host?: unknown }).host);
      queueMicrotask(() => {
        if (h.script === "ready") return void this.emit("ready");
        if (h.script === "auth-error")
          return void this.emit(
            "error",
            Object.assign(new Error("All configured authentication methods failed"), {
              level: "client-authentication",
            }),
          );
        if (h.script === "timeout")
          return void this.emit(
            "error",
            Object.assign(new Error("Timed out while waiting for handshake"), {
              level: "client-timeout",
            }),
          );
        if (h.banner) this.emit("banner", Buffer.from(h.banner));
        this.emit("close");
      });
    }
    end() {}
  },
}));
// known_hosts reconciliation shells out to ssh-keygen; not what is under test.
vi.mock("../src/system/ssh-support", async (original) => ({
  ...(await original<typeof import("../src/system/ssh-support")>()),
  reconcileKnownHosts: async () => {},
}));

import { connectSshClient } from "../src/system/ssh-client";
import type { SshConfig } from "../src/types";

const peer: SshConfig = {
  host: "100.64.0.1",
  port: 22,
  username: "rocky",
  connectionNetwork: "tailscale",
  tailscaleSsh: true,
};

async function failure(config: SshConfig): Promise<string> {
  const error = await connectSshClient(config).catch((reason: unknown) => reason as Error);
  return (error as Error).message;
}

afterEach(() => {
  h.banner = "";
  dns.lookup.mockReset();
});

import { createExecutor } from "../src/system/executor";
import { SshExecutor } from "../src/system/ssh-executor";
import { resolveDockerTransport } from "../src/runtime/docker-transport";

describe("connectSshClient with Tailscale SSH", () => {
  it("resolves with no credential once the tailnet accepts the connection", async () => {
    h.script = "ready";
    await expect(connectSshClient(peer)).resolves.toBeTruthy();
  });

  it("names the tailnet policy when the server says so and closes", async () => {
    h.script = "close";
    h.banner = "tailscale: tailnet policy does not permit you to SSH to this node";
    const message = await failure(peer);
    expect(message).toMatch(/Tailscale SSH refused rocky@100\.64\.0\.1/);
    expect(message).toContain("tailnet policy does not permit you to SSH to this node");
    expect(message).toMatch(/action "accept"/);
    // The opposite of the old advice: this is not a network or firewall problem.
    expect(message).not.toMatch(/firewall|security group|port 22 is open/);
  });

  it("keeps the network advice for a machine that never answered", async () => {
    h.script = "timeout";
    const message = await failure(peer);
    expect(message).toMatch(/Cannot reach rocky@100\.64\.0\.1:22 over Tailscale SSH/);
    expect(message).toMatch(/joined to the tailnet/);
    expect(message).not.toMatch(/tailnet policy's decision/);
  });

  it("points a plain authentication rejection at the policy too, not at a key or password", async () => {
    h.script = "auth-error";
    const message = await failure(peer);
    expect(message).toMatch(/Tailscale SSH did not accept/);
    expect(message).not.toMatch(/Check the username\/password|private key/);
  });

  it("still surfaces a server's parting words on an ordinary connection", async () => {
    h.script = "close";
    h.banner = "MaxStartups 10:30:60\r\n";
    const message = await failure({ host: "203.0.113.10", username: "root" });
    expect(message).toContain('the server said "MaxStartups 10:30:60" and closed the connection');
    expect(message).toMatch(/Cannot reach root@203\.0\.113\.10/);
  });
});

describe("a credential-free config through the real factories", () => {
  it("builds the ordinary SSH executor for a validated Tailscale SSH config", () => {
    expect(createExecutor(peer)).toBeInstanceOf(SshExecutor);
  });

  it("still refuses a config with neither a credential nor that flag", () => {
    expect(() => createExecutor({ host: "100.64.0.1", port: 22, username: "rocky" })).toThrow(
      /requires one of privateKey, sshAgent, or password/,
    );
  });

  it("holds the flag to its connection at the dial, before anything is sent", async () => {
    const before = h.connects;
    await expect(failure({ ...peer, connectionNetwork: "default" })).resolves.toMatch(
      /only available on a Tailscale connection/,
    );
    await expect(failure({ ...peer, connectionNetwork: undefined })).resolves.toMatch(
      /only available on a Tailscale connection/,
    );
    await expect(failure({ ...peer, port: 2222 })).resolves.toMatch(/listens on port 22/);
    await expect(failure({ ...peer, sshJumpHost: "bastion.example.test" })).resolves.toMatch(
      /only available on a Tailscale connection/,
    );
    expect(h.connects).toBe(before);
  });

  it("lets the Docker transport — what deployments use — run over it too", () => {
    const base = { transport: "ssh" as const, host: "100.64.0.1", port: 22, username: "rocky" };
    expect(() =>
      resolveDockerTransport({ ...base, tailscaleSsh: true, connectionNetwork: "tailscale" }),
    ).not.toThrow();
    expect(() => resolveDockerTransport(base)).toThrow(
      /requires one of privateKey, sshAgent, or password/,
    );
  });
});

/** Play a recorded authHandler the way ssh2 does: keep asking until it says stop. */
function offeredMethods(authHandler: unknown): string[] {
  if (typeof authHandler !== "function") return ["<ssh2 default: none first>"];
  const offered: string[] = [];
  for (let attempt = 0; attempt < 8; attempt++) {
    const next = (
      authHandler as (left: string[], partial: boolean, done: (value: unknown) => void) => unknown
    )(["publickey", "password"], false, () => {});
    if (next === false || next === undefined) return offered;
    offered.push(String(next));
  }
  throw new Error("authHandler never stopped");
}

describe("a connection presents its real credential first", () => {
  it("never asks an ordinary server to authenticate it with nothing", async () => {
    h.script = "ready";
    await connectSshClient({
      host: "203.0.113.10",
      port: 22,
      username: "root",
      password: "secret",
      tailnetAuthorized: true,
    });
    expect(offeredMethods(h.authHandler)).toEqual(["password"]);
  });

  it("keeps ssh2's own order for the methods a config has — minus none", async () => {
    h.script = "ready";
    const base = { host: "203.0.113.10", port: 22, username: "root", tailnetAuthorized: true };
    await connectSshClient({ ...base, privateKey: "key" });
    expect(offeredMethods(h.authHandler)).toEqual(["publickey"]);
    await connectSshClient({ ...base, sshAgent: "/tmp/agent" });
    expect(offeredMethods(h.authHandler)).toEqual(["agent"]);
    await connectSshClient({ ...base, privateKey: "key", sshAgent: "/tmp/agent" });
    expect(offeredMethods(h.authHandler)).toEqual(["publickey", "agent"]);
    await connectSshClient({ ...base, password: "secret", privateKey: "key" });
    expect(offeredMethods(h.authHandler)).toEqual(["password", "publickey"]);
  });

  it("lets ONLY an explicit Tailscale SSH connection offer nothing", async () => {
    h.script = "ready";
    await connectSshClient(peer);
    expect(h.authHandler).toBeUndefined();
  });
});

describe("a connection that was not authorized to use the tailnet", () => {
  const plain = { host: "server.example.test", port: 22, username: "root", password: "secret" };

  it("refuses a tailnet address typed as a literal, before anything is sent", async () => {
    const before = h.connects;
    const message = await failure({ ...plain, host: "100.64.0.1" });
    expect(message).toMatch(/on a Tailscale tailnet/);
    expect(h.connects).toBe(before);
  });

  it("refuses a name that resolves onto the tailnet", async () => {
    dns.lookup.mockResolvedValue([{ address: "100.64.81.53", family: 4 }]);
    const before = h.connects;
    expect(await failure(plain)).toMatch(/on a Tailscale tailnet/);
    expect(h.connects).toBe(before);
  });

  it("refuses a name with even one tailnet answer among others", async () => {
    dns.lookup.mockResolvedValue([
      { address: "203.0.113.10", family: 4 },
      { address: "fd7a:115c:a1e0::1", family: 6 },
    ]);
    expect(await failure(plain)).toMatch(/on a Tailscale tailnet/);
  });

  it("dials the address it checked for an ordinary name, so it cannot resolve differently later", async () => {
    h.script = "ready";
    dns.lookup.mockResolvedValue([
      { address: "192.168.1.20", family: 4 },
      { address: "fd00::1", family: 6 },
    ]);
    await connectSshClient(plain);
    expect(dns.lookup).toHaveBeenCalledWith("server.example.test", { all: true });
    expect(h.lastDialHost).toBe("192.168.1.20");
  });

  it("is not second-guessed once authorized: no lookup, the host dialed as given", async () => {
    h.script = "ready";
    dns.lookup.mockRejectedValue(new Error("must not resolve"));
    await connectSshClient({ ...plain, tailnetAuthorized: true });
    expect(dns.lookup).not.toHaveBeenCalled();
    expect(h.lastDialHost).toBe("server.example.test");
  });

  it("leaves the channel to our own box alone", async () => {
    h.script = "ready";
    await connectSshClient({
      host: "100.64.0.1",
      port: 22,
      username: "root",
      privateKey: "key",
      hostChannel: true,
    });
    expect(dns.lookup).not.toHaveBeenCalled();
  });
});
