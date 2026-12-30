# Pulumi integration plan — an Openship provider for Pulumi

Status: Phase 0 (spike) PASSED 2026-12-28; Phase 1 (bridge) BUILT AND LIVE-VALIDATED 2026-12-28.
Decisions locked by owner: TypeScript, Python and Go from day one (Rust skipped —
no official Pulumi support; `pulumi-rust` is experimental only); the
provider lives under `pulumi/` in `terraform-provider-openship`; state on our own
S3 with the passphrase stored in OpenBao (`bao` CLI) — never in code or chat.
Created: 2026-12-28.
Ground truth: `terraform-provider-openship` v0.5.1 (plugin-framework, Go), OpenTofu
registry shim `tofu.dev.adetify.com`, production self-host `api.openship.dev.kahuna.adetify.com`.

## 0. Recommendation in one paragraph

Do **not** port anything by hand. The existing Terraform provider already contains
the whole product — API client, upsert semantics, immutability guards, backup
resources. Pulumi can consume it two ways, and we should take both in order:
first the **zero-code path** (`pulumi package add terraform-provider` against our
existing v0.5.1 binary — a same-day spike that proves the whole model), then the
**real bridged provider** (`pulumi-terraform-bridge/v3` with the plugin-framework
shim) so Pulumi users get a first-class `openship` package with proper tokens,
defaults and docs. The bridge is a *packaging* effort, not a rewrite: one Go
module wraps the existing provider; no resource logic is duplicated and the two
tools can never drift.

## 1. Objective

Give Pulumi programs first-class access to what OpenTofu already has:

- `openship_project` → `openship.Project` — a project pinned to a connected
  server (`server_id`, immutable after creation; changing it replaces).
- `openship_service` → `openship.Service` — image, ports, environment,
  volumes, custom domain, readiness gate; importable as `project_id/service_id`.
- `openship_backup_destination` / `openship_backup_policy` → same names.
- `data.openship_server` → `openship.getServer` — lookup by stable ID.

Non-goals:

- No new server/infrastructure resources — the provider's rule stands: it
  targets *existing* connected servers and never provisions or destroys hosts.
- No Pulumi dynamic providers, no TypeScript reimplementation of the API client.
- No upstream (Pulumi registry) publication in the first phase — our registry
  story is private, mirroring the OpenTofu shim.

## 2. The two paths, compared

### Path A — zero-code: consume the Terraform provider directly

Pulumi's parameterized `terraform-provider` package plus local packages:

```bash
pulumi package add terraform-provider /path/to/terraform-provider-openship
```

This generates a local SDK in the project's language, registers the package in
`Pulumi.yaml`, and teammates get it with `pulumi install`. It works with an
unpublished custom binary — exactly our case.

- Cost: **zero code**. Verifies protocol compatibility, resource behavior,
  secrets handling and the immutability semantics against the real provider
  binary, before we invest in anything.
- Limits: the SDK is generated per-project at add-time; no registry listing, no
  per-language docs, plugin distribution is manual (the binary must be present
  wherever generation/installation happens).
- Verdict: **Phase 1 spike.** Its findings feed the bridge mapping.

### Path B — the real bridged provider

`github.com/pulumi/pulumi-terraform-bridge/v3` with the plugin-framework shim
(our provider is `terraform-plugin-framework`, so the `pf` subpackages apply —
no SDKv2 legacy):

- `provider-shim` package exposing our provider via `pf.ShimProvider(...)`.
- `ProviderInfo` mapping Terraform names → Pulumi tokens
  (`openship_project` → `openship:index/Project:Project`, …), plus explicit
  name/field mappings only where the default mangling is ugly.
- Two binaries: `pulumi-tfgen-openship` (emits `schema.json` +
  `bridge-metadata.json`) and `pulumi-resource-openship` (the plugin, embedding
  both via `go:embed`).
- The resource **logic stays in the existing provider** — the bridge calls into
  it at runtime. A change to the OpenTofu provider is one `go get` + regen away,
  so the two surfaces cannot drift apart.

Verdict: **Phase 2+**. This is the version worth maintaining long-term.

## 3. Resource mapping (draft)

| Terraform | Pulumi token | Notes |
|---|---|---|
| `openship_project` | `openship:index:Project` | Upsert via `POST /projects/ensure`; `server_id` change must surface as replace, mirroring the TF ModifyPlan refusal |
| `openship_service` | `openship:index:Service` | Import format `project_id/service_id` already exists — the bridge's importers should reuse it |
| `openship_backup_destination` | `openship:index:BackupDestination` | |
| `openship_backup_policy` | `openship:index:BackupPolicy` | |
| `data openship_server` | `openship:getServer` | Single output function; no list (the API has no list route — same gap as OpenTofu) |

Sensitive fields (`environment` values, `db_password`) must arrive in the
schema as secrets so Pulumi state encrypts them; verify what the bridge infers
vs what needs explicit `SecretInfo`/`SchemaInfo` hints in the spike.

## 4. Distribution (the registry-shim story, second verse)

The OpenTofu provider already solves "private registry, GPG-signed, no third
party SaaS" (`docs/registry-shim.md`, `tofu.dev.adetify.com`). The Pulumi
equivalent:

- **Plugin binary**: release `pulumi-resource-openship` as GitHub release
  assets next to the existing TF binaries, same GPG signing pipeline. Set the
  schema's `pluginDownloadURL` to that channel so `pulumi up` fetches plugins
  without manual installs — the same trick cloud providers use for private
  endpoints.
- **SDKs**: with `pluginDownloadURL` set, projects use `pulumi package add`
  pointing at the provider source; generation happens locally. If per-language
  packages prove needed later, publish the generated TS SDK to the Gitea npm
  mirror we already run (`gitea.dev.adetify.com`) — same pattern as the image
  registry.
- **Not** publishing to registry.pulumi.io in phase 1: it requires a public
  upstream-facing repo and hands the listing to a third party; revisit only if
  the contribution story ever extends to a Pulumi counterpart.

## 5. State and secrets

Pulumi Cloud SaaS is not acceptable for this stack — same reasoning as running
our own Openship. DECIDED (2026-12-28):

- State backend: `pulumi login s3://…` against our S3 (`s3.dev.kahuna.adetify.com`).
- Secrets provider: passphrase; **the passphrase lives in OpenBao**, fetched at
  deploy time with the `bao` CLI (`bao-login` userpass, then
  `bao kv get -mount=secrets -field=passphrase pulumi/state`), never in code,
  env files, or chat — the same pattern as the fork's registry-secret sync.
- **Distribution pattern (decided 2026-12-28)**: OpenBao is the master vault;
  CI consumes values as **GitHub `production` environment secrets** (never
  repo-level, never job-level `env:`), mirrored from OpenBao at bootstrap and
  on rotation. The runner never calls OpenBao. Non-secret config (S3 endpoint,
  bucket, region) are repo **variables**. State backend is S3 (`secrets/pulumi/s3`
  holds the access keys — OpenTofu state, by contrast, stays in Openship's
  native http backend; Pulumi has no http backend). **End-state:** §10 —
  Openship serves Pulumi state itself over an S3-compatible endpoint, and the
  broker credential retires.
- The weather pilot keeps its existing OpenTofu stack untouched; Pulumi runs a
  **separate** project (`weather-apis-pulumi`) rather than importing, avoiding
  a dual-tool cutover. Both tools manage different projects — never the same
  project from two tools.

## 6. CI pilot

Port the weather deploy as a Pulumi **TypeScript** project in
`php-interview-prep/deploy/pulumi/`:

- Same four services, same registry images, same hostnames — but a separate
  project name (`weather-apis-pulumi`) during evaluation so both stacks can
  coexist and be compared before we pick a winner.
- CI runs `pulumi install` (fetches the plugin + generated SDK), `pulumi preview`
  on PRs, `pulumi up --yes` on merge — mirroring the current OpenTofu workflow
  shape (`deploy.yml`).
- Secrets via `pulumi config set --secret` instead of TF_VAR environment
  variables; the OPENSHIP_TOKEN stays an environment secret either way.

## 7. Delivery phases

### Phase 0 — spike (2026-12-28): PASSED

Built the provider binary and consumed it directly (`pulumi package add
terraform-provider`) from a scratch TypeScript project. Live on production:

- Service created (`svc_ZTqTfsZMpsTK-tuM`), read back via API, destroyed and
  verified gone — full CRUD in 24s create / 1s destroy.
- Protocol compatibility: the OpenTofu plugin-framework binary speaks Pulumi's
  protocol as-is. Binary must be named `terraform-provider-openship`.
- Config keys arrive camelCase in Pulumi (`organizationId`), mapped back by the bridge.
- **Finding**: the CI token is project-scoped — creating a NEW project was
  refused by the permission model with the `*` placeholder (working as
  designed). Project-create leg needs an org-scoped token; service CRUD needs
  nothing more.
- **Finding**: `environment` values land UNENCRYPTED in Pulumi state — the TF
  schema deliberately keeps them non-secret ("explicitly NON-secret
  environment variables"). Fix belongs in the bridge, not the TF schema.
- Findings fed §3: the `Secret` marking is in the bridge (see below) and works
  (verified: encrypted in Phase 1's state).

### Phase 1 — bridged provider (2026-12-28): BUILT, LIVE-VALIDATED

`pulumi/` module inside `terraform-provider-openship` (single Go module — the
bridge imports `internal/provider` directly, zero version skew):

- `pulumi/provider/info.go` — `ProviderInfo` (pf shim, tokens, `Secret` marking
  on `environment`, `GitHubOrg=liodali` so tfgen looks for docs in our repo).
- `pulumi/provider/cmd/pulumi-resource-openship/` — the plugin (embeds
  schema.json); `pulumi/cmd/pulumi-tfgen-openship` — the schema generator.
- `pulumi/Makefile` — the pipeline: `schema` (tfgen schema → inject version →
  stage for embedding) → `sdks` (nodejs/python/go) → `plugin`. `all` does all.
- Bridge version pinned: `pulumi-terraform-bridge/v3 v3.146.0`. Modern-bridge
  notes: `ReplaceOnChanges` is gone — replacement derives from the TF schema's
  `RequiresReplace` (our provider already sets it on `server_id`); language
  overlays are `JavaScriptInfo`/`PythonInfo`/`GolangInfo`; SDK languages read
  `provider/cmd/pulumi-resource-openship/schema.json` relative to the CWD
  (tfgen language runs happen from `pulumi/`).
- **Rust**: skipped by decision — no official Pulumi support (tfgen targets
  are [nodejs|python|go|dotnet|java]; the `pulumi-rust` SDK is experimental
  only). The `sdk/schema/schema.json` artifact still ships with every release:
  it is the package schema (docs, inspection, any future schema-driven
  consumer).
- Live validation on production from a scratch TS project using ONLY the
  bridged plugin: service created + destroyed cleanly (23s/3s); state
  encrypted (`environment` values absent from state file — the §3 Secret
  marking verified); plugin fetch honored `pluginDownloadURL`
  (`github://api.github.com/liodali/terraform-provider-openship` → 404 for the
  unreleased version, exactly the distribution path we want once released).

Remaining for a v0.6.0 release: attach the plugin + schema + SDKs to the
release pipeline alongside the OpenTofu binary (GPG-signed), then Phase 2.

### Phase 2 — CI pilot on the weather stack (planned, 1 day)

- Pulumi TS project + workflow as in section 6; one clean create/update/destroy
  cycle against production.

### Phase 3 — polish (as needed)

- Custom name mappings where defaults are ugly, doc examples per resource,
  `pluginDownloadURL` automation, decision on npm-mirror SDK publishing.

## 8. Risks and mitigations

| Risk | Mitigation |
|---|---|
| Bridge quirks around defaults/plan-modifiers change TF semantics | Phase 0 spike observes real behavior before any commitment; the TF provider remains the source of truth either way |
| `server_id` immutability must be replace, not in-place update | Explicit `ReplaceOnChanges` in the mapping; tested in acceptance |
| Secrets leaking into Pulumi state unencrypted | Mark sensitive fields in `SchemaInfo`; verify encrypted in Phase 0 |
| Plugin distribution friction without the Pulumi registry | `pluginDownloadURL` to our release channel; fallback manual `pulumi plugin install --file` |
| Two tools, one project = double ownership | Rule enforced in CI: a project is managed by exactly one stack; separate project names during evaluation |

## 9. Decisions (locked by owner, 2026-12-28)

1. ~~Spike first, or commit to Phase 1 now?~~ **Both — done.** Phase 0 passed;
   Phase 1 built and live-validated the same day.
2. **Language surface**: TypeScript, Python and Go from day one. Rust skipped
   (2026-12-28): no official Pulumi support.
3. **Repo layout**: `pulumi/` module inside `terraform-provider-openship`.
   Built there.
4. **State backend**: our S3 + passphrase, passphrase stored in OpenBao via the
   `bao` CLI (§5). Nothing exposed in code or chat.

## 10. Option 2 (end-state): Openship as the Pulumi state backend

The same arc OpenTofu already has: the fork's `/api/tofu-state` HTTP backend
means OpenTofu CI needs only the project token — no external credentials.
Pulumi lacks an HTTP backend, but its S3 backend needs exactly **four S3
operations** (Pulumi docs, diy-backend): `ListBucket`, `GetObject`,
`PutObject`, `DeleteObject` — locks are ordinary objects written and deleted
under the bucket's `.pulumi` prefix (no DynamoDB). That is a small, buildable
wire surface, and it lets Openship itself be the "S3".

### Wire protocol (S3 REST subset, driven by the Pulumi CLI)

| Request | Meaning for state |
|---|---|
| `GET /<bucket>?list-type=2&prefix=…` | enumerate stacks + locks |
| `GET /<bucket>/<key>` | read `meta.yaml`, stack state, lock files |
| `PUT /<bucket>/<key>` | write state, history, lock files |
| `DELETE /<bucket>/<key>` | release locks, remove stacks |

Pulumi addresses it as `pulumi login 's3://openship/proj_xxx'` with
`AWS_ENDPOINT_URL_S3=https://api.openship…/s3` — bucket `openship`, the
project id becomes the path prefix, so every object key is naturally
project-scoped.

### Authentication — SigV4 with revocable, per-project credentials

Pulumi signs requests with SigV4 using the configured access/secret pair.
Map: **access key id = project id**, **secret = an issued state credential** —
a per-project secret the operator mints via
`/projects/:id/pulumi-state-credentials` (project:write; shown exactly once).
Each credential is revocable and expirable: it is stored both hashed
(identity) and encrypted (the instance AES cipher), and the wire layer
verifies a request only against the project's **active** credentials — so
revoking or expiring one makes the very next request fail closed. The server
recomputes the SigV4 signature (~50 lines with node crypto: canonical request
→ string to sign → HMAC chain) against the decrypted candidates and rejects
anything else. No keys stored in repos, no OpenBao on the runner; the OpenBao
S3 broker (Option 1) retires when this ships.

### Wire detail: CopyObject

Checkpoint backups are S3 `CopyObject` calls — a PUT with `x-amz-copy-source`
and no body. The server copies the source object's bytes server-side (same
project only) and returns the `CopyObjectResult` XML; treating it as an empty
PUT would silently write zero-byte history.

### Storage

DB blobs via a `repos.pulumiState` repository — the exact pattern
`repos.tofuState` already uses (`getState` / `updateState` / `deleteState` +
lock rows). Objects keyed `(projectId, key)`; the four operations are CRUD
against those rows, formatted as S3 REST responses (XML list payload, ETags).

### Scope guards

- Only the four operations; nothing that mutates projects or credentials.
- Path scoping enforced below the auth layer: a project token can never touch
  another project's objects, even with a hand-built request.
- `mcpExcluded` like tofu-state — machine protocol, never a user operation.
- Versioning: keep the last N state blobs per stack (Pulumi history already
  does this client-side; server-side retention is a follow-up).

### Phases

1. SigV4 verify + GetObject/PutObject/DeleteObject against DB rows; pass the
   existing spike program against it (`pulumi login`, `up`, `destroy`).
2. ListBucket (stack enumeration) + lock objects; concurrent-up test.
3. Release docs: `pulumi login` one-liner, endpoint variable, token minting
   via the CLI (`openship api --local -X POST /tokens` as established).

## References

- Bridge guide for plugin-framework providers: `docs/guides/new-pf-provider.md`
  in `pulumi/pulumi-terraform-bridge`.
- "Any Terraform provider": `pulumi package add terraform-provider` — local
  packages + parameterized providers (pulumi/docs).
- Existing TF provider: `~/DevOps/terraform-provider-openship` (v0.5.1);
  registry shim `docs/registry-shim.md`; resource docs `docs/resources/*.md`.
