import { env } from "../../config";
import { repos, type Credential } from "@repo/db";
import { AppError, NotFoundError } from "@repo/core";
import type { ExecutionContext } from "../../../context";
import { readCredentialSecrets } from "../credentials/credential.service";
import {
  getTailnetDevice,
  listTailnetDevices,
  normalizeTailnetId,
  tailscaleAuth,
  TailscaleApiError,
  type TailscaleDeviceView,
} from "../../lib/tailscale-api";

/**
 * Read-only tailnet inventory for the Add Server form: the machines of the
 * organization's connected Tailscale account, so an operator can pick one
 * instead of typing a tailnet address.
 *
 * Listing is all this does. It never enrolls a device, changes policy or
 * touches a machine, and a listed device is NOT proof of anything: the address
 * it hands to the form still goes through the tailnet resolver and the normal
 * SSH credential and host-key checks when the server is tested or dialed
 * (see `resolveTailnetHost` and `buildSshConfig`). The controller host must
 * itself be joined to the tailnet for the connection to work; the account
 * connection only answers "what could I dial".
 *
 * Self-hosted only, like the tailscale connection mode: a hosted control plane
 * has no connector into an operator's tailnet, and one tenant's routing must
 * never serve another.
 */

/** The list is one request away and rarely changes; do not re-ask per keystroke. */
const INVENTORY_TTL_MS = 30_000;
const VERIFIED_TTL_MS = 3_600_000;
const inventory = new Map<string, { at: number; devices: TailscaleDeviceView[] }>();

/** Which list entry is the controller itself, so the picker can show it as the
 *  machine Openship runs on rather than offer it as a deploy target. Read from
 *  the host's own Tailscale state through the host channel — best effort: an
 *  install with host control off, or a host without Tailscale, marks nothing.
 *  The identity rarely changes (an hour), and a failed read is retried after
 *  five minutes so a cold host isn't branded forever. */
const CONTROLLER_TTL_MS = 3_600_000;
const CONTROLLER_RETRY_MS = 300_000;
let controllerIdentityCache: { at: number; name: string; ips: string[] } | null = null;
let controllerAttemptAt = 0;

async function controllerIdentity(): Promise<{ name: string; ips: string[] } | null> {
  if (controllerIdentityCache && Date.now() - controllerIdentityCache.at < CONTROLLER_TTL_MS)
    return controllerIdentityCache;
  if (Date.now() - controllerAttemptAt < CONTROLLER_RETRY_MS) return controllerIdentityCache;
  controllerAttemptAt = Date.now();
  try {
    // Dynamic for the same reason every host-exec import here is: this must not
    // drag the SSH stack in before something has actually needed the host.
    const { createHostExecutor } = await import("@repo/adapters");
    const status = await createHostExecutor().exec(
      "sudo -n tailscale status --json 2>/dev/null || tailscale status --json",
      { timeout: 12_000 },
    );
    const self =
      (JSON.parse(status) as { Self?: { DNSName?: string; TailscaleIPs?: string[] } }).Self ?? {};
    const name = (self.DNSName ?? "").replace(/\.+$/, "").toLowerCase();
    const ips = Array.isArray(self.TailscaleIPs)
      ? self.TailscaleIPs.filter((ip): ip is string => typeof ip === "string")
      : [];
    if (!name && ips.length === 0) {
      controllerIdentityCache = null;
      return null;
    }
    controllerIdentityCache = { at: Date.now(), name, ips };
    return controllerIdentityCache;
  } catch {
    // A host without working Tailscale or host control: no machine gets marked,
    // and the picker stays fully usable.
    return null;
  }
}

export interface TailscaleInventoryDevice extends TailscaleDeviceView {
  /** The server row in this organization that already dials this machine. */
  registeredServerId?: string;
  /** This machine is the controller itself: shown as "current", not offered. */
  isController?: boolean;
}

export type TailscaleInventory =
  | { connected: false }
  | { connected: true; credentialId: string; tailnet: string; devices: TailscaleInventoryDevice[] };

function assertSelfHosted(): void {
  if (env.CLOUD_MODE) {
    throw new AppError(
      "Tailscale connections are a self-hosted capability. Hosted servers use their provider or public address.",
      400,
      "TAILSCALE_CAPABILITY_UNAVAILABLE",
    );
  }
}

async function connection(organizationId: string, credentialId?: string) {
  const row = credentialId
    ? await repos.credential.findById(organizationId, credentialId)
    : (await repos.credential.listByOrg(organizationId)).find((c) => c.provider === "tailscale");
  if (row && row.provider !== "tailscale")
    throw new NotFoundError("Tailscale connection", credentialId ?? "");
  return row;
}

/** The saved profile, or a client error naming what to fix — never the secrets. */
function profileOf(row: Credential) {
  const publicFields = row.publicFields ?? {};
  const auth = tailscaleAuth(publicFields, readCredentialSecrets(row));
  if (!auth) {
    throw new AppError(
      "This Tailscale connection holds no complete credential. Reconnect the account.",
      409,
      "CONNECTION_RECONNECT_REQUIRED",
    );
  }
  return { auth, tailnet: normalizeTailnetId(publicFields.tailnet) };
}

/** Record what Tailscale just said about the credential, in redacted form only. */
async function observe(
  organizationId: string,
  row: Credential,
  outcome: "ok" | TailscaleApiError,
): Promise<void> {
  if (outcome === "ok") {
    // A success is only worth a write when it changes what the operator sees.
    if (
      row.status === "active" &&
      row.lastVerifiedAt &&
      Date.now() - row.lastVerifiedAt.getTime() < VERIFIED_TTL_MS
    )
      return;
    await repos.credential.recordVerification(row, { ok: true });
    return;
  }
  inventory.clear();
  if (outcome.credentialRejected) {
    await repos.credential.markInvalid(organizationId, row.id, outcome.operatorReason);
    throw new AppError(outcome.operatorReason, 409, "CONNECTION_RECONNECT_REQUIRED");
  }
  throw new AppError(outcome.operatorReason, 502, "TAILSCALE_API_ERROR");
}

async function call<T>(
  organizationId: string,
  row: Credential,
  work: () => Promise<T>,
): Promise<T> {
  try {
    const result = await work();
    await observe(organizationId, row, "ok");
    return result;
  } catch (error) {
    if (error instanceof TailscaleApiError) await observe(organizationId, row, error);
    throw error;
  }
}

/** Every tailnet address a saved server row could be dialing, by normalized host. */
async function registeredByHost(organizationId: string): Promise<Map<string, string>> {
  const rows = await repos.server.listByOrganization(organizationId);
  const byHost = new Map<string, string>();
  for (const server of rows) {
    if (server.connectionNetwork !== "tailscale" || !server.sshHost) continue;
    const host = server.sshHost.trim().toLowerCase().replace(/\.+$/, "");
    if (!byHost.has(host)) byHost.set(host, server.id);
  }
  return byHost;
}

/** `GET /system/tailscale/devices`. */
export async function tailscaleInventory(
  ctx: ExecutionContext,
  credentialId?: string,
): Promise<TailscaleInventory> {
  assertSelfHosted();
  const row = await connection(ctx.organizationId, credentialId);
  if (!row) return { connected: false };
  const { auth, tailnet } = profileOf(row);

  const cached = credentialId ? undefined : inventory.get(row.id);
  let devices: TailscaleDeviceView[];
  if (cached && Date.now() - cached.at < INVENTORY_TTL_MS) {
    devices = cached.devices;
  } else {
    devices = await call(ctx.organizationId, row, () => listTailnetDevices(auth, tailnet));
    inventory.clear();
    inventory.set(row.id, { at: Date.now(), devices });
  }

  const registered = await registeredByHost(ctx.organizationId);
  const identity = await controllerIdentity();
  const isController = (device: TailscaleDeviceView): boolean =>
    identity !== null &&
    ((device.name !== "" && identity.name !== "" && device.name.toLowerCase() === identity.name) ||
      device.addresses.some((address) => identity.ips.includes(address)));
  const annotate = (device: TailscaleDeviceView): TailscaleInventoryDevice => {
    const registeredServerId = [device.name, device.v4 ?? ""]
      .map((h) => registered.get(h.toLowerCase()))
      .find(Boolean);
    return {
      ...device,
      ...(registeredServerId ? { registeredServerId } : {}),
      ...(isController(device) ? { isController: true } : {}),
    };
  };
  return {
    connected: true,
    credentialId: row.id,
    tailnet,
    devices: devices
      .map((d) => annotate(d))
      .sort((a, b) => Number(b.online) - Number(a.online) || a.hostname.localeCompare(b.hostname)),
  };
}

/**
 * `GET /system/tailscale/devices/:id`. The full device record, which is where
 * `sshEnabled` lives — the list response does not carry it. Read when an
 * operator selects a machine, so the form can say that native Tailscale SSH
 * will answer port 22 and ordinary SSH needs its own port.
 */
export async function tailscaleDeviceDetail(
  ctx: ExecutionContext,
  deviceId: string,
  credentialId?: string,
): Promise<TailscaleInventoryDevice> {
  assertSelfHosted();
  const row = await connection(ctx.organizationId, credentialId);
  if (!row) throw new NotFoundError("Tailscale connection", deviceId);
  const { auth } = profileOf(row);
  const device = await call(ctx.organizationId, row, () => getTailnetDevice(auth, deviceId));
  if (!device) throw new NotFoundError("Tailscale device", deviceId);
  const registered = await registeredByHost(ctx.organizationId);
  const identity = await controllerIdentity();
  const registeredServerId = [device.name, device.v4 ?? ""]
    .map((h) => registered.get(h.toLowerCase()))
    .find(Boolean);
  return {
    ...device,
    ...(registeredServerId ? { registeredServerId } : {}),
    ...(identity !== null &&
    ((device.name !== "" && identity.name !== "" && device.name.toLowerCase() === identity.name) ||
      device.addresses.some((address) => identity.ips.includes(address)))
      ? { isController: true }
      : {}),
  };
}

/** Test seam. */
export function forgetTailscaleInventory(): void {
  inventory.clear();
  controllerIdentityCache = null;
  controllerAttemptAt = 0;
}
