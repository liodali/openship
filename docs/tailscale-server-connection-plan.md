# Tailscale server connection implementation plan

Status: implemented on the fork (`feat/tailscale-server-connections`); connection-only
MVP slice shipping in `2.1.2-fork.2`. Upstream contribution (section 15) stays at
the end, after the fork release is tested.
Created: 2026-12-13.
Reviewed: 2026-12-24 against `2.1.2-fork.1` (`4a90db69c`).

## 0. Delivery status — fork.2 slice (2026-12-24)

### Phase 1 spike: PASS — no infrastructure changes needed

The production controller host is already tailnet-joined, with tagged peers
enrolled. Verified live:

- API container → tailnet peer SSH banners received on all three peers
  (rootless Podman + netavark routes the host's tailscale0 correctly; the
  image ships no curl/nc/bun on PATH, so early curl probes were false
  negatives — `node -e` net probes are the reliable in-container test).
- MagicDNS resolves inside the API container (FQDN and short names).

### Phase 2+3: connection-only MVP implemented

- `connectionNetwork: "default" | "tailscale"` through contracts, DB
  (additive migration `0277_server_connection_network`), core validation
  (`normalizeSshConnectionNetwork`, combination checks), dedicated
  `resolveTailnetHost` (100.64.0.0/10 + Tailscale ULA `fd7a:115c:a1e0::/48`
  only; loopback/metadata/other-private/public refused; rebind-refusing DNS),
  `buildSshConfig` tailnet pinning (self-host only; cloud mode returns
  `TAILSCALE_CAPABILITY_UNAVAILABLE`), reachability probe pinning, SDK/CLI
  passthrough (`server add --connection-network`, `server test-connection`),
  dashboard Network selector + connection card + 10-locale strings, and the
  Contabo guide-only directory shortcut (no infrastructure-catalog entry — no
  invented MTU/private-network capability, no implied VM provisioning).
- Diagnostics reuse existing codes (`unreachable`, auth failures) per the
  plan's "use existing equivalent codes where available".

### Shipped in fork.2

`2.1.2-fork.2` — connection-only MVP, released and deployed; the additive
field proved compatible with the OpenTofu provider (`plan` → no changes).

### Next slice: account connection + machine picker

The fork.2 form offered Tailscale only as a "Network" sub-option under Direct
SSH and still required typing a tailnet address. This slice makes Tailscale a
first-class choice and lets an operator pick a machine instead:

- **Connection selector** offers SSH / Tailscale / Cloudflare Access. The
  choice maps to the stored transport + network pair in ONE place
  (`sshSettingsForChoice` / `connectionChoiceFor` in core), so a form, an
  editor and a list row cannot disagree. The first-run wizard does not offer
  Tailscale: it runs before any account can be connected.
- **`tailscale` credential** in the shared credential registry — a new
  `network` capability, deliberately not `server` (that means an account that
  can provision VMs). One way in: an OAuth client (recommended: never expires,
  scoped to device reads) or a personal API access token. The client secret
  and token sit in the existing encrypted envelope; no migration.
- **Read-only tailnet inventory**: `GET /system/tailscale/devices` and
  `/devices/:id` (admin only, self-hosted only). Listing is all it does —
  no enrollment, no policy. A 1-hour OAuth access token is exchanged on demand
  and held in memory only; the inventory is cached 30s per credential.
  The controller's own identity is read through the host channel and cached an
  hour; a cold or refused read marks nothing and retries in five minutes.
- **Machine picker** in the form: online first, already-registered machines
  marked, and the notes worth having BEFORE a failed test — offline, incoming
  connections blocked, and native Tailscale SSH owning port 22 (read from the
  full device record on selection, because the list response omits it). The
  machine the controller itself runs on is identified by reading the host's own
  Tailscale state through the host channel (best effort; cached an hour): it is
  shown as "current", dimmed and not selectable — deploying to the controller
  goes through the local connection, never SSH.
- A listed machine is never proof of reachability. The address it hands over
  still goes through `resolveTailnetHost` and the normal SSH credential and
  host-key checks when tested or dialed.

Native Tailscale SSH stays out: the API container has no Tailscale inside it by
design, and the controller's own health check flags SELinux as possibly
breaking it. Assisted enrollment (phase 4) and provider-created destinations
(phase 5) remain separate slices.

### Delivered: Tailscale SSH — sign-in by tailnet identity

Section 10 assumed native Tailscale SSH needed its own executor because the
`tailscale ssh` client would have to run on the controller host. That was wrong,
and the cheaper design is also the better one. **Tailscale SSH is something the
server does**: the destination's `tailscaled` takes over port 22 on its tailnet
address and decides by tailnet identity who may log in as which user. Any SSH
client can connect, including Openship's existing `ssh2` executor, which with no
credential configured offers only SSH's `none` method.

So Tailscale SSH is an authentication method (`sshAuthMethod: "tailscale"`), not
a transport:

- **No credential is stored or sent.** `buildSshConfig` sets `tailscaleSsh` and
  fixes the port to 22 — the only port Tailscale SSH listens on, whatever the
  machine's ordinary sshd uses. A stale key from an earlier method is cleared.
- **Validation** at save time and at the sink: it requires the Tailscale
  connection, direct transport, no jump host, and port 22.
- **The policy is the tailnet admin's.** Tailscale's default SSH rule only
  covers a member's own devices after a browser check, so tagged servers need an
  explicit `accept` rule; a `check` action needs a browser approval Openship
  cannot give. Openship never edits the policy.
- **A refusal is reported in the server's own words.** Tailscale SSH answers a
  connection the policy does not allow by sending the reason as an SSH banner
  and closing, with no error. The connect path now reads that banner and names
  the policy instead of advising a firewall fix.
- **Reachability proves the handshake.** The Tailscale SSH server completes TCP
  and key exchange even when it refuses the login, so a TCP probe would call a
  refused server reachable; these rows are probed with a real command.
- **The controller's tailnet identity is an operator credential — keyed on the
  NETWORK, not on a label.** It sends nothing, so what gets signed in is the
  control plane's own tailnet membership. Reaching a tailnet address rides on
  that membership already, so every Tailscale connection is the operator's to
  allow, whatever authentication it declares. A first version keyed the gate on
  the `tailscale` authentication label; a Tailscale connection declared as
  "password" with any value attached walked straight past it.
- **…and it is enforced at the dial.** `buildSshConfig` marks a connection with
  the same predicate that admits it when saved. A connection without the mark
  cannot end up on a tailnet address: a literal is refused, a name is resolved
  and refused if any answer is on the tailnet, and the address that was checked
  is the one dialed. Other private networks are deliberately untouched — an
  organization that does not own the box keeps the access it always had.
- **Nothing is offered only where nothing is meant.** ssh2 asks every server to
  authenticate it with nothing before trying the configured password or key. A
  Tailscale SSH server says yes, signing in the controller's identity without
  ever seeing that credential. So every connection that is not an explicit
  Tailscale SSH one presents its real credential first.
- **Only the organization that owns the box may use it** — the same gate as the
  operator's agent and Cloudflare tunnel identity — and it is never lent to
  another organization, including through a server-backed backup.
- **Backups follow the server.** A server that backs up to itself over SFTP
  keeps working after the switch: the hydration marks the destination as signing
  in by tailnet identity, and the adapter connects with nothing to decrypt.
- **Three guards required a credential.** The executor's constructor, the Docker
  transport and the backup hydration each refused a config with no key and no
  password. A server could be saved but never reached, and the test that should
  have caught it mocked the connectivity check one layer above the first guard.
  Tests for this path now fake only the socket and run the real factory and
  executor.

Prerequisites on the tailnet, both the operator's: an SSH rule with action
`accept` for the controller's identity, and Tailscale SSH enabled on the target
(`tailscale set --ssh`). Verified live before the policy change: from inside the
API container the handshake reaches the auth step and the server answers
"tailnet policy does not permit you to SSH to this node" — so everything up to
the policy is proven. After the rule landed on a real tailnet (tag-based:
`src: tag:contabo` → `dst: tag:ovh`, `users: rocky`), the full read-only probe
passed from inside the API container with no credential sent: commands as the
requested user, passwordless sudo, exit codes and stderr, a streamed upload,
SFTP write and remote extract, the Docker API over the exec channel, a PTY
terminal with resize, and direct TCP forwarding.

Validated against a real machine once the tailnet allowed it — from inside
the production API container to a tagged server, with no credential sent. All
of it passed: signing in by tailnet identity; running commands as the
requested user with passwordless sudo; exit codes and stderr; streaming bytes
into a command; an SFTP write with a remote extract; the Docker API over the
exec channel (`dial-stdio`, HTTP 200); an interactive shell with a PTY and a
window resize; and direct TCP forwarding. One lesson from the run: request the
terminal the way `SshExecutor.openShell` does — a PTY requested with a false
window is accepted and then never answers, which reads exactly like a server
that refuses terminals.

The rule that made it work, since the first one offered did not match
anything: the rule has to name the tags the machines really carry. A tagged
source is identified by its tag, not by a user's membership, so
`autogroup:member` never covers the controller — for the installation this
was built on, `src: tag:contabo`, `dst: tag:ovh`, `users: rocky`, action
`accept`. The tag was verified with `tailscale status --json` (each peer's
`Tags`), not read off a column heading in `tailscale status`, which shows a
generic marker for any tagged device.


## 1. Objective

Add an explicit Tailscale option to Openship's Add Server flow so operators can
manage and deploy to connected servers over a private tailnet. Keep one Openship
controller and reuse the existing SSH executors, runtime adapters, deployment
pipeline, discovery, and TLS lifecycle.

New destinations should remain selectable by server ID in the OpenTofu provider.
Selecting a server must not require OpenTofu to join its runner to the tailnet:
Openship is the component that connects to the destination.

### Current provider capabilities (reviewed before implementation)

The current provider directory distinguishes provider branding/connection guides
from accounts that can inventory or provision VMs. The Tailscale plan must use the
actual capability, rather than assuming a listed provider has a compute adapter.

| Current surface | Verified capability | Tailscale integration point |
| --- | --- | --- |
| OVHcloud | SSH connection guide leading to the shared server form | Connect an existing OVH machine; optionally enroll it after verified SSH access |
| Contabo VPS / VDS (planned shortcut) | No Contabo entry, SSH guide, cloud account, or compute adapter in this checkout | Add an existing-server guide for both products; use direct SSH or ordinary SSH over Tailscale |
| AWS, Azure, Google Cloud | Account-backed VM inventory and creation | Reuse inventory/provisioning ownership, then select or establish management connectivity |
| Oblien | Authorized VM/Cloud connection path | Keep its existing runtime/grant flow; do not require Tailscale or rewrite it into an SSH server |
| Cloudflare | Worker destination and existing Access transport | Not a VM enrollment target merely because it appears in the provider directory |

Evidence in this checkout:

- `apps/dashboard/src/components/servers/ssh-server-providers.ts` includes OVH in
  the guide-based SSH providers, and the Add Server page branches between those
  guides and `VM_COMPUTE_PROVIDERS`.
- `packages/core/src/compute/destinations.ts` defines VM providers as AWS, Azure,
  and GCP. `packages/core/src/providers/accounts.ts` has no OVH cloud account.
- `cloud-account-flow.test.tsx` explicitly expects OVH's **SSH Connection** badge.
- Contabo is absent from the infrastructure catalog and guided SSH directory.
  Adding a provider shortcut must not imply API-backed provisioning capability.
- `packages/db/src/schema/servers.ts` now records `sourceMachine` as read-only
  discovery provenance, and stores Oblien credential/VM bindings separately.

Therefore, **OVH + Tailscale is a supported product goal for an existing server**;
creating OVH VMs inside Openship is a separate adapter project. Do not invent OVH
inventory, VM ownership, or a fake `sourceMachine` binding to make enrollment work.
Provider-hosted creation remains capability-gated if an OVH adapter is added later.

### Revised delivery target

Deliver two increments: first connect an already enrolled server, then offer
assisted enrollment of an existing server using verified SSH and an explicit
installation action. The existing provider directory should lead into both flows.
Follow with provider-created VM integration using current durable compute
operations; native keyless Tailscale SSH remains a separate capability gate.

## 2. Distinguish network access from SSH authentication

| Mode | Network | Authentication | Scope |
| --- | --- | --- | --- |
| Existing SSH | Existing reachable network | Existing SSH key/password/agent | Preserve |
| SSH over Tailscale | Tailscale address or MagicDNS name | Normal SSH credentials | MVP |
| Native Tailscale SSH | Tailnet | Tailscale identity and SSH policy | Separate follow-up |
| Cloudflare Access | Existing Cloudflare transport | Existing supported SSH configuration | Preserve |

At the network level, ordinary SSH can use a reachable Tailscale address. The
current API does not universally allow it: `buildSshConfig` and reachability checks
use public-only DNS/IP pinning for customer or host-key-pinned connections. The
implementation must add an authorized tailnet-specific resolution policy before
claiming support on those paths, while reusing the existing SSH executors.

Native Tailscale SSH is different: enabling it intercepts tailnet SSH traffic on
port 22. It has separate authorization rules and must not be presented as normal
key-based SSH. Native SSH also assumes port 22, and tagged-device automation
cannot rely on interactive check-mode authentication. See the
[Tailscale SSH documentation](https://tailscale.com/docs/features/tailscale-ssh).

The MVP must explain this distinction. If native Tailscale SSH is enabled on the
destination's port 22, an operator needs a separately configured ordinary SSH
endpoint for the MVP or must wait for the native mode. Do not silently disable
Tailscale SSH or change the destination's SSH configuration.

## 3. MVP scope

- Add a Tailscale management-network choice when adding/editing a remote server.
- Accept a tailnet IP or fully qualified MagicDNS hostname, SSH user, port, and
  existing SSH credentials.
- Connect using existing executors and preserve SSH host-key verification.
- Validate connection readiness from the actual controller execution environment.
- Document a supported setup for the existing rootless Podman installation.
- Provide actionable connection-test results without starting installations.
- Preserve existing direct SSH, Cloudflare Access, jump-host behavior, and server
  ownership boundaries for records not using the new mode.
- Verify deployment, command execution, file transfer, logs, terminal access,
  Docker-compatible API tunneling, discovery, and TLS maintenance over the path.
- Preserve management-network metadata through API, SDK, CLI, export/import, and
  server data-source reads in the OpenTofu integration.
- Reuse provider shortcuts, including OVH, and add Contabo VPS/VDS to the shared
  SSH/Tailscale connection form.
- Add assisted enrollment as the next delivery slice: the operator explicitly
  installs/enrolls Tailscale through an already verified SSH connection. A failed
  enrollment must not prevent use of that original connection.

Out of scope initially: native Tailscale SSH, OVH/Contabo VM provisioning, automatic
policy editing, implicit enrollment while browsing/saving a form, automatic
public-SSH fallback, exit nodes, subnet router management, installing a second
controller, workload networking, and replacement of the existing private-network
or cluster architecture. Credential-backed enrollment is planned below; a general
OAuth device picker is optional follow-up work.

## 4. Supported topology

```mermaid
flowchart LR
    U[Dashboard / CLI / OpenTofu] --> A[Openship API]
    A --> H[Controller host's supported Tailscale route]
    H --> T[Target tailnet address]
    T --> S[Target ordinary SSH server]
    S --> R[Existing runtime and edge]
```

### First supported deployment: host-managed Tailscale

The operator joins the controller host and target servers to the intended tailnet.
The API container must actually be able to route to the target, and must resolve
MagicDNS names if they are used. A successful connection from a laptop, or from
the controller host's shell, does not prove that the API container can connect.

Validate the current rootless Podman network path first. Test from inside the API
container with its production DNS/network settings; do not assume the host's
MagicDNS configuration is inherited. An explicit tailnet IP is an acceptable MVP
alternative when container DNS is not configured for MagicDNS.

This mode does not require the API container to own a Tailscale node or receive a
Tailscale auth key. Do not add blanket privileges, a writable host daemon socket,
or broad networking capabilities to the API merely to expose the new selector.

### Optional later topology: controller Tailscale sidecar

Evaluate a separate Tailscale sidecar only if host networking cannot meet the
deployment requirements. Persistent node identity/state must survive container
recreation. Target servers must use stable, separately enrolled node identities.
Do not bake keys or node state into images. Container authentication and state
settings are described in [Tailscale's container parameters](https://tailscale.com/docs/features/containers/docker/docker-params).

Userspace Tailscale offers a SOCKS5/HTTP proxy rather than automatically installing
an ordinary TUN route. Openship's raw TCP SSH clients do not automatically use it.
A sidecar/proxy mode therefore requires an explicit dialer and integration tests
for every SSH/runtime path; setting `HTTP_PROXY` is not a solution for SSH. See
[userspace networking](https://tailscale.com/docs/concepts/userspace-networking).

## 5. Data and connection model

### Proposed additive field

Introduce `connectionNetwork: "default" | "tailscale"`, defaulting to `default`.
This is a proposed name, not an existing API field.

Keep `sshTransport: "direct" | "cloudflare"` unchanged for the MVP. Tailscale is
the network layer; ordinary SSH still uses the direct SSH executor. A Tailscale
selection maps to `connectionNetwork = "tailscale"` and `sshTransport = "direct"`.
Reject unsupported combinations with Cloudflare Access or a jump host in the new
mode until their routing and identity semantics are explicitly implemented.

The dashboard can present three clear choices—SSH, Tailscale, Cloudflare Access—
without turning a network preference into a new low-level SSH authentication mode.
Centralize this UI-to-contract mapping so callers and editors cannot disagree.

Existing records remain valid with the default. Do not automatically convert any
address in `100.64.0.0/10` into a Tailscale connection: an address alone is not proof
of membership, route selection, peer identity, or authorization.

### Database and compatibility

- Add the field to the shared server contracts, persistence, views, and snapshots.
- Use an additive migration/backfill to the current behavior. No credential rewrite
  or address migration is required merely to introduce the feature.
- Validate combinations both when saving configuration and at the connection sink.
- Old clients that omit the new field on update must not reset an existing value.
- New clients against older servers must detect unsupported capability rather than
  silently claiming the connection is Tailscale-validated.
- Retire affected pooled executors when a saved address/network setting changes;
  in-flight work must not silently follow a changed host to another destination.
- Preserve stable physical-host/port-claim identity when public and tailnet
  addresses refer to the same machine. Reuse existing verified identity machinery;
  do not merge hosts based solely on matching labels or guessed addresses.

### Provider provenance and connection ownership

Keep these identities separate:

- Infrastructure provider and cloud credential: where the machine lives.
- `sourceMachine`: provider-discovered provenance, not permission to delete the VM.
- Compute destination: an Openship-created VM and its existing lifecycle authority.
- Tailscale connection/profile: the organization-authorized network used to manage it.
- SSH host key/physical target: the machine identity actually verified when connecting.

Do not change `sourceMachine`, compute resource IDs, or VM lifecycle ownership when
switching management to Tailscale. Preserve the same Openship server ID. A
Tailscale device ID or provider IP alone does not prove that two endpoints are the
same machine; compare the pinned SSH host key and the existing verified target
identity before switching, and stop on a mismatch.

Provider inventory currently verifies `vm.sshHost === submittedHost` in
`verifyDiscoveredHost`. It cannot accept a tailnet address as a silent replacement
for the provider-reported address. First verify the selected VM through its
existing trusted path, then attach the separately verified tailnet endpoint to
that same server. Binding a peer with no bootstrap route needs an independent
trusted identity proof and is not implied by a matching name or tag.

### Authorized tailnet resolution

`buildSshConfig` and `diagnoseReachability` currently call `resolvePinnedHost` with
its default public-only policy. Private tailnet addresses are consequently refused
on guarded customer/pinned connections even when networking is otherwise ready.

Implement a dedicated, shared resolution path for trusted tailnet connections.
Require an operator-approved connector/profile and authorized destination mapping;
pin the actual dial IP on every reconnect and retain SSH host-key verification.
Do not treat `connectionNetwork = "tailscale"` as a user-controlled bypass, pass
`allowPrivate = true` for arbitrary hosts, or relax the public validator globally.
Tests must reject loopback, link-local/metadata addresses, unrelated private hosts,
DNS rebinding, and peers outside the approved organization/connector scope.

Start with the self-hosted installation owner's approved tailnet. Hosted/multiple
organization support requires a connector/peer access boundary first: one process's
ability to route into a tailnet is not authority for every organization to use it.
When no supported connector/authorization exists, return a capability error rather
than using the controller's broader private-network access.

### Management address versus application address

Keep the private management endpoint distinct from public ingress addresses,
internal service addresses, and cluster/network attachments. Audit every caller
that derives DNS, URLs, routing targets, or certificate expectations from
`sshHost` before enabling this mode.

Using a Tailscale management address must not publish that address as the public
DNS target for an application. Reuse the authoritative ingress-address setting if
one exists; otherwise define an explicit ingress address/strategy as a backend
prerequisite. Preserve existing behavior for private-only applications.

This feature does not automatically make applications public or tailnet-only. It
also does not create cluster connectivity or a storage network. Keep this boundary
aligned with [the existing private-network plan](self-hosted-clusters-and-private-networking.md).

## 6. Dashboard workflow

1. Select **Tailscale** in Add Server.
2. Show prerequisites: controller reachability, target enrollment, policy allowing
   the intended management connection, and an ordinary SSH endpoint for MVP.
3. Enter tailnet address/MagicDNS FQDN, SSH port, user, and SSH credentials.
4. Show the difference between the private management endpoint and application
   ingress when application hosting requires a separate address.
5. Test connectivity through the same executor used by production operations.
6. Show a bounded result: resolution, TCP/SSH access, host identity, authentication,
   and runtime availability. Saving/registering does not imply runtime installation.
7. Save the server, or use existing component setup after successful connection.

A saved Tailscale connection retains its selected mode and addressing when edited.
For disconnected peers, display the last successful observation and its age rather
than labeling cached results as live connectivity. Local/control-plane and managed
Cloud server restrictions must still apply.

Follow the dashboard design guide and translate new strings across the supported
locales. Do not expose implementation choices such as SSH library selection as
questions in the user-facing flow.

### OVH, Contabo VPS/VDS, and other existing-server onboarding

1. Choose **OVHcloud → Connect existing**, **Contabo → Connect existing VPS/VDS**,
   or the existing generic SSH form. Direct SSH remains available without Tailscale.
2. Select **Tailscale** independently of the infrastructure provider.
3. If already enrolled, enter the peer endpoint and ordinary SSH credentials, then
   verify it from Openship. Provider-console access or an API token is not needed
   merely to connect to an existing OVH or Contabo machine.
4. If not enrolled, offer **Set up Tailscale on this server** only after verifying
   the current SSH endpoint and required host-administration permissions.
5. Choose an authorized organization-owned Tailscale profile. Enrollment is an
   explicit action, with progress and a recoverable operation ID.
6. Install/verify Tailscale, enroll the intended peer, and test that peer from the
   controller environment. Confirm the same machine/host key before switching.
7. Commit the new management endpoint only after verification, preserving the
   original endpoint as recovery metadata. Using it again requires an explicit
   operator action, not an automatic public fallback after a connection failure.

The UI should show **Already on Tailscale** and **Set up Tailscale** as simple
choices. It must not advertise OVH/Contabo VM creation until there is an actual adapter.
Provider switching, form rendering, credential verification, and dry runs must not
install software, mint enrollment keys, or change tailnet policy.

### Contabo-specific scope

- Support existing **Linux VPS and VDS** through the same SSH executors. Product
  type is onboarding guidance, not a new runtime adapter or separate server ID.
- Add Contabo branding, an official SSH setup link, and an **SSH Connection**
  capability badge. Audit `InfrastructureProviderId` consumers before extending
  the catalog: the current directory derives from infrastructure/network entries.
  Agree whether to extend that model or separate connection-guide metadata; do
  not invent private-network/MTU capabilities just to display a provider tile.
- Offer **SSH** and **SSH over Tailscale** independently of VPS/VDS selection.
  For an enrolled server, accept its authorized tailnet IP/MagicDNS endpoint and
  existing SSH credentials. Otherwise use the explicit assisted-enrollment flow.
- Let the operator supply the real SSH username/port/key. Do not assume `root`:
  Contabo documents different defaults for custom images. Preserve the existing
  credential model and validate required sudo permissions before installing.
- Validate on disposable supported Linux hosts, including an Ubuntu/Debian-family
  image and Rocky Linux. Check rootless Podman, TUN availability, host firewall,
  SELinux where enabled, and actual API-container routing. Report prerequisites;
  do not disable SELinux or alter firewall/SSH exposure automatically.
- Do not require Contabo API credentials, provision/resize/delete instances, or
  import provider ownership for this scope. Removing a connection does not delete
  the VPS/VDS. Keep public ingress separate from the tailnet management address.
- Keep password-based initial access, if supported by the existing form, within
  its current secret handling; do not copy initial passwords or join keys into
  examples, logs, cloud-init, or provider metadata.

### Account-provisioned VM onboarding

For AWS/Azure/GCP, reuse the existing **Create a VM / Connect existing** flow and
its operation ownership. Offer the Tailscale management choice as an additional
connection step, not a second VM resource or controller.

Today `MachineObservation` returns a ready `ip`/host key, compute reconciliation
requires that IP to be public, and subsequent passes compare it with
`server.sshHost`. Merely overwriting `sshHost` with `100.x` would fail ownership or
identity checks during later reconcile/resize operations. Adapter readiness probes
may also keep using the provider's original address.

Keep provider-observed addressing separate from the chosen management endpoint.
Audit create, inventory attach, retry, resize, power, deletion, and recovery before
supporting a management-path switch on provider-bound rows. Use the existing
revision/lock/recovery design, adding durable enrollment progress where required;
do not start a parallel provisioning loop or remove the ownership checks.

Prefer post-provision enrollment over the already verified bootstrap SSH path.
`machineBootstrap` currently delivers only the SSH public key through cloud-init;
keep long-lived Tailscale OAuth/API secrets out of cloud-init, console logs,
provider metadata, destination specs, and request hashes. Tailscale supports
[cloud-init enrollment](https://tailscale.com/docs/install/with-cloud-init), but
private-only first-boot enrollment requires its own secure one-use credential
handoff and identity design before it is offered as a supported path.

## 7. Backend and transport integration

Reuse the current shared connection model:

| Area | Source to audit/change |
| --- | --- |
| SSH settings and validation | `packages/core/src/ssh-options.ts` |
| API contracts and serialization | `packages/contracts/src/servers.ts`, platform server operations/view |
| Provider capabilities / VM kinds | `packages/core/src/compute/destinations.ts`, `packages/core/src/providers/accounts.ts` |
| Provider provenance / inventory / lifecycle | `packages/contracts/src/compute/schemas.ts`, `packages/platform/src/engine/modules/compute/destinations.ts` |
| VM bootstrap | `packages/adapters/src/compute/machine.ts` and provider-specific machine adapters |
| Guarded destination resolution | `packages/core/src/network/outbound-target.ts`, `customer-ssh.ts`, SSH manager |
| Persistence and local-host invariants | `packages/db/src/schema/servers.ts` and related migrations |
| SSH pooling and reachability | `packages/platform/src/engine/lib/ssh-manager.ts` |
| Direct and system SSH executors | `packages/adapters/src/system/ssh-executor.ts`, `system-ssh-executor.ts` |
| Runtime connection forwarding | `packages/platform/src/engine/lib/deployment-runtime.ts` |
| Physical target identity | `packages/platform/src/engine/lib/host-port-target.ts` |
| Local/remote authorization | `self-host.ts`, `box-org.ts`, `operator-ssh-access.ts`, server-access operations |
| Dashboard | Shared server form/connection selector, `ssh-server-providers.ts`, Add Server page and existing provider VM wizard |
| CLI and SDK | `apps/cli/src/commands/server.ts`, `packages/sdk/src/server-client.ts` |

The network choice must not introduce a shortcut around authorization, host-key
checks, command validation, or the existing SSH tuning allowlist. It must not be
encoded as arbitrary `ProxyCommand` shell text.

The connection test and the deployment path must use the same normalized endpoint
and execution context. Avoid a test that succeeds through a special host command
while deployments still use an unreachable raw socket.

For the routed MVP, continue tunneling the container runtime API through SSH.
Do not open an unauthenticated Docker/Podman daemon port on the tailnet. Preserve
existing executor cleanup, connection cooldowns, cancellation, and host-key checks.

## 8. Diagnostics and operational behavior

Use structured diagnostic codes with sanitized messages. Suggested categories:

- `TAILSCALE_NETWORK_UNAVAILABLE`: supported controller network prerequisite absent.
- `TAILSCALE_DNS_UNRESOLVED`: name cannot be resolved in the executor environment.
- `TAILSCALE_PEER_UNREACHABLE`: the configured endpoint cannot be reached.
- `SSH_HOST_KEY_MISMATCH`: the presented host key does not match the saved identity.
- `SSH_AUTHENTICATION_FAILED`: the ordinary SSH credential was refused.
- `SSH_AUTH_MODE_UNSUPPORTED`: the endpoint requires an unimplemented auth mode.
- `RUNTIME_UNAVAILABLE`: SSH works but the selected runtime is not ready.

These are proposed categories. Use existing equivalent codes where available.
Do not claim an ACL denial, expired node key, or offline device from a TCP timeout
alone. Report the failed layer and distinguish a confirmed diagnosis from possible
causes. Optional peer-status observations require an authorized local/API source;
absence of that source must not fabricate a healthy tailnet status.

Do not automatically fall back to the public IP after a private connection fails.
Do not automatically re-enroll peers, change policy, or disable public SSH. Those
are separate, operator-authorized infrastructure actions.

Coalesce simultaneous connection checks. Reuse existing pool/backpressure logic,
bounded timeouts, and cooldowns. Do not create a new watcher, CLI polling loop, or
Tailscale node per request, server refresh, or Terraform apply. Clear timers,
listeners, streams, and pooled resources on failure and shutdown. An extended
reconnect test must check CPU/RSS and descriptor growth given the prior regressions.

## 9. Tailnet identity, credentials, and policy

The operator owns the controller's tailnet enrollment and access policy in the
first delivery slice. Assisted worker enrollment is an explicitly requested
follow-up operation; it does not automatically alter controller membership or
policy. Document a controller identity allowed to reach the intended worker SSH
ports. Tailscale tags are appropriate for machine identities; policy should scope
which devices can reach which workers. See [server setup](https://tailscale.com/docs/how-to/set-up-servers)
and [tag-based device identity](https://tailscale.com/docs/features/tags).

Keep regular SSH credentials separate from Tailscale enrollment credentials. A
Tailscale API credential, enrollment key, or OAuth client secret must never be
saved in an SSH password field or returned through server serialization.

For assisted enrollment, plan an organization-owned Tailscale credential/profile
through the existing encrypted credential architecture. Profile identifiers and
field names remain proposed until the contract design is reviewed.

- Store long-lived service credentials encrypted and pass references through jobs;
  keep Tailscale credentials separate from OVH/provider accounts and SSH credentials.
- Use minimally scoped client credentials to issue short-lived, non-reusable join
  keys for the approved worker tags. Persistent workers must use non-ephemeral
  enrollment and persistent local node state. Tailscale documents programmatic key
  issuance through [OAuth clients](https://tailscale.com/docs/features/oauth-clients)
  and [auth keys](https://tailscale.com/docs/features/access-control/auth-keys).
- Persist enrollment operation ownership and recovered device identity, not raw join
  secrets in broadly readable progress/spec records. Deliver secrets without shell
  interpolation, command tracing, or log capture; remove temporary secret material.
- Serialize enrollment per server/connector and recover from API/worker restarts by
  observing the current peer before issuing another key or joining another device.
- An already enrolled target is not automatically moved into another tailnet or
  re-tagged. Conflicting state is reported for operator resolution.
- Separate listing devices from enrollment, revocation, and policy administration.
  Device approval remains a pending stage unless the operator's policy/key permits it.
- Enrollment failure leaves the existing SSH/server connection intact. Do not delete
  an existing OVH VM or a newly created compute destination merely because the
  optional connection setup failed; show separate VM and enrollment outcomes.
- Record whether Openship enrolled a peer. Removing a server record must not revoke
  shared/external devices. Explicit cleanup must validate organization, connector,
  device, and enrollment ownership and must not broaden VM deletion authority.
- Never log enrollment keys, API/client secrets, secret-bearing authentication URLs,
  or daemon state. Do not place reusable credentials in generated scripts or images.
- Hosted/multi-organization enrollment requires scoped connector isolation; a shared
  API worker's access to a tailnet must not grant access to unrelated tenants.

A device picker is optional convenience after these boundaries work. Device names,
tags, and provider IPs alone are not authorization or proof of VM identity.

Self-hosted coordination compatibility can be evaluated later. Do not promise
Headscale or native-SSH feature parity without an explicit compatibility test.

## 10. Native Tailscale SSH follow-up gate

Only advertise keyless **Tailscale SSH** after a dedicated executor/authentication
path passes the full feature matrix. Do not force a fake SSH password or key into
the existing credential contract to make validation pass.

Specify how the controller obtains its Tailscale identity, verifies the destination,
and invokes the approved client. Reject interactive authentication requirements
for background deployment and monitoring; do not weaken the user's policy to make
automation succeed.

Validate noninteractive exec, exit status, cancellation, SFTP or alternate binary
transfer, PTY/resizing, agent forwarding where required, local and reverse TCP
forwarding, Docker-compatible API bridges, and git credential forwarding. Treat
unsupported features as explicit capability limits. The MVP's ordinary SSH path
remains available where native mode cannot provide those operations.

## 11. OpenTofu integration

The application provider continues selecting an existing Openship server by ID.
Its runner needs Openship API access; tailnet management reachability belongs to
the Openship controller.

- Include connection/network information as computed, non-secret server data where
  useful; do not let an application resource silently change the connection.
- Server registration or enrollment resources are separate future provider scope.
- If users manage Tailscale infrastructure through another OpenTofu provider,
  document the ownership boundary. Openship must not also manage the same device
  enrollment or tailnet policy implicitly.
- Keep dashboard scaling behavior unchanged.
- Coordinate schemas with [the OpenTofu provider plan](opentofu-provider-plan.md)
  without interrupting the current provider work.

## 12. Delivery phases

Before implementation intended for upstream, complete the issue agreement in
section 15. Final branch preparation belongs at the end; feature agreement does
not wait until after implementation.

### Phase 1 — live topology and behavior spike

- Use a disposable worker already joined to the intended tailnet.
- Verify ordinary SSH from inside the production-shaped API container, including
  rootless Podman routing, MagicDNS/IP addressing, host-key verification, sudo,
  runtime commands, and file transfer.
- Check the destination's ordinary/native SSH mode explicitly.
- Audit management versus public-ingress address derivation.
- Record the supported topology and exact prerequisites; do not change production
  credentials, policy, SSH exposure, or enrolled devices to run the spike.

Exit: a documented route works for real deployment primitives, or missing network
capabilities are identified before UI work begins.

### Phase 2 — contracts and backend

- Add the network metadata and compatibility-safe migration.
- Implement validation, authorization preservation, serialization, and diagnostics.
- Confirm all deployment/runtime call paths use the same existing SSH route.
- Add SDK/CLI mappings and behavior tests.

Exit: API/CLI can save/test a connection and safely edit it without regressions or
unexpected host identity changes.

### Phase 3 — dashboard onboarding

- Add the selector, tailored fields/help, and test-result presentation.
- Preserve existing saved configurations and restricted server flows.
- Add localization and form/permission tests.
- Add the Contabo VPS/VDS guide and capability badge using the agreed catalog
  model; verify that both SSH choices use the shared existing-server flow.

Exit: a user can add a disposable Tailscale-connected server from the dashboard
and deploy a sample image without opening the runtime API or changing public SSH.

### Phase 4 — assisted enrollment for existing servers

- Add encrypted Tailscale profiles and a durable, per-server enrollment operation.
- Use verified SSH and explicit installation consent for OVH, Contabo VPS/VDS,
  and generic existing-server flows.
- Add approval/key-expiry/conflict states, restart-safe retry, secret redaction, and
  identity-checked management switching.
- Keep an operator-controlled recovery path and distinct device/VM ownership.

Exit: an operator can enroll a disposable existing OVH or Contabo server without manually
copying a join key, and a failed/retried operation creates no duplicate peer or
server record and preserves the original connection.

### Phase 5 — provider-created destinations

- Separate provider/public addresses from selected management addresses in the
  existing compute contracts and readiness/identity checks.
- Reuse current provider bootstrap keys, host-key provenance, revisions, locks,
  and durable recovery; enroll after verified provisioning.
- Verify create, attach, reconcile, resize, power, remove, and retry with the
  Tailscale path on a supported AWS/Azure/GCP disposable VM.
- Treat future OVH/Contabo provisioning adapters as separate work; do not label them present.

Exit: a Tailscale-enabled compute destination survives ordinary lifecycle operations
without losing provider ownership, resetting management to a public address, or
misclassifying its own tailnet address as an identity change.

### Phase 6 — pilot and release

- Release the connection-only slice independently if enrollment is still under test.
- Exercise lifecycle, restart, network loss/recovery, key/device approval/revocation,
  and recovery after optional enrollment failure.
- Run prolonged repeated checks and deployments while monitoring CPU/RSS/fds.
- Publish supported topologies, provider capability boundaries, troubleshooting,
  and rollback steps. Pilot one noncritical worker before expanding.

Exit: the acceptance matrix for the advertised slice passes and existing
SSH/Cloudflare/authorized VM connection paths remain valid.

### Phase 7 — optional native SSH and expanded networking

Native keyless authentication, controller sidecars, multi-tailnet isolation, cloud-init
secret handoff, and policy administration each require their own capability gate.
They are not implied by an ordinary-SSH Tailscale connection or assisted enrollment.

## 13. Acceptance matrix

| Scenario | Expected result |
| --- | --- |
| Existing direct/Cloudflare server after upgrade | Same behavior and saved settings |
| OVH directory shortcut | Existing-server SSH/Tailscale flow; no unsupported VM-create offer |
| Contabo VPS and VDS directory shortcut | Both products lead to shared SSH or SSH-over-Tailscale onboarding; no API credential required |
| Contabo already enrolled / assisted enrollment | Both flows verify the actual controller route and preserve the original server identity |
| Contabo supported Linux images | Deployment, sudo, file transfer, and rootless Podman pass; unmet TUN/firewall/SELinux prerequisites are diagnosed |
| Contabo connection removal | Only authorized connection/enrollment cleanup; no VPS/VDS deletion |
| Provider branding versus capability | OVH/Contabo are not fabricated as API-managed compute destinations |
| Pinned tailnet SSH in supported self-hosted mode | Authorized peer/IP pinning works without relaxing global public-host guards |
| Unauthorized private peer / DNS rebinding / metadata IP | Refused by the dedicated resolver policy |
| Provider inventory selects VM then Tailscale | Same verified VM/server identity; provenance preserved |
| Assisted enrollment succeeds | Verified peer attached to the existing server ID |
| Enrollment retry / key expiry / API restart | Observe existing work; no duplicate peer or leaked secret |
| Device approval required | Explicit pending state; no false connection success |
| Target already belongs to another tailnet | Report conflict; no automatic logout or re-enrollment |
| Enrollment fails after VM creation | VM remains recoverable; no unexpected cloud deletion |
| Provider reconcile/resize after management switch | Provider address and private management endpoint remain distinct |
| Remove externally enrolled peer/server | No unauthorized Tailscale or VM deletion |
| Authorized Oblien VM connection | Existing non-SSH runtime/grant path is preserved |
| Controller host connects but API container cannot | Actionable failure; not falsely healthy |
| Tailnet IP with ordinary SSH credentials | Save, connect, and deploy successfully |
| MagicDNS FQDN | Resolves from the actual executor environment or reports DNS failure |
| Wrong SSH key/changed host key | Refused with the appropriate diagnostic |
| Native Tailscale SSH encountered in MVP | No fake-key workaround or silent auth-mode change |
| Peer offline, policy changed, or route unavailable | Bounded failure; no public-IP fallback |
| Controller/API restart | Connection recovers without new nodes or duplicate watchers |
| Concurrent tests and discovery sweeps | Shared pool/cooldown; no connection storm |
| Server connection edited during queued work | Existing identity/cancellation rules preserved |
| Public and tailnet aliases of one machine | Port ownership/host identity remains coherent |
| Cross-organization or local-host target | Existing authorization rules enforced |
| Runtime inspection, deployment, rollback, and file transfer | Same executor path works end to end |
| Logs, terminal, Docker API bridge, git forwarding | Supported capabilities verified explicitly |
| Public domain on privately managed server | Public DNS/ingress remains correct |
| Private-only application | No unintended public exposure |
| Discovery/TLS renewal after network outage | Existing durable recovery works without churn |
| Long-running pilot | Stable resource usage and bounded failures/reconnects |
| OpenTofu selects server ID | Deployment works without changing enrollment or scaling |

## 14. Definition of done

An operator can select Tailscale, register an existing reachable worker using its
ordinary SSH endpoint, validate it from Openship's actual execution environment,
and perform supported deployment/management operations over the private route.
Existing connection modes work unchanged. Private management addressing does not
change public application routing, and the OpenTofu provider can select the saved
server without managing its tailnet membership. A separate assisted-enrollment
slice lets an operator connect an existing OVH or Contabo VPS/VDS through a recoverable,
identity-verified setup operation. Provider-created destination support preserves
its existing lifecycle authority. Native keyless SSH is only advertised after its
separate compatibility gate passes.

## 15. Upstream contribution and final branch preparation

Reviewed the live `oblien/openship` main-branch contribution guide and PR template
through GitHub's contents API on 2026-12-24; the relevant contribution requirements
match this checkout. Recheck both before submission.

### Before coding: agree on the upstream feature

The upstream [contribution guide](https://github.com/oblien/openship/blob/main/CONTRIBUTING.md)
requires an agreed issue before implementing features, behavior changes,
dependencies, endpoints, or migrations. This proposal includes several of those.
Prepare an issue covering ordinary SSH over Tailscale, the scoped private-peer
resolver, the additive connection field, and Contabo existing-server onboarding.
Keep assisted enrollment and managed-VM changes separate unless maintainers
explicitly agree to include them. Check for existing related work first.

Use the **Feature** form: `[Feature]` title prefix, `enhancement` label, and GitHub
issue type **Feature**. Obtain agreement on scope and approach before starting
upstream-bound code. This document does not open an issue or establish agreement.

### Final delivery step: prepare a clean contribution branch

After the agreed slice is implemented and validated:

1. Fetch the latest `upstream/main` and create an isolated worktree/branch from
   that base, for example `feat/tailscale-server-connections`. Keep the current
   fork branch and unrelated untracked work intact.
2. Port only the agreed feature commits, adapting contracts to current upstream.
   Avoid merging the fork history or including fork versions, release workflows,
   registry changes, production details/secrets, or unrelated OpenTofu work.
3. Keep one agreed change per PR. A standalone Contabo guide may use a separate
   `feat/contabo-ssh-onboarding` branch if maintainers prefer; assisted enrollment
   should follow separately unless included in the agreed scope. Optional phase 7
   work does not delay a contribution of the validated MVP.
4. Use Conventional Commits and follow the dashboard design/localization guides.
   Run upstream's checks on this branch: `bun run test`, each affected workspace's
   `bun run --cwd <workspace> lint`, and `bun format`. Review formatting output and
   drop unrelated changes. Run relevant builds and the disposable-host acceptance
   cases; record actual commands/results, including the resource-usage pilot.
5. Demonstrate meaningful regression tests fail with the relevant feature/fix
   reverted and pass when restored. Explain any test exception in the PR rather
   than adding assertions that merely mirror implementation.
6. Prepare the [upstream PR template](https://github.com/oblien/openship/blob/main/.github/pull_request_template.md)
   with motivation, agreed issue, scoped changes, verification evidence, and UI
   screenshots. Review every submitted line, including AI-assisted changes.
7. Leave the branch and PR text ready for review. Publishing the branch, opening
   an issue/PR, and merging remain separate actions when explicitly requested.

Exit: a clean branch based on current upstream contains only the agreed slice,
with passing checks and a reviewable PR description linked to its approved issue.
This planning update does not create, switch, push, or publish a branch.

## References

- [SSH over Tailscale](https://tailscale.com/docs/reference/ssh-over-tailscale)
- [Native Tailscale SSH](https://tailscale.com/docs/features/tailscale-ssh)
- [Userspace networking](https://tailscale.com/docs/concepts/userspace-networking)
- [Container configuration](https://tailscale.com/docs/features/containers/docker/docker-params)
- [Server enrollment guidance](https://tailscale.com/docs/how-to/set-up-servers)
- [Cloud-init installation](https://tailscale.com/docs/install/with-cloud-init)
- [Key/secret management](https://tailscale.com/docs/reference/key-secret-management)
- [Auth keys](https://tailscale.com/docs/features/access-control/auth-keys)
- [OAuth clients](https://tailscale.com/docs/features/oauth-clients)
- [Contabo VPS/VDS first SSH connection](https://help.contabo.com/en/support/solutions/articles/103000271271-how-do-i-connect-to-my-contabo-server-for-the-first-time-)
- [Upstream contribution guide](https://github.com/oblien/openship/blob/main/CONTRIBUTING.md)
- [Local contribution guide](../CONTRIBUTING.md)
- [Local PR template](../.github/pull_request_template.md)
- [Shared SSH settings](../packages/core/src/ssh-options.ts)
- [Server contracts](../packages/contracts/src/servers.ts)
- [SSH manager](../packages/platform/src/engine/lib/ssh-manager.ts)
- [Deployment runtime](../packages/platform/src/engine/lib/deployment-runtime.ts)

### Reviewed repository integration points

- [VM provider capabilities](../packages/core/src/compute/destinations.ts)
- [Cloud account capabilities](../packages/core/src/providers/accounts.ts)
- [OVH and other guided SSH providers](../apps/dashboard/src/components/servers/ssh-server-providers.ts)
- [Provider directory behavior tests](../apps/dashboard/src/components/providers/cloud-account-flow.test.tsx)
- [VM inventory, ownership, and reconciliation](../packages/platform/src/engine/modules/compute/destinations.ts)
- [Existing VM bootstrap](../packages/adapters/src/compute/machine.ts)
- [Server provenance schema](../packages/db/src/schema/servers.ts)
- [Public destination validation](../packages/core/src/network/outbound-target.ts)
