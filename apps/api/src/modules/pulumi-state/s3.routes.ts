/**
 * The S3 wire protocol for Pulumi remote state — the four operations Pulumi's
 * `s3://` backend uses (docs/pulumi-integration-plan.md §10):
 *
 *   GET    /<bucket>            → ListObjectsV2 (XML, recursive by prefix)
 *   GET    /<bucket>/<key>      → read state / history / lock object
 *   HEAD   /<bucket>/<key>      → existence probe
 *   PUT    /<bucket>/<key>      → create/replace an object, or CopyObject when
 *          the x-amz-copy-source header is present (checkpoint backups)
 *   DELETE /<bucket>/<key>      → release a lock / remove a stack
 *   + multipart for large checkpoints: POST ?uploads (create), PUT
 *     ?partNumber&uploadId (part), POST ?uploadId (complete), DELETE
 *     ?uploadId (abort), GET ?uploadId (ListParts). Parts are invisible
 *     until Complete, exactly like S3.
 *
 * Every request is SigV4-verified (sigv4.ts) against the project's ACTIVE
 * issued credentials: revoking, expiring or deleting a credential makes the
 * very next request fail closed. Objects are opaque bytes stored per project
 * — the server never interprets them. Machine protocol, never a user
 * operation (mcpExcluded), exactly like `/api/tofu-state`.
 */

import { createHash } from "node:crypto";
import { Hono, type Context } from "hono";
import { createEncryption } from "@repo/db/encryption";
import { repos } from "@repo/db";
import { accessKeyIdOf, masterSecret, masterSecretConfigured, verifySigV4 } from "./sigv4";
import {
  abortUpload,
  completeUpload,
  finalizeUpload,
  initiateUpload,
  listParts,
  putPart,
} from "./multipart-store";

export const pulumiS3Routes = new Hono();

// Surface handler errors in logs (SigV4 mismatches return XML, never throw).
pulumiS3Routes.onError((error, _c) => {
  console.error("[pulumi-s3] handler error:", error);
  return new Response("Internal Server Error", { status: 500 });
});

/** The mount point in apps/api — also the canonical-URI prefix Pulumi signs. */
const MOUNT = "/api/s3";

function xmlError(c: Context, code: string, message: string, status: number) {
  return new Response(
    `<?xml version="1.0" encoding="UTF-8"?><Error><Code>${code}</Code><Message>${escapeXml(message)}</Message></Error>`,
    { status, headers: { "Content-Type": "application/xml" } },
  );
}

function escapeXml(value: string): string {
  return value.replace(/[<>&'"]/g, (ch) =>
    ch === "<" ? "&lt;" : ch === ">" ? "&gt;" : ch === "&" ? "&amp;" : ch === "'" ? "&apos;" : "&quot;",
  );
}

function etagFor(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

pulumiS3Routes.all("*", async (c) => {
  const url = new URL(c.req.url);
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(c.req.header())) {
    headers[name.toLowerCase()] = value;
  }

  // Fail closed without a master secret: no credential could have been
  // encrypted, so none can verify — say so instead of a bare 403.
  if (!masterSecretConfigured()) {
    return xmlError(c, "ServiceUnavailable", "The state backend has no master secret configured", 503);
  }

  // The access key id names the project — an identifier, never a credential.
  const projectId = accessKeyIdOf({ method: c.req.method, rawPath: url.pathname, rawQuery: url.search.slice(1), headers });
  if (!projectId) return xmlError(c, "AccessDenied", "Anonymous or non-SigV4 request", 403);

  // The project must still exist (a deleted project's credentials stop
  // resolving by cascade).
  const project = await repos.project.findById(projectId);
  if (!project) return xmlError(c, "NoSuchBucket", "The project for this credential no longer exists", 404);

  // Candidates: the ACTIVE credentials only. Revoked, expired or deleted ones
  // are absent from this list — the next request fails closed.
  const cipher = createEncryption(masterSecret());
  const candidates: string[] = [];
  for (const row of await repos.pulumiStateCredential.listActive(projectId)) {
    // A row that no longer decrypts (rotated master secret) is skipped, not
    // fatal — authentication simply stays closed for that credential.
    try {
      candidates.push(cipher.decrypt(row.encryptedSecret));
    } catch {
      // skip undecryptable credential
    }
  }

  const auth = verifySigV4(
    {
      method: c.req.method,
      rawPath: url.pathname,
      rawQuery: url.search.slice(1),
      // undici strips the Host header from Request objects; the URL carries it.
      headers: { ...headers, host: headers["host"] ?? url.host },
    },
    candidates,
  );
  if (!auth.ok) return xmlError(c, auth.code, auth.message, auth.code === "NotImplemented" ? 501 : 403);

  // Path shape: /<mount>/<bucket>/<key…> (production) or /<bucket>/<key…>
  // (when the app is mounted without the prefix, as in tests). The bucket
  // segment is a namespace label; scoping never depends on the URL the client
  // chose — every object is stored under the project from the signature.
  const rawPath = url.pathname.startsWith(MOUNT)
    ? url.pathname.slice(MOUNT.length)
    : url.pathname;
  const rest = rawPath.replace(/^\//, "");
  const slash = rest.indexOf("/");
  const bucket = slash === -1 ? rest : rest.slice(0, slash);
  const keyEncoded = slash === -1 ? "" : rest.slice(slash + 1);
  // A trailing slash ("GET /bucket/") is a bucket listing, not an empty key.
  const key = keyEncoded ? decodeKey(keyEncoded) : "";

  if (!key) {
    // Bucket-level request: the only bucket verb Pulumi speaks is the list.
    if (c.req.method === "GET") return listObjects(c, projectId, url.searchParams.get("prefix") ?? "");
    return xmlError(c, "InvalidURI", `Bucket ${JSON.stringify(bucket)} alone is only addressable for listing`, 400);
  }

  switch (c.req.method) {
    case "GET":
      if (url.searchParams.has("uploadId") && !url.searchParams.get("partNumber")) {
        return listPartsXml(c, projectId, bucket, key, url.searchParams.get("uploadId") as string);
      }
      return getObject(c, projectId, key);
    case "HEAD":
      return headObject(c, projectId, key);
    case "POST":
      // Multipart: POST /key?uploads initiates; POST /key?uploadId=… completes.
      if (url.searchParams.has("uploadId")) {
        return completeMultipart(
          c,
          projectId,
          bucket,
          key,
          url.searchParams.get("uploadId") as string,
          await c.req.text().catch(() => ""),
        );
      }
      if (url.searchParams.has("uploads")) {
        const initiated = initiateMultipart(c, projectId, bucket, key);
        return initiated ?? xmlError(c, "SlowDown", "The state backend's multipart capacity is exhausted; retry shortly", 503);
      }
      return xmlError(c, "MethodNotAllowed", "POST requires ?uploads or ?uploadId", 405);
    case "PUT":
      if (!c.req.header("x-amz-copy-source") && url.searchParams.has("uploadId")) {
        return uploadPart(
          c,
          projectId,
          key,
          url.searchParams.get("uploadId") as string,
          url.searchParams.get("partNumber"),
          new Uint8Array(await c.req.arrayBuffer()),
        );
      }
      return c.req.header("x-amz-copy-source")
        ? copyObject(c, projectId, bucket, c.req.header("x-amz-copy-source") as string, key)
        : putObject(c, projectId, key);
    case "DELETE":
      if (url.searchParams.has("uploadId")) {
        return abortMultipart(c, projectId, url.searchParams.get("uploadId") as string);
      }
      return deleteObject(c, projectId, key);
    default:
      return xmlError(c, "MethodNotAllowed", "Only GET, HEAD, PUT and DELETE are spoken here", 405);
  }
});

function decodeKey(encoded: string): string {
  return encoded
    .split("/")
    .map((segment) => {
      try {
        return decodeURIComponent(segment);
      } catch {
        return segment;
      }
    })
    .join("/");
}

async function getObject(c: Context, projectId: string, key: string) {
  const row = await repos.pulumiState.getObject(projectId, key);
  if (!row) return xmlError(c, "NoSuchKey", `No object ${JSON.stringify(key)}`, 404);
  return c.body(row.data as unknown as ArrayBuffer, 200, {
    ETag: `"${row.etag}"`,
    "Content-Type": "application/octet-stream",
    "Last-Modified": row.updatedAt.toUTCString(),
  });
}

async function headObject(c: Context, projectId: string, key: string) {
  const row = await repos.pulumiState.getObject(projectId, key);
  if (!row) return c.body(null, 404);
  return c.body(null, 200, {
    ETag: `"${row.etag}"`,
    "Content-Type": "application/octet-stream",
    "Content-Length": String(row.size),
    "Last-Modified": row.updatedAt.toUTCString(),
  });
}

async function putObject(c: Context, projectId: string, key: string) {
  const body = new Uint8Array(await c.req.arrayBuffer());
  const etag = etagFor(body);
  const row = await repos.pulumiState.putObject(projectId, key, body);
  return c.body(null, 200, { ETag: `"${etag}"`, "x-amz-version-id": row.id });
}

/**
 * S3 CopyObject: the PUT carries the SOURCE in x-amz-copy-source and no body.
 * Checkpoint backups are copies of the live state object — a plain empty PUT
 * here would silently produce zero-byte history.
 */
async function copyObject(c: Context, projectId: string, bucket: string, copySourceHeader: string, destKey: string) {
  // x-amz-copy-source is URL-encoded and may carry the source bucket:
  // "/bucket/key", "bucket/key" or "key".
  let source = copySourceHeader;
  try {
    source = decodeURIComponent(source);
  } catch {
    // keep the raw value when it is not valid percent-encoding
  }
  source = source.replace(/^\//, "");
  if (source.startsWith(`${bucket}/`)) source = source.slice(bucket.length + 1);
  if (!source) return xmlError(c, "InvalidArgument", "Empty copy source", 400);

  const src = await repos.pulumiState.getObject(projectId, source);
  if (!src) return xmlError(c, "NoSuchKey", `Copy source ${JSON.stringify(source)} not found`, 404);

  const row = await repos.pulumiState.putObject(projectId, destKey, src.data);
  return new Response(
    `<?xml version="1.0" encoding="UTF-8"?><CopyObjectResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><ETag>&quot;${row.etag}&quot;</ETag><LastModified>${row.updatedAt.toISOString()}</LastModified></CopyObjectResult>`,
    { status: 200, headers: { "Content-Type": "application/xml" } },
  );
}

async function deleteObject(c: Context, projectId: string, key: string) {
  await repos.pulumiState.deleteObject(projectId, key);
  return c.body(null, 204);
}

// ─── Multipart upload (large checkpoints) ───────────────────────────────────
// Pulumi's S3 layer switches to multipart for state bodies above ~8 MiB. The
// four operations it uses: CreateMultipartUpload (?uploads), UploadPart
// (?partNumber&uploadId), CompleteMultipartUpload (POST ?uploadId with the XML
// part list) and AbortMultipartUpload (DELETE ?uploadId). Parts are invisible
// until Complete — in-flight parts never appear in listings.

function parsePartNumbers(completeBody: string): number[] {
  return [...completeBody.matchAll(/<PartNumber>(\d+)<\/PartNumber>/g)].map((match) =>
    Number.parseInt(match[1]!, 10),
  );
}

/** Open an upload for one project's object key. null when upload capacity is exhausted (S3 SlowDown). */
function initiateMultipart(c: Context, projectId: string, bucket: string, key: string): Response | null {
  const result = initiateUpload(projectId, key);
  if ("exhausted" in result) return null;
  const { uploadId } = result;
  return new Response(
    `<?xml version="1.0" encoding="UTF-8"?><InitiateMultipartUploadResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Bucket>${escapeXml(bucket)}</Bucket><Key>${escapeXml(key)}</Key><UploadId>${escapeXml(uploadId)}</UploadId></InitiateMultipartUploadResult>`,
    { status: 200, headers: { "Content-Type": "application/xml" } },
  );
}

async function uploadPart(
  c: Context,
  projectId: string,
  key: string,
  uploadId: string,
  partNumberRaw: string | null,
  data: Uint8Array,
) {
  const partNumber = Number.parseInt(partNumberRaw ?? "", 10);
  if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > 10000) {
    return xmlError(c, "InvalidArgument", "partNumber must be an integer between 1 and 10000", 400);
  }
  const part = putPart(projectId, uploadId, partNumber, data);
  if (!part.ok) {
    // "budget": the backend's multipart memory ceiling — an S3 SlowDown, the
    // client is expected to retry or abort, never to lose another upload.
    return part.reason === "budget"
      ? xmlError(c, "SlowDown", "The state backend's multipart memory budget is exhausted; retry shortly or abort the upload", 503)
      : xmlError(c, "NoSuchUpload", "The upload does not exist for this project", 404);
  }
  return c.body(null, 200, { ETag: `"${part.etag}"` });
}

async function completeMultipart(
  c: Context,
  projectId: string,
  bucket: string,
  key: string,
  uploadId: string,
  completeBody: string,
) {
  const ordered = parsePartNumbers(completeBody);
  if (ordered.length === 0) {
    return xmlError(c, "InvalidRequest", "The CompleteMultipartUpload body carried no parts", 400);
  }
  const completed = completeUpload(projectId, uploadId, ordered);
  if (!completed) {
    // Unknown upload, wrong project, unknown part, or a non-ascending list.
    return xmlError(c, "NoSuchUpload", "The upload does not exist, or the part list is invalid", 404);
  }
  // Assemble → persist → release, in that order: if the object write fails,
  // the parts are still held, so the SDK's Complete retry re-assembles the
  // same bytes and retries the write (an upsert) instead of dead-ending on
  // NoSuchUpload.
  const stored = await repos.pulumiState.putObject(projectId, key, completed.data);
  finalizeUpload(projectId, uploadId);
  return new Response(
    `<?xml version="1.0" encoding="UTF-8"?><CompleteMultipartUploadResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Location>${escapeXml(new URL(c.req.url).origin)}/api/s3/${escapeXml(bucket)}/${escapeXml(key)}</Location><Bucket>${escapeXml(bucket)}</Bucket><Key>${escapeXml(key)}</Key><ETag>&quot;${stored.etag}-${completed.partCount}&quot;</ETag></CompleteMultipartUploadResult>`,
    { status: 200, headers: { "Content-Type": "application/xml" } },
  );
}

async function abortMultipart(c: Context, projectId: string, uploadId: string) {
  abortUpload(projectId, uploadId); // S3 Abort is idempotent: gone is fine, unknown is fine too.
  return c.body(null, 204);
}

async function listPartsXml(c: Context, projectId: string, bucket: string, key: string, uploadId: string) {
  const parts = listParts(projectId, uploadId);
  if (!parts) return xmlError(c, "NoSuchUpload", "The upload does not exist for this project", 404);
  const contents = parts
    .map(
      (part) =>
        `<Part><PartNumber>${part.partNumber}</PartNumber><ETag>&quot;${part.etag}&quot;</ETag><Size>${part.size}</Size></Part>`,
    )
    .join("");
  return new Response(
    `<?xml version="1.0" encoding="UTF-8"?><ListPartsResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Bucket>${escapeXml(bucket)}</Bucket><Key>${escapeXml(key)}</Key><UploadId>${escapeXml(uploadId)}</UploadId><IsTruncated>false</IsTruncated>${contents}</ListPartsResult>`,
    { status: 200, headers: { "Content-Type": "application/xml" } },
  );
}

async function listObjects(c: Context, projectId: string, prefix: string) {
  const objects = await repos.pulumiState.listObjects(projectId, prefix);
  const contents = objects
    .map(
      (o) =>
        `<Contents><Key>${escapeXml(o.key)}</Key><LastModified>${o.updatedAt.toISOString()}</LastModified><ETag>&quot;${o.etag}&quot;</ETag><Size>${o.size}</Size><StorageClass>STANDARD</StorageClass></Contents>`,
    )
    .join("");
  return new Response(
    `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>${escapeXml(bucketFrom(c))}</Name><Prefix>${escapeXml(prefix)}</Prefix><KeyCount>${objects.length}</KeyCount><MaxKeys>1000</MaxKeys><IsTruncated>false</IsTruncated>${contents}</ListBucketResult>`,
    { status: 200, headers: { "Content-Type": "application/xml" } },
  );
}

function bucketFrom(c: Context): string {
  const rest = new URL(c.req.url).pathname.slice(MOUNT.length).replace(/^\//, "");
  return rest.split("/")[0] ?? "";
}
