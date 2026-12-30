import { createHash } from "node:crypto";
import { AppError } from "@repo/core";
import { safeFetch } from "./safe-fetch";

/**
 * Tailscale tailnet API — the read-only surface Openship needs to offer a
 * machine picker: list the devices of a tailnet, read one device.
 *
 * Fixed API origin. The tailnet ID and the device ID land in the URL path, so
 * both are validated as bare tokens before a URL is built. No redirects, a
 * bounded body (the API has no pagination — one response carries the tailnet)
 * and, on failure, never a provider response body: those routinely echo the
 * request, and a body pasted into a support thread is a leaked secret.
 *
 * Two ways in, both stored on one `tailscale` credential: an OAuth client
 * (recommended — it does not expire and is scoped to device reads) or a
 * personal API access token. An OAuth access token lives one hour; it is
 * exchanged on demand and held in memory only.
 */

const API_ORIGIN = "https://api.tailscale.com";
const TOKEN_PATH = "/api/v2/oauth/token";
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_BODY_BYTES = 8_000_000;

export class TailscaleApiError extends AppError {
  constructor(
    /** HTTP status from Tailscale; 0 when the API could not be reached. */
    public readonly providerStatus: number,
    message: string,
    /** Safe to show an operator and to store as the credential's last error. */
    public readonly operatorReason: string,
    /** True when the credential itself is the problem (rejected or wrong tailnet). */
    public readonly credentialRejected: boolean,
  ) {
    super(`Tailscale: ${message}`, 502, "TAILSCALE_API_ERROR");
    this.name = "TailscaleApiError";
  }
}

/** One way in: an OAuth client pair, or an API access token. */
export type TailscaleAuth =
  { kind: "oauth"; clientId: string; clientSecret: string } | { kind: "token"; apiToken: string };

/** Read the stored credential's auth, or null when it holds neither complete method. */
export function tailscaleAuth(
  publicFields: Record<string, string>,
  secrets: Record<string, string>,
): TailscaleAuth | null {
  const clientId = publicFields.clientId?.trim();
  const clientSecret = secrets.clientSecret?.trim();
  if (clientId && clientSecret) return { kind: "oauth", clientId, clientSecret };
  const apiToken = secrets.apiKey?.trim();
  if (apiToken) return { kind: "token", apiToken };
  return null;
}

/** The `{tailnet}` path segment: `-` (the token's own tailnet) or a tailnet ID. */
export function normalizeTailnetId(raw: string | undefined): string {
  const value = (raw ?? "").trim();
  const bareToken = /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/i;
  if (value !== "-" && !bareToken.test(value)) {
    throw new AppError(
      "Enter the tailnet ID from the Tailscale admin console, or - for the tailnet that owns the credential.",
      400,
      "TAILSCALE_TAILNET_INVALID",
    );
  }
  return value;
}

function devicePathId(raw: string): string {
  const value = (raw ?? "").trim();
  if (!/^[a-z0-9]{1,128}$/i.test(value)) {
    throw new AppError("Invalid Tailscale device ID.", 400, "TAILSCALE_DEVICE_INVALID");
  }
  return value;
}

// ─── OAuth access tokens (in memory, never stored) ───────────────────────────

const TOKEN_EXPIRY_DEFAULT_MS = 3_600_000;
const TOKEN_REFRESH_MARGIN_MS = 120_000;
const TOKEN_CACHE_MAX = 32;

const tokens = new Map<string, { token: string; expiresAt: number }>();
const inFlight = new Map<string, Promise<string>>();

async function oauthAccessToken(
  clientId: string,
  clientSecret: string,
  signal?: AbortSignal,
): Promise<string> {
  const key = createHash("sha256").update(`${clientId}\n${clientSecret}`).digest("hex");
  const cached = tokens.get(key);
  if (cached && cached.expiresAt > Date.now() + TOKEN_REFRESH_MARGIN_MS) return cached.token;
  const running = inFlight.get(key);
  if (running) return running;
  const exchange = (async () => {
    try {
      // The client-credentials grant, as Tailscale documents it: the client pair
      // in the request body. No scope request — the client's own scopes apply.
      const body = new URLSearchParams({
        grant_type: "client_credentials",
        client_id: clientId,
        client_secret: clientSecret,
      });
      const json = (await request(
        TOKEN_PATH,
        {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: body.toString(),
        },
        undefined,
        signal,
      )) as { access_token?: unknown; expires_in?: unknown };
      const token = typeof json.access_token === "string" ? json.access_token : "";
      if (!token)
        throw new TailscaleApiError(
          502,
          "The token response was unreadable.",
          "Tailscale returned an unexpected response. Try again.",
          false,
        );
      const expiresIn =
        typeof json.expires_in === "number" && json.expires_in > 0
          ? json.expires_in * 1000
          : TOKEN_EXPIRY_DEFAULT_MS;
      if (tokens.size >= TOKEN_CACHE_MAX) tokens.clear();
      tokens.set(key, { token, expiresAt: Date.now() + expiresIn });
      return token;
    } finally {
      inFlight.delete(key);
    }
  })();
  inFlight.set(key, exchange);
  return exchange;
}

// ─── Requests ────────────────────────────────────────────────────────────────

async function request(
  path: string,
  init: { method: "GET" | "POST"; headers?: Record<string, string>; body?: string },
  bearer: string | undefined,
  signal?: AbortSignal,
): Promise<unknown> {
  let res: Awaited<ReturnType<typeof safeFetch>>;
  try {
    res = await safeFetch(`${API_ORIGIN}${path}`, {
      method: init.method,
      body: init.body,
      signal,
      headers: {
        Accept: "application/json",
        ...(init.headers ?? {}),
        ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
      },
      timeoutMs: REQUEST_TIMEOUT_MS,
      maxBodyBytes: MAX_BODY_BYTES,
      maxRedirects: 0,
    });
  } catch {
    // Timeout, DNS, TLS or a refused target. The cause is not surfaced raw:
    // it is not the operator's to act on, and it is not known to be secret-free.
    throw failure(0);
  }
  if (!res.ok) throw failure(res.status);
  try {
    return await res.json();
  } catch {
    throw new TailscaleApiError(
      502,
      "The response was unreadable. Try again.",
      "Tailscale returned an unexpected response. Try again.",
      false,
    );
  }
}

function failure(status: number): TailscaleApiError {
  if (status === 401 || status === 403) {
    return new TailscaleApiError(
      status,
      "The credential was rejected.",
      "Tailscale rejected this credential. Reconnect the account, and check that it is allowed to list devices.",
      true,
    );
  }
  if (status === 404) {
    return new TailscaleApiError(
      status,
      "The tailnet was not found.",
      "Tailscale could not find this tailnet. Check the tailnet ID.",
      true,
    );
  }
  if (status === 429) {
    return new TailscaleApiError(
      status,
      "Rate limited.",
      "Tailscale is limiting requests. Try again in a minute.",
      false,
    );
  }
  return new TailscaleApiError(
    status,
    status ? `The request failed (${status}).` : "The API could not be reached.",
    status
      ? "Tailscale could not complete the request. Try again."
      : "Tailscale could not be reached. Try again.",
    false,
  );
}

// ─── Devices ─────────────────────────────────────────────────────────────────

/** What the picker needs to know about one machine. No keys, no node secrets. */
export interface TailscaleDeviceView {
  /** `nodeId` — the preferred identifier — falling back to the legacy `id`. */
  id: string;
  /** MagicDNS name, without the trailing dot. Empty when the device has none. */
  name: string;
  hostname: string;
  /** Every tailnet address, v4 and v6. */
  addresses: string[];
  /** The first IPv4 tailnet address, the form's fallback when there is no name. */
  v4: string | null;
  os: string;
  /** Recently connected to the Tailscale control server. */
  online: boolean;
  lastSeen: string | null;
  tags: string[];
  authorized: boolean;
  blocksIncomingConnections: boolean;
  isExternal: boolean;
  /** Only present on a full device record, never on the list response. */
  sshEnabled?: boolean;
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function toDevice(raw: unknown): TailscaleDeviceView | null {
  if (!raw || typeof raw !== "object") return null;
  const d = raw as Record<string, unknown>;
  const id = text(d.nodeId) || text(d.id);
  if (!id) return null;
  const addresses = Array.isArray(d.addresses)
    ? d.addresses.filter((a): a is string => typeof a === "string")
    : [];
  return {
    id,
    name: text(d.name).replace(/\.+$/, ""),
    hostname: text(d.hostname),
    addresses,
    v4: addresses.find((a) => /^\d+\.\d+\.\d+\.\d+$/.test(a)) ?? null,
    os: text(d.os),
    online: d.connectedToControl === true,
    lastSeen: text(d.lastSeen) || null,
    tags: Array.isArray(d.tags) ? d.tags.filter((t): t is string => typeof t === "string") : [],
    authorized: d.authorized !== false,
    blocksIncomingConnections: d.blocksIncomingConnections === true,
    isExternal: d.isExternal === true,
    ...(typeof d.sshEnabled === "boolean" ? { sshEnabled: d.sshEnabled } : {}),
  };
}

async function bearerFor(auth: TailscaleAuth, signal?: AbortSignal): Promise<string> {
  return auth.kind === "token"
    ? auth.apiToken
    : oauthAccessToken(auth.clientId, auth.clientSecret, signal);
}

/** `GET /tailnet/{tailnet}/devices`. The tailnet ID must already be normalized. */
export async function listTailnetDevices(
  auth: TailscaleAuth,
  tailnet: string,
  signal?: AbortSignal,
): Promise<TailscaleDeviceView[]> {
  const bearer = await bearerFor(auth, signal);
  const json = (await request(
    `/api/v2/tailnet/${encodeURIComponent(tailnet)}/devices`,
    { method: "GET" },
    bearer,
    signal,
  )) as { devices?: unknown };
  if (!Array.isArray(json?.devices)) {
    throw new TailscaleApiError(
      502,
      "The response was unreadable.",
      "Tailscale returned an unexpected response. Try again.",
      false,
    );
  }
  return json.devices.map(toDevice).filter((d): d is TailscaleDeviceView => d !== null);
}

/** `GET /device/{id}?fields=all` — the full record, which is where `sshEnabled` lives. */
export async function getTailnetDevice(
  auth: TailscaleAuth,
  deviceId: string,
  signal?: AbortSignal,
): Promise<TailscaleDeviceView | null> {
  const bearer = await bearerFor(auth, signal);
  const json = await request(
    `/api/v2/device/${devicePathId(deviceId)}?fields=all`,
    { method: "GET" },
    bearer,
    signal,
  );
  return toDevice(json);
}

/** Test seam: forget exchanged tokens. */
export function forgetTailscaleTokens(): void {
  tokens.clear();
}
