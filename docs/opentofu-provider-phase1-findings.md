# Openship OpenTofu provider — Phase 1 feasibility findings (code reading)

Status: code-level spike complete; live disposable-instance validation still pending.
Date: 2026-12-13.
Relates to: `opentofu-provider-plan.md` (sections 5, 7, 9). Every claim below cites
the repository as of this date; line numbers drift, function names do not.

Method: static reading of contracts (`packages/contracts`), SDK
(`packages/sdk`), platform engine (`packages/platform`), DB schema
(`packages/db`), API routes (`apps/api`), adapters (`packages/adapters`),
dashboard (`apps/dashboard`), and CLI (`apps/cli`). No API instance was driven.
Section 10 lists what still must be exercised live before Phase 1 exits.

## Verdict summary

| # | Blocking question (plan §5) | Verdict |
| --- | --- | --- |
| 1 | Image-backed project/service creatable via public API? | **Yes — two supported paths** (project-level release image; compose/services project with per-service `image`) |
| 2 | Which operation admits deployment after config changes? | **`POST /api/deployments`** (`CreateDeploymentSchema`); config writes never deploy |
| 3 | Deploy one service without sibling replacement or scale reset? | **Yes** — scoped `serviceIds` carries siblings forward; compose services have **no replica count at all** |
| 4 | Retried request returns original resource/deployment? | **Partial** — `ensure` yes for projects; services 409-by-name; deployment admission has **no caller idempotency key** (safe-refuse instead) |
| 5 | Durable operation status after disconnect/restart? | **Yes** — persisted `deployment.status` + `build_session`; `dep_<id>` is the recovery handle |
| 6 | Delete rejects unmanaged children and preserves data? | **Partial** — volumes/data preserved and active work refused, but project delete cascades **all** services with no ownership guard |

Conclusion: no blocking backend gap prevents the MVP. Two gaps (deployment
idempotency key, project-delete ownership guard) have adequate provider-side
mitigations for a first release and are listed as optional API additions in
section 9.

## 1. Image-backed creation (Q1)

`sourceKind: "image"` alone is **not sufficient** — `project-crud.service.ts`
(`buildProductionProjectInput`, ~lines 810–813) treats those fields as override
columns only and nothing sets `snapshot.releaseImageRef`. Two real paths exist:

### Path A — project-level release image (single app)

Create with `gitProvider: "release"` plus `releaseSource` (`ReleaseSourceSchema`,
`project-inputs.ts:361-384`); `resolveProjectSource` refuses a release project
without `releaseSource`, and `normalizeReleaseSource` requires `imageTemplate`
when `artifactKind: "image"`.

```jsonc
POST /api/projects
{
  "name": "backend",
  "serverId": "<server-id>",            // create-only; PATCH cannot retarget
  "gitProvider": "release",
  "releaseSource": {
    "mode": "github",                    // "url" requires versionUrl or pinnedVersion
    "artifactKind": "image",
    "imageTemplate": "ghcr.io/example/api:{tag}",
    "repo": "owner/repo",
    "pinnedVersion": "v1.2.3"            // optional pin; provider should pin
  },
  "port": 3000,
  "readiness": { "enabled": true, "path": "/health", "timeoutSeconds": 120 }
}
```

The literal ref is resolved per deploy (`applyReleaseSourceToSnapshot`,
`build.service.ts:601-622`) which forces `hasBuild: false`,
`source: "image"`, `build: "prebuilt"`, `runtimeMode: "docker"`. Post-create
transition exists (`PUT /projects/:id/release-image-source`, body
`SetReleaseSourceBody`) but refuses compose/services projects and projects with
enabled services — create-time is the right entry for OpenTofu.

### Path B — compose/services project with per-service images

A `projectType: "services"` project persists service rows whose `image` field
(`ComposeServiceSchema`, `service-inputs.ts` / `CreateServiceBody`) is deployed
directly: *"Services using pre-built images (image-only) are resolved directly
without a build step"* (`compose/build.service.ts` header). Image-only stacks
need no git source (`build.service.ts:2919-2926` exemption). This is the path
that matches the plan's multi-service `openship_service` resource model.

The two paths are mutually exclusive: *"A project-level release image deploys
one app; configure images on individual services for a multi-service project"*
(`project-crud.service.ts:584-591`).

### Danger: `ensure`/`sync` are whole-set replace operations

`POST /projects/ensure` with `services` and `POST /projects/:id/services/sync`
persist with `composeAuthoritative: true`: **services absent from the list are
soft-archived** (`archivedAt` set, no deploy, history kept;
`service.repo.ts:1142-1148`). Re-listed services update in place (preserve
`enabled` + `sortOrder`; env per-key merge; `advanced` merged with
compose-owned keys cleared; `importedSpec` reset). The OpenTofu provider must
not converge a single service through either endpoint — it should use
`PATCH /projects/:id/services/:sid` (partial merge) and
`POST /projects/:id/services` (create). Neither `ensure` nor `sync` triggers a
deployment.

## 2. Deployment admission (Q2)

**Config writes never deploy.** Project PATCH and service PATCH persist rows
(and reconcile live routes only when routing changed,
`service.service.ts:946-1000`); `services/sync` persists rows. A service `image`
edit is a literal override that clears `advanced.imageTemplate`
(`service.service.ts:867-875`).

**Admission = `POST /api/deployments`** (`deployment.routes.ts:46-64`, body
`CreateDeploymentSchema`, returns **202** with `CreateDeploymentResult`):
`{ projectId, serverId?, serviceIds?, smartRoute?, refresh?, forceAll?,
composeRevision?, acceptComposeChanges? }`. Engine path:
`triggerDeployment` → `triggerDeploymentNow` → `createQueuedDeployment`
(`build.service.ts:2849+`). `POST /deployments/build/access`
(`BuildAccessBody`) is the MCP/wizard alternative with the same
`serviceIds`/`refreshServiceIds` semantics.

Useful admission flags:

- `serviceIds` — scoped deploy; untargeted services carry forward untouched.
- `smartRoute` — rebuild only services changed since the active deployment.
- `refresh` — env-only re-apply, no build (used by dashboard scaling).
- `composeRevision` — stale revision rejected **before** synchronization
  (`ComposeRevisionSchema`, `compose-review.ts`); obtain via `POST /deployments/prepare`
  with `projectId` (read-only preview + revision, does not persist).
- `acceptComposeChanges` — opt-in override of the revision guard.

`POST /deployments/:id/redeploy` is **project-wide** (frozen snapshot replay) —
not the provider's update primitive. Per-service `POST
/projects/:id/services/:serviceId/apply-env` re-applies env to the *current*
image without a deployment (never queues a build; refuses during any in-flight
deploy) — useful later for secret rotation without an image change.

## 3. Scoped deploys, siblings, and scale (Q3)

- Scoped `serviceIds` deploy: out-of-scope services get `reason:
  "out-of-scope"` rows (`compose/service-scope.ts:11`) and are **carried
  forward** — the previous `service_deployment` row is re-registered under the
  new deployment id with `carried: true`, container liveness-verified, log line
  *"unchanged - kept running (carried forward)"* (`compose/deploy.service.ts:2470-2618`).
  Explicit ids win over `smartRoute` (`build.service.ts:3248-3253`).
- Full/forceAll deploys also carry unchanged image-only services
  (`isExternalUnchanged`), with a guard that a replica change forces recreation
  (`deploy.service.ts:1655-1719`).
- **Scale:** the `service` table has no `replicas`/`scale` column
  (`db/src/schema/service.ts:82-221`); `ComposeAdvanced` has no scale key; the
  compose parser explicitly refuses `deploy.replicas` — *"Openship runs one
  container per service"* (`compose-parser.ts:856-871`). The only replica
  count is `project.clusterConfig.replicas` (k3s/swarm cluster runtime,
  `db/src/schema/project.ts:448-450`), read from persisted state (never
  derived from containers), written only by `POST /projects/:id/cluster/scale`
  under `SELECT … FOR UPDATE` + `expectedUpdatedAt` optimistic concurrency
  (`cluster-runtime.repo.ts:63-97`).
- Dashboard scaling itself triggers `triggerDeployment({ refresh: true,
  forceAll: true })` (`project-cluster.operations.ts:222-271`) — an image
  deploy neither reads nor writes `clusterConfig`, so **a concurrent image
  update cannot reset scale**; the `expectedUpdatedAt` guard resolves the
  lost-update race between two writers.

Provider rules: never send `clusterConfig` / call `cluster/scale`; omit
`replicas` from all schemas (the plan's omission is confirmed correct);
prefer scoped `serviceIds` deploys.

## 4. Idempotency and retry (Q4)

- `POST /projects` always creates and **409s** on a slug collision
  (`ConflictError`, `project-crud.service.ts:1795-1800`) — no dedupe-return.
- `POST /projects/ensure` **is** the idempotent upsert: explicit `projectId`
  wins, else org-scoped slugified-name (+branch) match → update in place and
  return the same project (`project-crud.service.ts:1566-1607`). Provider
  create/update should go through `ensure` (without `services`).
- Service create rejects duplicate names (normalized) instead of returning the
  sibling row (`service.service.ts:571-588`) — provider can tolerate the
  collision and look the row up by name (names are unique per project).
- Deployment admission has **no caller-supplied idempotency key** (`grep` on
  `CreateDeploymentSchema` / `BuildAccessBody` finds none; HTTP layer has no
  idempotency middleware — `X-Request-ID` is diagnostics-only). Protection
  that does exist:
  - one in-flight deployment per project: partial unique index
    `uq_deployment_one_active_per_project` on `status IN
    ('queued','building','deploying')` (`db/src/schema/deployment.ts:228-236`)
    plus `checkNoActiveBuild` → **409 `DEPLOYMENT_IN_PROGRESS`** for manual
    callers (`build.service.ts:1423-1444`). A retried admission cannot create
    a duplicate while the first is in flight — it is refused, not returned.
  - webhook commit dedupe and `actionRequestId` (internal CI receipt, unique
    index) return `{ deployment: existing, skipped: true }` — but only on
    internal paths, not for manual API callers.
- After a deployment completes, a blindly retried admission would create a new
  deployment. Mitigation (provider-side, no API change): before admitting,
  reconcile — locate the latest deployment for the project
  (`GET /projects/:id/deployments`), and if one is in flight, poll it instead
  of admitting again; if the active deployment already matches desired config
  and OpenTofu saw no diff, do not admit at all. On
  `409 DEPLOYMENT_IN_PROGRESS`, fetch the in-flight deployment id from the
  error/list surface and adopt it (the message includes the active id).

## 5. Durable status and recovery (Q5)

- `deployment.status` is persisted, free-text with documented values:
  `queued | building | deploying | ready | failed | cancelled | partial_failure
  | action_required | rejected | no_changes` (+ `reconciling`)
  (`db/src/schema/deployment.ts:64-94`).
- Polling surfaces: `GET /deployments/:id` (record), `GET
  /deployments/:id/build` (live session or terminal projection; carries
  `deploymentStatus`; DB-first: *"The deployment outcome wins over a stale
  session"*, `build-status.service.ts:34-54`), `GET /deployments/:id/pending`
  and `GET /projects/:id/pending-actions` (durable "waiting on" items), and
  SSE `GET /deployments/:id/stream?since=<seq>` with reconnect replay.
- `dep_<id>` is the recovery handle: any fresh process can reconstruct
  `{ get, status, wait, events, cancel, respond }` from the id
  (`deployment-handle.ts:131-150`); `waitForDeployment` polls **persisted**
  status — *"ending a log stream alone is never proof of success."*
- Crash recovery is fenced: `build_session.executionFenced` + ownership lease
  (`deployment-recovery.ts:20-60`); an interrupted in-flight row is marked
  `failed` with `errorCode: DEPLOYMENT_INTERRUPTED` — queryable by a new
  provider process (lines 120-127).

This satisfies the plan's requirement (§7 create/update steps 4–6): persist the
deployment id as soon as admission returns; if state was lost, re-derive it via
the project's deployment list and adopt by recency + trigger metadata.

## 6. Deletion semantics (Q6)

- `DELETE /projects/:id` (`RemoveProjectSchema`: `force`, `forceOrphan`,
  `wipeVolumes` **default false**, `recordOnly`): graceful path refuses with
  **409 `PROJECT_HAS_ACTIVE_WORK`** carrying active deployment/backup/restore/
  migration ids (`project-teardown.ts:389-408`); attached cluster databases
  block deletion (409 `CLUSTER_DATABASES_ATTACHED`); shared services must be
  disconnected first. Teardown order: webhook → runtime resources → routes →
  DB row last, FK CASCADE for dependents (`project-teardown.ts:19-31,460-469`).
  **Volumes persist unless `wipeVolumes: true`**; deletion is idempotent on
  retry (`already_deleted` → ok).
- `GET /projects/:id/deletion-preview` is read-only and *"must list exactly
  what the delete will touch, never more"* — per-service containers + volume
  names + networks (`project-cleanup.service.ts:904-1050`).
- `DELETE /projects/:projectId/services/:sid` tears down only that service:
  container (best-effort), built image/artifact, routes, derived domain rows,
  then the row (FK cascade). **Volumes are not removed** — no `removeVolume`
  call in `deleteLiveService` (`service.service.ts:1233-1329`). Guards: not
  control plane, not shared, project-deletion fence.
- **Gap confirmed:** project deletion cascades **every** service — including
  dashboard-created ones. There is no per-service ownership model; authz is
  org-level `project:admin`. The plan's requirement "project removal must
  reject remaining services not explicitly removed by that graph" must be
  implemented provider-side: list services (`GET /projects/:id/services`),
  diff against OpenTofu state, refuse when unmanaged services exist, and show
  `deletion-preview` in the error. An API-level guard would be stronger (§9).
- Server removal confirmed dangerous as the plan warned: `DELETE /servers/:id`
  loops **every bound project** through `teardownProject` — record-only by
  default (rows dropped, containers keep running), `?destroyOnSource=true`
  stops/removes containers and wipes volumes (`server.operations.ts:595-709`).
  The provider must never call it; `openship_server` remains a data source.

## 7. The MVP API sequence (Phase 1 exit artifact)

Compose/services path (matches the plan's `openship_project` +
`openship_service` model). `tofu` drives this sequence through the Go provider.

```text
CREATE PROJECT
  POST /api/projects/ensure
    { name, serverId, projectType: "services", composePath? }
  -> 200 { project }                       # idempotent by projectId / slug+branch

CREATE SERVICE (per openship_service)
  POST /api/projects/:id/services
    { name, image: "ghcr.io/example/api@sha256:...", ports: ["3000:3000"]?,
      command?, commandArgv?, environment: { NODE_ENV: "production" },
      advanced: { readiness: { enabled: true, path: "/health", timeoutSeconds: 120 } } }
  -> service row                           # no deploy yet

DEPLOY / UPDATE ADMISSION (create and image update)
  POST /api/deployments
    { projectId, serviceIds: ["<service-id>"] }   # scoped: siblings carry forward
  -> 202 { deployment_id, project_id }
     (optionally first: POST /api/deployments/prepare { projectId }
      -> composeRevision for the review/precondition flow)

WAIT
  GET /api/deployments/:id/build           # poll until ready / failed / action_required
  # terminal statuses: ready | failed | cancelled | partial_failure |
  #                     rejected | no_changes ; action_required = build gate

IMAGE UPDATE
  PATCH /api/projects/:id/services/:serviceId { image: "<new-ref>" }
  POST /api/deployments { projectId, serviceIds: ["<service-id>"] }
  # untargeted siblings: carried: true, containers untouched
  # clusterConfig.replicas: never read or written by this path

IMPORT-STYLE READS (refresh / import; all side-effect-free)
  GET  /api/projects/:id
  GET  /api/projects/:id/services/:serviceId      # environment masked
  GET  /api/deployments?projectId=...             # latest deployment id/status
  GET  /api/projects/:id/deletion-preview         # destroy-time preview

DESTROY
  service: DELETE /api/projects/:projectId/services/:serviceId
           # container + routes removed; volumes preserved
  project: GET /api/projects/:id/deletion-preview   # refuse if unmanaged services exist
           DELETE /api/projects/:id                 # volumes preserved (wipeVolumes opt-in)
  NEVER   DELETE /api/servers/:id                   # cascades to every project on the server
```

Release-image single-app variant: replace steps 2 with the Path A create body
(`gitProvider: "release"` + `releaseSource.imageTemplate` + `pinnedVersion`),
update by PATCHing `releaseSource.pinnedVersion` and re-admitting an unscoped
`POST /api/deployments`.

## 8. Provider design rules derived from these findings

1. Project create/update via `ensure` (no `services` array); service create via
   `POST /services`; every mutation via `PATCH` — never `ensure`/`sync` with a
   service list.
2. Admission always scoped (`serviceIds`) for compose projects; single-app
   release-image projects may admit unscoped.
3. Persist `deployment_id` in state immediately; on `DEPLOYMENT_IN_PROGRESS`
   or a lost post-admission state, re-derive from the project's deployment
   list and poll — never re-admit blindly.
4. Treat `action_required` as blocked-pending-gate; surface
   `pending-actions`/`build/respond` to the operator, never auto-respond.
5. Never send `clusterConfig`, call `cluster/scale`, or map anything to
   `DELETE /servers/:id`.
6. Environment writes go through the service `environment` map on
   `PATCH /services/:sid` (merged onto the stored map; `null` removes exactly
   one key; masked sentinel preserved). The `/env` editor endpoints
   (`mergeEnvVars`) are the dashboard's read-modify-write protocol and require
   `sourceId` — not the provider's surface.
7. `Read` uses only GETs listed above; it must never admit, `apply-env`,
   restart, or accept drift.
8. Destroy: pre-check deletion-preview + service list against state; refuse
   unmanaged children; preserve volumes (never `wipeVolumes` from the MVP).
9. Pin images (`@sha256:` or `pinnedVersion`); an unchanged mutable tag is
   invisible to both OpenTofu diff and server-side no-op detection.

## 9. Remaining API gaps (optional additions, not MVP blockers)

1. **Caller idempotency key on deployment admission.** `actionRequestId`
   exists internally (unique index + dedupe-return) but is not exposed on
   `CreateDeploymentSchema`. Provider-side mitigation (§4) is sufficient for
   the MVP; exposing the existing mechanism would close the retry-after-
   completion window cleanly. (`build.service.ts:2902-2908` already returns
   `{ deployment: existing, skipped: true }` for a repeated receipt.)
2. **Project-delete ownership guard.** e.g. a query param refusing deletion
   when services exist beyond an allowlisted set. Provider-side pre-check (§6)
   covers the MVP; a server-side guard is race-harder and matches the plan's
   "reject unmanaged children" requirement verbatim.
3. **Name→service lookup** for import ergonomics (name unique per project, so
   a scoped lookup is unambiguous) — pure SDK convenience, no server change.

## 10. What still requires live validation (on a disposable instance)

The Phase 1 exit gate needs the sequence in §7 executed, not just read.
`scripts/opentofu-phase1-validate.ts` implements this checklist end-to-end and
speaks the public API only (via `@repo/sdk/client` — the platform-free entry,
the exact surfaces the Go provider replaces). It creates a throwaway
compose/services project with two managed services, an app and a sibling, and
runs the checks in order; every check is independently selectable.

```sh
# Against a disposable instance (never production):
export OPENSHIP_URL=http://your-disposable-instance:3000
export OPENSHIP_TOKEN=<scoped bearer token>
export OPENSHIP_ORGANIZATION_ID=<org id>
export OPENSHIP_SERVER_ID=<connected Podman-compatible server id>
export OPENSHIP_VALIDATION_CONFIRM=disposable   # destructive-run gate

bun run validate:opentofu                # full run, cleans up after itself
bun run validate:opentofu -- --list      # print checks
bun run validate:opentofu -- --keep      # leave the fixture for inspection
bun run validate:opentofu -- --skip readiness-failure,destroy-guards
OPENSHIP_VALIDATION_IMAGE_A=docker.io/library/nginx:1.27-alpine \
OPENSHIP_VALIDATION_IMAGE_B=docker.io/library/nginx:1.27-perl \
  bun run validate:opentofu              # override image refs
```

Check mapping (harness check name → this section's bullet):

| Harness check | Validates |
| --- | --- |
| `auth-and-server` | token/org scope, absence → 404 (refresh semantics), server selection + reachability |
| `ensure-idempotent` | Path B creation via `ensure`; retried ensure returns the same project (Q4) |
| `initial-deploy` | whole-stack first deploy → `ready`, both containers up (Q1/Q2) |
| `scoped-image-update` | config write does not admit; scoped deploy recreates app, sibling carried with the same container id; `clusterConfig` untouched (Q2/Q3) |
| `concurrent-dashboard-edit` | dashboard env write during an in-flight deploy is preserved; scale untouched (§4 coexistence) |
| `interrupt-recovery` | provider crash mid-poll; fresh process re-derives the deployment from the list and converges; no stray rollouts (Q5) |
| `double-admit-refused` | second admission → 409 `DEPLOYMENT_IN_PROGRESS`; no duplicate rollout (Q4) |
| `env-ownership` | service map merge/null-remove touches only owned keys; dashboard secret preserved and never returned by reads (§4) |
| `import-reads` | reads are side-effect-free; deletion-preview available (§7 refresh) |
| `readiness-failure` | failing readiness gate fails the deployment with a useful error; identity recoverable (§7) |
| `destroy-guards` | unmanaged-child pre-check; service teardown removes the container; project destroy → 404, repeat delete idempotent; children cascade (Q6) |

Remaining manual validation not expressible in the harness (needs a real
dashboard and/or cluster destination):

- [ ] Dashboard-driven `cluster/scale` on a k3s/swarm destination concurrent
      with an image deploy; confirm scale preservation and the
      `expectedUpdatedAt` conflict path.
- [ ] Dashboard config edit to an OpenTofu-owned image renders as drift in a
      real `tofu plan` (client-side concern; verify once the provider exists).
- [ ] Extended multi-service pilot observing control-plane CPU/RSS and
      deployment concurrency on the disposable instance.
