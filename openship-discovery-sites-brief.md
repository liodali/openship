# Discovery lifecycle plan for ContainerPub sites

Working brief only; do not commit this file. Baseline: fork `main` at
`eb241407d`, release `0.9.12-fork.3`. This document plans the work; it does not
authorize publishing or deployment. Prefer one PR for each implementation phase.

Read `docs/fork-maintenance.md` and `docs/docker-service-discovery-plan.md` first.
The older discovery plan contains stale completion notes: confirm behavior in the
current source rather than treating those notes as missing implementation.

## Goal and boundaries

ContainerPub hosts one static site per nginx container on rootless Podman. Its
backend uses Openship's discovery API to observe, reconcile, migrate ownership
of existing project domains, and permanently clean up deleted sites. Expect
hundreds to thousands of bindings per server.

Reuse the current runtime inspection, Edge reachability, scanner, reconciler,
repair, event watcher, periodic sweep, and TLS machinery. Keep Docker-compatible
runtime support. No local Openship deployment or local container integration
setup is required; run isolated tests and validate the integrated result on the
existing remote Podman deployment at the end.

Out of scope: network selection changes, multiple hostnames per binding,
wildcard declarations, certificate transfer between servers, wildcard adoption,
automatic Cloudflare Origin CA issuance (planned separately in
`docs/cloudflare-origin-ca-discovery-plan.md`), and a new discovery UI. Edge already
supports ACME through Certbot and uploaded certificates; Cloudflare DNS-01
validation is distinct from using a Cloudflare Origin CA certificate. Reusing an
already-issued wildcard certificate for matching hostnames (not declaring or
adopting wildcards) is Phase 4 below.

## Existing contracts to preserve

- Discovery never claims a project, mail, webhook, or another server's domain
  automatically. Adoption is a separate, explicitly authorized operator action.
- Stop/removal retains the binding, domain, certificate, and unavailable vhost.
  Stopped or unobservable backends never trigger new issuance/renewal orders.
- Default forget synchronously retires the route and deletes the binding while
  retaining the domain/certificate. Unknown bindings return 404 today.
- A still opted-in container can be discovered again after forget. A readable
  explicit opt-out can cause the scanner to delete its binding.
- Route mutations join `runInServerQueue`; reconciliation owns serving upstreams
  and TLS activation. Do not create another route writer in the API controller.
- `runInServerQueue` is an in-process queue, not a distributed lock. Preserve
  the current self-hosted single-writer topology. Database ownership changes
  still require transactions/conditional writes; do not claim replica safety
  from this queue alone.

Relevant code:

- Operations: `packages/platform/src/discovery.ts`.
- Contracts: `packages/contracts/src/discovery.ts`.
- Persistence: `packages/db/src/repos/discovery.repo.ts`, `schema/domain.ts`.
- Runtime flow: `packages/platform/src/engine/modules/discovery/`.
- TLS locks and eligibility: `packages/platform/src/engine/lib/domain-ssl.ts`.
- Project mutation lock: `packages/platform/src/engine/lib/project-runtime-lock.ts`.
- SSL provider: `packages/adapters/src/infra/types.ts`, `infra/nginx.ts`.
- HTTP: `apps/api/src/modules/discovery/`.
- Native operation forwarding: `packages/platform/src/native-host.ts`.

## Phase 1 — Efficient status and a single-service read

Add `GET /api/discovery/servers/:id/discovery/services/:serviceKey` with
`server:read` authorization. Return HTTP 200 with the existing `DiscoveryService`
object directly, or the existing not-found error shape with HTTP 404. Service
keys must be encoded as one path segment, including embedded `:` and `/`.

Extract a shared binding/domain-to-service serializer so single reads, list
reads, and action responses preserve identical TLS defaults and field formats.
Replace the list's per-binding `findDomainForBinding` calls with one server-scoped
batch lookup (or join); empty lists must avoid an invalid empty IN clause. Do not
load all tenants' domain rows. Keep the existing status response unchanged.

Update contracts, operation interfaces, native forwarding, HTTP/controller,
MCP metadata, client helpers where relevant, and the actual documentation or
generation inputs used by sibling routes. Do not invent a separate MCP API.

Acceptance:

- Real repository query-count tests show constant query count for a single read
  and equal list query count for 1 versus 500 bindings, with no N+1 domain reads.
- Missing TLS rows preserve today's defaults; other-server domain rows never leak.
- Read permission, organization isolation, unknown keys, and encoded slash keys
  have route-level coverage. Existing list consumers keep working.

This removes database round trips; it does not make full-list payloads constant
size or prove that scanning thousands of services meets a throughput target.

## Phase 2 — Explicit, retryable purge for deleted sites

Extend DELETE with `?purge=true`; accept only explicit `true`/`false`, reject
invalid query values, and default to false. Keep the default response and
behavior unchanged: HTTP 200 `{ "forgotten": true }`, with 404 for unknown keys.
For purge success return HTTP 200 `{ "forgotten": true, "purged": true }`.
A repeated request after complete deletion returns 404; its destructive effect
is idempotent. ContainerPub treats that 404 as already absent for its deletion
workflow, without pretending an unknown key proves an unrelated domain was purged.

ContainerPub deletion sequence:

1. Delete the site's container using the same Podman user/runtime.
2. Request a fresh rescan and verify it succeeded; confirm the retained service
   is missing. Do not replace the container with an opted-out one before purge.
3. Call DELETE with purge=true. Retry transient failures against the retained key.

For this minimal feature, refuse purge until fresh complete runtime inventory
confirms the declared identity is absent. A stopped, present container can start
again; it is not an acceptable permanent deletion prerequisite. If inventory is
unavailable, defer with a retryable error. Default forget remains usable as today.

Implement the whole purge read/check/mutate sequence inside the server queue:

1. Resolve the current binding and verify ownership. Preflight certificate
   cleanup support and reject known sharing/ownership conflicts before mutation.
2. Durably suppress the binding to prevent further issuance and application if
   a later step fails. Preserve it as a visible retry handle; do not unsuppress
   automatically on failure. Explain the resulting state in the error/docs.
3. Acquire the existing hostname TLS lock, then serving-box ACME lock. Re-read
   binding/domain ownership and check all guards under the locks. Retire the
   route; strictly require successful removal before deleting certificate files.
4. Remove only exclusively owned certificate material on the resolved server Edge.
5. Delete the owned domain and binding together in a final database transaction
   using expected identities/ownership. If files or database deletion fail, keep
   the binding for retry. Missing material is success; missing domain metadata
   must not authorize guessed filesystem deletion.

Existing project-domain deletion does not delete certificate files. Introduce
one reusable SSL-provider cleanup capability with an explicit unsupported result
for providers that cannot perform it. Reuse Edge executors, safe path handling,
and existing Certbot lineage discovery. Do not run filesystem commands directly
from the API controller or reuse project-domain deletion as a server operation.

Cleanup guards:

- Domain must be `ownerType=server` and belong to this server; organization and
  current binding hostname must still match. An absent domain may be treated as
  already removed only without broadening filesystem authority.
- Refuse if another binding references the hostname, including retained or
  suppressed bindings. Never delete their shared metadata or certificate.
- Account for exact host material, suffixed Certbot lineages, renewal records,
  archive files, and symlink aliases. Never follow an alias into a shared lineage.
- Preserve inherited wildcard material and shared SAN certificates. Refuse a
  shared-lineage purge with a clear conflict error; split/reissue is out of scope.
- Remove only hostname-owned renewal hooks if ownership can be established;
  never remove provider-wide credentials, ACME accounts, or shared hooks.
- Audit TLS entry points, including manual operations and queued scheduler work:
  revalidate current owner/eligibility after acquiring shared locks. An old job
  must neither recreate files nor activate a route after purge. Check certificate
  installation and post-order activation/persistence, not only order creation.

Lock acquisition must follow existing project → hostname → box nesting wherever
project scope applies. Keep remote I/O outside database transactions. Add guards
for work that snapshots ownership before waiting on locks. Test the final lock
order against reconciliation so nested acquisition cannot deadlock.

Acceptance:

- Default forget and retention tests remain green.
- Successful purge removes route/sidecar, binding, domain, exact owned certificate
  and renewal material, leaving other hosts and shared/wildcard material intact.
- Failure during route removal, file cleanup, or final database deletion keeps a
  retryable binding; retry converges after partial file deletion or process restart.
- Active/present identities, ownership changes, sharing, unsupported providers,
  and unreadable inventory are refused with stable, documented codes.
- Purge racing queued/in-flight issuance, renewal, and activation leaves no revived
  route/files. Tests include a job that resolved the owner before waiting.
- The audit event records purge intent, completed outcome or partial failure, and
  affected hostname without secrets. Trace the existing operation-audit mechanism;
  `auditHandledByOperation` alone does not supply these details.

## Phase 3 — Explicit adoption of inactive project domains

Add these server-admin routes:

- `POST /api/discovery/servers/:id/discovery/services/:serviceKey/adopt`
  with JSON `{ "projectId": "..." }`. Requiring the expected owner prevents
  accidentally adopting a different owner after a race.
- `POST /api/discovery/servers/:id/discovery/adopt`
  with JSON `{ "projectId": "...", "serviceKeys": ["id:site-a", "id:site-b"] }`.
  Require 1–100 unique keys. ContainerPub batches larger migrations explicitly;
  an unbounded "adopt every blocked service" request is out of scope.

Both need server admin AND owning-project admin, in the same organization.
Server-only token scopes are insufficient: document the required project scope
and resource grants using the repository's actual authorization vocabulary.
Check request-wide authorization before returning per-service results.

Single success: HTTP 200
`{ "serviceKey": "id:site-a", "outcome": "adopted", "reconciliation": "pending" }`.
A retry already owned by this server returns `outcome: "already_owned"`; this is
an explicit no-op, not permission to move a different project/server's domain.

Bulk success: HTTP 200 `{ "results": [...] }`, in request order. Each result is
either the single success shape or
`{ "serviceKey": "...", "outcome": "failed", "code": "...", "message": "..." }`.
A per-key failure does not stop others. Each key enters/releases the server queue
separately so an entire batch does not monopolize reconciliation. Duplicate keys
and oversize bodies fail request validation before mutation.

Adoption algorithm:

1. Inside the server queue, read the binding and identify its conflicting domain.
   Require an eligible current declaration; do not adopt merely because the
   generic apply state is blocked (duplicate identities can also be blocked).
2. Acquire the owning project's existing runtime mutation lock. Re-read and
   authorize the project/domain. Refuse an active deployment, queued/running
   deployment, unfinished runtime transition, or an existing route for this host.
   Unreadable route/runtime state is not evidence of absence.
3. Support only project-owned custom domains on the same self-hosted serving Edge.
   Resolve the actual Edge; a project.serverId comparison alone is not proof.
   Refuse managed/cloud domains, other servers, mail/webhook owners, redirects,
   external ingress, manual certificates, manual DNS orders, and configurations
   that cannot safely detach from their project in this first implementation.
4. Under hostname → box TLS locks, verify the existing non-wildcard certificate
   and matching key are usable on the destination Edge without mutation or ACME.
   Missing/unreadable/expired material refuses adoption. Do not copy files or
   trust sslStatus/sslExpiresAt alone. Preserve a valid certificate's actual expiry.
5. In one short transaction, compare expected ownership and re-parent the domain:
   ownerType=server, serverId=this server, projectId/serviceId cleared. Clear
   project-only primary/routing metadata. Remove any project/service references
   that would recreate this hostname through a future deployment, using existing
   routing helpers where safe; otherwise refuse that configuration explicitly.
   Preserve certificate/verification/challenge metadata and usable files.
6. Release locks and leave route activation to the existing scan/reconcile flow.
   Do not blindly unblock a binding that may have another conflict. The next
   sweep or explicit rescan rechecks ownership, duplicates, and upstream reachability.

Audit former project/domain owner and new server owner for successful transfers.
No certificate contents, private keys, or DNS credentials enter audit responses.

Acceptance:

- A comfortably valid certificate is reused: after explicit rescan the service
  applies, expiry stays unchanged, and the ACME order count is zero.
- A valid but renewal-due certificate may follow existing renewal policy after
  adoption; zero-order guarantees do not override that policy.
- Active or concurrently starting deployments, route-read failures, wrong org,
  insufficient project permission, different Edge, non-project owners, missing
  certificate/key, and unsupported domain configuration each have refusal tests.
- Concurrent project delete/edit/deploy and stale TLS operations cannot recreate
  project ownership or routes after transfer. A later project deployment cannot
  reintroduce the hostname through stale configuration.
- Retry after transfer but before rescan is harmless; bulk mixed outcomes and
  limits are tested. Existing automatic ownership-conflict tests remain green.

## Phase 4 — Provider labels and shared wildcard certificate sources

The expanded contract and implementation steps live in
`docs/cloudflare-origin-ca-discovery-plan.md`, section "Discovery TLS labels and
wildcard certificate sources". That section supersedes this brief's older
server-rule-only wildcard design. Keep one authoritative definition there.

Container declarations may request:

```yaml
openship.domain: "site-one.sites.example.com"
openship.tls.provider: "letsencrypt"
openship.tls.wildcard: "*.sites.example.com"
```

Both `letsencrypt` and `cloudflare-origin-ca` support wildcard sources, with
provider-specific issuance. Let's Encrypt uses DNS-01; Cloudflare uses its
Origin CA API and requires proxied consumer hostnames with Full (strict).
Credentials and authority remain admin controlled on the exact or shared
certificate domain. Labels never carry secrets or adopt another owner's domain.

The selected certificate may be stored under the base domain/subdomain, but its
SANs must actually cover the site: a base-only certificate is not a wildcard.
`*.sites.example.com` covers one child label, not the base or deeper descendants.
All matching sites reference one authorized certificate resource, with one
issuance/renewal lifecycle. Keep exact hostname ownership rows; never issue exact
fallback certificates when an explicit wildcard source is unavailable.

Default forget, Phase 2 purge and container stop/start never delete or revoke a
shared source. Shared renewal requires at least one fresh running eligible
consumer; all stopped/unknown consumers defer provider requests. Phase 3's
minimal project adoption continues to refuse shared/wildcard ownership transfer.

Acceptance: parser/env-label agreement; provider/UI policy conflict handling;
coverage/ownership/credential isolation; correct base-named wildcard selection;
N-child order deduplication; shared renewal propagation; all-stopped deferral;
and no shared deletion during per-site purge. Follow the detailed source plan
for schemas, API, rate budgets, error behavior and remote Podman tests.

## Phase 5 — Fast deployment, preprovisioned wildcard and queued custom TLS

Follow "Asynchronous queue, ensure API, and certificate fallback" in
`docs/cloudflare-origin-ca-discovery-plan.md` for the authoritative contract.

- Provision/verify the platform suffix wildcard BEFORE enabling platform site
  creation. Matching sites reuse it immediately, with zero per-site issuance.
- Queue individual custom-domain certificates without delaying container startup;
  distinguish runtime-ready from publicly HTTPS-ready in API/UI.
- Start at most one new issuance job per second, with bounded in-flight work,
  provider API/account/CA quota limits and durable retries.
- Deduplicate by authorized certificate source: 200 matching wildcard consumers
  share one issuance operation, certificate and renewal lifecycle.
- Add `POST .../services/:serviceKey/tls/ensure`: healthy correct TLS is skipped,
  existing work returns its operation identity, missing TLS is queued/deferred.
- Use only a valid existing/authorized covering certificate as fallback. A generic
  default certificate is not trusted TLS for arbitrary hostnames.

## Shared API and implementation requirements

Four endpoint shapes change or are added: DELETE purge, GET one service, POST
single adoption, POST bounded bulk adoption. Phase 4 adds discovery provider/
wildcard declarations, shared source policy and additive status fields. Publish TypeBox request/response
schemas and stable error codes before ContainerPub's Dart integration is written.
Use normal repository error envelopes and status conventions: invalid input 400,
authorization 403/concealed 404 as existing policy requires, unknown resource 404,
ownership/lifecycle conflicts 409, and target-operation failures using existing
retryable upstream failure conventions. Do not leak inaccessible owner details.

Keep controller logic thin. Update kernel interfaces, native forwarding, HTTP,
MCP descriptions, generated references where applicable, and existing client
helpers. Preserve URL encoding and carry purge input into operation validation
and auditing rather than treating it as an HTTP-only switch.

Prefer existing schema. If safe crash recovery needs durable state beyond existing
suppression/binding state, add a forward migration after the latest migration on
the implementation branch; never edit an already released migration. Use the
repository's additive migration conventions and test fresh install and upgrade.

## Validation, rollout, and handoff

1. Implement and review Phase 1, then Phase 2, then Phase 3; prefer separate PRs.
   Phase 4 starts with its confirmation step and may turn out to be small.
2. Run focused repository, operation, API, TLS/provider, and race/recovery tests.
   Run affected typechecks and fork patch guards. Capture the baseline first;
   report pre-existing failures separately rather than assuming the old brief's
   `modules/actions/` typecheck warning still applies.
3. Final remote Podman validation: existing discovery stop/start remains healthy;
   adopt one inactive project domain and verify HTTPS/certificate reuse; delete
   one disposable site via remove → successful rescan → purge; retry failures;
   verify unrelated TLS and routes after at least two repair sweeps. With a wildcard
   rule configured, publish one disposable site under it and confirm zero ACME orders.
4. Before rollout, record target version/digests, database backup, disposable test
   identities, and rollback configuration. Use the fork tag publication path only
   when release is authorized. Agree the version after reviewed changes land.
5. Purge is intentionally destructive: rolling back images does not restore deleted
   certificates or domain rows. Keep backup/restoration material before testing;
   adoption rollback needs an explicit ownership reversal, not an image downgrade.
6. Report PR links, final endpoint schemas/error codes, test evidence, remote
   results, limitations, and the release containing the work once published.

This plan does not claim that these changes alone validate thousand-site capacity.
Measure scan/reconcile duration and queue wait on the remote target before making
that scale claim; handle any throughput work as a measured follow-up.
