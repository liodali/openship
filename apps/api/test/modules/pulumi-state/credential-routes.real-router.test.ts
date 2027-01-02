/**
 * Regression tests for the Pulumi state-credential endpoints, driven through
 * the REAL project router — real authMiddleware (Bearer PAT), real permission
 * chain, real secureRouter body-validation wiring, real error handler, real
 * repositories on the in-memory database. Only the data is seeded
 * (`seedOwner` + a real project row).
 *
 * Regression (P2): the controller used to parse the raw body independently of
 * the validated body, so a request with a non-JSON Content-Type skipped the
 * TypeBox gate entirely — {"expiresInDays":"7"} minted a credential with no
 * expiry and 10000 sailed past the 365-day maximum. The controller now
 * enforces the schema itself on whatever body the request actually carried.
 */
import { Hono } from "hono";
import { beforeAll, describe, expect, it } from "vitest";
import { installFakeRunner, seedOwner, repos, type SeededOwner } from "../jobs/_harness";
import { projectRoutes } from "../../../src/modules/projects/project.routes";
import { handleApiError } from "../../../src/middleware/error-handler";

installFakeRunner();
const app = new Hono().onError(handleApiError).route("/api/projects", projectRoutes);

let owner: SeededOwner;
let projectId: string;

beforeAll(async () => {
  // The instance master secret — the credential cipher needs it configured.
  process.env.BETTER_AUTH_SECRET = "test-master-secret";
  owner = await seedOwner();
  const group = await repos.projectGroup.create({
    organizationId: owner.orgId,
    name: "Pulumi state",
    slug: "pulumi-state",
  });
  const project = await repos.project.create({
    organizationId: owner.orgId,
    groupId: group.id,
    name: "Pulumi state",
    slug: "pulumi-state",
  });
  projectId = project.id;
});

const mint = async (body: string, contentType: string) =>
  app.request(`/api/projects/${projectId}/pulumi-state-credentials`, {
    method: "POST",
    headers: { ...owner.auth, "content-type": contentType },
    body,
  });

const minted = async (body: string, contentType: string) => {
  const res = await mint(body, contentType);
  const raw = await res.text();
  let parsed: unknown = raw;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // plain-text error bodies (e.g. the validator's "Malformed JSON…")
  }
  return { res, text: raw, json: res.status === 201 ? ((parsed as { data?: unknown }).data ?? {}) : (parsed ?? {}) };
};

describe("POST /projects/:id/pulumi-state-credentials through the real router", () => {
  it("mints through application/json with a valid expiry", async () => {
    const { res, json } = await minted(JSON.stringify({ name: "ci", expiresInDays: 30 }), "application/json");
    expect(res.status).toBe(201);
    expect(json.secretAccessKey).toMatch(/^opsh_state_/);
    const expires = new Date(json.expiresAt).getTime();
    expect(expires).toBeGreaterThan(Date.now() + 29 * 24 * 60 * 60 * 1000);
    expect(expires).toBeLessThanOrEqual(Date.now() + 31 * 24 * 60 * 60 * 1000);
  });

  it("still enforces the schema on a NON-JSON content type — string expiry is a 400, not a non-expiring credential", async () => {
    const { res } = await minted(JSON.stringify({ name: "bypass", expiresInDays: "7" }), "text/plain");
    expect(res.status).toBe(400);
    const listed = await app.request(`/api/projects/${projectId}/pulumi-state-credentials`, {
      headers: { ...owner.auth },
    });
    const names = ((await listed.json()).data ?? []).map((row: { name: string }) => row.name);
    expect(names).not.toContain("bypass");
  });

  it("still enforces the schema on a NON-JSON content type — 10000 days is a 400, not a 10000-day credential", async () => {
    const { res } = await minted(JSON.stringify({ name: "bypass-max", expiresInDays: 10000 }), "text/plain");
    expect(res.status).toBe(400);
    const listed = await app.request(`/api/projects/${projectId}/pulumi-state-credentials`, {
      headers: { ...owner.auth },
    });
    const names = ((await listed.json()).data ?? []).map((row: { name: string }) => row.name);
    expect(names).not.toContain("bypass-max");
  });

  it("a valid body on a NON-JSON content type mints WITH the requested expiry (the old bypass minted without)", async () => {
    const { res, json } = await minted(JSON.stringify({ name: "plain-but-valid", expiresInDays: 7 }), "text/plain");
    expect(res.status).toBe(201);
    const expires = new Date(json.expiresAt).getTime();
    expect(expires).toBeGreaterThan(Date.now() + 6 * 24 * 60 * 60 * 1000);
    expect(expires).toBeLessThanOrEqual(Date.now() + 8 * 24 * 60 * 60 * 1000);
  });

  it("rejects out-of-range expiry over application/json (middleware gate)", async () => {
    const { res } = await minted(JSON.stringify({ name: "over", expiresInDays: 400 }), "application/json");
    expect(res.status).toBe(400);
  });

  it("absent expiry on a NON-JSON content type is an explicit non-expiring credential", async () => {
    const { res, json } = await minted(JSON.stringify({ name: "forever-plain" }), "text/plain");
    expect(res.status).toBe(201);
    expect(json.expiresAt).toBeNull();
  });

  it("rejects a non-string name over a NON-JSON content type", async () => {
    const { res } = await minted(JSON.stringify({ name: 42 }), "text/plain");
    expect(res.status).toBe(400);
  });

  it("a truncated (malformed) JSON body is a 400 — never a silently non-expiring credential", async () => {
    // The reviewer's repro: a cut-off body still CONTAINS "expiresInDays":7 —
    // treating it as "no fields provided" would mint a non-expiring credential.
    const { res } = await minted('{"name":"truncated","expiresInDays":7', "text/plain");
    expect(res.status).toBe(400);
    const listed = await app.request(`/api/projects/${projectId}/pulumi-state-credentials`, {
      headers: { ...owner.auth },
    });
    const names = ((await listed.json()).data ?? []).map((row: { name: string }) => row.name);
    expect(names).not.toContain("truncated");
  });

  it("a truncated body over application/json is a 400 too (middleware gate)", async () => {
    const { res } = await minted('{"name":"truncated-json","expiresInDays"', "application/json");
    expect(res.status).toBe(400);
  });

  it("rejects a non-string expiry over application/json (middleware gate)", async () => {
    const { res } = await minted(JSON.stringify({ name: "stringy", expiresInDays: "7" }), "application/json");
    expect(res.status).toBe(400);
  });

  it("an unauthenticated request never reaches the handler", async () => {
    const res = await app.request(`/api/projects/${projectId}/pulumi-state-credentials`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "anon" }),
    });
    expect([401, 403]).toContain(res.status);
  });
});
