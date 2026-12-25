import { shellSplitWords } from "./shell-split";

export type SshTransport = "direct" | "cloudflare";

/** A transport is a capability, never a caller-supplied command to run locally. */
export function normalizeSshTransport(value: unknown): SshTransport {
  if (value == null || value === "direct") return "direct";
  if (value === "cloudflare") return "cloudflare";
  throw new Error("Unsupported SSH transport. Choose direct SSH or Cloudflare Access.");
}

/** Which network layer an SSH connection dials through. Ordinary SSH over a
 *  tailnet address is still the direct transport — Tailscale is the network,
 *  not the authentication. Native Tailscale SSH is NOT this (it intercepts
 *  port 22 with its own auth and is a separate capability). */
export type SshConnectionNetwork = "default" | "tailscale";

export function normalizeSshConnectionNetwork(value: unknown): SshConnectionNetwork {
  if (value == null || value === "default") return "default";
  if (value === "tailscale") return "tailscale";
  throw new Error("Unsupported connection network. Choose default or Tailscale.");
}

/**
 * The three connections the server form offers. A presentation choice, not a
 * wire field: Tailscale is direct SSH over the tailnet, so one choice maps to a
 * (transport, network) pair. Both directions live here so a form, an editor and
 * a list row cannot disagree about what a saved server means.
 */
export type SshConnectionChoice = "ssh" | "tailscale" | "cloudflare";

export function sshSettingsForChoice(choice: SshConnectionChoice): {
  sshTransport: SshTransport;
  connectionNetwork: SshConnectionNetwork;
} {
  if (choice === "cloudflare") return { sshTransport: "cloudflare", connectionNetwork: "default" };
  return { sshTransport: "direct", connectionNetwork: choice === "tailscale" ? "tailscale" : "default" };
}

export function connectionChoiceFor(settings: {
  sshTransport?: string | null;
  connectionNetwork?: string | null;
}): SshConnectionChoice {
  if (normalizeSshTransport(settings.sshTransport) === "cloudflare") return "cloudflare";
  return normalizeSshConnectionNetwork(settings.connectionNetwork) === "tailscale" ? "tailscale" : "ssh";
}

/**
 * Tailscale SSH as an authentication method: the destination's `tailscaled` IS
 * the SSH server on the tailnet address, port 22, and it accepts or refuses the
 * connection by tailnet identity. The client sends no credential at all, so
 * who can log in as which user is decided by the tailnet's SSH policy — never
 * by a password, a key, or anything stored here.
 */
export const TAILSCALE_SSH_AUTH = "tailscale";

/** The only port Tailscale SSH ever listens on: tailnet traffic to :22 is intercepted. */
export const TAILSCALE_SSH_PORT = 22;

export function isTailscaleSshAuth(method: unknown): boolean {
  return method === TAILSCALE_SSH_AUTH;
}

/** Where Tailscale SSH makes sense, and what it fixes. */
export function assertSshAuthMethod(settings: {
  sshAuthMethod?: string | null;
  sshTransport?: string | null;
  connectionNetwork?: string | null;
  sshPort?: number | null;
  sshJumpHost?: string | null;
}): void {
  if (!isTailscaleSshAuth(settings.sshAuthMethod)) return;
  if (normalizeSshConnectionNetwork(settings.connectionNetwork) !== "tailscale") {
    throw new Error("Tailscale SSH is only available on a Tailscale connection.");
  }
  if (normalizeSshTransport(settings.sshTransport) !== "direct" || settings.sshJumpHost?.trim()) {
    throw new Error("Tailscale SSH uses the tailnet directly, without Cloudflare Access or a jump host.");
  }
  const port = settings.sshPort ?? 22;
  if (port !== TAILSCALE_SSH_PORT) {
    throw new Error(`Tailscale SSH listens on port ${TAILSCALE_SSH_PORT} of the tailnet address.`);
  }
}

export function cloudflareSshUrl(host: string): string {
  // Cloudflare Access needs a public application hostname, not a URL, an IP,
  // or OpenSSH substitutions. The same validation protects both ssh clients.
  if (!/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(host)) {
    throw new Error("Cloudflare Access requires an application hostname, such as ssh.example.com.");
  }
  return `https://${host.toLowerCase()}/`;
}

// OpenSSH options are not just connection settings: several execute local
// commands, read/write files, or bypass our managed transport. Accept only
// tuning options, including for settings saved by older releases.
const TUNING_OPTIONS = new Set([
  "addressfamily", "ciphers", "compression", "connectionattempts",
  "connecttimeout", "hostkeyalgorithms", "ipqos", "kexalgorithms", "loglevel",
  "macs", "pubkeyacceptedalgorithms", "pubkeyacceptedkeytypes", "rekeylimit",
  "serveralivecountmax", "serveraliveinterval", "tcpkeepalive",
]);
const SIMPLE_FLAGS = new Set(["-4", "-6", "-C", "-q", "-v", "-vv", "-vvv", "-T"]);

export function parseSshTuningArgs(value?: string | null): string[] {
  if (!value?.trim()) return [];
  if (value.length > 4096 || /[\x00-\x1f\x7f]/.test(value)) {
    throw new Error("SSH options must contain only connection tuning arguments.");
  }
  const words = shellSplitWords(value);
  const args: string[] = [];
  for (let i = 0; i < words.length; i++) {
    const word = words[i]!;
    if (SIMPLE_FLAGS.has(word)) {
      args.push(word);
      continue;
    }
    const option = word === "-o" ? words[++i] : word.startsWith("-o") ? word.slice(2) : undefined;
    const match = option?.match(/^([a-z][a-z0-9]*)(?:=| +)([-+^a-z0-9_@.,:/]+)$/i);
    if (!match || !TUNING_OPTIONS.has(match[1]!.toLowerCase())) {
      throw new Error("Unsupported SSH option. Use connection tuning options and the dedicated jump host field.");
    }
    args.push("-o", `${match[1]}=${match[2]}`);
  }
  return args;
}

export function assertSshDestination(config: {
  host: string;
  username?: string;
  port?: number;
  sshJumpHost?: string;
  sshTransport?: string | null;
  connectionNetwork?: string | null;
  /** Set only by `buildSshConfig`, after it validated the connection. */
  tailscaleSsh?: boolean;
}): void {
  const transport = normalizeSshTransport(config.sshTransport);
  const connectionNetwork = normalizeSshConnectionNetwork(config.connectionNetwork);
  if (config.tailscaleSsh) {
    // The one setting that lets an executor connect with NO credential must
    // never travel alone: it is re-checked here, where the dial happens, so a
    // config cannot carry it onto another network or port.
    if (connectionNetwork !== "tailscale" || transport !== "direct" || config.sshJumpHost?.trim()) {
      throw new Error("Tailscale SSH is only available on a Tailscale connection.");
    }
    if ((config.port ?? TAILSCALE_SSH_PORT) !== TAILSCALE_SSH_PORT) {
      throw new Error(`Tailscale SSH listens on port ${TAILSCALE_SSH_PORT} of the tailnet address.`);
    }
  }
  if (connectionNetwork === "tailscale") {
    // Tailscale is the network layer under ordinary direct SSH. It has no
    // semantics together with Cloudflare Access (an application-hostname
    // transport) or a jump host (a separate pre-tunnel hop) — those
    // combinations were never routed and must not silently mean "direct".
    if (transport !== "direct") {
      throw new Error("A Tailscale connection uses direct SSH, not Cloudflare Access.");
    }
    if (config.sshJumpHost?.trim()) {
      throw new Error("Choose either Tailscale or a jump host for this SSH connection.");
    }
  }
  if (transport === "cloudflare") {
    cloudflareSshUrl(config.host);
    if (config.sshJumpHost?.trim()) {
      throw new Error("Choose either Cloudflare Access or a jump host for this SSH connection.");
    }
  }
  // Besides argv safety, reject characters expanded by ProxyJump/config
  // substitutions in system OpenSSH. Configuration on disk is operator-owned.
  const host = /^(?!-)[a-z0-9_[\].:%-]+$/i;
  const user = /^[a-z0-9_][a-z0-9_.-]*$/i;
  if (!host.test(config.host) || (config.username !== undefined && !user.test(config.username)) ||
      (config.port !== undefined && (!Number.isInteger(config.port) || config.port < 1 || config.port > 65535))) {
    throw new Error("Invalid SSH host, username or port.");
  }
  if (config.sshJumpHost) {
    for (const jump of config.sshJumpHost.trim().split(",")) {
      const parts = jump.split("@");
      if (parts.length > 2 || (parts.length === 2 && !user.test(parts[0]!)) || !host.test(parts.at(-1)!)) {
        throw new Error("Invalid SSH jump host. Use [user@]host[:port].");
      }
    }
  }
}

/** Validate persisted/request settings before writes as well as at the SSH sink. */
export function assertSshSettings(settings: {
  sshHost?: string | null;
  sshPort?: number | null;
  sshUser?: string | null;
  sshJumpHost?: string | null;
  sshArgs?: string | null;
  sshTransport?: string | null;
  connectionNetwork?: string | null;
  sshAuthMethod?: string | null;
}): void {
  assertSshDestination({
    host: settings.sshHost?.trim() ?? "",
    username: settings.sshUser?.trim() || "root",
    port: settings.sshPort ?? 22,
    sshJumpHost: settings.sshJumpHost?.trim() || undefined,
    sshTransport: settings.sshTransport,
    connectionNetwork: settings.connectionNetwork,
  });
  assertSshAuthMethod(settings);
  parseSshTuningArgs(settings.sshArgs);
}
