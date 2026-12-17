#!/usr/bin/env bun
/**
 * OpenTofu provider Phase 1 — live API validation harness.
 *
 * Exercises the checklist in docs/opentofu-provider-phase1-findings.md §10
 * against a DISPOSABLE Openship instance, speaking the public API only — the
 * exact surfaces the future Go provider will use. No database access, no
 * internal imports beyond @repo/sdk.
 *
 * Required environment:
 *   OPENSHIP_URL                Instance base URL (e.g. http://localhost:3000)
 *   OPENSHIP_TOKEN              Scoped bearer token (never an operator token)
 *   OPENSHIP_ORGANIZATION_ID    Organization scope for the token
 *   OPENSHIP_SERVER_ID          Connected (Podman-compatible) destination server
 *   OPENSHIP_VALIDATION_CONFIRM Must be exactly "disposable" — the harness
 *                               creates and DESTROYS a project on this instance.
 *
 * Optional environment:
 *   OPENSHIP_VALIDATION_IMAGE_A  First image ref  (default docker.io/library/nginx:1.27-alpine)
 *   OPENSHIP_VALIDATION_IMAGE_B  Updated image ref (default docker.io/library/nginx:1.27-perl)
 *
 * Flags:
 *   --list              Print the check list and exit
 *   --only a,b,c        Run only these checks
 *   --skip a,b,c        Skip these checks
 *   --keep              Skip cleanup (leave the project for inspection)
 *   --deploy-timeout-s  Per-deployment wait budget (default 600)
 *
 * Run: bun scripts/opentofu-phase1-validate.ts
 */

// NOTE: import from "@repo/sdk/client" — the platform-free client entry.
// The @repo/sdk root entry re-exports native platform internals (createShip)
// whose import validates server env config; a provider-style consumer never
// wants that. The Go provider replaces exactly this entry's surfaces.
import { OpenshipClient, waitForDeployment, ApiError } from "@repo/sdk/client";

// ─── Configuration ───────────────────────────────────────────────────────────

const IMAGE_A = process.env.OPENSHIP_VALIDATION_IMAGE_A ?? "docker.io/library/nginx:1.27-alpine";
const IMAGE_B = process.env.OPENSHIP_VALIDATION_IMAGE_B ?? "docker.io/library/nginx:1.27-perl";
const DEPLOY_TIMEOUT_MS = Number(process.env.OPENSHIP_VALIDATION_DEPLOY_TIMEOUT_S ?? 600) * 1000;
const POLL_MS = 1_000;

const config = {
  url: process.env.OPENSHIP_URL,
  token: process.env.OPENSHIP_TOKEN,
  organizationId: process.env.OPENSHIP_ORGANIZATION_ID,
  serverId: process.env.OPENSHIP_SERVER_ID,
};

interface Options {
  only?: string[];
  skip?: string[];
  keep: boolean;
}

function parseArgs(): Options {
  const options: Options = { keep: false };
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--list" || argv[i] === "--only" || argv[i] === "--skip") {
      const value = argv[i + 1];
      if (argv[i] === "--list") {
        for (const check of CHECKS) console.log(check.name.padEnd(28), check.description);
        process.exit(0);
      }
      if (!value) throw new Error(`${argv[i]} requires a comma-separated list`);
      const names = value.split(",").map((name) => name.trim());
      if (argv[i] === "--only") options.only = names;
      else options.skip = names;
      i++;
    } else if (argv[i] === "--keep") {
      options.keep = true;
    } else if (argv[i] === "--help" || argv[i] === "-h") {
      console.log("See the header comment in scripts/opentofu-phase1-validate.ts");
      process.exit(0);
    }
  }
  return options;
}

// ─── Assertions and reporting ────────────────────────────────────────────────

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`assertion failed: ${message}`);
}

function assertEqual<T>(actual: T, expected: T, label: string): void {
  if (actual !== expected) throw new Error(`${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

function isApiError(error: unknown): error is ApiError {
  return error instanceof Error && error.name === "ApiError";
}

let failures = 0;
let current = "";

function section(name: string, description: string): void {
  current = name;
  console.log(`\n▶ ${name} — ${description}`);
}

function log(message: string): void {
  console.log(`  ${message}`);
}

// ─── Harness state ───────────────────────────────────────────────────────────

const run = {
  client: undefined as OpenshipClient | undefined,
  projectId: undefined as string | undefined,
  managedServiceIds: new Set<string>(),
  appServiceId: undefined as string | undefined,
  siblingServiceId: undefined as string | undefined,
};

const slug = `tf1-${crypto.randomUUID().slice(0, 8)}`;

async function cleanup(reason: string): Promise<void> {
  if (!run.client || !run.projectId) return;
  log(`cleanup (${reason}): deleting project ${run.projectId}`);
  try {
    await run.client.projects.remove(run.projectId);
  } catch (error) {
    log(`cleanup failed (remove manually): ${error instanceof Error ? error.message : error}`);
  }
}

/** Scoped deployment admission + wait on persisted status (provider behavior §7). */
async function deployScoped(projectId: string, serviceIds: string[]): Promise<string> {
  // An empty scope admits the whole stack (first deploy); omit the field then.
  const result = await run.client!.deployments.create(
    serviceIds.length ? { projectId, serviceIds } : { projectId },
  );
  if (!result.deployment_id) throw new Error(`admission returned no deployment_id: ${JSON.stringify(result)}`);
  log(`admitted deployment ${result.deployment_id} for services [${serviceIds.join(", ")}]`);
  return result.deployment_id;
}

async function waitReady(deploymentId: string, label: string): Promise<{ status: string; message?: string }> {
  const outcome = await waitForDeployment(run.client!.deployments, deploymentId, {
    timeoutMs: DEPLOY_TIMEOUT_MS,
    pollIntervalMs: POLL_MS,
  });
  if (!outcome.success) throw new Error(`${label}: deployment ${deploymentId} ended ${outcome.status}${outcome.message ? ` — ${outcome.message}` : ""}`);
  log(`${label}: ${deploymentId} → ${outcome.status}`);
  return { status: outcome.status, message: outcome.message };
}

async function containerIdsByService(projectId: string): Promise<Map<string, string>> {
  const containers = await run.client!.services.activeContainers(projectId);
  const map = new Map<string, string>();
  for (const container of containers) {
    if (container.containerId) map.set(container.serviceId, container.containerId);
  }
  return map;
}

/** Re-derive the in-flight deployment for a project (provider recovery path §5). */
async function findInFlightDeployment(projectId: string): Promise<string | undefined> {
  const page = await run.client!.projects.listDeployments(projectId, { perPage: 5 });
  const terminal = new Set(["ready", "failed", "cancelled", "partial_failure", "action_required", "rejected", "no_changes"]);
  const inFlight = page.data.filter((deployment) => !terminal.has(deployment.status));
  return inFlight[0]?.id;
}

// ─── Checks (findings §10) ───────────────────────────────────────────────────

const CHECKS: Array<{ name: string; description: string; run: () => Promise<void> }> = [
  {
    name: "auth-and-server",
    description: "bad token → 401; server get + reachability under org scope",
    run: async () => {
      const bad = new OpenshipClient({
        baseUrl: config.url!,
        token: "definitely-invalid-token",
        organizationId: config.organizationId,
      });
      let unauthorized: unknown;
      try {
        await bad.projects.get("nonexistent-project-id");
      } catch (error) {
        unauthorized = error;
      }
      assert(isApiError(unauthorized), "bad token must fail with ApiError");
      assertEqual((unauthorized as ApiError).status, 401, "bad token status");
      log("bad token → 401 (no information leak)");

      // Absence must be a clean 404, never a masked 403 (refresh semantics §7).
      let missing: unknown;
      try {
        await run.client!.projects.get(`does-not-exist-${crypto.randomUUID().slice(0, 8)}`);
      } catch (error) {
        missing = error;
      }
      assert(isApiError(missing), "missing project must fail with ApiError");
      assertEqual((missing as ApiError).status, 404, "missing project status");
      log("unauthorized absence → 404 (safe to treat as removed-from-state)");

      const server = await run.client!.servers.get(config.serverId!);
      log(`server ${server.id} selected (${String((server as Record<string, unknown>).name ?? "unnamed")})`);
      const reachability = await run.client!.servers.reachability(config.serverId!);
      const reachable = (reachability as { reachable?: boolean | null }).reachable;
      if (reachable === false) throw new Error("selected server reports reachable=false");
      log(`server reachability: ${String(reachable ?? "unknown")}`);
    },
  },
  {
    name: "ensure-idempotent",
    description: "projects/ensure creates once and returns the same project on retry (Q4)",
    run: async () => {
      const first = await run.client!.projects.ensure({
        name: slug,
        serverId: config.serverId,
        projectType: "services",
        services: [
          {
            name: "app",
            image: IMAGE_A,
            exposed: false,
            advanced: {
              readiness: { enabled: true, path: "/", port: 80, timeoutSeconds: 30, onFailure: "fail" },
            },
          },
          {
            name: "sibling",
            image: IMAGE_A,
            exposed: false,
            advanced: {
              readiness: { enabled: true, path: "/", port: 80, timeoutSeconds: 30, onFailure: "fail" },
            },
          },
        ],
      });
      assert(first.created, "first ensure must create");
      run.projectId = first.project_id;
      log(`created project ${first.project_id}`);

      const second = await run.client!.projects.ensure({
        name: slug,
        projectType: "services",
        services: [
          {
            name: "app",
            image: IMAGE_A,
            exposed: false,
          },
          {
            name: "sibling",
            image: IMAGE_A,
            exposed: false,
          },
        ],
      });
      assertEqual(second.project_id, first.project_id, "ensure retry returns the original project");
      assertEqual(second.created, false, "second ensure is an update, not a create");
      log("ensure retry → same project_id, created=false");

      const services = await run.client!.services.list(run.projectId);
      assertEqual(services.length, 2, "two service rows");
      const app = services.find((service) => service.name === "app");
      const sibling = services.find((service) => service.name === "sibling");
      assert(app && sibling, "app and sibling rows exist");
      run.appServiceId = app.id;
      run.siblingServiceId = sibling.id;
      run.managedServiceIds = new Set([app.id, sibling.id]);
      log(`services: app=${app.id} sibling=${sibling.id}`);
    },
  },
  {
    name: "initial-deploy",
    description: "whole-stack first deploy reaches ready with both containers up",
    run: async () => {
      const deploymentId = await deployScoped(run.projectId!, []); // unscoped first deploy
      await waitReady(deploymentId, "initial deploy");
      const containers = await containerIdsByService(run.projectId!);
      assert(containers.get(run.appServiceId!), "app container running");
      assert(containers.get(run.siblingServiceId!), "sibling container running");
      log(`container ids: app=${containers.get(run.appServiceId!)!.slice(0, 12)} sibling=${containers.get(run.siblingServiceId!)!.slice(0, 12)}`);
    },
  },
  {
    name: "scoped-image-update",
    description: "scoped serviceIds deploy updates app; sibling container carried, untouched (Q3)",
    run: async () => {
      const before = await containerIdsByService(run.projectId!);
      await run.client!.services.update(run.projectId!, run.appServiceId!, { image: IMAGE_B });
      log(`PATCH app.image → ${IMAGE_B} (no deploy triggered by the write itself)`);

      const inFlightDuringPatch = await findInFlightDeployment(run.projectId!);
      assert(!inFlightDuringPatch, "config write must not admit a deployment (Q2)");

      const deploymentId = await deployScoped(run.projectId!, [run.appServiceId!]);
      await waitReady(deploymentId, "scoped update");

      const after = await containerIdsByService(run.projectId!);
      const appBefore = before.get(run.appServiceId!);
      const appAfter = after.get(run.appServiceId!);
      const siblingBefore = before.get(run.siblingServiceId!);
      const siblingAfter = after.get(run.siblingServiceId!);
      assert(appAfter && appBefore !== appAfter, `app container recreated (${appBefore?.slice(0, 12)} → ${String(appAfter).slice(0, 12)})`);
      assert(siblingBefore && siblingAfter === siblingBefore, `sibling container carried forward unchanged (${String(siblingAfter).slice(0, 12)})`);
      log("app recreated; sibling carried: true");

      const project = await run.client!.projects.get(run.projectId!);
      const clusterConfig = (project as Record<string, unknown>).clusterConfig;
      assertEqual(clusterConfig ?? null, null, "clusterConfig never written by deploys");
    },
  },
  {
    name: "concurrent-dashboard-edit",
    description: "dashboard env edit during an in-flight image deploy is preserved; scale untouched",
    run: async () => {
      const projectBefore = await run.client!.projects.get(run.projectId!);
      await run.client!.services.update(run.projectId!, run.appServiceId!, { image: IMAGE_A });

      const deploymentId = await deployScoped(run.projectId!, [run.appServiceId!]);
      let mergeError: unknown;
      try {
        await run.client!.services.mergeEnvVars(run.projectId!, run.appServiceId!, {
          environment: "production",
          upserts: [{ key: "TF1_CONCURRENT_EDIT", value: "survived", sourceId: null }],
          deletes: [],
        });
        log("dashboard env write accepted during in-flight deploy");
      } catch (error) {
        mergeError = error;
      }
      await waitReady(deploymentId, "concurrent deploy");

      if (mergeError) {
        const status = isApiError(mergeError) ? mergeError.status : "unknown";
        log(`WARN: concurrent env write refused (status ${status}) — documenting behavior, not failing`);
      } else {
        const envVars = await run.client!.services.listEnvVars(run.projectId!, run.appServiceId!);
        const key = envVars.find((variable) => (variable as Record<string, unknown>).key === "TF1_CONCURRENT_EDIT");
        assert(key, "concurrent env write survived the deployment");
        log("env key present after deploy (no lost update)");
      }

      const projectAfter = await run.client!.projects.get(run.projectId!);
      assertEqual((projectAfter as Record<string, unknown>).clusterConfig ?? null, (projectBefore as Record<string, unknown>).clusterConfig ?? null, "clusterConfig untouched by image deploy (scale coexistence §4)");
    },
  },
  {
    name: "interrupt-recovery",
    description: "provider crash mid-poll: re-derive deployment id from the list and converge (Q5)",
    run: async () => {
      await run.client!.services.update(run.projectId!, run.appServiceId!, { image: IMAGE_B });
      const deploymentId = await deployScoped(run.projectId!, [run.appServiceId!]);

      // Emulate the provider process dying during the poll. On a fast
      // carry-forward deploy the rollout may finish inside the abort window;
      // that only weakens the "interrupted" reproduction, never the recovery
      // assertions below.
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 2 * POLL_MS);
      let aborted = false;
      try {
        await waitForDeployment(run.client!.deployments, deploymentId, {
          timeoutMs: DEPLOY_TIMEOUT_MS,
          pollIntervalMs: POLL_MS,
          signal: controller.signal,
        });
      } catch (error) {
        aborted = (error as { name?: string } | null)?.name === "AbortError";
        if (!aborted) throw error;
      }
      if (aborted) {
        log("wait aborted after 2 polls (provider 'crashed')");
      } else {
        log("deploy completed inside the interrupt window (fast carry-forward)");
      }

      // A fresh process re-derives identity without saved state.
      const recovered = (await findInFlightDeployment(run.projectId!)) ?? deploymentId;
      log(`fresh process re-derived in-flight deployment ${recovered}`);
      const outcome = await waitForDeployment(run.client!.deployments, recovered, {
        timeoutMs: DEPLOY_TIMEOUT_MS,
        pollIntervalMs: POLL_MS,
      });
      assert(outcome.success, `recovered deployment completed: ${outcome.status}`);
      log(`recovered deployment → ${outcome.status} (no duplicate rollout admitted)`);
      const page = await run.client!.projects.listDeployments(run.projectId!, { perPage: 10 });
      const inFlight = page.data.filter((deployment) => ["queued", "building", "deploying"].includes(deployment.status));
      assertEqual(inFlight.length, 0, "no stray parallel deployments");
    },
  },
  {
    name: "double-admit-refused",
    description: "second admission during in-flight deploy → 409 DEPLOYMENT_IN_PROGRESS (Q4)",
    run: async () => {
      await run.client!.services.update(run.projectId!, run.siblingServiceId!, { image: IMAGE_B });
      const deploymentId = await deployScoped(run.projectId!, [run.siblingServiceId!]);

      let refused: unknown;
      try {
        await run.client!.deployments.create({ projectId: run.projectId!, serviceIds: [run.siblingServiceId!] });
      } catch (error) {
        refused = error;
      }
      assert(isApiError(refused), "second admission must fail");
      const error = refused as ApiError;
      assertEqual(error.status, 409, "refusal status");
      assert(
        String(error.code ?? error.message).toLowerCase().includes("in_progress") ||
          /in progress/i.test(error.message),
        `refusal identifies the in-flight deployment (${error.code ?? error.message})`,
      );
      log(`retry refused: ${error.code ?? error.message} — no duplicate created`);

      await waitReady(deploymentId, "first deployment");
      const page = await run.client!.projects.listDeployments(run.projectId!, { perPage: 10 });
      const inFlight = page.data.filter((deployment) => ["queued", "building", "deploying"].includes(deployment.status));
      assertEqual(inFlight.length, 0, "exactly one rollout happened");
    },
  },
  {
    name: "env-ownership",
    description: "per-key env ownership: service map merge/null-remove, dashboard secrets preserved and masked (§4)",
    run: async () => {
      // Dashboard-style secret, created outside OpenTofu ownership (env-var system).
      await run.client!.services.mergeEnvVars(run.projectId!, run.appServiceId!, {
        environment: "production",
        upserts: [{ key: "TF1_DASHBOARD_SECRET", value: "s3cr3t-do-not-leak", isSecret: true, sourceId: null }],
        deletes: [],
      });

      // Provider-style writes go through the service `environment` map:
      // merged onto the stored map, `null` removes exactly one key.
      await run.client!.services.update(run.projectId!, run.appServiceId!, {
        environment: { TF1_OWNED_A: "1", TF1_OWNED_B: "2" },
      });
      const effective = async (): Promise<Array<{ key: string; value: string }>> =>
        ((await run.client!.services.getEnvironment(run.projectId!, run.appServiceId!)) as {
          variables: Array<{ key: string; value: string }>;
        }).variables;
      const keysOf = (variables: Array<{ key: string }>) => variables.map((variable) => variable.key);
      let variables = await effective();
      const keys = () => keysOf(variables);
      assert(keys().includes("TF1_OWNED_A") && keys().includes("TF1_OWNED_B"), "owned keys stored");
      assert(keys().includes("TF1_DASHBOARD_SECRET"), "unrelated dashboard key preserved");

      await run.client!.services.update(run.projectId!, run.appServiceId!, {
        environment: { TF1_OWNED_A: null },
      });
      variables = await effective();
      assert(!keys().includes("TF1_OWNED_A"), "removing an owned key touches only that key");
      assert(keys().includes("TF1_OWNED_B") && keys().includes("TF1_DASHBOARD_SECRET"), "other keys intact");

      const serialized = JSON.stringify(variables) + JSON.stringify(await run.client!.services.listEnvVars(run.projectId!, run.appServiceId!));
      assert(!serialized.includes("s3cr3t-do-not-leak"), "secret value never returned by reads (never enters state)");
      log("per-key ownership verified; secret value absent from reads");
    },
  },
  {
    name: "import-reads",
    description: "import-style reads are side-effect-free and return OpenTofu-owned fields (§7 refresh)",
    run: async () => {
      const before = await run.client!.projects.listDeployments(run.projectId!, { perPage: 1 });
      const service = await run.client!.services.get(run.projectId!, run.appServiceId!);
      assertEqual((service as Record<string, unknown>).image, IMAGE_B, "read returns current image");
      const project = await run.client!.projects.get(run.projectId!);
      assertEqual((project as Record<string, unknown>).id, run.projectId, "project read");
      const preview = await run.client!.projects.deletionPreview(run.projectId!);
      const previewServices = (preview as { services?: Array<{ id: string }> }).services ?? [];
      assert(previewServices.some((entry) => entry.id === run.appServiceId!), "deletion-preview lists managed services");
      const after = await run.client!.projects.listDeployments(run.projectId!, { perPage: 1 });
      assertEqual(after.data[0]?.id, before.data[0]?.id, "reads admitted no new deployment");
      log("reads returned current config; no deployment; preview available");
    },
  },
  {
    name: "readiness-failure",
    description: "failing readiness gate → deployment failed with useful error; identity recoverable (§7)",
    run: async () => {
      const created = await run.client!.services.create(run.projectId!, {
        name: "tf1-failing",
        image: IMAGE_A,
        exposed: false,
        advanced: {
          // The probe passes on ANY HTTP answer <500 (404 included — by design,
          // see readiness-probe.ts), so a real failure needs an unreachable
          // port: bare TCP connect to a closed port is always refused.
          readiness: { enabled: true, port: 9999, timeoutSeconds: 3, onFailure: "fail" },
        },
      });
      const failingId = (created as { id: string }).id;
      try {
        const deploymentId = await deployScoped(run.projectId!, [failingId]);
        const outcome = await waitForDeployment(run.client!.deployments, deploymentId, {
          timeoutMs: DEPLOY_TIMEOUT_MS,
          pollIntervalMs: POLL_MS,
        });
        assertEqual(outcome.success, false, "bad readiness must fail the deployment");
        assertEqual(outcome.status, "failed", "terminal status failed");
        assert(outcome.message, "failure carries a useful errorMessage");
        log(`readiness failure: ${outcome.status} — ${outcome.message!.slice(0, 120)}`);
        const stillThere = await run.client!.services.get(run.projectId!, failingId);
        assertEqual((stillThere as { id: string }).id, failingId, "service row remains recoverable after failure");
        log("failed service identity retained (no destructive cleanup by the deploy)");
      } finally {
        await run.client!.services.remove(run.projectId!, failingId);
        log("failing service removed");
      }
    },
  },
  {
    name: "destroy-guards",
    description: "unmanaged-child refusal, service teardown, project destroy, volume preservation, idempotency (Q6)",
    run: async () => {
      // Dashboard-style service OUTSIDE OpenTofu ownership.
      const unmanaged = await run.client!.services.create(run.projectId!, {
        name: "tf1-unmanaged",
        image: IMAGE_A,
        exposed: false,
      });
      const unmanagedId = (unmanaged as { id: string }).id;
      log("created dashboard-style unmanaged service");

      // Provider pre-check (findings §8 rule 8): refuse while unmanaged children exist.
      const allServices = await run.client!.services.list(run.projectId!);
      const unmanagedChildren = allServices.filter((service) => !run.managedServiceIds.has(service.id));
      assert(unmanagedChildren.length > 0, "pre-check detects unmanaged children");
      log(`provider pre-check WOULD REFUSE destroy: ${unmanagedChildren.length} unmanaged child(ren)`);

      // Service destroy: container torn down, row gone.
      await run.client!.services.remove(run.projectId!, run.siblingServiceId!);
      const containers = await containerIdsByService(run.projectId!);
      assert(!containers.has(run.siblingServiceId!), "sibling container torn down by service delete");
      log("managed service destroyed (container gone)");

      // Project destroy after guard passes.
      const preview = await run.client!.projects.deletionPreview(run.projectId!);
      const previewRecord = preview as { services?: Array<{ id: string; volumes?: string[] }>; totalVolumes?: number };
      log(`deletion-preview: ${previewRecord.services?.length ?? 0} services, ${previewRecord.totalVolumes ?? 0} volumes (preserved unless wipeVolumes)`);

      const result = await run.client!.projects.remove(run.projectId!);
      assert((result as { ok: boolean }).ok, "project delete reported ok");
      log(`teardown steps: ${(result as { steps: Array<{ step?: string; name?: string }> }).steps.map((step) => step.step ?? step.name ?? "?").join(", ")}`);

      let gone: unknown;
      try {
        await run.client!.projects.get(run.projectId!);
      } catch (error) {
        gone = error;
      }
      assert(isApiError(gone) && gone.status === 404, "project row hard-deleted after teardown");
      log("project GET → 404 after destroy");

      let again: unknown;
      try {
        await run.client!.projects.remove(run.projectId!);
        log("repeat delete → ok (already deleted)");
      } catch (error) {
        again = error;
        // The API 404s an already-destroyed project; OpenTofu semantics treat
        // "already gone" as successfully deleted, so 404 is a PASS here.
        assert(
          isApiError(again) && (again as ApiError).status === 404,
          `repeat delete must be idempotent (ok, or 404 already-gone), got ${error instanceof Error ? error.message : error}`,
        );
        log("repeat delete → 404 already-gone (idempotent for OpenTofu)");
      }
      // FK cascade: the unmanaged service row must be gone with the project.
      let cascaded: unknown;
      try {
        await run.client!.services.get(run.projectId!, unmanagedId);
      } catch (error) {
        cascaded = error;
      }
      assert(isApiError(cascaded) && (cascaded as ApiError).status === 404, "unmanaged service row cascaded with the project");
      log("unmanaged child cascaded (why the provider pre-check must refuse first)");
      run.projectId = undefined; // cleaned up; skip final cleanup
    },
  },
];

// ─── Main ────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const options = parseArgs();

  for (const [key, value] of Object.entries(config)) {
    if (!value) {
      console.error(`Missing required environment variable: ${key}`);
      process.exit(2);
    }
  }
  if (process.env.OPENSHIP_VALIDATION_CONFIRM !== "disposable") {
    console.error(
      "\nThis harness creates and DESTROYS a project (with containers) on the target instance.\n" +
        "Point OPENSHIP_* at a disposable instance and set OPENSHIP_VALIDATION_CONFIRM=disposable.\n",
    );
    process.exit(2);
  }

  console.log(`Openship Phase 1 validation — ${config.url}`);
  console.log(`project slug: ${slug}  server: ${config.serverId}`);
  console.log(`images: ${IMAGE_A} → ${IMAGE_B}  deploy timeout: ${DEPLOY_TIMEOUT_MS / 1000}s`);

  run.client = new OpenshipClient({
    baseUrl: config.url!,
    token: config.token,
    organizationId: config.organizationId,
    timeoutMs: 60_000,
  });

  const selected = CHECKS.filter((check) => {
    if (options.only && !options.only.includes(check.name)) return false;
    if (options.skip?.includes(check.name)) return false;
    return true;
  });
  // Every check needs the fixture project, so the creator must be selected.
  if (!selected.some((check) => check.name === "ensure-idempotent")) {
    console.error("\nRefusing to run: 'ensure-idempotent' must be included — it creates the fixture project every other check uses.");
    process.exit(2);
  }

  try {
    for (const check of selected) {
      section(check.name, check.description);
      try {
        await check.run();
      } catch (error) {
        failures++;
        const message = error instanceof Error ? error.message : String(error);
        console.error(`  ✗ ${current}: ${message}`);
        if (isApiError(error)) console.error(`    status=${(error as ApiError).status} code=${(error as ApiError).code ?? "?"} requestId=${(error as ApiError).requestId ?? "?"}`);
      }
    }
  } finally {
    if (run.projectId && !options.keep) await cleanup("end of run");
  }

  const passed = selected.length - failures;
  console.log(`\n${"═".repeat(60)}`);
  console.log(`${passed}/${selected.length} checks passed${failures ? ` — ${failures} FAILED` : " — Phase 1 live validation gate met"}`);
  if (failures) process.exit(1);
}

await main();
