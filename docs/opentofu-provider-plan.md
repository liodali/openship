# Openship OpenTofu provider implementation plan

Status: proposed; provider and HCL schemas below are not implemented or published.
Date: 2026-12-12.

## 1. Objective

Allow users to select the Openship OpenTofu provider, select an existing server
connected to their Openship instance, and deploy container images using OpenTofu.
OpenTofu manages application configuration through the Openship API. Openship
continues to execute deployments, operate containers, and manage routing and TLS.
Users can continue scaling applications through the dashboard.

The first milestone is application deployment, not provisioning additional VPSs.
No additional Openship control plane is installed on a selected server.

```mermaid
flowchart LR
    H[OpenTofu configuration] --> P[Openship provider]
    P --> A[Existing Openship API]
    A --> D[Deployment pipeline]
    D --> S[Selected connected server]
    G[Dashboard scaling] --> A
```

The runtime and distribution target is **OpenTofu**. Dashboard scaling retains
its existing ownership. The examples below are OpenTofu HCL; the `terraform {}`
block name is retained by the language.

## 2. Scope

### MVP

- Provider configuration: instance endpoint, organization, and bearer token.
- Select an existing server by its stable Openship ID.
- Create, read, update, import, and remove OpenTofu-managed projects/services.
- Deploy prebuilt container images, including updates to pinned image references.
- Configure service command, container ports, non-secret environment variables,
  and deployment readiness where the existing runtime supports them.
- Wait for deployment success and readiness before completing create/update.
- Preserve dashboard-managed scaling during apply, refresh, and redeploy.
- Support the fork's current Podman-compatible destination through existing
  runtime adapters; do not introduce a separate OpenTofu container runner.
- Publish provider binaries, documentation, examples, and acceptance tests.

### Follow-up

- Domain bindings after the core deployment lifecycle is reliable.
- Write-only secret environment inputs and private-registry credential references.
- Unique-name server lookup, broader import scenarios, and additional runtime types.
- Optional OpenTofu-managed scaling, only with an explicit ownership model.
- Integration examples combining other providers' VPS resources with Openship.

### Out of scope for the first release

- Creating, resizing, registering, or destroying servers.
- SSH provisioning, operating-system installation, or runtime installation.
- Installing/upgrading the Openship control plane.
- Building source repositories or implementing a second Compose engine.
- Managed database/volume lifecycle, automatic workload migration, or autoscaling.
- Direct Docker/Podman socket access from the OpenTofu provider.

## 3. Resource model

| Object | Role | Identifier/import format |
| --- | --- | --- |
| `provider.openship` | Authenticate to one instance and organization | Not a managed resource |
| `data.openship_server` | Resolve and validate an existing destination | Server ID |
| `openship_project` | Own project identity and initial destination | Project ID |
| `openship_service` | Own service configuration and converge its deployment | `project_id/service_id` |
| `openship_domain` | Follow-up: bind a hostname through Openship | Domain ID |

Projects and services are distinct resources because a project can contain several
services. Do not silently create an untracked project for each service. Do not
introduce an `openship_server` managed resource in the MVP: the server is a lookup,
so destroying an application cannot delete its host or registration.

Use IDs as identity. Names can change and are not assumed unique. A future
name-based lookup must reject ambiguous results instead of selecting the first.

### Proposed configuration

This example describes the intended interface. The provider namespace/version and
attribute names must be finalized during schema implementation; this is not yet a
runnable example.

```hcl
terraform {
  required_version = ">= 1.11.0, < 2.0.0"

  required_providers {
    openship = {
      source  = "registry.opentofu.org/liodali/openship" # Proposed; not published.
      version = "~> 0.1"
    }
  }
}

provider "openship" {
  endpoint        = var.openship_endpoint
  organization_id = var.openship_organization_id
  # Read OPENSHIP_TOKEN from the OpenTofu runner environment.
}

data "openship_server" "production" {
  id = var.production_server_id
}

resource "openship_project" "backend" {
  name      = "backend"
  server_id = data.openship_server.production.id
}

resource "openship_service" "api" {
  project_id     = openship_project.backend.id
  name           = "api"
  image          = "ghcr.io/example/api@sha256:<digest>"
  container_port = 3000

  environment = {
    NODE_ENV = "production"
  }

  readiness {
    path            = "/health"
    timeout_seconds = 120
  }

  timeouts {
    create = "15m"
    update = "15m"
    delete = "10m"
  }
}
```

Prefer image digests or immutable release tags. An unchanged mutable tag such as
`latest` does not itself produce a OpenTofu configuration diff. The MVP must not
promise a deployment on every no-op apply or claim to detect changed registry
bytes behind an unchanged tag. Document how users update the image reference.

## 4. Ownership and dashboard coexistence

| Configuration/state | Owner in the MVP | Required behavior |
| --- | --- | --- |
| Selected server/project binding | OpenTofu | Stable after project creation |
| Service image, command, declared ports | OpenTofu | Dashboard edits appear as drift |
| Explicit non-secret environment keys | OpenTofu | Preserve keys it does not own |
| Desired replica count and scaling policy | Dashboard/Openship | OpenTofu never writes or resets them |
| Container IDs, observed replicas, health | Openship | Computed observations only |
| Deployment execution, scheduling, recovery | Openship | Provider submits and observes |
| Certificate material and renewal | Openship | Never imported into OpenTofu state |
| VPS lifecycle and SSH credentials | Existing infrastructure owner | Never changed by the MVP |

Omitting `replicas` from the provider schema is necessary but not sufficient.
Audit the deployment path: generated configuration must preserve Openship's
persisted desired scale rather than defaulting to one replica. Do not derive
desired scale from the currently observed healthy-container count.

Updates must patch only OpenTofu-owned fields. Avoid broad project/service
replacement payloads and Compose synchronization that can overwrite dashboard
settings or remove sibling services. Preserve scale atomically when an operator
scales during an image update; use existing locks/revisions or add a revision
precondition at the API boundary.

Provider `Read` is side-effect-free. It must not redeploy, accept drift, repair
routes, issue certificates, resize services, or mark live state as desired state.
Live observations must not produce permanent plans for fields OpenTofu does not
own. `plan` and refresh must not contact a destination daemon directly.

## 5. Existing integration points and gaps to verify

The repository already exposes most application-management primitives:

| Surface | Relevant source | What it provides / what remains |
| --- | --- | --- |
| Server selection | `packages/sdk/src/server-client.ts`, `packages/contracts/src/servers.ts` | Existing server list/get/check operations; validate organization and destination capabilities |
| Projects | `packages/sdk/src/project-client.ts`, `packages/contracts/src/project-inputs.ts` | Create/get/update/remove; `serverId` is create-only in the current contract |
| Services | `packages/sdk/src/service-client.ts`, `packages/contracts/src/service-inputs.ts` | CRUD, environment, runtime controls; configuration persistence is not proof of a completed deployment |
| Deployments | `packages/sdk/src/deployment-client.ts`, `packages/contracts/src/deployment-inputs.ts` | Existing deployment status/control primitives; identify the authoritative image-service deployment admission operation |
| Domains | `packages/contracts/src/domain-inputs.ts` | Project domain bindings; verify how a selected service/public endpoint is represented before designing `service_id` routing |

Before implementing provider CRUD, document the exact request/response mapping for
each operation. Reuse shared contracts and engine operations. Any API additions
belong in the normal contracts/HTTP/SDK surfaces rather than a OpenTofu-only
deployment implementation.

The code-level contract mapping for this section is now documented in
`opentofu-provider-phase1-findings.md` (same directory): per-question verdicts,
the MVP API sequence, provider design rules, remaining optional API gaps, and
the live-validation checklist. The spike confirmed the two API gaps flagged
below have provider-side mitigations for the MVP (deployment admission has no
caller idempotency key — it safe-refuses with `DEPLOYMENT_IN_PROGRESS`; project
delete cascades all services with no ownership guard — the provider must
pre-check against state).

Blocking questions for the backend spike (answered in the findings document):

1. Can an image-backed project/service be created entirely through the public API?
2. Which operation admits deployment after service configuration changes?
3. Can it deploy one service without replacing siblings or resetting scale?
4. Can a retried request return the original resource/deployment rather than
   creating duplicates?
5. Can a client retrieve durable operation status after disconnect/restart?
6. Can delete reject unmanaged children and preserve persistent data?

Missing behavior must be implemented and tested before the provider promises it.

## 6. Provider implementation

Create a separate Go repository, proposed name
`liodali/terraform-provider-openship`, targeting the OpenTofu provider protocol
with an open-source Go provider SDK. Start from the OpenTofu-maintained provider
scaffolding reference and verify the licenses of the pinned SDK and dependencies.
Backend changes remain in this Openship repository. No new Go runtime dependency
is added to the API container.

OpenTofu is the supported CLI, CI engine, and public registry target. Neither the
HashiCorp Terraform CLI, HashiCorp Registry, nor HCP Terraform is required. Some
compatible SDK/module names and provider distribution conventions still contain
`terraform` or `hashicorp`; evaluate their actual open-source licenses rather than
assuming that the Terraform CLI license applies to every provider library. The
current upstream Plugin Framework is MPL-2.0. Using an OSS library does not make
Terraform the runtime. If dependencies from HashiCorp are also to be excluded,
select and validate an OSS alternative before implementation; do not claim a
nonexistent OpenTofu SDK package.

Retain the `terraform {}` configuration block, `.tf` files, and conventional
`terraform-provider-openship` repository naming for protocol/registry compatibility.
User-facing commands and examples use `tofu` throughout.

Suggested provider layout:

```text
terraform-provider-openship/
  main.go
  go.mod
  internal/client/                 # HTTP client and contract fixtures
  internal/provider/
    provider.go
    server_data_source.go
    project_resource.go
    service_resource.go
  examples/
    existing-server/
    multiple-services/
    import-existing/
  docs/                           # Generated provider/resource documentation
```

The existing SDK is TypeScript. The Go provider should use a small typed REST
client or generated Go bindings; it must not shell out to the CLI or try to import
the TypeScript SDK. Contract fixtures must prevent request/response drift.

### Authentication and capability checks

- Accept HTTPS endpoint and explicit organization scope; normalize optional `/api`.
- Obtain the API token from `OPENSHIP_TOKEN`; do not put it in examples or outputs.
- Use ordinary scoped bearer authentication, never an installation-operator token.
- Validate required permissions and API capabilities, with clear errors for an
  unsupported server version or cross-organization resource.
- Never forward credentials across origins on redirects or arbitrary operation URLs.
- Proposed minimum: OpenTofu 1.11, which supports ephemeral values and write-only
  attributes. Pin exact CLI/SDK versions in CI and test both the minimum supported
  release and the current stable OpenTofu release before publishing.
- OpenTofu compatibility is a release requirement. Terraform compatibility is
  optional follow-up work and must not constrain the OpenTofu implementation.
- Explicitly configure acceptance tests to invoke `tofu`; prevent the test harness
  from silently downloading or running the Terraform CLI. Verify the selected
  harness's executable and registry-host overrides against its pinned version.

### State and secrets

- Store stable Openship resource IDs, OpenTofu-owned configuration, and bounded
  computed outputs such as latest deployment ID and endpoint.
- Never store SSH keys, registry passwords, TLS private keys, or full API responses.
- Treat `environment` as explicitly non-secret. Do not fetch/reveal unrelated
  dashboard secrets into state.
- Add secret references only when the backend supports them. For later write-only
  secret inputs, use OpenTofu 1.11+ ephemerality support and an explicit revision
  trigger. Test that raw values are absent from both saved plans and state;
  `sensitive = true` alone only redacts normal output.
- Keep remote state access-controlled and locked; use encrypted state/storage and
  protected plan artifacts. OpenTofu state/plan encryption must be configured and
  tested explicitly, not assumed to be enabled by selecting OpenTofu.
- Track owned environment keys so removal deletes only those keys; preserve
  unrelated dashboard-managed variables. Define an explicit ownership handoff for
  import rather than claiming every existing variable.

## 7. Lifecycle and failure handling

### Create/update

1. Validate configuration, organization, and selected server capabilities.
2. Persist desired configuration through an idempotent API operation.
3. Record the created resource ID in OpenTofu state as soon as it exists.
4. Request deployment using a recoverable operation identity and configuration
   revision. Persist its ID when available; the API must let a new provider process
   recover it if OpenTofu could not save the latest state before interruption.
5. Poll the deployment with bounded backoff and the OpenTofu operation deadline.
   Reuse durable status/events; do not create background discovery watchers.
6. Finish only when the expected deployment and configured readiness gate succeed.
   A service row existing or a deployment being accepted is not success.
7. Refresh OpenTofu-owned configuration and computed results.

Retries require server-side idempotency or a reliable operation lookup. A local
provider mutex or an in-memory request key alone does not survive a crash. Never
blindly retry a create/deploy after an ambiguous timeout. Decide and document the
scope/lifetime of idempotency keys and which operations already support them.

For deployment failure, retain enough resource identity to inspect and retry it;
do not delete a previously healthy application to make OpenTofu state look clean.
An apply timeout is not proof that the deployment stopped. Report the operation ID
and reconcile existing work on the next apply instead of starting another rollout.
Respect provider cancellation and release polling resources.

### Refresh/import

- Import projects by project ID and services by `project_id/service_id`.
- Validate organization and parent association on every lookup.
- Adopt configuration without triggering a deployment; require a reviewed plan for
  the first subsequent change.
- Treat confirmed authorized absence as removal from state. Permission failures,
  network errors, server failures, or masked authorization responses must not be
  interpreted as permission to recreate a resource.
- Server selection is immutable for an existing project in the MVP. Reject a
  target change with migration guidance; do not silently force replacement and
  destroy the application. Migration can be designed as a separate feature.

### Delete

- Delete only the resources represented by the OpenTofu graph.
- Service removal must complete runtime teardown, not only delete configuration.
- Project removal must reject remaining services not explicitly removed by that
  graph. A project may have services created later through the dashboard.
- Preserve persistent data by default. Volume destruction is not part of MVP
  service/project removal; if the API cannot guarantee that, block the operation
  until the contract supports it.
- Wait for terminal deletion and keep actionable state on failure.
- Never remove an Openship server registration or destroy a VPS.
- Do not map deletion to the existing server-removal endpoint: it also tears down
  associated project records and is not an application-destroy operation.

## 8. Domains follow-up

Implement `openship_domain` only after service deployment and deletion pass their
acceptance gate. Establish the project/service/public-endpoint relationship first.

OpenTofu owns the hostname binding and declared ingress policy. Openship owns
certificate issuance, renewal, drift repair, and certificate material. DNS record
ownership must be explicit: use the appropriate DNS provider or an explicitly
chosen Openship DNS integration, never have both manage the same record.

Distinguish binding creation, DNS verification, and TLS readiness. If DNS is
managed by a separate OpenTofu resource, allow binding creation to return its
verification requirements without waiting for DNS and creating a dependency cycle.
Use a separately designed readiness operation or explicitly ordered verification
when needed. Reads must never repeatedly request certificates.

## 9. Delivery phases and acceptance gates

### Phase 1 — backend feasibility and contract mapping

- Deploy a disposable image-backed service through the existing API only.
- Exercise an image update, dashboard scaling, import-style reads, and removal.
- List and implement the minimum API gaps identified in section 5.
- Define field ownership, idempotency, async status, and safe deletion semantics.

Progress: the static contract mapping is complete
(`opentofu-provider-phase1-findings.md`); the live disposable-instance
validation checklist in that document remains the Phase 1 exit gate.

Exit: a documented API sequence can deploy/update one service without resetting
scale, touching siblings, or leaking resources after failure.

### Phase 2 — provider foundation and project/server support

- Implement provider configuration, typed client, and existing-server data source.
- Implement project CRUD/import with immutable destination and guarded removal.
- Add contract fixtures, permission/error tests, and generated examples/docs.

Exit: creating/importing an empty project works; a second plan is empty; selecting
an inaccessible or incompatible server fails clearly.

### Phase 3 — container deployment MVP

- Implement service CRUD/import, image/ports/command/environment mapping, readiness,
  deployment polling, operation recovery, and timeouts.
- Add dashboard-scale preservation and independent-service acceptance tests.
- Initially use public images on a disposable Podman-compatible destination.

Exit: OpenTofu can create, update, import, and destroy an application while the
existing server remains connected and unrelated workloads/data remain intact.

### Phase 4 — packaging and controlled pilot

- Produce versioned binaries and signed checksums; finalize the OpenTofu Registry
  namespace and register the provider under the OpenTofu Registry submission process.
- Publish provider documentation and examples; test `tofu init` against the proposed
  `registry.opentofu.org/liodali/openship` address after registration. During the
  pilot, use OpenTofu development overrides or a filesystem mirror.
- Provider protocol support, signing metadata, download manifests, and SDK licensing
  must pass the OpenTofu packaging checks. No HashiCorp Registry registration is
  required.
- Pilot on a disposable server, then one noncritical application.
- Publish tested Openship API/runtime compatibility and recovery instructions.

Exit: a new user can initialize the provider, select a server, and reproduce the
full lifecycle using documentation without manual database changes.

### Phase 5 — extensions

- Add domains, secret references/write-only inputs, and private-image support.
- Consider OpenTofu-managed scaling only as an explicit opt-in ownership change.
- Add source builds or infrastructure provisioning only as separately scoped work.

## 10. Required validation matrix

| Scenario | Expected result |
| --- | --- |
| `tofu init` with published provider | Downloads the signed provider from the OpenTofu Registry |
| Acceptance test runner | Uses the pinned `tofu` binary; no Terraform CLI download |
| Saved plan/state secret inspection | No token or raw write-only secret persisted |
| Initial apply | One project/service and one successful deployment |
| Second unchanged plan/apply | Empty diff; no new deployment or certificate work |
| Image reference update | New deployment on the selected server; siblings unaffected |
| Dashboard scale, then plan/apply | Empty scale diff; desired scale preserved |
| Dashboard scale concurrent with image update | Scale survives without a lost update |
| Dashboard edit to OpenTofu-owned image | Plan shows drift; apply reconciles that field |
| Environment key removed from HCL | Only the owned key is removed |
| Unrelated dashboard environment variable | Preserved; secret value never enters state |
| Invalid image/readiness failure | Apply fails clearly; identity remains recoverable |
| Timeout, provider interruption, or API restart | Next apply resumes/reconciles; no duplicate resources or rollout |
| Parallel OpenTofu services | Stable graph; no lost configuration or sibling deletion |
| Cross-organization lookup/token expiry | Authorization diagnostic; no mutation |
| Existing project/service import | No rollout; reviewed configuration can reach no-op plan |
| Destroy managed service/project | Application removed; server and persistent data retained |
| Destroy project containing unmanaged service | Refused without cascading deletion |
| Node/runtime resource cleanup | No unbounded pollers, watchers, contexts, or cached operation objects |

Run acceptance tests against an isolated Openship instance and disposable
destination. Never run destructive acceptance tests against the production
controller or existing production services. Include an extended multi-service
pilot to observe control-plane CPU/RSS and deployment concurrency, given the fork's
recent performance history.

### OpenTofu user workflow

The provider must support the following lifecycle after publication. Run destructive
commands only against the disposable acceptance environment during development.

```sh
tofu init
tofu fmt -check
tofu validate
tofu plan -out=openship.tfplan
tofu apply openship.tfplan
# Import an existing resource without deploying it:
tofu import openship_project.backend <project-id>
# Later, explicitly remove managed applications in the disposable test environment:
tofu plan -destroy -out=destroy.tfplan
tofu apply destroy.tfplan
```

Saved plans and state require protected storage. The resource examples above do not
become executable until the provider is implemented and installed.

## 11. Definition of done

A user can select the published provider, authenticate to an Openship organization,
choose an existing server, deploy a container, update its image, and obtain an
empty subsequent plan. Dashboard scaling continues to work and survives OpenTofu
updates. Import and interrupted-apply recovery are documented and tested. Destroy
removes only explicitly managed application resources, preserves persistent data,
and never deletes the server.

## References

- [OpenTofu source license](https://github.com/opentofu/opentofu/blob/main/LICENSE)
- [OpenTofu provider model](https://opentofu.org/docs/language/providers/)
- [OpenTofu provider requirements and registry addresses](https://opentofu.org/docs/language/providers/requirements/)
- [OpenTofu provider scaffolding reference](https://github.com/opentofu/terraform-provider-scaffolding-framework)
- [OpenTofu Registry and provider registration](https://github.com/opentofu/registry)
- [OpenTofu 1.11 write-only attributes](https://opentofu.org/docs/v1.11/language/ephemerality/write-only-attributes/)
- [OpenTofu ephemeral and sensitive variable behavior](https://opentofu.org/docs/language/values/variables/)
- [OpenTofu state and plan encryption](https://opentofu.org/docs/language/state/encryption/)
- [Upstream provider framework license (MPL-2.0)](https://github.com/hashicorp/terraform-plugin-framework/blob/main/LICENSE)
- [Current Openship server SDK](../packages/sdk/src/server-client.ts)
- [Current Openship project SDK](../packages/sdk/src/project-client.ts)
- [Current Openship service SDK](../packages/sdk/src/service-client.ts)
- [Current Openship deployment SDK](../packages/sdk/src/deployment-client.ts)
