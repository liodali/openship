import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A server that backs up to itself over SFTP can switch to Tailscale SSH. It
 * then has no password or key to lend the SFTP adapter, so the hydration tells
 * the adapter to sign in by tailnet identity instead. What is worth pinning:
 * the adapter connects with NOTHING on port 22, that this is honored only for a
 * server-linked destination (never for a typed-in external SFTP host), and that
 * a policy refusal reaches the operator in the server's words.
 */

const fake = vi.hoisted(() => ({
  connects: [] as Array<Record<string, unknown>>,
  script: "ready" as "ready" | "refuse",
  banner: "",
}));

vi.mock("ssh2", async () => {
  const { EventEmitter } = await import("node:events");
  return {
    Client: class extends EventEmitter {
      connect(config: Record<string, unknown>) {
        fake.connects.push(config);
        queueMicrotask(() => {
          if (fake.script === "refuse") {
            if (fake.banner) this.emit("banner", fake.banner);
            this.emit("close");
            return;
          }
          this.emit("ready");
        });
        return this;
      }

      sftp(callback: (error: Error | undefined, sftp: unknown) => void) {
        callback(undefined, {
          stat: (_path: string, done: (error: Error) => void) =>
            done(Object.assign(new Error("no such file"), { code: 2 })),
          unlink: (_path: string, done: (error?: Error | null) => void) => done(null),
        });
      }

      end() {
        this.emit("close");
      }
    },
  };
});

import "../src/backup/destinations/sftp";
import { resolveDestination } from "../src/backup/registry";
import type { BackupDestinationRow } from "../src/backup/types";

const serverRow = (over: Partial<BackupDestinationRow> = {}): BackupDestinationRow => ({
  id: "dest_1",
  organizationId: "org_1",
  name: "Server backups",
  kind: "openship_server",
  endpoint: null,
  region: null,
  bucket: null,
  pathPrefix: "/backups",
  // The machine's own sshd is on 1234; Tailscale SSH is on 22 of this address.
  sshHost: "100.64.0.1",
  sshPort: 1234,
  sshUser: "rocky",
  serverId: "srv_1",
  accessKeyIdEnc: null,
  secretAccessKeyEnc: null,
  sftpPasswordEnc: null,
  sftpPrivateKeyEnc: null,
  sftpKeyPassphraseEnc: null,
  sftpTailscaleSsh: true,
  ...over,
});

beforeEach(() => {
  fake.connects = [];
  fake.script = "ready";
  fake.banner = "";
});
afterEach(() => vi.restoreAllMocks());

describe("server-linked SFTP over Tailscale SSH", () => {
  it("connects with no credential, on port 22, and the operation succeeds", async () => {
    const destination = resolveDestination(serverRow());
    await destination.delete("backups/old.tar");
    expect(fake.connects).toHaveLength(1);
    const config = fake.connects[0]!;
    expect(config).toMatchObject({ host: "100.64.0.1", port: 22, username: "rocky" });
    expect(config).not.toHaveProperty("password");
    expect(config).not.toHaveProperty("privateKey");
    expect(config).not.toHaveProperty("passphrase");
  });

  it("still requires a credential when the server has none and is not on Tailscale SSH", () => {
    expect(() => resolveDestination(serverRow({ sftpTailscaleSsh: undefined }))).toThrow(
      /requires a password or private key/,
    );
    expect(() => resolveDestination(serverRow({ sftpTailscaleSsh: false }))).toThrow(
      /requires a password or private key/,
    );
  });

  it("never honors the flag for a typed-in external SFTP destination", () => {
    const external = serverRow({ kind: "sftp", sftpTailscaleSsh: true });
    expect(() => resolveDestination(external)).toThrow(/requires a password or private key/);
    expect(fake.connects).toHaveLength(0);
  });

  it("refuses it on a hosted control plane, which has no tailnet to dial from", () => {
    expect(() => resolveDestination(serverRow({ publicNetworkOnly: true }))).toThrow(
      /hosted control plane cannot reach/,
    );
  });

  it("reports a tailnet policy refusal in the server's words", async () => {
    fake.script = "refuse";
    fake.banner = "tailscale: tailnet policy does not permit you to SSH to this node";
    const failure = await resolveDestination(serverRow())
      .delete("backups/old.tar")
      .catch((error: unknown) => error as Error);
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain(
      "tailnet policy does not permit you to SSH to this node",
    );
  });

  it("keeps an ordinary password destination exactly as it was", async () => {
    await resolveDestination(
      serverRow({ sftpTailscaleSsh: undefined, sftpPasswordEnc: "plain-password" }),
    ).delete("backups/old.tar");
    expect(fake.connects[0]).toMatchObject({
      host: "100.64.0.1",
      port: 1234,
      username: "rocky",
      password: "plain-password",
    });
  });
});
