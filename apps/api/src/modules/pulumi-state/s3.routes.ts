/**
 * The S3 wire protocol for Pulumi remote state — the four operations Pulumi's
 * `s3://` backend uses (docs/pulumi-integration-plan.md §10):
 *
 *   GET    /<bucket>            → ListObjectsV2 (XML, recursive by prefix)
 *   GET    /<bucket>/<key>      → read state / history / lock object
 *   HEAD   /<bucket>/<key>      → existence probe
 *   PUT    /<bucket>/<key>      → create/replace an object
 *   DELETE /<bucket>/<key>      → release a lock / remove a stack
 *
 * Every request is SigV4-verified (sigv4.ts): the access key id names the
 * project, and the signature only verifies against that project's derived
 * secret. Objects are opaque bytes stored per project — the server never
 * interprets them. This module is machine protocol, never a user operation
 * (mcpExcluded), exactly like `/api/tofu-state`.
 */

import { Hono, type Context } from "hono";
import { createHash } from "node:crypto";
import { repos } from "@repo/db";
import { masterSecret, verifySigV4 } from "./sigv4";

function etagFor(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

export const pulumiS3Routes = new Hono();

// Surface handler errors in logs (SigV4 mismatches return XML, never throw).
pulumiS3Routes.onError((error, _c) => {
  console.error("[pulumi-s3] handler error:", error);
  return new Response("Internal Server Error", { status: 500 });
});

/** The mount point in apps/api — also the canonical-URI prefix Pulumi signs. */
const MOUNT = "/api/s3";
const BUCKET = "openship";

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

pulumiS3Routes.all("*", async (c) => {
  const url = new URL(c.req.url);
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(c.req.header())) {
    headers[name.toLowerCase()] = value;
  }

  const auth = verifySigV4(
    {
      method: c.req.method,
      rawPath: url.pathname,
      rawQuery: url.search.slice(1),
      // undici strips the Host header from Request objects; the URL carries it.
      headers: { ...headers, host: headers["host"] ?? url.host },
    },
    masterSecret(),
  );
  if (!auth.ok) return xmlError(c, auth.code, auth.message, auth.code === "NotImplemented" ? 501 : 403);

  // Path shape: /<mount>/<bucket>/<key…>. The bucket segment is a namespace
  // label; the project comes from the signature, so scoping never depends on
  // the URL the client chose.
  // The project must still exist (a deleted project's derived secret keeps
  // verifying, but its state is gone by cascade).
  const project = await repos.project.findById(auth.identity.projectId);
  if (!project) return xmlError(c, "NoSuchBucket", "The project for this credential no longer exists", 404);

  const rawPath = url.pathname.slice(MOUNT.length); // "/<bucket>/<key…>"
  const rest = rawPath.replace(/^\//, "");
  const slash = rest.indexOf("/");
  if (slash === -1) {
    // Bucket-level request: the only bucket verb Pulumi speaks is the list.
    if (c.req.method === "GET") return listObjects(c, project.id, url.searchParams.get("prefix") ?? "");
    return xmlError(c, "InvalidURI", `Bucket ${JSON.stringify(rest)} alone is only addressable for listing`, 400);
  }
  const key = decodeKey(rest.slice(slash + 1));

  switch (c.req.method) {
    case "GET":
      return getObject(c, project.id, key);
    case "HEAD":
      return headObject(c, project.id, key);
    case "PUT":
      return putObject(c, project.id, key);
    case "DELETE":
      return deleteObject(c, project.id, key);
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

async function deleteObject(c: Context, projectId: string, key: string) {
  await repos.pulumiState.deleteObject(projectId, key);
  return c.body(null, 204);
}

async function listObjects(c: Context, projectId: string, prefix: string) {
  const objects = await repos.pulumiState.listObjects(projectId, prefix);
  const contents = objects
    .map(
      (o) =>
        `<Contents><Key>${escapeXml(o.key)}</Key><LastModified>${o.updatedAt.toISOString()}</LastModified><ETag>&quot;${o.etag}&quot;</ETag><Size>${o.size}</Size><StorageClass>STANDARD</StorageClass></Contents>`,
    )
    .join("");
  return c.body(
    `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>${BUCKET}</Name><Prefix>${escapeXml(prefix)}</Prefix><KeyCount>${objects.length}</KeyCount><MaxKeys>1000</MaxKeys><IsTruncated>false</IsTruncated>${contents}</ListBucketResult>`,
    200,
    { "Content-Type": "application/xml" },
  );
}
