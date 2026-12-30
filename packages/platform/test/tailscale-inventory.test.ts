import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  credential: {
    listByOrg: vi.fn(),
    findById: vi.fn(),
    recordVerification: vi.fn(),
    markInvalid: vi.fn(),
  },
  server: { listByOrganization: vi.fn() },
  listTailnetDevices: vi.fn(),
  getTailnetDevice: vi.fn(),
  hostExec: vi.fn(),
  cloudMode: false,
  secrets: {} as Record<string, string>,
}));
vi.mock("@repo/adapters", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@repo/adapters")>()),
  createHostExecutor: () => ({ exec: h.hostExec }),
}));
vi.mock("@repo/db", () => ({ repos: { credential: h.credential, server: h.server } }));
vi.mock("../src/engine/config", () => ({
  env: {
    get CLOUD_MODE() {
      return h.cloudMode;
    },
  },
}));
vi.mock("../src/engine/modules/credentials/credential.service", () => ({
  readCredentialSecrets: () => h.secrets,
}));
vi.mock("../src/engine/lib/tailscale-api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/engine/lib/tailscale-api")>()),
  listTailnetDevices: h.listTailnetDevices,
  getTailnetDevice: h.getTailnetDevice,
}));

import { AppError } from "@repo/core";
import { TailscaleApiError } from "../src/engine/lib/tailscale-api";
import {
  forgetTailscaleInventory,
  tailscaleDeviceDetail,
  tailscaleInventory,
} from "../src/engine/modules/system/tailscale.operations";

const ctx = { organizationId: "org-1" } as Parameters<typeof tailscaleInventory>[0];

function credential(over: Record<string, unknown> = {}) {
  return {
    id: "cred-ts",
    organizationId: "org-1",
    provider: "tailscale",
    name: "Tailnet",
    selector: null,
    publicFields: { tailnet: "tail.example.ts.net", clientId: "k1" },
    secretsEnc: "enc1:opaque",
    status: "active",
    lastVerifiedAt: new Date(),
    lastError: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...over,
  };
}

function device(over: Record<string, unknown> = {}) {
  return {
    id: "n1",
    name: "ovh-ai.example.ts.net",
    hostname: "ovh-ai",
    addresses: ["100.64.81.53"],
    v4: "100.64.81.53",
    os: "linux",
    online: true,
    lastSeen: null,
    tags: [],
    authorized: true,
    blocksIncomingConnections: false,
    isExternal: false,
    ...over,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  forgetTailscaleInventory();
  h.cloudMode = false;
  h.secrets = { clientSecret: "tskey-client-x" };
  h.credential.listByOrg.mockResolvedValue([]);
  h.credential.findById.mockResolvedValue(undefined);
  h.credential.recordVerification.mockResolvedValue(undefined);
  h.credential.markInvalid.mockResolvedValue(undefined);
  h.server.listByOrganization.mockResolvedValue([]);
  // The host channel answers with the controller's own Tailscale state.
  h.hostExec.mockResolvedValue(
    JSON.stringify({
      Self: {
        DNSName: "contabo.tail2a4edd.ts.net.",
        TailscaleIPs: ["100.123.76.106", "fd7a:115c:a1e0::9"],
      },
    }),
  );
});

describe("tailscaleInventory", () => {
  it("says so when no Tailscale account is connected, without calling Tailscale", async () => {
    await expect(tailscaleInventory(ctx)).resolves.toEqual({ connected: false });
    expect(h.listTailnetDevices).not.toHaveBeenCalled();
  });

  it("lists online machines first and marks the ones already registered as servers", async () => {
    h.credential.listByOrg.mockResolvedValue([credential()]);
    h.listTailnetDevices.mockResolvedValue([
      device({
        id: "n2",
        hostname: "zed",
        name: "zed.example.ts.net",
        v4: "100.64.1.2",
        addresses: ["100.64.1.2"],
        online: false,
      }),
      device(),
      device({
        id: "n3",
        hostname: "alpha",
        name: "",
        v4: "100.64.9.9",
        addresses: ["100.64.9.9"],
      }),
    ]);
    h.server.listByOrganization.mockResolvedValue([
      { id: "srv-zed", sshHost: "zed.example.ts.net.", connectionNetwork: "tailscale" },
      { id: "srv-ip", sshHost: "100.64.9.9", connectionNetwork: "tailscale" },
      { id: "srv-public", sshHost: "100.64.9.9", connectionNetwork: "default" }, // same address, another network: not a match
    ]);
    const inventory = await tailscaleInventory(ctx);
    expect(inventory.connected).toBe(true);
    if (!inventory.connected) throw new Error("unreachable");
    expect(inventory.tailnet).toBe("tail.example.ts.net");
    // Online machines first, alphabetical among equals; offline ones after.
    expect(inventory.devices.map((d) => [d.id, d.hostname, d.registeredServerId])).toEqual([
      ["n3", "alpha", "srv-ip"],
      ["n1", "ovh-ai", undefined],
      ["n2", "zed", "srv-zed"],
    ]);
    // The host channel was asked for the controller's identity exactly once.
    expect(h.hostExec).toHaveBeenCalledTimes(1);
    // Only public device facts leave the operation — never the credential's secrets.
    expect(JSON.stringify(inventory)).not.toMatch(/tskey|clientSecret|secretsEnc/);
  });

  it("serves a second read from the short cache instead of asking Tailscale again", async () => {
    h.credential.listByOrg.mockResolvedValue([credential()]);
    h.listTailnetDevices.mockResolvedValue([device()]);
    await tailscaleInventory(ctx);
    await tailscaleInventory(ctx);
    expect(h.listTailnetDevices).toHaveBeenCalledTimes(1);
  });

  it("marks the connection invalid and asks for a reconnect when Tailscale rejects the credential", async () => {
    h.credential.listByOrg.mockResolvedValue([credential()]);
    h.listTailnetDevices.mockRejectedValue(
      new TailscaleApiError(
        401,
        "The credential was rejected.",
        "Tailscale rejected this credential.",
        true,
      ),
    );
    const failure = (await tailscaleInventory(ctx).catch((error: unknown) => error)) as AppError;
    expect(failure).toBeInstanceOf(AppError);
    expect(failure.code).toBe("CONNECTION_RECONNECT_REQUIRED");
    expect(h.credential.markInvalid).toHaveBeenCalledWith(
      "org-1",
      "cred-ts",
      "Tailscale rejected this credential.",
    );
    // A rejected credential is dropped from the cache: the next read must not show stale machines.
    h.listTailnetDevices.mockResolvedValue([]);
    await tailscaleInventory(ctx);
    expect(h.listTailnetDevices).toHaveBeenCalledTimes(2);
  });

  it("leaves the credential alone when Tailscale is merely unreachable", async () => {
    h.credential.listByOrg.mockResolvedValue([credential()]);
    h.listTailnetDevices.mockRejectedValue(
      new TailscaleApiError(
        0,
        "The API could not be reached.",
        "Tailscale could not be reached. Try again.",
        false,
      ),
    );
    const failure = (await tailscaleInventory(ctx).catch((error: unknown) => error)) as AppError;
    expect(failure.code).toBe("TAILSCALE_API_ERROR");
    expect(h.credential.markInvalid).not.toHaveBeenCalled();
    expect(h.credential.recordVerification).not.toHaveBeenCalled();
  });

  it("marks the machine the controller itself runs on as current, not as a target", async () => {
    h.credential.listByOrg.mockResolvedValue([credential()]);
    h.listTailnetDevices.mockResolvedValue([
      device({
        id: "n1",
        hostname: "contabo",
        name: "contabo.example.ts.net",
        v4: "100.123.76.106",
        addresses: ["100.123.76.106"],
      }),
      device({
        id: "n2",
        hostname: "zed",
        name: "zed.example.ts.net",
        v4: "100.64.1.2",
        addresses: ["100.64.1.2"],
      }),
    ]);
    const inventory = await tailscaleInventory(ctx);
    if (!inventory.connected) throw new Error("unreachable");
    expect(inventory.devices.find((d) => d.id === "n1")?.isController).toBe(true);
    expect(inventory.devices.find((d) => d.id === "n2")?.isController).toBeUndefined();
    // Remembered: a second read does not re-ask the host channel.
    h.hostExec.mockClear();
    await tailscaleInventory(ctx);
    expect(h.hostExec).not.toHaveBeenCalled();
  });

  it("marks nothing when the host's Tailscale state cannot be read", async () => {
    h.credential.listByOrg.mockResolvedValue([credential()]);
    h.hostExec.mockRejectedValue(new Error("channel down"));
    h.listTailnetDevices.mockResolvedValue([device()]);
    const inventory = await tailscaleInventory(ctx);
    if (!inventory.connected) throw new Error("unreachable");
    expect(inventory.devices.every((d) => d.isController === undefined)).toBe(true);
  });

  it("refuses a credential whose secret did not survive, without dialing Tailscale", async () => {
    h.credential.listByOrg.mockResolvedValue([credential()]);
    h.secrets = {};
    await expect(tailscaleInventory(ctx)).rejects.toMatchObject({
      code: "CONNECTION_RECONNECT_REQUIRED",
    });
    expect(h.listTailnetDevices).not.toHaveBeenCalled();
  });

  it("scopes a named credential to the organization's own rows", async () => {
    h.credential.findById.mockResolvedValue(credential({ provider: "gitea" }));
    await expect(tailscaleInventory(ctx, "cred-other")).rejects.toMatchObject({ statusCode: 404 });
    expect(h.listTailnetDevices).not.toHaveBeenCalled();
  });

  it("is a self-hosted capability", async () => {
    h.cloudMode = true;
    await expect(tailscaleInventory(ctx)).rejects.toMatchObject({
      code: "TAILSCALE_CAPABILITY_UNAVAILABLE",
    });
  });
});

describe("tailscaleDeviceDetail", () => {
  it("returns the full record with its registration", async () => {
    h.credential.listByOrg.mockResolvedValue([credential()]);
    h.getTailnetDevice.mockResolvedValue(device({ sshEnabled: true }));
    h.server.listByOrganization.mockResolvedValue([
      { id: "srv-1", sshHost: "ovh-ai.example.ts.net", connectionNetwork: "tailscale" },
    ]);
    await expect(tailscaleDeviceDetail(ctx, "n1")).resolves.toMatchObject({
      id: "n1",
      sshEnabled: true,
      registeredServerId: "srv-1",
    });
  });

  it("is a 404 when the device is gone or no account is connected", async () => {
    h.credential.listByOrg.mockResolvedValue([credential()]);
    h.getTailnetDevice.mockResolvedValue(null);
    await expect(tailscaleDeviceDetail(ctx, "n1")).rejects.toMatchObject({ statusCode: 404 });
    h.credential.listByOrg.mockResolvedValue([]);
    await expect(tailscaleDeviceDetail(ctx, "n1")).rejects.toMatchObject({ statusCode: 404 });
  });
});
