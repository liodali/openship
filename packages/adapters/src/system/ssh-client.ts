import { reportCaughtError as observeCaughtError } from "@repo/core/diagnostics";
import { Client } from "ssh2";
import type { ClientChannel, ConnectConfig, SFTPWrapper } from "ssh2";
import type { Duplex, Readable } from "node:stream";

import { assertSshDestination, safeErrorMessage } from "@repo/core";
import { resolveHostOutsideTailnet } from "./outbound-target";
import { openCloudflareSshStream } from "./cloudflare-ssh";

import type { SshConfig } from "../types";
import { isSshAuthError } from "./errors";
import {
  describeSshAuthFailure,
  describeSshConnectFailure,
  reconcileKnownHosts,
} from "./ssh-support";

export type StreamLocalCapableClient = Client & {
  openssh_forwardOutStreamLocal?: (
    socketPath: string,
    callback: (err: Error | undefined, stream: ClientChannel) => void,
  ) => void;
};

function toHostVerifier(config: SshConfig): ConnectConfig["hostVerifier"] {
  if (!config.hostVerifier) {
    return undefined;
  }

  return (key: Buffer | string) => config.hostVerifier!(Buffer.isBuffer(key) ? key : Buffer.from(key));
}

/**
 * The authentication methods this connection may offer, in the order ssh2's own
 * default would offer them — minus "none".
 *
 * ssh2 asks every server to authenticate it with NOTHING before it tries the
 * configured password or key. A server that says yes has then signed in
 * without ever seeing that credential — which is exactly what Tailscale SSH
 * does, as the controller's own tailnet identity. So for every connection that
 * is not an explicit Tailscale SSH one, the real credential goes first.
 */
function credentialFirstAuth(config: SshConfig): NonNullable<ConnectConfig["authHandler"]> {
  const order = [
    ...(config.password !== undefined ? ["password" as const] : []),
    ...(config.privateKey !== undefined ? ["publickey" as const] : []),
    ...(config.sshAgent !== undefined ? ["agent" as const] : []),
  ];
  let next = 0;
  return (_methodsLeft, _partialSuccess, done) => {
    if (next >= order.length) return false;
    return order[next++]!;
  };
}

function toConnectConfig(config: SshConfig): ConnectConfig {
  const connect: ConnectConfig = {
    host: config.host,
    port: config.port ?? 22,
    username: config.username ?? "root",
    hostVerifier: toHostVerifier(config),
    password: config.password,
    privateKey: config.privateKey,
    passphrase: config.privateKeyPassphrase,
    agent: config.sshAgent,
    tryKeyboard: false,
    // Explicit rather than relying on ssh2's implicit 20s so callers can shorten it.
    // The container→host channel does (8s): a filtered SYN there would otherwise
    // stall every host operation for 20s apiece with no output.
    readyTimeout: config.readyTimeoutMs ?? 20_000,
    keepaliveInterval: 15_000,
    // 10 (~150s) rather than 3 (45s): a small server pegged by a heavy
    // `docker build` / `bun install` can briefly starve sshd of keepalive
    // replies, and 45s was dropping the SSH channel mid-build (build failed with
    // a bare "exited with code 1"). Still detects a truly-dead link within ~2.5m.
    keepaliveCountMax: 10,
  };
  // Tailscale SSH is the one connection whose credential IS the tailnet
  // identity: it keeps ssh2's default, which offers "none".
  if (config.tailscaleSsh) return connect;
  // No credentials to order: keep ssh2's default handler, which offers "none"
  // first — required for credential-free transports and upstream behavior.
  if (!config.password && !config.privateKey && !config.sshAgent) return connect;
  return { ...connect, authHandler: credentialFirstAuth(config) };
}

export async function connectSshClient(config: SshConfig): Promise<StreamLocalCapableClient> {
  assertSshDestination(config);
  // A connection that was not authorized to use the controller's tailnet must
  // not end up on one, whatever it says about itself: not through an explicit
  // Tailscale connection (refused when it was saved), and not through a tailnet
  // address typed under another connection with any credential attached. The
  // address that was checked is the one dialed.
  // Not for the Cloudflare Access transport: its hostname names an application
  // that cloudflared dials, and nothing here resolves it.
  let dialHost = config.host;
  if (!config.tailscaleSsh && !config.tailnetAuthorized && !config.hostChannel && config.sshTransport !== "cloudflare") {
    ({ ip: dialHost } = await resolveHostOutsideTailnet(config.host));
  }
  // ssh-keyscan cannot reach an Access application over its public SSH port.
  if (config.sshTransport !== "cloudflare") await reconcileKnownHosts(config);

  const client = new Client() as StreamLocalCapableClient;
  const transport = config.sshTransport === "cloudflare" ? openCloudflareSshStream(config.host) : undefined;
  client.once("close", () => transport?.destroy());

  return new Promise<StreamLocalCapableClient>((resolve, reject) => {
    let settled = false;
    let banner = "";

    // A server can speak before authentication. OpenSSH rarely does, but Tailscale
    // SSH sends the reason it is refusing a connection this way — the tailnet policy
    // verdict — and then closes. Kept because the close below carries no cause.
    client.on("banner", (message: Buffer | string) => {
      if (!banner) banner = String(message).replace(/\s+/g, " ").trim().slice(0, 240);
    });

    client.on("ready", () => {
      if (settled) return;
      settled = true;
      resolve(client);
    });

    client.on("error", (err) => { observeCaughtError(err, "adapters/system/ssh-client");
      if (settled) return;
      settled = true;
      transport?.destroy();
      if (isSshAuthError(err)) {
        reject(new Error(describeSshAuthFailure(config, err.message)));
        return;
      }
      reject(new Error(describeSshConnectFailure(config, err.message)));
    });

    client.on("close", () => {
      if (settled) return;
      settled = true;
      reject(new Error(describeSshConnectFailure(
        config,
        banner ? `the server said "${banner}" and closed the connection` : "SSH connection closed before ready",
      )));
    });

    try {
      client.connect({ ...toConnectConfig(config), host: dialHost, ...(transport ? { sock: transport } : {}) });
    } catch (err) {
      observeCaughtError(err, "adapters/system/ssh-client");
      transport?.destroy();
      client.end();
      reject(err);
    }
  });
}

export async function openSftp(client: Client): Promise<SFTPWrapper> {
  return new Promise((resolve, reject) => {
    client.sftp((err, sftp) => {
      if (err) reject(err);
      else resolve(sftp);
    });
  });
}

export async function openSshUnixSocket(
  client: StreamLocalCapableClient,
  socketPath: string,
): Promise<ClientChannel> {
  return new Promise((resolve, reject) => {
    if (!client.openssh_forwardOutStreamLocal) {
      reject(new Error("SSH server/client does not support OpenSSH streamlocal socket forwarding."));
      return;
    }

    client.openssh_forwardOutStreamLocal(socketPath, (err, stream) => {
      if (err) {
        reject(err);
        return;
      }
      resolve(stream);
    });
  });
}

/**
 * The Docker Engine API carried over a plain SSH exec channel (no streamlocal).
 *
 * One copy, in the layer both callers already import: the bridge's ephemeral dial-stdio
 * client and `SshExecutor.openDockerDialStdio` must open the *same* command, or the
 * transport the bridge probes is not the transport it falls back to.
 */
export const DOCKER_DIAL_STDIO_COMMAND = "docker system dial-stdio";

/**
 * Open a raw exec channel for `command` and return the ssh2 ClientChannel
 * (a Duplex: writes → remote stdin, reads ← remote stdout). No PTY is
 * requested, so the byte stream is clean — used to carry
 * `docker system dial-stdio`, which proxies the Docker daemon socket over an
 * exec channel (the same transport `DOCKER_HOST=ssh://` uses). Unlike
 * streamlocal forwarding, exec channels work on every sshd (no
 * `AllowStreamLocalForwarding`) and under the Bun-compiled desktop runtime.
 */
export async function openSshExecChannel(
  client: Client,
  command: string,
): Promise<ClientChannel> {
  return new Promise((resolve, reject) => {
    client.exec(command, (err, stream) => {
      if (err) {
        reject(err);
        return;
      }
      resolve(stream);
    });
  });
}

/**
 * Why a dial-stdio channel died, kept ON the channel.
 *
 * When this transport fails it fails in words: `Cannot connect to the Docker daemon at
 * unix:///var/run/docker.sock` (dockerd not running — the Amazon Linux case), `permission
 * denied while trying to connect to the Docker daemon socket`, `docker: command not found`,
 * or an sshd ForceCommand's own banner (`Please login as the user "ec2-user"…`, exit 142).
 * Every one of those went to `console.warn` in a server log nobody reads, while the caller
 * got a destroyed socket and dockerode turned it into `socket hang up`.
 *
 * Buffering them onto the stream is what lets the bridge answer the request with the real
 * cause instead of a reset — the reader is `dialStdioDiagnostics`, and it needs no
 * plumbing through the three layers between here and there.
 */
const DIAL_STDIO_DIAGNOSTICS = Symbol("openship.dialStdioDiagnostics");

/** First 4 KiB only: the cause is the first line, the rest is a daemon log tail. */
const DIAL_STDIO_STDERR_CAP = 4096;

interface DialStdioDiagnostics {
  stderr: string;
  exitCode: number | null;
  signal: string | null;
  error: string | null;
}

type DiagnosedChannel = Duplex & { [DIAL_STDIO_DIAGNOSTICS]?: DialStdioDiagnostics };

/**
 * Record why `stream` (a dial-stdio channel) fails, and give it its permanent error floor.
 *
 * The floor is not incidental. Between the moment this channel is opened and the moment the
 * bridge pipes it, nothing else listens for `error`; an ssh2 channel error in that window
 * would be an unhandled `error` event and would take the whole API process down over one
 * dead Docker request. This listener is never removed, so that gap does not exist.
 *
 * Idempotent — the pooled executor already attaches it, and the bridge attaches it again
 * without knowing that.
 */
export function attachDialStdioDiagnostics<T extends Duplex>(stream: T): T {
  const channel = stream as T & DiagnosedChannel;
  if (channel[DIAL_STDIO_DIAGNOSTICS]) return stream;

  const diagnostics: DialStdioDiagnostics = {
    stderr: "",
    exitCode: null,
    signal: null,
    error: null,
  };
  channel[DIAL_STDIO_DIAGNOSTICS] = diagnostics;

  const stderr = (stream as unknown as { stderr?: Readable }).stderr;
  stderr?.on("data", (chunk: Buffer) => {
    if (diagnostics.stderr.length >= DIAL_STDIO_STDERR_CAP) return;
    diagnostics.stderr = (diagnostics.stderr + chunk.toString("utf8")).slice(
      0,
      DIAL_STDIO_STDERR_CAP,
    );
  });
  stream.on("exit", (code: unknown, signal: unknown) => {
    diagnostics.exitCode = typeof code === "number" ? code : null;
    diagnostics.signal = typeof signal === "string" ? signal : null;
  });
  stream.on("error", (err: unknown) => { observeCaughtError(err, "adapters/system/ssh-client");
    diagnostics.error ??= safeErrorMessage(err);
  });

  return stream;
}

/**
 * One operator-facing sentence about why a dial-stdio channel failed, or `""` when it never
 * said anything (a stream with no diagnostics attached also reads as `""` — the caller then
 * describes the close itself rather than inventing a cause).
 */
export function dialStdioDiagnostics(stream: Duplex | null | undefined): string {
  const diagnostics = (stream as DiagnosedChannel | null | undefined)?.[DIAL_STDIO_DIAGNOSTICS];
  if (!diagnostics) return "";

  const parts: string[] = [];
  const stderr = diagnostics.stderr.trim();
  if (stderr) parts.push(stderr.replace(/\s+/g, " "));
  if (diagnostics.error) parts.push(diagnostics.error);
  if (diagnostics.signal) parts.push(`killed by ${diagnostics.signal}`);
  else if (diagnostics.exitCode) parts.push(`exit code ${diagnostics.exitCode}`);
  if (parts.length === 0) return "";

  return `\`${DOCKER_DIAL_STDIO_COMMAND}\` reported: ${parts.join(" — ")}`;
}

/**
 * Open a diagnostics-carrying `docker system dial-stdio` channel.
 *
 * The single entry point for this transport: `SshExecutor.openDockerDialStdio` (pooled
 * connection) and the bridge's ephemeral client both go through here, so the command, the
 * diagnostics and the error floor cannot drift apart between the transport the bridge
 * probes and the one it falls back to.
 */
export async function openDockerDialStdioChannel(client: Client): Promise<Duplex> {
  return attachDialStdioDiagnostics(await openSshExecChannel(client, DOCKER_DIAL_STDIO_COMMAND));
}

export async function execSshCommand(
  client: Client,
  command: string,
  timeout = 10_000,
): Promise<{ stdout: string; stderr: string; code: number }> {
  return new Promise((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    let stream: ClientChannel | undefined;
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      if (stream) {
        try {
          stream.close();
        } catch (diagnosticFailure) {
          observeCaughtError(diagnosticFailure, "adapters/system/ssh-client");
          /* already closed */
        }
      }
      reject(new Error(`SSH command timed out after ${timeout}ms: ${command}`));
    }, timeout);

    client.exec(command, (err, execStream) => {
      if (err) {
        clearTimeout(timer);
        reject(err);
        return;
      }

      stream = execStream;

      if (timedOut) {
        // Timer already fired (exec itself was slow to hand back the
        // channel) - tear this one down too instead of leaving it orphaned.
        try {
          stream.close();
        } catch (diagnosticFailure) {
          observeCaughtError(diagnosticFailure, "adapters/system/ssh-client");
          /* already closed */
        }
        return;
      }

      stream.on("data", (chunk: Buffer | string) => {
        stdout += chunk.toString();
      });

      stream.stderr.on("data", (chunk: Buffer | string) => {
        stderr += chunk.toString();
      });

      stream.on("close", (code?: number) => {
        clearTimeout(timer);
        resolve({ stdout: stdout.trim(), stderr: stderr.trim(), code: code ?? 1 });
      });
    });
  });
}
