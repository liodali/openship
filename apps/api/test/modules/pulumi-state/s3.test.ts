import { createHash, createHmac } from "node:crypto";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";

// In-memory store standing in for the DB: object rows + credential rows with
// real revocation/expiry semantics.
const objects = new Map<string, { data: Uint8Array; etag: string; size: number; updatedAt: Date }>();
const credentials = new Map<string, {
  id: string;
  projectId: string;
  name: string;
  secretHash: string;
  encryptedSecret: string;
  expiresAt: Date | null;
  revokedAt: Date | null;
  createdAt: Date;
}>();

const sha256 = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");

vi.mock(import("@repo/db"), async (importOriginal) => {
  const actual = await importOriginal<typeof import("@repo/db")>();
  return {
    ...actual,
    isActiveCredential: (row: { revokedAt: Date | null; expiresAt: Date | null }) =>
      row.revokedAt === null && (row.expiresAt === null || row.expiresAt.getTime() > Date.now()),
    repos: {
      ...actual.repos,
    project: {
      findById: async (id: string) =>
        id === "proj_test" || id === "proj_other" ? { id, name: "Test" } : null,
    },
    pulumiState: {
      getObject: async (p: string, k: string) => objects.get(`${p}|${k}`) ?? null,
      putObject: async (p: string, k: string, data: Uint8Array) => {
        const etag = createHash("sha256").update(data).digest("hex");
        const row = { id: "pso_1", projectId: p, key: k, data, etag, size: data.byteLength, updatedAt: new Date() };
        objects.set(`${p}|${k}`, row);
        return row;
      },
      deleteObject: async (p: string, k: string) => objects.delete(`${p}|${k}`),
      listObjects: async (p: string, prefix: string) =>
        [...objects.entries()]
          .filter(([k]) => k.startsWith(`${p}|${prefix}`))
          .map(([k, v]) => ({ key: k.slice(p.length + 1), etag: v.etag, size: v.size, updatedAt: v.updatedAt }))
          .sort((a, b) => (a.key < b.key ? -1 : 1)),
    },
    pulumiStateCredential: {
      create: async (input: {
        projectId: string; name: string; secretHash: string; encryptedSecret: string; expiresAt: Date | null;
      }) => {
        if ([...credentials.values()].some((c) => c.projectId === input.projectId && c.name === input.name)) {
          throw new Error("unique constraint: pulumi_state_credentials_project_name_uq");
        }
        const row = {
          id: `psc_${credentials.size + 1}`,
          projectId: input.projectId,
          name: input.name,
          secretHash: input.secretHash,
          encryptedSecret: input.encryptedSecret,
          expiresAt: input.expiresAt,
          revokedAt: null,
          createdAt: new Date(),
        };
        credentials.set(row.id, row);
        return row;
      },
      listActive: async (p: string) =>
        [...credentials.values()].filter(
          (c) =>
            c.projectId === p &&
            c.revokedAt === null &&
            (c.expiresAt === null || c.expiresAt.getTime() > Date.now()),
        ),
      listAll: async (p: string) =>
        [...credentials.values()].filter((c) => c.projectId === p).sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1)),
      findById: async (p: string, id: string) => credentials.get(id) ?? null,
      revoke: async (p: string, id: string) => {
        const row = credentials.get(id);
        if (!row || row.projectId !== p || row.revokedAt !== null) return false;
        row.revokedAt = new Date();
        return true;
      },
      },
    },
  };
});

// The projects credential endpoints live behind the full auth stack; the test
// wires their controllers onto a bare Hono app to exercise the logic directly.
// The POST mirrors the real router's schema gate (400 on invalid bodies).
import * as projectCtrl from "../../../src/modules/projects/project.controller";
import { CreatePulumiStateCredentialBody } from "@repo/contracts";
import { Value } from "@sinclair/typebox/value";
const credentialEndpoints = new Hono();
credentialEndpoints.get("/projects/:id/pulumi-state-credentials", (c) =>
  projectCtrl.listPulumiStateCredentials(c));
credentialEndpoints.post("/projects/:id/pulumi-state-credentials", async (c) => {
  const body = await c.req.json().catch(() => null);
  if (!Value.Check(CreatePulumiStateCredentialBody, body)) {
    return c.json({ error: "Invalid request body" }, 400);
  }
  return projectCtrl.createPulumiStateCredential(c);
});
credentialEndpoints.delete("/projects/:id/pulumi-state-credentials/:credentialId", (c) =>
  projectCtrl.revokePulumiStateCredential(c));

import { pulumiS3Routes } from "../../../src/modules/pulumi-state/s3.routes";
import { masterSecret } from "../../../src/modules/pulumi-state/sigv4";
import { repos } from "@repo/db";

const PROJECT = "proj_test";
const MASTER = "test-master-secret";
const ORIGIN = "http://localhost";

function hmac(key: Buffer | string, data: string): Buffer {
  return createHmac("sha256", key).update(data).digest();
}

/** The client side of SigV4 — exactly what the AWS SDK does. */
function sign(method: string, path: string, query: string, body: string, secret: string, accessKeyId = PROJECT) {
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
  const canonicalQuery = query
    .split("&")
    .filter(Boolean)
    .map((kv) => {
      const [k, v = ""] = kv.split("=");
      const enc = (s: string) =>
        encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
      return `${enc(k)}=${enc(v)}`;
    })
    .sort()
    .join("&");
  const canonicalRequest = [method, path, canonicalQuery, canonicalHeaders, signedHeaders, payloadHash].join("\n");
  const scope = "20261229/us-east-1/s3/aws4_request";
  const stringToSign = ["AWS4-HMAC-SHA256", date, scope, createHash("sha256").update(canonicalRequest).digest("hex")].join("\n");
  const kDate = hmac(`AWS4${secret}`, "20261229");
  const kRegion = hmac(kDate, "us-east-1");
  const kService = hmac(kRegion, "s3");
  const kSigning = hmac(kService, "aws4_request");
  const signature = createHmac("sha256", kSigning).update(stringToSign).digest("hex");
  return {
    authorization: `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    "x-amz-content-sha256": payloadHash,
    "x-amz-date": date,
  };
}

/** Mint through the controller, returning the once-only raw secret. */
async function issue(name: string): Promise<{ id: string; name: string; secretAccessKey: string }> {
  const res = await credentialEndpoints.request(`/projects/${PROJECT}/pulumi-state-credentials`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name }),
  });
  expect(res.status).toBe(201);
  const data = (await res.json()).data;
  return { id: data.id, name: data.name, secretAccessKey: data.secretAccessKey };
}

async function request(method: string, pathWithQuery: string, body = "", secret: string, accessKeyId = PROJECT) {
  const [path, query = ""] = pathWithQuery.split("?");
  const auth = sign(method, path, query, body, secret, accessKeyId);
  const headers: Record<string, string> = { ...auth, "Content-Type": "application/octet-stream" };
  const init: RequestInit = { method, headers };
  if (method === "PUT" || method === "POST") init.body = body;
  return pulumiS3Routes.request(pathWithQuery, init);
}

beforeEach(() => {
  objects.clear();
  credentials.clear();
  process.env.BETTER_AUTH_SECRET = MASTER;
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("Pulumi S3 state backend", () => {
  it("rejects unsigned requests and wrong secrets", async () => {
    const unsigned = await pulumiS3Routes.request("/openship/.pulumi/meta.yaml");
    expect(unsigned.status).toBe(403);
    await expect(unsigned.text()).resolves.toContain("AccessDenied");

    const cred = await issue("wrong");
    const res = await request("PUT", "/openship/.pulumi/meta.yaml", "{}", cred.secretAccessKey + "tampered");
    expect(res.status).toBe(403);
    await expect(res.text()).resolves.toContain("SignatureDoesNotMatch");
  });

  it("mints a credential, round-trips state, and stores nothing verbatim", async () => {
    const cred = await issue("ci-main");
    expect(cred.secretAccessKey).toMatch(/^opsh_state_/);

    // The raw secret is NOT stored verbatim in any row: hash + cipher only.
    for (const row of credentials.values()) {
      expect(JSON.stringify(row)).not.toContain(cred.secretAccessKey);
      expect(row.secretHash).toBe(sha256(cred.secretAccessKey));
    }

    const put = await request("PUT", "/openship/.pulumi/stacks/acme/dev/state.json", '{"version":4}', cred.secretAccessKey);
    expect(put.status).toBe(200);
    const get = await request("GET", "/openship/.pulumi/stacks/acme/dev/state.json", "", cred.secretAccessKey);
    expect(get.status).toBe(200);
    await expect(get.text()).resolves.toBe('{"version":4}');

    const list = await credentialEndpoints.request(`/projects/${PROJECT}/pulumi-state-credentials`);
    const listed = (await list.json()).data;
    expect(listed).toHaveLength(1);
    expect(listed[0].active).toBe(true);
    expect(JSON.stringify(listed)).not.toContain(cred.secretAccessKey);
  });

  it("trailing-slash bucket listing returns ListObjectsV2 XML", async () => {
    const cred = await issue("list");
    await request("PUT", "/openship/.pulumi/meta.yaml", "{}", cred.secretAccessKey);
    const res = await request("GET", "/openship/?list-type=2&prefix=.pulumi", "", cred.secretAccessKey);
    expect(res.status).toBe(200);
    const xml = await res.text();
    expect(xml).toContain("<ListBucketResult");
    expect(xml).toContain(".pulumi/meta.yaml");
    expect(xml).toContain("<IsTruncated>false</IsTruncated>");
  });

  it("CopyObject copies the source bytes into the destination (checkpoint backups)", async () => {
    const cred = await issue("copy");
    const state = '{"version":4,"secrets":[1,2,3]}';
    await request("PUT", "/openship/.pulumi/stacks/acme/dev/state.json", state, cred.secretAccessKey);

    const srcKey = "/openship/.pulumi/stacks/acme/dev/state.json";
    const copy = await pulumiS3Routes.request("/openship/.pulumi/stacks/acme/dev/backup-0.json", {
      method: "PUT",
      headers: {
        ...sign("PUT", "/openship/.pulumi/stacks/acme/dev/backup-0.json", "", "", cred.secretAccessKey),
        "x-amz-copy-source": srcKey
          .split("/")
          .map((segment) => encodeURIComponent(segment))
          .join("/"),
      },
    });
    expect(copy.status).toBe(200);
    await expect(copy.text()).resolves.toContain("<CopyObjectResult");

    const get = await request("GET", "/openship/.pulumi/stacks/acme/dev/backup-0.json", "", cred.secretAccessKey);
    expect(get.status).toBe(200);
    await expect(get.text()).resolves.toBe(state);
  });

  it("revoking a credential makes the next request fail closed", async () => {
    const cred = await issue("short-lived");
    const put = await request("PUT", "/openship/.pulumi/live-state", "{}", cred.secretAccessKey);
    expect(put.status).toBe(200);

    const del = await credentialEndpoints.request(
      `/projects/${PROJECT}/pulumi-state-credentials/${cred.id}`,
      { method: "DELETE" },
    );
    expect(del.status).toBe(200);

    const after = await request("GET", "/openship/.pulumi/live-state", "", cred.secretAccessKey);
    expect(after.status).toBe(403);
    await expect(after.text()).resolves.toContain("SignatureDoesNotMatch");

    const row = credentials.get(cred.id)!;
    expect(JSON.stringify(row)).not.toContain(cred.secretAccessKey);
  });

  it("expired credentials fail closed", async () => {
    const cred = await issue("expired");
    // Age the credential into the past.
    const row = credentials.get(cred.id)!;
    row.expiresAt = new Date(Date.now() - 1000);

    const res = await request("GET", "/openship/.pulumi/meta.yaml", "", cred.secretAccessKey);
    expect(res.status).toBe(403);
  });

  it.each([
    ["unset (never configured)", undefined],
    ["empty string", ""],
    ["whitespace-only", "   "],
  ] as const)("fails closed when BETTER_AUTH_SECRET is %s", async (_label, value) => {
    vi.stubEnv("BETTER_AUTH_SECRET", value);
    const res = await credentialEndpoints.request(`/projects/${PROJECT}/pulumi-state-credentials`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "no-master" }),
    });
    expect(res.status).toBe(503);
    await expect(res.text()).resolves.toContain("master secret");
  });

  it("the state backend refuses requests while the master secret is unconfigured", async () => {
    vi.stubEnv("BETTER_AUTH_SECRET", undefined);
    const res = await pulumiS3Routes.request("/openship/.pulumi/meta.yaml");
    expect(res.status).toBe(503);
    await expect(res.text()).resolves.toContain("master secret");
  });
  it.each([
    ['string expiry {"expiresInDays":"7"}', { name: "x", expiresInDays: "7" }],
    ["zero expiry", { name: "x", expiresInDays: 0 }],
    ["negative expiry", { name: "x", expiresInDays: -5 }],
    ["expiry beyond a year", { name: "x", expiresInDays: 400 }],
    ["non-string name", { name: 42 }],
    ["empty name", { name: "" }],
  ])("rejects invalid credential bodies with 400: %s", async (_label, body) => {
    const res = await credentialEndpoints.request(`/projects/${PROJECT}/pulumi-state-credentials`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    expect(res.status).toBe(400);
  });

  it("honors a valid expiry (30 days)", async () => {
    const res = await credentialEndpoints.request(`/projects/${PROJECT}/pulumi-state-credentials`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "monthly", expiresInDays: 30 }),
    });
    expect(res.status).toBe(201);
    const data = (await res.json()).data;
    expect(data.expiresAt).not.toBeNull();
    const expires = new Date(data.expiresAt).getTime();
    expect(expires).toBeGreaterThan(Date.now() + 29 * 24 * 60 * 60 * 1000);
    expect(expires).toBeLessThanOrEqual(Date.now() + 31 * 24 * 60 * 60 * 1000);
  });

  it("absent expiry creates an explicitly non-expiring credential", async () => {
    const res = await credentialEndpoints.request(`/projects/${PROJECT}/pulumi-state-credentials`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "forever" }),
    });
    expect(res.status).toBe(201);
    const data = (await res.json()).data;
    expect(data.expiresAt).toBeNull();
  });

  // ─── Multipart upload (large checkpoints) ─────────────────────────────────
  // Pulumi's S3 layer multiparts state bodies above ~8 MiB; a backend without
  // it breaks every subsequent operation that saves a large snapshot.

  it("initiates, uploads parts, completes, then serves the assembled bytes", async () => {
    const cred = await issue("multipart");
    const keyPath = "/openship/.pulumi/stacks/acme/big/state.json";

    const init = await request("POST", `${keyPath}?uploads`, "", cred.secretAccessKey);
    expect(init.status).toBe(200);
    const uploadId = (await init.text()).match(/<UploadId>([^<]+)<\/UploadId>/)?.[1];
    expect(uploadId).toBeTruthy();

    const part1 = "A".repeat(5 * 1024 * 1024);
    const part2 = "B".repeat(1024);
    const up1 = await request("PUT", `${keyPath}?partNumber=1&uploadId=${uploadId}`, part1, cred.secretAccessKey);
    expect(up1.status).toBe(200);
    expect(up1.headers.get("etag")).toBeTruthy();
    const up2 = await request("PUT", `${keyPath}?partNumber=2&uploadId=${uploadId}`, part2, cred.secretAccessKey);
    expect(up2.status).toBe(200);

    // Parts are invisible until Complete: a list or a read of the key fails.
    const midList = await request("GET", "/openship/?prefix=.pulumi/stacks/acme/big", "", cred.secretAccessKey);
    expect(await midList.text()).not.toContain("big/state.json");
    const midGet = await request("GET", keyPath, "", cred.secretAccessKey);
    expect(midGet.status).toBe(404);

    const complete = await request(
      "POST",
      `${keyPath}?uploadId=${uploadId}`,
      '<CompleteMultipartUpload><Part><PartNumber>1</PartNumber></Part><Part><PartNumber>2</PartNumber></Part></CompleteMultipartUpload>',
      cred.secretAccessKey,
    );
    expect(complete.status).toBe(200);
    expect(await complete.text()).toContain("<CompleteMultipartUploadResult");

    // The assembled object is the exact part concatenation (nonempty history).
    const get = await request("GET", keyPath, "", cred.secretAccessKey);
    expect(get.status).toBe(200);
    const assembled = await get.text();
    expect(assembled.length).toBe(part1.length + part2.length);
    expect(assembled.startsWith("AAAA")).toBe(true);
    expect(assembled.endsWith(part2)).toBe(true);
  });

  it("a normal update and a destroy still work on a key that was imported as a large multipart object", async () => {
    const cred = await issue("multipart-then-update");
    const keyPath = "/openship/.pulumi/stacks/acme/imported/state.json";

    // "Import": 12 MiB checkpoint through the multipart path.
    const init = await request("POST", `${keyPath}?uploads`, "", cred.secretAccessKey);
    const uploadId = (await init.text()).match(/<UploadId>([^<]+)<\/UploadId>/)?.[1]!;
    const imported = "M".repeat(12 * 1024 * 1024);
    await request("PUT", `${keyPath}?partNumber=1&uploadId=${uploadId}`, imported, cred.secretAccessKey);
    const done = await request(
      "POST",
      `${keyPath}?uploadId=${uploadId}`,
      "<CompleteMultipartUpload><Part><PartNumber>1</PartNumber></Part></CompleteMultipartUpload>",
      cred.secretAccessKey,
    );
    expect(done.status).toBe(200);

    // A NORMAL update after the import (pulumi up writing its checkpoint).
    const update = await request("PUT", keyPath, '{"version":4,"updated":true}', cred.secretAccessKey);
    expect(update.status).toBe(200);
    const afterUpdate = await request("GET", keyPath, "", cred.secretAccessKey);
    expect(await afterUpdate.text()).toBe('{"version":4,"updated":true}');

    // And the destroy path (pulumi destroy / stack rm deleting state).
    const destroy = await request("DELETE", keyPath, "", cred.secretAccessKey);
    expect(destroy.status).toBe(204);
    const afterDestroy = await request("GET", keyPath, "", cred.secretAccessKey);
    expect(afterDestroy.status).toBe(404);
  });

  it("aborting a multipart upload releases its parts and the key stays absent", async () => {
    const cred = await issue("multipart-abort");
    const keyPath = "/openship/.pulumi/stacks/acme/aborted/state.json";
    const init = await request("POST", `${keyPath}?uploads`, "", cred.secretAccessKey);
    const uploadId = (await init.text()).match(/<UploadId>([^<]+)<\/UploadId>/)?.[1]!;
    await request("PUT", `${keyPath}?partNumber=1&uploadId=${uploadId}`, "partial", cred.secretAccessKey);

    const abort = await request("DELETE", `${keyPath}?uploadId=${uploadId}`, "", cred.secretAccessKey);
    expect(abort.status).toBe(204);

    const complete = await request(
      "POST",
      `${keyPath}?uploadId=${uploadId}`,
      "<CompleteMultipartUpload><Part><PartNumber>1</PartNumber></Part></CompleteMultipartUpload>",
      cred.secretAccessKey,
    );
    expect(complete.status).toBe(404);
    const get = await request("GET", keyPath, "", cred.secretAccessKey);
    expect(get.status).toBe(404);
  });

  it("rejects completing with a part that was never uploaded", async () => {
    const cred = await issue("multipart-invalid");
    const keyPath = "/openship/.pulumi/stacks/acme/invalid/state.json";
    const init = await request("POST", `${keyPath}?uploads`, "", cred.secretAccessKey);
    const uploadId = (await init.text()).match(/<UploadId>([^<]+)<\/UploadId>/)?.[1]!;
    const complete = await request(
      "POST",
      `${keyPath}?uploadId=${uploadId}`,
      "<CompleteMultipartUpload><Part><PartNumber>9</PartNumber></Part></CompleteMultipartUpload>",
      cred.secretAccessKey,
    );
    expect(complete.status).toBe(404);
    expect(await complete.text()).toContain("NoSuchUpload");
  });

  it("a transient database failure on Complete is retriable — parts survive until the write commits", async () => {
    const cred = await issue("multipart-retry");
    const keyPath = "/openship/.pulumi/stacks/acme/retry/state.json";

    // Import a large checkpoint through the multipart path.
    const init = await request("POST", `${keyPath}?uploads`, "", cred.secretAccessKey);
    const uploadId = (await init.text()).match(/<UploadId>([^<]+)<\/UploadId>/)?.[1]!;
    const part1 = "R".repeat(64);
    const part2 = "S".repeat(32);
    await request("PUT", `${keyPath}?partNumber=1&uploadId=${uploadId}`, part1, cred.secretAccessKey);
    await request("PUT", `${keyPath}?partNumber=2&uploadId=${uploadId}`, part2, cred.secretAccessKey);

    // Make the FIRST persistence attempt fail (simulated transient database
    // failure). The standard AWS SDK retries the Complete request; the parts
    // must still be held for that retry to assemble the same bytes.
    const realPut = repos.pulumiState.putObject.bind(repos.pulumiState);
    let failures = 1;
    (repos.pulumiState as { putObject: unknown }).putObject = async (
      p: string,
      k: string,
      d: Uint8Array,
    ) => {
      if (failures > 0) {
        failures -= 1;
        throw new Error("simulated transient database failure");
      }
      return realPut(p, k, d);
    };

    const completeBody =
      "<CompleteMultipartUpload><Part><PartNumber>1</PartNumber></Part><Part><PartNumber>2</PartNumber></Part></CompleteMultipartUpload>";
    const first = await request("POST", `${keyPath}?uploadId=${uploadId}`, completeBody, cred.secretAccessKey);
    expect(first.status).toBe(500);

    // The retry (same Complete request, exactly what the SDK does).
    const retry = await request("POST", `${keyPath}?uploadId=${uploadId}`, completeBody, cred.secretAccessKey);
    expect(retry.status).toBe(200);
    expect(await retry.text()).toContain("<CompleteMultipartUploadResult");

    // The assembled bytes are exact, and the upload is released after success.
    const get = await request("GET", keyPath, "", cred.secretAccessKey);
    const assembled = await get.text();
    expect(assembled).toBe(part1 + part2);
    const again = await request("POST", `${keyPath}?uploadId=${uploadId}`, completeBody, cred.secretAccessKey);
    expect(again.status).toBe(404);
    (repos.pulumiState as { putObject: unknown }).putObject = realPut;
  });

  it("scopes multipart uploads to the signing project", async () => {
    const cred = await issue("multipart-scope");
    // A second project's credential: same shape, different access key.
    const otherRes = await credentialEndpoints.request(`/projects/proj_other/pulumi-state-credentials`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "other-project" }),
    });
    expect(otherRes.status).toBe(201);
    const other = (await otherRes.json()).data as { secretAccessKey: string };
    const keyPath = "/openship/.pulumi/stacks/acme/scoped/state.json";
    const init = await request("POST", `${keyPath}?uploads`, "", cred.secretAccessKey);
    const uploadId = (await init.text()).match(/<UploadId>([^<]+)<\/UploadId>/)?.[1]!;

    // The other project's credential cannot touch this upload — the part and
    // the completion both fail closed instead of crossing project boundaries.
    const cross = await request("PUT", `${keyPath}?partNumber=1&uploadId=${uploadId}`, "x", other.secretAccessKey, other.accessKeyId);
    expect(cross.status).toBe(404);
    const crossComplete = await request(
      "POST",
      `${keyPath}?uploadId=${uploadId}`,
      "<CompleteMultipartUpload><Part><PartNumber>1</PartNumber></Part></CompleteMultipartUpload>",
      other.secretAccessKey,
      other.accessKeyId,
    );
    expect(crossComplete.status).toBe(404);
    const get = await request("GET", keyPath, "", cred.secretAccessKey);
    expect(get.status).toBe(404);
  });

});
