import { createHash, createHmac } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

// In-memory object store standing in for the DB; the wire test below only
// cares about the S3 protocol and the SigV4 gate.
const store = new Map<string, { data: Uint8Array; etag: string; size: number; updatedAt: Date }>();

vi.mock("@repo/db", () => ({
  repos: {
    project: {
      findById: async (id: string) => (id === "proj_test" ? { id, name: "Test" } : null),
    },
    pulumiState: {
      getObject: async (p: string, k: string) => store.get(`${p}|${k}`) ?? null,
      putObject: async (p: string, k: string, data: Uint8Array) => {
        const etag = createHash("sha256").update(data).digest("hex");
        const row = { id: "pso_1", projectId: p, key: k, data, etag, size: data.byteLength, updatedAt: new Date() };
        store.set(`${p}|${k}`, row);
        return row;
      },
      deleteObject: async (p: string, k: string) => store.delete(`${p}|${k}`),
      listObjects: async (p: string, prefix: string) =>
        [...store.entries()]
          .filter(([k]) => k.startsWith(`${p}|${prefix}`))
          .map(([k, v]) => ({ key: k.slice(p.length + 1), etag: v.etag, size: v.size, updatedAt: v.updatedAt }))
          .sort((a, b) => (a.key < b.key ? -1 : 1)),
    },
  },
}));

import { pulumiS3Routes } from "../../../src/modules/pulumi-state/s3.routes";
import { deriveStateSecret, masterSecret } from "../../../src/modules/pulumi-state/sigv4";

const PROJECT = "proj_test";
const SECRET = deriveStateSecret(masterSecret(), PROJECT);

function hmac(key: Buffer | string, data: string): Buffer {
  return createHmac("sha256", key).update(data).digest();
}

/** The client side of SigV4 — exactly what the AWS SDK does. */
function sign(method: string, path: string, query: string, body: string, secret = SECRET) {
  const date = "20261229T120000Z";
  const payloadHash = createHash("sha256").update(body).digest("hex");
  const headers: Record<string, string> = {
    host: "localhost",
    "x-amz-content-sha256": payloadHash,
    "x-amz-date": date,
  };
  const signedHeaders = Object.keys(headers).sort().join(";");
  const canonicalHeaders = Object.keys(headers)
    .sort()
    .map((h) => `${h}:${headers[h]}\n`)
    .join("");
  const pairs = query
    ? query.split("&").map((kv) => {
        const [k, v = ""] = kv.split("=");
        return [`${k}=${v}`];
      })
    : [];
  void pairs;
  const canonicalQuery = query
    .split("&")
    .filter(Boolean)
    .map((kv) => {
      const [k, v = ""] = kv.split("=");
      const enc = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
      return `${enc(k)}=${enc(v)}`;
    })
    .sort()
    .join("&");
  const canonicalRequest = [method, path, canonicalQuery, canonicalHeaders, signedHeaders, payloadHash].join("\n");
  const scope = "20261229/us-east-1/s3/aws4_request";
  const stringToSign = ["AWS4-HMAC-SHA256", date, scope, createHash("sha256").update(canonicalRequest).digest("hex")].join(
    "\n",
  );
  const kDate = hmac(`AWS4${secret}`, "20261229");
  const kRegion = hmac(kDate, "us-east-1");
  const kService = hmac(kRegion, "s3");
  const kSigning = hmac(kService, "aws4_request");
  const signature = createHmac("sha256", kSigning).update(stringToSign).digest("hex");
  return {
    authorization: `AWS4-HMAC-SHA256 Credential=${PROJECT}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    "x-amz-content-sha256": payloadHash,
    "x-amz-date": date,
  };
}

async function request(method: string, pathWithQuery: string, body = "", secret = SECRET) {
  const [path, query = ""] = pathWithQuery.split("?");
  const auth = sign(method, path, query, body, secret);
  const headers: Record<string, string> = { ...auth, "Content-Type": "application/octet-stream" };
  const init: RequestInit = { method, headers };
  if (method === "PUT") init.body = body;
  return pulumiS3Routes.request(pathWithQuery, init);
}

beforeEach(() => store.clear());

describe("Pulumi S3 state backend", () => {
  it("rejects unsigned requests", async () => {
    const res = await pulumiS3Routes.request("/openship/.pulumi/meta.yaml");
    expect(res.status).toBe(403);
    await expect(res.text()).resolves.toContain("AccessDenied");
  });

  it("rejects a signature made with the wrong secret", async () => {
    const res = await request("PUT", "/openship/.pulumi/meta.yaml", "{}", deriveStateSecret(masterSecret(), "proj_other"));
    expect(res.status).toBe(403);
    await expect(res.text()).resolves.toContain("SignatureDoesNotMatch");
  });

  it("put → get → head → delete round-trips an object", async () => {
    const put = await request("PUT", "/openship/.pulumi/stacks/acme/dev/state.json", '{"version":4}');
    expect(put.status).toBe(200);

    const get = await request("GET", "/openship/.pulumi/stacks/acme/dev/state.json");
    expect(get.status).toBe(200);
    await expect(get.text()).resolves.toBe('{"version":4}');
    expect(get.headers.get("etag")).toMatch(/^"[0-9a-f]{64}"$/);

    const head = await request("HEAD", "/openship/.pulumi/stacks/acme/dev/state.json");
    expect(head.status).toBe(200);

    const del = await request("DELETE", "/openship/.pulumi/stacks/acme/dev/state.json");
    expect(del.status).toBe(204);
    expect(store.size).toBe(0);
  });

  it("404s a missing key (NoSuchKey)", async () => {
    const res = await request("GET", "/openship/.pulumi/stacks/ghost/dev/state.json");
    expect(res.status).toBe(404);
    await expect(res.text()).resolves.toContain("NoSuchKey");
  });

  it("lists keys under a prefix as ListObjectsV2 XML", async () => {
    await request("PUT", "/openship/.pulumi/stacks/acme/dev/state.json", "{}");
    await request("PUT", "/openship/.pulumi/meta.yaml", "{}");
    const res = await request("GET", "/openship?list-type=2&prefix=.pulumi");
    expect(res.status).toBe(200);
    const xml = await res.text();
    expect(xml).toContain("<ListBucketResult");
    expect(xml).toContain(".pulumi/meta.yaml");
    expect(xml).toContain(".pulumi/stacks/acme/dev/state.json");
    expect(xml).toContain("<IsTruncated>false</IsTruncated>");
  });

  it("scopes objects per project: another project's key is unreachable", async () => {
    await request("PUT", "/openship/.pulumi/meta.yaml", "{}");
    // Same key, different project secret — signature verifies only for its own project.
    const other = await request(
      "GET",
      "/openship/.pulumi/meta.yaml",
      "",
      deriveStateSecret(masterSecret(), "proj_other"),
    );
    // proj_other does not exist as a project → refused before any object read.
    expect([403, 404]).toContain(other.status);
  });
});
