/**
 * SigV4 verification for the Pulumi state backend.
 *
 * Pulumi's `s3://` backend signs every request with AWS SigV4 using the
 * access/secret pair the operator configured. We bind that pair to a project:
 *
 *   access key id  = the project id (`proj_…`) — sent in the open, so it is
 *                    only an identifier, never a credential;
 *   secret key     = a value derived from the instance's master secret
 *                    (HMAC-SHA256(BETTER_AUTH_SECRET, "pulumi-state:" + projectId)),
 *                    handed to the operator once via the credentials endpoint.
 *
 * Verification recomputes the signature with the derived secret and compares
 * timing-safe. A token minted for project A cannot sign for project B: the
 * secret is project-specific, and every object path is scoped to the project
 * in the access key id.
 */

import { createHash, createHmac, timingSafeEqual } from "node:crypto";

export function masterSecret(): string {
  return process.env.BETTER_AUTH_SECRET ?? "";
}

/** The secret key handed to a Pulumi operator for this project. */
export function deriveStateSecret(master: string, projectId: string): string {
  return createHmac("sha256", master).update(`pulumi-state:${projectId}`).digest("hex");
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

export interface SigV4Identity {
  projectId: string;
}

export type SigV4Result =
  | { ok: true; identity: SigV4Identity }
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

export function verifySigV4(req: SigV4Request, master: string): SigV4Result {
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

  const projectId = accessKeyId;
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

  const secret = deriveStateSecret(master, projectId);
  const kDate = hmac(`AWS4${secret}`, scopeDate);
  const kRegion = hmac(kDate, scopeRegion);
  const kService = hmac(kRegion, scopeService);
  const kSigning = hmac(kService, "aws4_request");
  const expected = createHmac("sha256", kSigning).update(stringToSign).digest("hex");

  if (!timingSafeEqualHex(expected, signature)) {
    return {
      ok: false,
      code: "SignatureDoesNotMatch",
      message: "The request signature does not match the derived project secret",
    };
  }

  return { ok: true, identity: { projectId } };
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
