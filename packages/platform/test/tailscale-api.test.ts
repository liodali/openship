import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ safeFetch: vi.fn() }));
vi.mock("../src/engine/lib/safe-fetch", () => ({ safeFetch: h.safeFetch }));

import {
  forgetTailscaleTokens,
  getTailnetDevice,
  listTailnetDevices,
  normalizeTailnetId,
  tailscaleAuth,
  TailscaleApiError,
} from "../src/engine/lib/tailscale-api";

const token = { kind: "token", apiToken: "tskey-api-test" } as const;
const oauth = { kind: "oauth", clientId: "k123", clientSecret: "tskey-client-test" } as const;

function respond(status: number, body: unknown) {
  h.safeFetch.mockResolvedValueOnce({
    status,
    ok: status >= 200 && status < 300,
    json: async () => body,
  });
}

const device = (over: Record<string, unknown> = {}) => ({
  nodeId: "nNode1",
  id: "123",
  name: "ovh-ai.example.ts.net.",
  hostname: "ovh-ai",
  addresses: ["100.64.81.53", "fd7a:115c:a1e0::1"],
  os: "linux",
  connectedToControl: true,
  lastSeen: "2026-12-25T00:00:00Z",
  tags: ["tag:server"],
  authorized: true,
  blocksIncomingConnections: false,
  isExternal: false,
  ...over,
});

beforeEach(() => {
  h.safeFetch.mockReset();
  forgetTailscaleTokens();
});

describe("tailscale auth and tailnet id", () => {
  it("prefers a complete OAuth pair, then an API token, and nothing else", () => {
    expect(tailscaleAuth({ clientId: "k1" }, { clientSecret: "s", apiKey: "tskey" })).toEqual({
      kind: "oauth",
      clientId: "k1",
      clientSecret: "s",
    });
    expect(tailscaleAuth({ clientId: "k1" }, {})).toBeNull(); // half a pair is no method
    expect(tailscaleAuth({}, { apiKey: " tskey " })).toEqual({ kind: "token", apiToken: "tskey" });
    expect(tailscaleAuth({}, {})).toBeNull();
  });
  it("accepts the owning-tailnet shorthand and a tailnet ID, refusing anything that is not a bare path token", () => {
    expect(normalizeTailnetId("-")).toBe("-");
    expect(normalizeTailnetId(" tail2a4edd.ts.net ")).toBe("tail2a4edd.ts.net");
    expect(normalizeTailnetId("example.com")).toBe("example.com");
    for (const bad of ["", "  ", "a/b", "../x", "a b", "-x-", "tail net", "x?y=1", "a#b"]) {
      expect(() => normalizeTailnetId(bad), bad).toThrow(/tailnet ID/);
    }
  });
});

describe("listTailnetDevices", () => {
  it("sends the API token as a bearer to the fixed origin and maps devices", async () => {
    respond(200, {
      devices: [
        device(),
        device({
          nodeId: "nNode2",
          hostname: "offline",
          name: "",
          addresses: ["fd7a:115c:a1e0::2"],
          connectedToControl: false,
          authorized: false,
        }),
      ],
    });
    const devices = await listTailnetDevices(token, "tail2a4edd.ts.net");
    const [url, init] = h.safeFetch.mock.calls[0]! as [string, { headers: Record<string, string> }];
    expect(url).toBe("https://api.tailscale.com/api/v2/tailnet/tail2a4edd.ts.net/devices");
    expect(init.headers.Authorization).toBe("Bearer tskey-api-test");
    expect(init.maxRedirects).toBe(0);
    expect(init.method).toBe("GET");
    expect(devices).toEqual([
      {
        id: "nNode1",
        name: "ovh-ai.example.ts.net",
        hostname: "ovh-ai",
        addresses: ["100.64.81.53", "fd7a:115c:a1e0::1"],
        v4: "100.64.81.53",
        os: "linux",
        online: true,
        lastSeen: "2026-12-25T00:00:00Z",
        tags: ["tag:server"],
        authorized: true,
        blocksIncomingConnections: false,
        isExternal: false,
      },
      expect.objectContaining({
        id: "nNode2",
        name: "",
        v4: null,
        online: false,
        authorized: false,
      }),
    ]);
    // The list response does not carry sshEnabled, and none is invented.
    expect(devices[0]).not.toHaveProperty("sshEnabled");
  });

  it("exchanges an OAuth client once, in the request body, and reuses the hour-long token", async () => {
    const exchange = h.safeFetch.mock.calls.length;
    respond(200, { access_token: "tskey-access", token_type: "Bearer", expires_in: 3600 });
    respond(200, { devices: [device()] });
    respond(200, { devices: [device()] });
    await listTailnetDevices(oauth, "-");
    await listTailnetDevices(oauth, "-");
    expect(h.safeFetch.mock.calls.length - exchange).toBe(3); // one exchange, two lists
    const [url, init] = h.safeFetch.mock.calls[exchange]! as [
      string,
      { method: string; body: string; headers: Record<string, string> },
    ];
    expect(url).toBe("https://api.tailscale.com/api/v2/oauth/token");
    expect(init.method).toBe("POST");
    expect(init.headers.Authorization).toBeUndefined();
    const form = new URLSearchParams(init.body);
    expect(form.get("grant_type")).toBe("client_credentials");
    expect(form.get("client_id")).toBe("k123");
    expect(form.get("client_secret")).toBe("tskey-client-test");
    const list = h.safeFetch.mock.calls[exchange + 1]! as [
      string,
      { headers: Record<string, string> },
    ];
    expect(list[1].headers.Authorization).toBe("Bearer tskey-access");
  });

  it("collapses concurrent exchanges into one request", async () => {
    let release!: () => void;
    h.safeFetch.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () =>
            resolve({
              status: 200,
              ok: true,
              json: async () => ({ access_token: "t", expires_in: 3600 }),
            });
        }),
    );
    respond(200, { devices: [] });
    respond(200, { devices: [] });
    const first = listTailnetDevices(oauth, "-");
    const second = listTailnetDevices(oauth, "-");
    release();
    await Promise.all([first, second]);
    expect(
      h.safeFetch.mock.calls.filter(([url]) => String(url).endsWith("/oauth/token")),
    ).toHaveLength(1);
  });

  it.each([
    [401, true],
    [403, true],
    [404, true],
    [429, false],
    [500, false],
  ])("maps HTTP %i to a sanitized verdict (credential rejected: %s)", async (status, rejected) => {
    respond(status, { message: "echo of the request and its tskey-secret" });
    const failure = await listTailnetDevices(token, "-").catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(TailscaleApiError);
    const error = failure as TailscaleApiError;
    expect(error.credentialRejected).toBe(rejected);
    expect(error.providerStatus).toBe(status);
    // The provider body is never surfaced: it routinely echoes the credential.
    expect(`${error.message} ${error.operatorReason}`).not.toMatch(/tskey|echo/i);
    expect(error.operatorReason).toMatch(/Tailscale/);
  });

  it("reports an unreachable API without inventing a cause", async () => {
    h.safeFetch.mockRejectedValueOnce(new Error("connect ECONNREFUSED secret-bearing detail"));
    const error = (await listTailnetDevices(token, "-").catch(
      (failure: unknown) => failure,
    )) as TailscaleApiError;
    expect(error.providerStatus).toBe(0);
    expect(error.credentialRejected).toBe(false);
    expect(`${error.message} ${error.operatorReason}`).not.toMatch(/ECONNREFUSED|secret-bearing/);
  });

  it("refuses a response that is not a device list", async () => {
    respond(200, { devices: "nope" });
    await expect(listTailnetDevices(token, "-")).rejects.toThrow(/unreadable/);
  });
});

describe("getTailnetDevice", () => {
  it("reads the full record, which is where sshEnabled lives", async () => {
    respond(200, device({ sshEnabled: true }));
    const full = await getTailnetDevice(token, "nNode1");
    expect(h.safeFetch.mock.calls[0]![0]).toBe(
      "https://api.tailscale.com/api/v2/device/nNode1?fields=all",
    );
    expect(full).toMatchObject({ id: "nNode1", sshEnabled: true });
    expect(full).not.toHaveProperty("addresses", undefined);
  });

  it("validates the device id before any request is built", async () => {
    for (const bad of ["", "n/1", "../tailnet", "a b", "x?fields=all"]) {
      await expect(getTailnetDevice(token, bad), bad).rejects.toThrow(/device ID/);
    }
    expect(h.safeFetch).not.toHaveBeenCalled();
  });
});
