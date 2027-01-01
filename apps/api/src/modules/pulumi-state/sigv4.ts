import { createHash, createHmac, timingSafeEqual } from "node:crypto";

/**
 * The RESOLVED master secret — the instance's explicitly configured
 * BETTER_AUTH_SECRET. The current platform ships NO development default
 * (createEncryption throws on an unconfigured secret), so encryption and
 * SigV4 verification both use exactly what the instance was configured with:
 * a credential issued under one configuration stays verifiable under it.
 *
 * Configuration CHECKS must use masterSecretConfigured(), which looks at the
 * explicitly configured value only. masterSecret() itself throws when the
 * secret is absent — defense in depth behind the fail-closed callers (the
 * credential mint returns 503 and the S3 wire answers 503 before this runs).
 */
export function masterSecret(): string {
  const secret = process.env.BETTER_AUTH_SECRET;
  if (typeof secret !== "string" || !secret.trim()) {
    throw new Error("BETTER_AUTH_SECRET is not configured; the Pulumi state backend is unavailable");
  }
  return secret;
}

/** True only when the master secret is EXPLICITLY configured: set and non-empty. */
export function masterSecretConfigured(): boolean {
  const configured = process.env.BETTER_AUTH_SECRET;
  return typeof configured === "string" && configured.trim().length > 0;
}

export interface SigV4Request {
  method: string;
  /** The request path exactly as sent (percent-encoded). */
  rawPath: string;
  /** The raw query string, without the leading "?" (may be ""). */
  rawQuery: string;
  /** Headers as received, names lowercased, values verbatim. */
  headers: Record<string, string>;
}

export type SigV4Result =
  | { ok: true }
  | { ok: false; code: string; message: string };

function sha256Hex(data: string): string {
  return createHash("sha256").update(data).digest("hex");
}

function hmac(key: Buffer | string, data: string): Buffer {
  return createHmac("sha256", key).update(data).digest();
}

/** RFC 3986 encoding (AWS canonical query form): everything but A-Za-z0-9-_.~ escaped. */
function awsUriEncode(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

/** Collapse sequential spaces per the SigV4 canonical header rules. */
function canonicalHeaderValue(value: string): string {
  return value.trim().replace(/\s+/g, " ");
}

/**
 * Verify a SigV4 request against the project's active credential secrets.
 *
 * The access key id in the Credential element names the project (an
 * identifier, never a credential); the signature must verify against at least
 * one of the project's ACTIVE credential secrets. With no candidates the
 * request fails closed — a revoked, expired or absent credential can never
 * authenticate.
 */
export function verifySigV4(req: SigV4Request, candidateSecrets: readonly string[]): SigV4Result {
  const auth = req.headers["authorization"];
  if (!auth?.startsWith("AWS4-HMAC-SHA256 ")) {
    return { ok: false, code: "AccessDenied", message: "Anonymous or non-SigV4 request" };
  }

  // Credential=<access-key-id>/<date>/<region>/<service>/aws4_request
  const parts = new Map<string, string>();
  for (const piece of auth.slice("AWS4-HMAC-SHA256 ".length).split(",")) {
    const [k, ...rest] = piece.trim().split("=");
    parts.set(k.trim(), rest.join("=").trim());
  }
  const credential = parts.get("Credential");
  const signedHeaders = parts.get("SignedHeaders");
  const signature = parts.get("Signature");
  if (!credential || !signedHeaders || !signature) {
    return { ok: false, code: "AuthorizationQueryParametersError", message: "Malformed Authorization header" };
  }

  const [accessKeyId, scopeDate, scopeRegion, scopeService, scopeTerminal] = credential.split("/");
  if (!accessKeyId || !scopeDate || !scopeRegion || scopeService !== "s3" || scopeTerminal !== "aws4_request") {
    return { ok: false, code: "AuthorizationQueryParametersError", message: "Malformed credential scope" };
  }

  const amzDate = req.headers["x-amz-date"];
  const payloadHash = req.headers["x-amz-content-sha256"];
  if (!amzDate || !payloadHash) {
    return { ok: false, code: "AccessDenied", message: "Missing x-amz-date or x-amz-content-sha256" };
  }
  if (payloadHash.startsWith("STREAMING")) {
    return {
      ok: false,
      code: "NotImplemented",
      message: "aws-chunked streaming payloads are not supported; set request_checksum_calculation=when_required",
    };
  }

  // Canonical query: the request's own parameters, sorted by key (then value),
  // RFC 3986 encoded.
  const pairs: Array<[string, string]> = [];
  if (req.rawQuery) {
    for (const piece of req.rawQuery.split("&")) {
      if (!piece) continue;
      const eq = piece.indexOf("=");
      const k = eq === -1 ? piece : piece.slice(0, eq);
      const v = eq === -1 ? "" : piece.slice(eq + 1);
      pairs.push([decodeSafe(k), decodeSafe(v)]);
    }
  }
  pairs.sort(([aK, aV], [bK, bV]) => (aK === bK ? (aV < bV ? -1 : 1) : aK < bK ? -1 : 1));
  const canonicalQuery = pairs.map(([k, v]) => `${awsUriEncode(k)}=${awsUriEncode(v)}`).join("&");

  const headerNames = signedHeaders.split(";");
  const canonicalHeaders = headerNames
    .map((name) => `${name}:${canonicalHeaderValue(req.headers[name] ?? "")}\n`)
    .join("");

  const canonicalRequest = [
    req.method,
    req.rawPath,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");

  const scope = `${scopeDate}/${scopeRegion}/s3/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256Hex(canonicalRequest)].join("\n");

  for (const candidate of candidateSecrets) {
    const kDate = hmac(`AWS4${candidate}`, scopeDate);
    const kRegion = hmac(kDate, scopeRegion);
    const kService = hmac(kRegion, scopeService);
    const kSigning = hmac(kService, "aws4_request");
    const expected = createHmac("sha256", kSigning).update(stringToSign).digest("hex");
    if (timingSafeEqualHex(expected, signature)) {
      return { ok: true };
    }
  }
  return {
    ok: false,
    code: "SignatureDoesNotMatch",
    message: "The request signature does not match any active credential for this project",
  };
}

function timingSafeEqualHex(a: string, b: string): boolean {
  const aBuf = Buffer.from(a, "utf8");
  const bBuf = Buffer.from(b, "utf8");
  if (aBuf.length !== bBuf.length) return false;
  return timingSafeEqual(aBuf, bBuf);
}

function decodeSafe(value: string): string {
  try {
    return decodeURIComponent(value.replace(/\+/g, " "));
  } catch {
    return value;
  }
}

/** Hash identifying a stored credential without revealing it. */
export function credentialHash(rawSecret: string): string {
  return createHash("sha256").update(rawSecret).digest("hex");
}

/**
 * The access key id from the Credential element — the project identifier.
 * null when the request carries no parseable SigV4 credential.
 */
export function accessKeyIdOf(req: SigV4Request): string | null {
  const auth = req.headers["authorization"];
  if (!auth?.startsWith("AWS4-HMAC-SHA256 ")) return null;
  const credential = auth
    .slice("AWS4-HMAC-SHA256 ".length)
    .split(",")
    .map((piece) => piece.trim().split("="))
    .find(([k]) => k === "Credential");
  if (!credential) return null;
  const projectId = credential[1]?.split("/")[0] ?? null;
  return projectId || null;
}
