# Selectable TLS providers for discovery

Status: implementation plan, based on `0.9.12-fork.3` (`eb241407d`).
No implementation, credential creation, issuance, or deployment is authorized by
this document alone. Follow `docs/fork-maintenance.md` for reviewed releases.

## Intended behavior

Discovery supports exactly two managed TLS selections: `letsencrypt` and
`cloudflare-origin-ca`. The initial server default is `letsencrypt`. An operator
can select the server default and explicitly override the provider for an
individual domain. Cloudflare credentials and zone configuration belong to each
domain; selecting a server default never grants blanket Cloudflare authority.

A new domain resolves and persists its provider from its explicit override or the
server default. Existing domains retain their persisted provider when the default
changes. Openship installs certificates on the existing Edge OpenResty, tracks
expiry, rotates safely, and preserves stop/start and retention behavior.

Traffic has two independent TLS connections:

```
Browser -- publicly trusted Cloudflare edge certificate --> Cloudflare
Cloudflare -- Cloudflare Origin CA certificate --> Openship Edge --> container
```

Origin CA is trusted by Cloudflare, not ordinary browsers connecting directly to
Edge. Require proxied hostnames and Full (strict). Disabling Cloudflare proxying
requires an explicit migration back to publicly trusted TLS first. This feature
does not provision the browser-facing Cloudflare certificate or enable Cloudflare
for SaaS for customer zones that the operator does not control.

Cloudflare documents API-token authentication with Zone / SSL and Certificates /
Edit, CSR-based issuance, and configurable validity. Origin CA rotation creates
a replacement certificate; do not model it as a Certbot renewal operation.

Sources:

- [Origin CA setup, trust requirements, authentication and revocation](https://developers.cloudflare.com/ssl/origin-configuration/origin-ca/)
- [Create Certificate API: CSR, hostnames, validity and certificate ID](https://developers.cloudflare.com/api/resources/origin_ca_certificates/methods/create/)
- [Revoke Certificate API](https://developers.cloudflare.com/api/resources/origin_ca_certificates/methods/delete/)

## Scope and decisions

First release:

- Server-scoped discovery domains on self-hosted Edge, prioritizing rootless Podman.
- Exact-host certificates and explicitly selected shared wildcard certificates.
  No arbitrary multi-site SAN grouping; a wildcard resource may cover its base
  hostname and wildcard SAN together when explicitly configured.
- Two managed provider IDs: `letsencrypt` and `cloudflare-origin-ca` only.
- Server `defaultProvider` is selectable and initially `letsencrypt`; it affects
  newly enrolled domains only. Labels may request a per-domain provider as below;
  they cannot change server defaults or authorize credential use.
- Each domain stores its resolved provider. A domain can explicitly override the
  default; a default change never switches existing certificates.
- Cloudflare is configured PER DOMAIN: organization-owned credential reference,
  exact authorized zone ID/name, and validity. Several domains may deliberately
  reference the same encrypted credential; tokens are not duplicated per domain.
- A Cloudflare default does not select a token or zone automatically. A new domain
  without its required Cloudflare configuration waits in `configuration_required`
  with no issuance and no implicit fallback to Let's Encrypt.
- Explicit provider changes for existing discovery domains are supported through
  staged replacement; no bulk or automatic migration on default changes.
- Origin CA defaults proposed: RSA 2048, validity 365 days, rotation 30 days before
  expiry. Use API-supported values and actual returned certificate expiry.
- Existing stop/removal, unavailable vhost, repair, suppression, disable and forget
  behavior stays intact. Issuance/rotation occurs only for a fresh running backend.
- Minimal API and Discovery settings UI for configuration/status, using existing
  credential controls. Labels may request a provider/wildcard source, subject to
  administrator-configured ownership and credential authorization. Labels never
  carry API tokens, private keys, zone authority or arbitrary certificate paths.

Later work: cross-server certificate transfer, project/mail/webhook
support, arbitrary customer Cloudflare accounts, automatic DNS/proxy changes,
automatic zone-wide SSL mode changes, and bulk/automatic provider migration for
existing services. Do not introduce a fallback to ACME when Origin CA fails.

## 1. Persist explicit TLS policy and certificate inventory

Relevant existing files:

- `packages/db/src/schema/domain.ts` and `schema/discovery.ts`.
- `packages/db/src/schema/credential.ts` and `packages/core/src/credentials.ts`.
- `packages/platform/src/engine/lib/domain-ssl.ts` and `ssl-scheduler.ts`.
- `packages/adapters/src/infra/types.ts` and `infra/nginx.ts`.

Add additive schema/contracts for:

- Server discovery TLS settings: `defaultProvider`, initially `letsencrypt`.
  No server-wide Cloudflare credential, zone selector, or automatic zone matching.
- Per-domain TLS policy: resolved/desired managed provider, per-domain Cloudflare
  credential/zone references and validity, policy generation/version, and active
  provider separately from desired provider while a change is pending.
- Explicit exact/wildcard source reference and normalized declaration intent on
  bindings. A shared certificate resource belongs to one organization/server,
  provider and configured base domain, with durable consumer references; it is
  independent of any one container or the project domain adoption flow.
- Active certificate inventory: provider certificate ID where applicable,
  fingerprint, expiry and transition/recovery state. Track whether the initial
  choice came from the default or an explicit override for UI/auditing.
- Backfill eligible existing discovery domains as `letsencrypt` without changing
  their installed material or issuing. Existing custom ACME endpoints remain
  supported through their current advanced configuration; expose no third CA in
  this new selector and do not falsely relabel their actual certificate issuer.
  Uploaded/manual and external TLS remain outside this managed selector.
- Durable pending issuance/installation state sufficient to resume after crashes,
  including candidate certificate ID and encrypted private key when needed.
  Keep candidate material separate from the active certificate metadata.

Do not use `sslIssuer` as the routing decision: it describes a certificate, not
operator intent. Do not mark managed Origin CA certificates `manualSsl=true`:
current `tlsIssuedElsewhere()` skips manual certificates in automatic jobs.
Keep uploaded certificates and external ingress behavior unchanged. Trace all
pending/expiry queries and scheduler filters before finalizing the migration.

Use the next migration number on the implementation branch; preserve released
migrations and test existing installations retain their current provider behavior.

## 2. Reuse credentials and validate permitted zones

Reuse the organization credential registry/encryption, masking, resource access,
and rotation paths. Add Origin CA as a credential use/capability rather than
storing an API token on a domain, server, label, or a second secret table.

Prefer zone-scoped API tokens with SSL and Certificates Edit. Preflight needs
zone/DNS/settings read permissions for the exact checks it performs; document
these separately. DNS write permission is not required when Openship only reads
existing proxied records. Do not require global API keys or Origin CA service keys.
A token valid for DNS alone must not be assumed capable of Origin CA issuance.

Before saving a domain Cloudflare configuration or issuing:

- Authorize server administration and use of the organization credential.
- Resolve this domain's hostname membership by DNS-label boundary in its
  explicitly configured zone; reject sibling suffixes and unauthorized zones.
  Reusing a credential does not authorize any other domain automatically.
- Read authoritative Cloudflare records/configuration to confirm an effective
  proxied hostname and Full (strict) policy. Account for matching wildcard DNS
  records where relevant; that does not enable wildcard certificates.
- First release supports configurations whose effective proxy/encryption policy
  can be established. Report unsupported rule overrides as unresolved rather
  than claiming that the zone default proves the effective mode.
- Verify API access; permission denial or unreadable state blocks new issuance
  without replacing a working certificate. Never issue a throwaway certificate
  merely to test a credential. Confirm write capability during the disposable
  remote canary if non-mutating API checks cannot prove it.

The operator manages proxy and SSL mode outside this feature. Cloudflare edge
certificate readiness is a separate prerequisite to verify during rollout.

## 3. Add the Origin CA client and resumable issuance

Implement a small provider client using existing HTTP/error conventions:
create, get/list for recovery where supported, and revoke. Bound calls with
timeouts, validate API envelopes, redact errors, and back off on 429/5xx. Do not
blindly retry an ambiguous certificate-creation request.

Generate the private key and CSR within Openship using established crypto helpers
(or a bounded crypto implementation chosen during implementation). Send only the
CSR, authorized hostname/SAN set, type and validity to Cloudflare. Never send the private key.
Persist pending key material only through the existing encrypted secret envelope;
never return it in status, audit, MCP output, diagnostics, or container metadata.

Operation lifecycle:

1. Acquire server queue → existing hostname TLS lock. Re-read domain owner,
   generation, suppression/settings, and intended provider. Reuse a healthy
   matching active certificate without another create request.
2. Freshly inspect the actual runtime/container identity. Use the same backend
   eligibility contract as ACME: absent/stopped/unobservable means defer.
3. Persist an issuance intent and recoverable CSR/key before the API call.
   Store the returned candidate ID/certificate before attempting installation.
4. If a timeout/crash makes the create result unknown, recover by matching the
   CSR/public key and hostname using available provider reads. If recovery is
   inconclusive, retain visible pending/unknown state; do not create repeatedly.
5. Validate returned certificate hostname, key match, expiry and Origin CA chain
   against trusted Cloudflare roots. The issuer display string alone is not proof.
6. Re-check current owner/generation/backend before installation/activation.
   A stop after issuance may leave a candidate to resume later; never revive
   an application upstream from a cached target.
7. Install with the existing rollback-capable `SslProvider.installCert` on the
   resolved server Edge. Commit active metadata after successful activation;
   clean pending encrypted material after durable success/recovery.

Current `installDomainCert` is project-oriented in its input shape. Extend the
shared authorized helper to accept server scope instead of bypassing ownership
checks. Avoid re-entering a non-reentrant hostname lock through that helper.
Preserve existing lock ordering, Edge config locks and executor disposal.
Origin CA calls need hostname serialization; do not add the per-box Certbot
challenge-port lock unless a shared operation actually needs it. Purge, adoption,
provider changes and installer activation must share compatible locking.

Existing `installCert` validates the pair and rolls back failed writes/reloads.
Reuse it; audit its removal of hostname renewal records and handling of inherited
or suffixed Certbot lineages before enabling provider changes. Do not create an
Origin CA Certbot renewal configuration or let Certbot silently replace it.

## 4. Integrate reconciliation, rotation and recovery

Dispatch managed TLS actions by persisted provider in the shared TLS entry point.
Use the current reconciler's server-target resolution, immediate start check,
scheduler fairness/backoff, and watcher/sweep recovery.

- New running service: create/reuse certificate, activate on the correct Edge,
  then expose active route/TLS state only after successful application.
- Unchanged scan, restart with a healthy certificate, or repair: no create request.
- Due certificate with running backend: stage replacement, validate, install and
  update active inventory. Retain the old working pair until activation succeeds.
- Stopped, missing, invalid, suppressed, disabled or unobservable service: retain
  existing HTTPS unavailable behavior and defer new issuance/rotation.
- API failure, missing credential, revoked token, or Cloudflare configuration
  mismatch: expose an actionable error; preserve the current pair and retry state.
- Post-install database failure: recovery inspects the installed fingerprint and
  resumes metadata commit; it must not order another certificate unnecessarily.
- Origin CA success establishes its provider validation; do not route through the
  existing project TXT or ACME HTTP validation flow. A label alone never transfers
  a hostname from an existing owner.

Keep a durable bounded cleanup list for certificates replaced by rotation.
Revoke an old certificate only after proving it is exclusively managed here and
unused after successful replacement. Cleanup failure must not undo working TLS.
Do not revoke arbitrary uploaded/adopted certificates or shared material.

Default forget continues retaining certificate records/files. Coordinate with
the discovery sites purge plan: explicit purge must stop pending issuance, remove
owned local material and handle managed remote certificate revocation through
retryable state. It must not delete the last retry handle while remote cleanup
is outstanding. Ordinary stop/disable/forget must never revoke certificates.

## 5. Defaults, per-domain configuration, and API/UI

Proposed server default endpoints:

```
GET /api/discovery/servers/:id/discovery/tls
PUT /api/discovery/servers/:id/discovery/tls
```

GET requires server read; PUT requires server admin. Example PUT:

```json
{ "defaultProvider": "letsencrypt" }
```

The only other accepted value is `cloudflare-origin-ca`. Return the normalized
policy and make clear that changes apply only to new domains. No Cloudflare
credentials or zone settings are stored by this endpoint.

Proposed per-domain endpoints, addressed through the discovered service:

```
GET /api/discovery/servers/:id/discovery/services/:serviceKey/tls
PUT /api/discovery/servers/:id/discovery/services/:serviceKey/tls
```

GET requires server read. PUT requires server admin plus authorization to use the
selected credential. Encode the service key as one path segment. Resolve the
binding's current domain inside the server queue, enforce server/organization
ownership, and use the domain ID + policy generation for subsequent work. Reject
other-owner conflicts; configuration must never adopt a domain implicitly.
Where the binding has not yet obtained a domain row, create only its eligible
server-owned policy/metadata through the shared ownership helper, with no route
activation or certificate issuance inside the controller.

Let's Encrypt selection:

```json
{ "provider": "letsencrypt" }
```

Cloudflare selection for this domain:

```json
{
  "provider": "cloudflare-origin-ca",
  "cloudflare": {
    "credentialId": "cred_...",
    "zoneId": "cloudflare-zone-id",
    "validityDays": 365
  }
}
```

Use a strict discriminated schema: Cloudflare requires its configuration;
Let's Encrypt rejects Cloudflare-only fields. Fetch and verify the zone name
through Cloudflare rather than trusting a submitted name. Never accept token
plaintext in these endpoints; users create/select an encrypted credential through
the existing credential flow. Invalid provider IDs are validation errors.

The domain GET exposes non-secret policy and current state, for example:

```json
{
  "hostname": "site.example.com",
  "provider": "cloudflare-origin-ca",
  "activeProvider": "letsencrypt",
  "selectionSource": "explicit",
  "state": "pending",
  "cloudflare": {
    "credentialId": "cred_...",
    "zoneId": "cloudflare-zone-id",
    "zoneName": "example.com",
    "validityDays": 365
  },
  "error": null
}
```

`provider` is desired policy; `activeProvider` describes installed managed TLS and
may be null before installation. `state` includes `configuration_required`,
`pending`, `active`, and `error`. Existing TLS status/expiry fields remain intact;
these policy states do not redefine the established domain sslStatus values.
GET without configured Cloudflare details returns `cloudflare: null`. Hide
credential labels/details from callers lacking access under existing conventions.

PUT validates and persists desired policy, returns the policy view with HTTP 200,
and schedules shared reconciliation. It does not claim certificate installation
has completed. Repeat identical PUTs are no-ops. Invalid preflight leaves the
previous desired/active policy intact; later provider outages are visible retry
states. Publish stable error codes and update all contracts/clients together.

Provider transition for an existing domain:

1. Keep the current working certificate and active provider while preparing the
   replacement under a new generation. Validate Cloudflare eligibility before
   accepting that selection. For Let's Encrypt, verify the existing HTTP/DNS
   challenge path is usable; do not assume proxied DNS permits HTTP validation.
2. Dispatch issuance for the desired provider. A healthy certificate belonging to
   the OLD provider must not short-circuit the requested provider switch.
3. Under shared ownership/hostname locks, recheck generation and fresh backend,
   then install/activate the new pair using rollback-capable Edge primitives.
   Advance active provider only after activation; recover metadata on restart.
4. Failure retains old material and reports the pending transition. Restore the
   previous desired policy explicitly if cancelling; never toggle provider just
   because a request failed. Rapid successive changes invalidate older work.
5. Retire previous managed provider artifacts only after proving they are unused.
   Switching to Let's Encrypt recreates the appropriate Certbot lineage safely;
   switching to Cloudflare disables only the replaced hostname's ACME renewal.
   Existing shared/wildcard lineages are not deleted or repurposed.

The UI places the default selector in server Discovery settings, initially
Let's Encrypt. Each service/domain has a TLS provider selector. Choosing
Cloudflare reveals credential, zone and validity controls for THAT domain and
explains proxied DNS + Full (strict). Show configuration-required state for domains
inheriting Cloudflare without credentials. Show desired and active providers while
transitioning; never indicate success before activation. Preserve already active
TLS when changing the server default. Follow `apps/dashboard/AGENTS.md`.

Extend kernel interfaces/native forwarding, routes, MCP descriptions, dashboard
clients and generated references. Keep existing enabled-only configure requests
and existing discovery list consumers compatible. Selection is restricted to
server-scoped discovery domains for this release; project/manual certificate
interfaces remain unchanged.

## Discovery TLS labels and wildcard certificate sources

Add label keys to the pure discovery parser and normalized declaration:

```yaml
labels:
  openship.discovery: "true"
  openship.service.id: "site-one"
  openship.domain: "site-one.sub1.example.com"
  openship.port: "80"
  openship.tls.provider: "letsencrypt"
  openship.tls.wildcard: "*.sub1.example.com"
```

For Origin CA use `openship.tls.provider: "cloudflare-origin-ca"`.
The canonical values remain exactly `letsencrypt` and `cloudflare-origin-ca`.
`cloudflare` as a shorthand is not accepted unless a deliberately documented
normalization alias is added later. Labels are optional; without them preserve
the persisted per-domain policy or resolve the default on first enrollment.

Add equivalent environment keys `OPENSHIP_TLS_PROVIDER` and
`OPENSHIP_TLS_WILDCARD`, following the parser's existing rule that overlapping
label/env values must agree. Normalize case, hostnames/IDNs and trailing DNS dots
consistently with domain validation; reject malformed wildcard forms or unsafe
values. The example requires a real registrable hostname: `*.sub1.example.com`.

Selection and authorization:

1. An explicit provider label requests that provider for this binding. An explicit
   API/UI policy and label must agree; otherwise report `tls-policy-conflict`
   without changing working material. Do not let periodic scans undo UI changes.
   Operators first update/remove a conflicting declaration to switch through UI.
2. With no explicit provider declaration, preserve the domain's resolved policy;
   only a new domain without explicit policy takes the server default. Removing
   a label does not silently revert an already active certificate's provider.
3. Persist TLS declaration changes as generation-controlled desired state; do not
   require an unrelated IP/port change to trigger them. Apply the same treatment
   in fresh identity checks, replacement handling and pre-install stale guards.
4. `openship.tls.wildcard` names a certificate coverage pattern, not a wildcard
   route. `openship.domain` remains the exact site's hostname. A container cannot
   claim all hosts covered by the shared certificate or enumerate private keys.
5. Credentials/configuration remain admin controlled per certificate domain.
   A child domain may reference a shared certificate only after the operator
   authorizes that resource for discovery on this organization/server. A label
   alone cannot create a credential, claim another owner's base domain, or issue
   an unauthorized wildcard. Missing configuration is configuration_required.

Coverage and use of a domain/subdomain certificate:

- `*.sub1.example.com` covers `a.sub1.example.com` and `b.sub1.example.com`.
  It does not cover `sub1.example.com`, `x.a.sub1.example.com`, or
  `a.sub2.example.com`. Require one complete leftmost wildcard label.
- `*.example.com` covers `sub1.example.com` but not `a.sub1.example.com`.
- Resolve the named pattern to an authorized shared certificate for base
  `sub1.example.com` (or `example.com` for `*.example.com`) on the same Edge.
  Inspect its SANs and key: a certificate FOR ONLY `sub1.example.com` does not
  cover its children. It must contain the matching wildcard SAN. A certificate
  stored under the base-domain name may be used if coverage is actually valid.
- A base-plus-wildcard certificate can serve the base only if it also has the
  exact base SAN. An explicit wildcard label on a site whose hostname is the
  base itself is refused; using that certificate for its base is a separate
  exact-host reference selected by the authorized resource policy.
- The resolved domain provider must match the shared resource's provider. A
  mismatch is a configuration conflict; do not use another provider silently.
- Select the requested source deterministically even when a different exact
  certificate exists on disk. Do not infer successful wildcard selection from
  a generic read that might return an old exact certificate. Extend the shared
  resolver/route contract as necessary to honor explicit source identity.
- Status exposes `tls.source` (`exact` or `wildcard`), `sourceHostname`, stable
  certificate resource ID, provider, source expiry and sanitized source errors.
  Host ownership remains on its server-domain row; children do not each pretend
  to own a separate wildcard certificate or pending issuance job.

Provider-specific provisioning:

| Provider | Exact host | Wildcard resource |
| --- | --- | --- |
| Let's Encrypt | Existing HTTP-01 or configured DNS-01 flow | Automated DNS-01 with an authorized DNS credential; HTTP-01 cannot issue a wildcard |
| Cloudflare Origin CA | Cloudflare issuance API + per-domain zone/credential | Same API with an authorized wildcard SAN; no ACME challenge; every consumer still needs effective Cloudflare proxy + Full (strict) |

Create/configure a shared resource through an authenticated server-admin API/UI
operation, reusing an existing compatible certificate lifecycle when available.
Do not fabricate a wildcard container binding or attach it to a fake project.
If no existing abstraction can safely represent shared ownership/renewal, add a
small durable shared certificate resource and consumer relation. This may require
an additive migration; establish the schema before adding wildcard issuance.
Initial enrollment may reference an already provisioned authorized wildcard, then
extend that resource with managed issuance/rotation in the next reviewed step.

One certificate resource owns issuance and renewal. Serialize by its normalized
source identity, provider and serving Edge; many child reconciles must collapse
to one operation. Private keys stay on the serving Edge/encrypted pending storage;
children reference the source rather than copying a key into each site directory.
Do not broaden cross-organization or cross-server sharing implicitly.

Preserve the user's stopped-backend rule for shared renewal: before new issuance
or rotation, require at least one authorized enabled, unsuppressed, valid consumer
with fresh confirmed running state. If all consumers are stopped/missing/unknown,
defer provider requests and retain current certificate material. A running consumer
starting later schedules one shared certificate check. Externally managed wildcard
certificates remain under their external lifecycle and are never renewed by discovery.

After rotation, validate the new pair, reload all relevant source consumers through
shared Edge primitives, and advance source inventory only after successful
activation. Failed replacement preserves the old pair. Stopped consumers keep
using the renewed shared source for their retained HTTPS unavailable vhosts.
No consumer ever orders an exact certificate as fallback when its explicit
wildcard source is missing, expired, mismatched or unreadable.

Consumer stop/start, forget, purge and provider/source change only detach that
consumer. Never delete/revoke a wildcard because one site disappeared. Shared
certificate deletion is a separate admin operation that refuses live or retained
references; cleanup/rotation must prove exclusive resource ownership.

Rate budgets:

- Let's Encrypt: 50 NEW certificates per registered domain per 7 days, not per
  subdomain. Wildcards reduce order count by sharing one certificate; they do not
  remove CA limits. Account/order and exact-identifier limits still apply.
- Cloudflare: 1,200 API REQUESTS per FIVE MINUTES, shared with other activity;
  this is not a published Origin CA certificate issuance quota. Do not implement
  a 1,200-certificates-per-minute assumption or promise unlimited issuance.
- Apply bounded provider queues, fair retries and Retry-After handling across
  servers sharing a credential/account. Cache healthy source checks rather than
  calling Cloudflare once for each child on every scan. Honor ambiguous-result
  recovery rules for shared issuance as well as exact issuance.

Acceptance additions:

- Parser/env-label agreement, invalid values, replacement and generation updates.
- Both providers work with exact mode and explicit wildcard mode. Correct source
  SAN, key, expiry, organization/server scope and per-source credential are checked.
- N children under one healthy source add zero new certificate orders; concurrent
  first issuance creates one shared operation. No exact-order fallback occurs.
- Base-only certificates, deeper names, sibling suffixes and cross-owner resources
  are refused. A base-named certificate with a correct wildcard SAN is accepted.
- Explicit wildcard wins over stale exact files; shared renewal reaches all routes.
- One stopped child does not prevent renewal for another running child; all stopped
  consumers defer it. Forget/purge never remove shared files or revoke the source.
- A label cannot override a conflicting explicit UI policy or gain credential access.
- Rate limits delay work without losing intent or repeatedly issuing certificates.

References:

- [Let's Encrypt rate limits](https://letsencrypt.org/docs/rate-limits/)
- [Let's Encrypt DNS-01 and wildcard validation](https://letsencrypt.org/docs/challenge-types/#dns-01-challenge)
- [Cloudflare API rate limits](https://developers.cloudflare.com/fundamentals/api/reference/limits/)

## Asynchronous queue, ensure API, and certificate fallback

Container startup/deployment completion must not wait for certificate issuance.
Persist desired TLS work and return promptly; expose application runtime readiness
and public HTTPS readiness separately. Existing certificate/source ownership and
backend eligibility guards still apply. Never report public HTTPS ready merely
because a job was accepted or the container started.

Queue policy:

- Default pacing is at most ONE new certificate issuance job start per second
  across this self-hosted instance. This is a start-rate limit, not a promise of
  one completed certificate each second and not a 200-concurrent-operation target.
- Waiting work is durable and visible through status. Use existing persistent job
  primitives where suitable; process-local timers/queues alone cannot own pending
  issuance. Keep only a small bounded number of jobs in flight (initial maximum
  five); the existing per-Edge ACME lock further limits actual ACME execution.
- Apply a separate provider/account API-request budget to ALL HTTP calls, not
  only certificate creation. Honor Retry-After and provider backoff. One issuance
  can require multiple preflight/recovery calls; one job/second does not by itself
  prove that a provider request budget is respected.
- Respect Let's Encrypt domain/account issuance quotas in addition to pacing.
  A throttled domain must not block unrelated ready jobs. Fair scheduling favors
  due renewals while ensuring new custom domains make progress.
- Deduplicate by authorized certificate source + organization + serving Edge +
  provider/policy generation. Never deduplicate unrelated tenants merely because
  their hostname strings match. Use a unique durable active-operation identity,
  short worker leases and stale-generation checks rather than claiming exactly
  once behavior for external API calls.
- Retries, API restart and event rescans resume the same operation. Recover an
  ambiguous provider response before retrying creation. Stop/disable/purge or
  changed policy invalidates queued work; recheck immediately before issuance
  and before activation. Follow existing no-new-orders-while-stopped semantics.

Add an idempotent request endpoint:

```
POST /api/discovery/servers/:id/discovery/services/:serviceKey/tls/ensure
```

Request body is empty/`{}`; identity comes from the encoded service key, not an
arbitrary submitted hostname. Require server write and ownership of the binding.
It uses existing authorized domain/source configuration; configuring providers,
credentials, shared source permissions or zones remains an admin operation.
The endpoint never bypasses preflight or forces replacement of healthy material.

Response examples (TypeBox schemas must encode these outcomes):

```json
{ "outcome": "skipped", "reason": "already_valid", "hostname": "site.example.com", "source": "exact" }
```

Return HTTP 200 when a correct, valid, installed certificate for the desired
provider/source is already active. Wildcard reuse also returns skipped with
`source: "wildcard"` and its certificate source ID/hostname. Skip new issuance;
regular due-renewal scheduling remains responsible for approaching expiry.
A valid OLD provider's certificate during an explicit provider transition is a
fallback, not proof that the desired provider/source has been installed.

```json
{ "outcome": "queued", "hostname": "site.example.com", "operationId": "tlsop_..." }
```

Return HTTP 202 for newly accepted work, or `outcome: "already_queued"` and the
SAME operation ID when waiting/running work already exists for that source and
policy generation. The operation ID above is illustrative; reuse repository ID
conventions. Never create a second job because the client retries the POST.
For stopped/temporarily unobservable backends, return an explicit deferred state
with the existing durable operation and reason; defer certificate calls until
fresh runtime eligibility returns. Invalid/conflicting/inaccessible configuration
uses the normal validation/authorization/conflict response and performs no create.

Read progress through the per-domain TLS GET and additive discovery status fields:
operation ID, queued/running/deferred/error/active state, sanitized error/retry
information, and whether a usable fallback is currently being served. Do not
invent a completion estimate from queue position. All request paths, including
reconciler and scheduler, join the same deduplication/eligibility mechanism.

Fallback behavior while queued:

1. Keep the existing valid, covering certificate while renewing or explicitly
   switching providers; retain rollback material until replacement is active.
2. Reuse an explicitly authorized, installed wildcard certificate covering the
   hostname immediately. Respect provider compatibility, Cloudflare proxy rules
   and shared-source access. An explicit wildcard policy remains wildcard-sourced
   and does not enqueue an unwanted exact-host order in the background.
3. If neither exists, keep the application running and expose HTTPS provisioning
   in status/UI. Keep required HTTP challenge locations available; the public
   site is not HTTPS-ready yet. A generic/self-signed certificate cannot provide
   trusted TLS for arbitrary customer hostnames, and the branded HTTPS 503 page
   also needs a valid covering certificate. Never count it as a trusted fallback.

### Platform wildcard first, custom domains through the queue

Before enabling site creation for a platform suffix such as
`*.sites.example.com`, the operator configures and provisions its shared
certificate resource and verifies successful installation on the serving Edge.
This readiness gate applies to platform suffix setup, not every later deployment.
Use the selected provider's wildcard flow: Let's Encrypt DNS-01 or Cloudflare
Origin CA with the applicable proxy configuration. Platform exact hostnames still
retain their separate discovery ownership records.

After that source is healthy, every matching site references it immediately:
zero new issuance requests for a site deploy, restart or replacement. The source
is reused and rotated once, never copied into 200 independent site certificates.
Customer custom domains outside the source's coverage obtain individual exact
certificates through the paced queue and report HTTPS pending until usable.
Do not route a custom domain through a wildcard that does not cover it.

If 200 sites request the SAME not-yet-ready wildcard, persist ONE issuance
operation with 200 authorized consumer references. Each ensure response points
to that shared operation. When it succeeds, reapply all relevant consumers in
bounded batches; don't perform 200 creates or 200 independent renewal jobs.
If a preprovisioned source is unavailable, expose the shared failure to its
consumers without silently ordering individual certificates.

Acceptance additions:

- Cold-start 200 matching consumers: one wildcard operation and 200 references.
  Healthy wildcard: 200 ensure requests skip issuance and no provider create calls.
- Custom domains queue individually, with bounded concurrency and one job start
  per second under an injected clock; provider quotas/backoff may slow that rate.
- Repeated/concurrent ensure requests, worker lease expiry and API restart keep
  stable operation identity and recover ambiguous outcomes without duplicate orders.
- Valid TLS returns skipped and does not create a job; due renewal remains managed
  by the shared scheduler. Wrong-host/expired/wrong-source certificates never skip.
- Container deployment returns without waiting for the queue. Status accurately
  distinguishes runtime ready, HTTPS pending, active fallback and HTTPS active.
- Existing valid TLS/wildcard continues serving during replacement failure; no
  unrelated certificate is presented as a valid custom-domain fallback.
- Queue work observes stop/disable/purge, source generation and ownership races.

## 6. Validation and remote rollout

Focused tests:

- Default is Let's Encrypt; only two provider IDs are accepted. Server default
  changes affect new domains only; an explicit per-domain choice overrides it.
- Cloudflare default without per-domain credentials produces configuration_required
  and zero provider requests. Configure two domains with different credentials/
  zones and prove their issuance, errors and credential changes remain isolated.
- Additive migration defaults, organization/credential isolation and zone-boundary
  checks; old discovery configuration/list clients remain compatible.
- Both provider-switch directions, unchanged PUT idempotency, invalid preflight,
  stale generation, failed installation, restart recovery, and cancellation retain
  correct active material. Switching never reuses an old-provider certificate as
  proof that the desired provider is installed.
- Mock Cloudflare success, denied scopes, invalid CSR/result, timeout/unknown
  outcome, 429, revoked token, pending recovery and duplicate-request prevention.
- Certificate parsing, trusted Origin CA validation, key/SAN mismatch and expiry.
- Correct remote Edge installation, file permissions, validation/reload rollback,
  pending-to-active recovery, and preservation of unrelated certificates/vhosts.
- Zero ACME calls for managed Origin CA. No certificate creation on unchanged
  scans, healthy restart, repair, or stopped/disabled/suppressed/unobservable backend.
- Due rotation, failed replacement, database failure after activation and restart.
- Stop/purge/adoption/provider-setting change racing issuance or activation.
- Existing ACME, uploaded/manual TLS and unavailable-page tests stay green.

Run affected checks and patch guard. No local Openship/Podman deployment required.

Remote canary, after release/deployment authorization:

1. Record backups, source/digests, existing domain health and rollback pins.
2. Use one controlled proxied hostname with a ready Cloudflare browser-facing
   certificate and effective Full (strict), plus a credential restricted to its zone.
3. Keep the server default at Let's Encrypt. Select Cloudflare and configure its
   credential/zone on only the disposable site's domain. Prove a second new domain
   still resolves to Let's Encrypt, and domain-specific credentials stay isolated.
4. Verify normal public HTTPS through Cloudflare; separately inspect the origin
   certificate using SNI and the appropriate Cloudflare Origin CA trust root.
   Do not use curl -k as proof of valid TLS.
5. Stop/start the container: branded HTTPS 503 while stopped, no new provider
   request, same healthy certificate reused after start.
6. Exercise explicit test-time rotation/retry with a disposable certificate;
   confirm candidate recovery and old-pair preservation on a failed reload.
7. Switch the disposable domain back to Let's Encrypt with a working validation
   path, then to Cloudflare again; verify activation and failure recovery. Test a
   server default change without altering any existing domain provider.
8. Observe at least two sweeps and confirm unrelated ACME domains are unchanged.
9. Record provider certificate IDs, expiry, test evidence and rollback result.

Deploy the shared code initially with ACME defaults unchanged. Determine whether
an Edge image update is required from actual dependencies; certificate installation
already exists, so do not assume a new OpenResty module/image is necessary.
Rollback must account for persisted Origin CA domains: old application images
that cannot dispatch their provider are not a complete rollback. Keep known-good
certificates and policy metadata; disabling proxying is not a rollback strategy.

## Implementation sequence and completion

1. Two-provider policy/schema/contracts + server defaults + per-domain preflight.
2. Client + durable issuance recovery + shared authorized installation.
3. Discovery/scheduler dispatch + rotation and cleanup races.
4. Default/domain API/UI + safe explicit provider switching.
5. Discovery provider/wildcard labels + shared certificate references, followed by
   provider-specific shared issuance/renewal, paced durable queue, idempotent ensure
   API, platform wildcard preprovisioning and integration checks.
6. Authorized remote Podman canary, then reviewed fork release/rollout.

Prefer independently reviewable PRs; this feature may be developed alongside the
sites lifecycle work, but reconcile shared TLS locks, schema fields, adoption rules
and purge/revocation state before merging. Origin CA domains remain ineligible for
the minimal ACME-only project adoption flow until that flow explicitly supports
provider metadata and credential ownership transfer.

Done: Let's Encrypt is the initial selectable default; either provider can be
chosen for a domain; Cloudflare requires that domain's credential and zone;
provider changes preserve working TLS until replacement succeeds; stop/start,
restart recovery and rotation work without affecting unrelated domains; provider
and wildcard declarations use only authorized sources, with one managed lifecycle
per shared wildcard and no unintended exact-host orders.
