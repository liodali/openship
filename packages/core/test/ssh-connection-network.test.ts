import { afterEach, describe, expect, it, vi } from "vitest";
import {
  assertSshAuthMethod,
  assertSshDestination,
  assertSshSettings,
  connectionChoiceFor,
  isTailscaleSshAuth,
  normalizeSshConnectionNetwork,
  sshSettingsForChoice,
  TAILSCALE_SSH_PORT,
} from "../src/ssh-options";
import { isTailnetIp, resolveHostOutsideTailnet, resolveTailnetHost, SsrfError } from "../src/network/outbound-target";

const dns = vi.hoisted(() => ({ lookup: vi.fn() }));
vi.mock("node:dns/promises", () => dns);

afterEach(() => {
  dns.lookup.mockReset();
});

describe("connection network selection", () => {
  it("keeps older rows and callers on the default network", () => {
    expect(normalizeSshConnectionNetwork(undefined)).toBe("default");
    expect(normalizeSshConnectionNetwork(null)).toBe("default");
    expect(normalizeSshConnectionNetwork("tailscale")).toBe("tailscale");
  });
  it.each(["mesh", "tor", {}, 1])("rejects unsupported network %j", (value) => {
    expect(() => normalizeSshConnectionNetwork(value)).toThrow();
  });
  it("accepts a direct-SSH tailnet combination", () => {
    expect(() =>
      assertSshSettings({
        sshHost: "host.tailnet-name.ts.net",
        sshPort: 22,
        connectionNetwork: "tailscale",
      }),
    ).not.toThrow();
    expect(() =>
      assertSshSettings({
        sshHost: "100.100.1.5",
        sshPort: 1234,
        sshTransport: "direct",
        connectionNetwork: "tailscale",
      }),
    ).not.toThrow();
  });
  it("refuses combinations the dial never implements", () => {
    const base = { host: "host.tailnet-name.ts.net", connectionNetwork: "tailscale" };
    // Cloudflare Access is an application-hostname transport; a jump host is a
    // pre-tunnel hop. Neither has tailnet semantics, and silently meaning
    // "direct" would misrepresent the saved connection.
    expect(() => assertSshDestination({ ...base, sshTransport: "cloudflare" })).toThrow(
      /direct SSH/,
    );
    expect(() => assertSshDestination({ ...base, sshJumpHost: "bastion.example.com" })).toThrow(
      /either/i,
    );
    // Default rows keep every existing combination.
    expect(() =>
      assertSshDestination({
        host: "ssh.example.com",
        sshTransport: "cloudflare",
        connectionNetwork: "default",
      }),
    ).not.toThrow();
  });
});

describe("tailnet address classifier", () => {
  it("accepts the whole Tailscale CGNAT range and nothing else", () => {
    expect(isTailnetIp("100.64.0.1")).toBe(true);
    expect(isTailnetIp("100.101.102.103")).toBe(true);
    expect(isTailnetIp("100.127.255.254")).toBe(true);
    expect(isTailnetIp("::ffff:100.64.0.1")).toBe(true);
    // Tailscale's own IPv6 ULA prefix — the v6 answer MagicDNS returns for a peer.
    expect(isTailnetIp("fd7a:115c:a1e0::1")).toBe(true);
    expect(isTailnetIp("fd7a:115c:a1e0:9::abcd")).toBe(true);
    // Generic ULA outside Tailscale's prefix is an unrelated private host.
    expect(isTailnetIp("fd00::1")).toBe(false);
    expect(isTailnetIp("fd7a:115c:a1e1::1")).toBe(false);
    expect(isTailnetIp("100.63.255.255")).toBe(false);
    expect(isTailnetIp("100.128.0.1")).toBe(false);
    expect(isTailnetIp("10.0.0.5")).toBe(false);
    expect(isTailnetIp("192.168.1.1")).toBe(false);
    expect(isTailnetIp("127.0.0.1")).toBe(false);
    expect(isTailnetIp("169.254.169.254")).toBe(false);
    expect(isTailnetIp("::ffff:127.0.0.1")).toBe(false);
    expect(isTailnetIp("::1")).toBe(false);
    expect(isTailnetIp("not-an-ip")).toBe(false);
  });
});

describe("resolveTailnetHost", () => {
  it("pins a tailnet literal", async () => {
    await expect(resolveTailnetHost("100.64.12.34")).resolves.toEqual({
      ip: "100.64.12.34",
      family: 4,
    });
    expect(dns.lookup).not.toHaveBeenCalled();
  });
  it.each([
    "1.2.3.4", // public — tailscale mode dials tailnet addresses only
    "127.0.0.1",
    "::1",
    "0.0.0.0",
    "10.1.2.3",
    "172.16.0.9",
    "192.168.1.10", // unrelated private hosts
    "169.254.169.254", // cloud metadata
    "100.63.1.1",
    "100.128.1.1", // just outside the CGNAT range
    "::ffff:169.254.169.254", // v4-mapped metadata
  ])("refuses non-tailnet literal %s", async (host) => {
    await expect(resolveTailnetHost(host)).rejects.toBeInstanceOf(SsrfError);
  });
  it.each(["localhost", "api.internal", "printer.local"])(
    "refuses blocked hostname %s",
    async (host) => {
      await expect(resolveTailnetHost(host)).rejects.toBeInstanceOf(SsrfError);
    },
  );
  it("resolves a MagicDNS name and returns the pinned dial IP", async () => {
    dns.lookup.mockResolvedValue([
      { address: "100.84.1.2", family: 4 },
      { address: "fd7a:115c:a1e0::1", family: 6 },
    ]);
    // Every answer must be a tailnet peer; the v4 answer is the dial target.
    await expect(resolveTailnetHost("Host.Tailnet-Name.ts.net")).resolves.toEqual({
      ip: "100.84.1.2",
      family: 4,
    });
    expect(dns.lookup).toHaveBeenCalledWith("host.tailnet-name.ts.net", { all: true });
  });
  it("refuses a hostname whose answers leave the tailnet (rebinding guard)", async () => {
    dns.lookup.mockResolvedValue([
      { address: "100.84.1.2", family: 4 },
      { address: "1.2.3.4", family: 4 },
    ]);
    await expect(resolveTailnetHost("rebinding.tailnet-name.ts.net")).rejects.toBeInstanceOf(
      SsrfError,
    );
    dns.lookup.mockResolvedValue([{ address: "192.168.0.20", family: 4 }]);
    await expect(resolveTailnetHost("lan.tailnet-name.ts.net")).rejects.toBeInstanceOf(SsrfError);
  });
  it("reports an unresolvable peer without fabricating reachability", async () => {
    dns.lookup.mockRejectedValue(new Error("ENOTFOUND"));
    await expect(resolveTailnetHost("gone.tailnet-name.ts.net")).rejects.toThrow(/Cannot resolve/);
    dns.lookup.mockResolvedValue([]);
    await expect(resolveTailnetHost("empty.tailnet-name.ts.net")).rejects.toThrow(
      /does not resolve/i,
    );
  });
  it("honors an abort signal", async () => {
    dns.lookup.mockImplementation(() => new Promise(() => {}));
    const controller = new AbortController();
    controller.abort();
    await expect(
      resolveTailnetHost("slow.tailnet-name.ts.net", controller.signal),
    ).rejects.toThrow();
  });
});

describe("connection choice mapping", () => {
  it("maps each offered choice to exactly one transport and network", () => {
    expect(sshSettingsForChoice("ssh")).toEqual({ sshTransport: "direct", connectionNetwork: "default" });
    expect(sshSettingsForChoice("tailscale")).toEqual({ sshTransport: "direct", connectionNetwork: "tailscale" });
    expect(sshSettingsForChoice("cloudflare")).toEqual({ sshTransport: "cloudflare", connectionNetwork: "default" });
  });
  it("reads a saved row back to the same choice, including rows saved before the field existed", () => {
    expect(connectionChoiceFor({})).toBe("ssh");
    expect(connectionChoiceFor({ sshTransport: "direct", connectionNetwork: "tailscale" })).toBe("tailscale");
    expect(connectionChoiceFor({ sshTransport: "cloudflare", connectionNetwork: "default" })).toBe("cloudflare");
  });
  it("round-trips, so a form and an editor cannot disagree about a saved server", () => {
    for (const choice of ["ssh", "tailscale", "cloudflare"] as const) {
      expect(connectionChoiceFor(sshSettingsForChoice(choice))).toBe(choice);
    }
  });
});

describe("Tailscale SSH authentication", () => {
  const tailscale = { sshHost: "host.tailnet-name.ts.net", sshAuthMethod: "tailscale", connectionNetwork: "tailscale" };

  it("is the tailnet's own SSH, so it is exactly a Tailscale connection on port 22", () => {
    expect(isTailscaleSshAuth("tailscale")).toBe(true);
    expect(TAILSCALE_SSH_PORT).toBe(22);
    expect(() => assertSshAuthMethod(tailscale)).not.toThrow();
    expect(() => assertSshAuthMethod({ ...tailscale, sshPort: 22 })).not.toThrow();
    // The same rules run through the shared settings check used when saving.
    expect(() => assertSshSettings({ ...tailscale, sshUser: "rocky" })).not.toThrow();
  });

  it("refuses the settings that would misdescribe the connection", () => {
    expect(() => assertSshAuthMethod({ ...tailscale, connectionNetwork: undefined }))
      .toThrow(/only available on a Tailscale connection/);
    expect(() => assertSshAuthMethod({ ...tailscale, connectionNetwork: "default" }))
      .toThrow(/only available on a Tailscale connection/);
    expect(() => assertSshAuthMethod({ ...tailscale, sshPort: 1234 })).toThrow(/listens on port 22/);
    expect(() => assertSshAuthMethod({ ...tailscale, sshTransport: "cloudflare" })).toThrow(/without Cloudflare Access or a jump host/);
    expect(() => assertSshAuthMethod({ ...tailscale, sshJumpHost: "bastion.example.com" })).toThrow(/without Cloudflare Access or a jump host/);
  });

  it("leaves every other authentication method exactly as it was", () => {
    // An ordinary server on any port, and any non-Tailscale port on a tailnet
    // address with a key — the rules above are about Tailscale SSH only.
    expect(() => assertSshAuthMethod({ sshAuthMethod: "password", sshPort: 2222 })).not.toThrow();
    expect(() => assertSshAuthMethod({ sshAuthMethod: "key", connectionNetwork: "tailscale", sshPort: 1234 })).not.toThrow();
    expect(() => assertSshAuthMethod({ sshAuthMethod: "agent", sshPort: 2222 })).not.toThrow();
    expect(() => assertSshAuthMethod({})).not.toThrow();
    expect(isTailscaleSshAuth(undefined)).toBe(false);
  });
});

describe("resolveHostOutsideTailnet", () => {
  it("returns public and ordinary private literals untouched, without a lookup", async () => {
    await expect(resolveHostOutsideTailnet("203.0.113.10")).resolves.toEqual({ ip: "203.0.113.10", family: 4 });
    // An organization that does not own the box keeps the ordinary private-network
    // access it always had; only the tailnet is the operator's.
    await expect(resolveHostOutsideTailnet("192.168.1.20")).resolves.toEqual({ ip: "192.168.1.20", family: 4 });
    await expect(resolveHostOutsideTailnet("10.0.0.5")).resolves.toEqual({ ip: "10.0.0.5", family: 4 });
    expect(dns.lookup).not.toHaveBeenCalled();
  });

  it("refuses a tailnet literal", async () => {
    for (const host of ["100.64.0.1", "100.127.255.254", "fd7a:115c:a1e0::1", "::ffff:100.64.0.1"]) {
      await expect(resolveHostOutsideTailnet(host), host).rejects.toThrow(/on a Tailscale tailnet/);
    }
  });

  it("refuses a name with any tailnet answer, and dials the address it checked otherwise", async () => {
    dns.lookup.mockResolvedValue([{ address: "203.0.113.10", family: 4 }, { address: "100.64.81.53", family: 4 }]);
    await expect(resolveHostOutsideTailnet("split.example.test")).rejects.toBeInstanceOf(SsrfError);
    // An ordinary private answer — ULA outside Tailscale's prefix included — passes,
    // and the IPv4 one is what gets dialed.
    dns.lookup.mockResolvedValue([{ address: "fd00::1", family: 6 }, { address: "192.168.1.20", family: 4 }]);
    await expect(resolveHostOutsideTailnet("lan.example.test")).resolves.toEqual({ ip: "192.168.1.20", family: 4 });
  });

  it("refuses the internal hostnames and reports an unresolvable name", async () => {
    await expect(resolveHostOutsideTailnet("localhost")).rejects.toBeInstanceOf(SsrfError);
    dns.lookup.mockRejectedValue(new Error("ENOTFOUND"));
    await expect(resolveHostOutsideTailnet("gone.example.test")).rejects.toThrow(/Cannot resolve/);
  });
});
