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
}));
vi.mock("ssh2", () => ({
  Client: class FakeClient extends EventEmitter {
    connect() {
      h.connects += 1;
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
