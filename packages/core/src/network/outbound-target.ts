/**
 * SSRF guard for user-supplied outbound targets (webhook URLs, backup-destination
 * endpoints/hosts, container registry hosts, …). Blocks loopback / private /
 * link-local / metadata / CGNAT / ULA destinations, and — for hostnames —
 * resolves DNS and rejects if ANY resolved address is private. Transports must
 * dial the returned IP to prevent DNS rebinding. Centralized so outbound sinks
 * share one policy instead of ad-hoc per-call regexes.
 *
 * Entry points:
 *   - `assertPublicUrlLiteral` / `assertPublicHostLiteral` — sync, literal-only
 *     (no DNS). Use at create/update validation time to reject obvious abuse.
 *   - `assertPublicUrl` / `assertPublicHost` — async validation for create/update.
 *   - `resolvePinnedHost` — use its returned IP for the actual connection;
 *     validation followed by a second DNS lookup is not a safe transport.
 */

import { reportCaughtError as observeCaughtError } from "../diagnostics";
import { lookup } from "node:dns/promises";
import net from "node:net";
import ipaddr from "ipaddr.js";
import { AppError } from "../errors";

export class SsrfError extends AppError {
  readonly status = 400;
  constructor(message: string) {
    super(message, 400, "SSRF_BLOCKED");
    this.name = "SsrfError";
  }
}

/**
 * Classify an IP literal (v4/v6, incl. v4-mapped / NAT64) as non-public. Uses
 * ipaddr.js's audited range classifier instead of hand-rolled range checks:
 * anything that isn't a globally-routable unicast address is refused. v4-mapped
 * IPv6 (`::ffff:…`, dotted OR hex) is unwrapped to its embedded v4 and classified
 * there, so `::ffff:7f00:1` (127.0.0.1) / `::ffff:a9fe:a9fe` (metadata) are caught.
 */
export function isPrivateIp(ipRaw: string): boolean {
  const ip = ipRaw.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!ipaddr.isValid(ip)) return false; // not an IP literal
  const addr = ipaddr.parse(ip);
  if (addr.kind() === "ipv6") {
    const v6 = addr as ipaddr.IPv6;
    if (v6.isIPv4MappedAddress()) return v6.toIPv4Address().range() !== "unicast";
    // Only a global unicast v6 is allowed — rejects loopback / linkLocal /
    // uniqueLocal / multicast / reserved / unspecified AND the v4-embedding
    // transition ranges (NAT64 rfc6052, rfc6145, 6to4, teredo).
    return v6.range() !== "unicast";
  }
  return (addr as ipaddr.IPv4).range() !== "unicast";
}

/** A hostname literal (not an IP) that must never be reached. */
export function isBlockedHostname(host: string): boolean {
  const h = normalizeHost(host);
  return (
    h === "localhost" ||
    h === "ip6-localhost" ||
    h.endsWith(".localhost") ||
    h.endsWith(".internal") ||
    h.endsWith(".local")
  );
}

function normalizeHost(host: string): string {
  return host.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
}

/** Sync literal-only host guard (no DNS). Throws SsrfError if blocked. */
export function assertPublicHostLiteral(hostRaw: string): void {
  const host = normalizeHost(hostRaw);
  if (!host) throw new SsrfError("Empty host");
  if (net.isIP(host)) {
    if (isPrivateIp(host)) throw new SsrfError(`Refusing request to a private/loopback IP: ${host}`);
    return;
  }
  if (isBlockedHostname(host)) throw new SsrfError(`Refusing request to an internal host: ${host}`);
}

/** Sync literal-only URL guard. `allowHttp` permits plaintext http (default https-only). */
export function assertPublicUrlLiteral(raw: string, opts: { allowHttp?: boolean } = {}): void {
  let url: URL;
  try {
    url = new URL(raw);
  } catch (diagnosticFailure) {
    observeCaughtError(diagnosticFailure, "adapters/system/outbound-target");
    throw new SsrfError(`Malformed URL: ${raw}`);
  }
  if (url.protocol !== "https:" && !(opts.allowHttp && url.protocol === "http:")) {
    throw new SsrfError(`Only ${opts.allowHttp ? "http(s)" : "https"} URLs are allowed: ${raw}`);
  }
  assertPublicHostLiteral(url.hostname);
}

/** Async host guard: literal check + DNS-resolve and reject if ANY resolved
 *  address is private. Validation only; transports must use resolvePinnedHost. */
export async function assertPublicHost(hostRaw: string): Promise<void> {
  await resolvePinnedHost(hostRaw);
}

/** Resolve + validate a host, returning a pinned IP to connect to. */
export async function resolvePinnedHost(
  hostRaw: string,
  allowPrivate = false,
  signal: AbortSignal = AbortSignal.timeout(10_000),
): Promise<{ ip: string; family: number }> {
  const host = normalizeHost(hostRaw);
  if (!host) throw new SsrfError("Empty host");
  signal.throwIfAborted();
  const literal = net.isIP(host);
  if (literal) {
    if (!allowPrivate && isPrivateIp(host)) {
      throw new SsrfError(`Refusing request to a private/loopback IP: ${host}`);
    }
    return { ip: host, family: literal };
  }
  if (!allowPrivate && isBlockedHostname(host)) {
    throw new SsrfError(`Refusing request to an internal host: ${host}`);
  }
  let addrs: { address: string; family: number }[];
  try {
    // dns.lookup cannot be cancelled. Stop awaiting it at the deadline, and
    // never start an HTTP request if the resolver eventually completes late.
    addrs = await new Promise((resolve, reject) => {
      signal.throwIfAborted();
      const aborted = () => reject(signal.reason);
      signal.addEventListener("abort", aborted, { once: true });
      lookup(host, { all: true })
        .then(resolve, reject)
        .finally(() => {
          signal.removeEventListener("abort", aborted);
        });
    });
  } catch (diagnosticFailure) {
    observeCaughtError(diagnosticFailure, "adapters/system/outbound-target");
    signal.throwIfAborted();
    throw new SsrfError(`Cannot resolve host: ${host}`);
  }
  if (addrs.length === 0) throw new SsrfError(`Host does not resolve: ${host}`);
  if (!allowPrivate) {
    for (const a of addrs) {
      if (isPrivateIp(a.address)) {
        throw new SsrfError(`Host ${host} resolves to a private/loopback IP (${a.address})`);
      }
    }
  }
  // Prefer IPv4, else the first resolved address.
  const chosen = addrs.find((a) => a.family === 4) ?? addrs[0];
  return { ip: chosen.address, family: chosen.family };
}

/** Async URL validation: protocol + literal + DNS. Does not pin a transport. */
export async function assertPublicUrl(raw: string, opts: { allowHttp?: boolean } = {}): Promise<void> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch (diagnosticFailure) {
    observeCaughtError(diagnosticFailure, "adapters/system/outbound-target");
    throw new SsrfError(`Malformed URL: ${raw}`);
  }
  if (url.protocol !== "https:" && !(opts.allowHttp && url.protocol === "http:")) {
    throw new SsrfError(`Only ${opts.allowHttp ? "http(s)" : "https"} URLs are allowed: ${raw}`);
  }
  await assertPublicHost(url.hostname);
}

/**
 * True for an address a Tailscale peer can occupy: the CGNAT range
 * 100.64.0.0/10, or Tailscale's own IPv6 ULA prefix fd7a:115c:a1e0::/48 (the
 * address MagicDNS answers alongside the v4 one). Any other private range —
 * generic ULA included — stays rejected: it is not a tailnet peer, it is an
 * unrelated private host.
 */
export function isTailnetIp(ipRaw: string): boolean {
  const ip = ipRaw.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!ipaddr.isValid(ip)) return false;
  const addr = ipaddr.parse(ip);
  if (addr.kind() === "ipv6") {
    const v6 = addr as ipaddr.IPv6;
    // A v4-mapped address is classified by its embedded v4 (::ffff:100.64.0.1
    // is still a tailnet address; a mapped loopback/metadata is not).
    if (v6.isIPv4MappedAddress()) return isTailnetIp(v6.toIPv4Address().toString());
    try {
      return v6.match(ipaddr.IPv6.parse("fd7a:115c:a1e0::"), 48);
    } catch {
      return false;
    }
  }
  try {
    return (addr as ipaddr.IPv4).match(ipaddr.IPv4.parse("100.64.0.0"), 10);
  } catch {
    return false;
  }
}

/**
 * Dedicated resolution for trusted tailnet connections (`connectionNetwork =
 * "tailscale"`). This is NOT the caller-controlled `allowPrivate` bypass: the
 * resolved address must be a tailnet peer (100.64.0.0/10) or it is refused —
 * loopback, link-local/metadata, other private ranges and public addresses
 * never pass. Hostnames resolve like the public resolver and EVERY answer must
 * be a tailnet address, so a rebind to a public or unrelated private host is
 * rejected before anything dials. Transports must dial the returned IP.
 */
export async function resolveTailnetHost(
  hostRaw: string,
  signal: AbortSignal = AbortSignal.timeout(10_000),
): Promise<{ ip: string; family: number }> {
  const host = normalizeHost(hostRaw);
  if (!host) throw new SsrfError("Empty host");
  signal.throwIfAborted();
  const literal = net.isIP(host);
  if (literal) {
    if (!isTailnetIp(host)) {
      throw new SsrfError(
        `A Tailscale connection requires a tailnet address (100.64.0.0/10 or a MagicDNS name): ${host}`,
      );
    }
    return { ip: host, family: literal };
  }
  if (isBlockedHostname(host)) {
    throw new SsrfError(`Refusing request to an internal host: ${host}`);
  }
  let addrs: { address: string; family: number }[];
  try {
    addrs = await new Promise((resolve, reject) => {
      signal.throwIfAborted();
      const aborted = () => reject(signal.reason);
      signal.addEventListener("abort", aborted, { once: true });
      lookup(host, { all: true })
        .then(resolve, reject)
        .finally(() => {
          signal.removeEventListener("abort", aborted);
        });
    });
  } catch (diagnosticFailure) {
    observeCaughtError(diagnosticFailure, "adapters/system/outbound-target");
    signal.throwIfAborted();
    throw new SsrfError(`Cannot resolve host in the controller's network: ${host}`);
  }
  if (addrs.length === 0) throw new SsrfError(`Host does not resolve: ${host}`);
  for (const a of addrs) {
    if (!isTailnetIp(a.address)) {
      throw new SsrfError(
        `Host ${host} does not resolve to a tailnet address (${a.address}). Use the peer's tailnet IP or MagicDNS name.`,
      );
    }
  }
  const chosen = addrs.find((a) => a.family === 4) ?? addrs[0];
  return { ip: chosen.address, family: chosen.family };
}

/**
 * Resolve a host for a connection that may NOT use the controller's tailnet.
 *
 * Reaching a tailnet address rides on the controller's own tailnet membership,
 * and a Tailscale SSH server signs in that identity without asking for anything
 * else — so which organization may end up on one is an authorization question,
 * not an addressing one. This is its enforcement at the dial: a tailnet address
 * is refused however it was spelled, as a literal or through a name, and the
 * address that was checked is the one returned to dial, so a name cannot
 * resolve one way here and another way a moment later.
 *
 * Deliberately NOT the public-only policy: an organization that does not own the
 * box keeps the ordinary access to other private networks it always had. Only
 * the tailnet is the operator's.
 */
export async function resolveHostOutsideTailnet(
  hostRaw: string,
  signal: AbortSignal = AbortSignal.timeout(10_000),
): Promise<{ ip: string; family: number }> {
  const refused = () =>
    new SsrfError(
      "This address is on a Tailscale tailnet, which only the organization that owns this Openship instance may reach. Choose the Tailscale connection, or use an address outside the tailnet.",
    );
  const host = normalizeHost(hostRaw);
  if (!host) throw new SsrfError("Empty host");
  signal.throwIfAborted();
  const literal = net.isIP(host);
  if (literal) {
    if (isTailnetIp(host)) throw refused();
    return { ip: host, family: literal };
  }
  if (isBlockedHostname(host)) {
    throw new SsrfError(`Refusing request to an internal host: ${host}`);
  }
  let addrs: { address: string; family: number }[];
  try {
    addrs = await new Promise((resolve, reject) => {
      signal.throwIfAborted();
      const aborted = () => reject(signal.reason);
      signal.addEventListener("abort", aborted, { once: true });
      lookup(host, { all: true })
        .then(resolve, reject)
        .finally(() => {
          signal.removeEventListener("abort", aborted);
        });
    });
  } catch (diagnosticFailure) {
    observeCaughtError(diagnosticFailure, "adapters/system/outbound-target");
    signal.throwIfAborted();
    throw new SsrfError(`Cannot resolve host: ${host}`);
  }
  if (addrs.length === 0) throw new SsrfError(`Host does not resolve: ${host}`);
  // EVERY answer must be clear of the tailnet: one that is not means the name
  // can land on it, whatever the others say.
  for (const a of addrs) {
    if (isTailnetIp(a.address)) throw refused();
  }
  const chosen = addrs.find((a) => a.family === 4) ?? addrs[0];
  return { ip: chosen.address, family: chosen.family };
}
