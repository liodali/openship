/** HTTP adapters over the read-only Tailscale tailnet inventory. */
import type { Context } from "hono";
import {
  tailscaleDeviceDetail,
  tailscaleInventory,
} from "@repo/platform/engine/modules/system/tailscale.operations";
import { operationContext } from "../../lib/operation-context";
import { param } from "../../lib/controller-helpers";

function credentialId(c: Context): string | undefined {
  const value = c.req.query("credentialId");
  return value ? value : undefined;
}

/** `GET /system/tailscale/devices` — the machines of the connected tailnet. */
export async function listTailscaleDevices(c: Context) {
  return c.json({ data: await tailscaleInventory(operationContext(c), credentialId(c)) });
}

/** `GET /system/tailscale/devices/:id` — the full record, including `sshEnabled`. */
export async function getTailscaleDevice(c: Context) {
  return c.json({
    data: await tailscaleDeviceDetail(operationContext(c), param(c, "id"), credentialId(c)),
  });
}
