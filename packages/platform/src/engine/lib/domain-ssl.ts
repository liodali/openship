import { reportCaughtError as observeCaughtError, diagnostics as errorDiagnostics } from "@repo/core/diagnostics";
import { findActiveDeployment } from "@repo/platform/engine/lib/active-deployment";
import type { Domain, Project } from "@repo/db";
import type { ManualCert, Platform, SslProvider, SslResult, ProvisionCertOptions, DnsCertificateProvider } from "@repo/adapters";
import {
  AppError,
  ConflictError,
  ForbiddenError,
  ValidationError,
  NotFoundError,
  SYSTEM,
  isWildcardHostname,
  safeErrorMessage,
} from "@repo/core";
import { repos } from "@repo/db";
import { env } from "../config/env";
import { platform } from "./platform-config";
import { createProvisionLock } from "./provision-lock";
import { withLiveProjectRuntimeMutation } from "./project-runtime-lock";
import {
  createServerDockerRuntime,
  disposePlatform,
  resolveDeploymentPlatform,
  type DeploymentMeta,
} from "./deployment-runtime";
import {
  markCredentialInvalid,
  resolveDnsManager,
  type MatchedDnsManager,
} from "../modules/dns/dns-credential.service";
import { resolveProjectLiveDeployTarget } from "../modules/projects/project-deploy-target";

/**
 * The per-domain issuance lock key. EVERY path that can open an ACME order
 * (manual Verify, `manageDomainSsl` provision/renew, the ssl:renew scheduler
 * which routes through `manageDomainSsl("renew")`) serializes on this exact
 * string so two of them can never run certbot for the same hostname at once —
 * concurrent HTTP-01 challenges collide and burn Let's Encrypt rate-limit
 * budget. In-process mutex (single-process self-hosted) layered over a Postgres
 * advisory lock (multi-instance SaaS); see provision-lock.ts.
 */
export function sslIssueLockKey(hostname: string): string {
  return `ssl:issue:${hostname.trim().toLowerCase()}`;
}

/**
 * The per-BOX ACME lock. `sslIssueLockKey` serializes one hostname against
 * itself; this serializes every hostname on a box against every other, because
 * certbot's standalone authenticator binds a single loopback port
 * (`ACME_HTTP01_PORT`) that the edge proxies the challenge to. Two hostnames
 * issuing at once therefore fight over that port and one dies with
 * "Could not bind TCP port" — a failure that reads like a DNS problem and isn't.
 *
 * Unreachable with one custom domain per project, which is why it went unnoticed;
 * "Include www" makes two the normal case, so a manual Verify on the apex can now
 * collide with the pending-SSL sweep issuing for the www sibling. Taken INSIDE
 * the per-hostname lock, so lock ordering is always hostname → box.
 *
 * `scope` is the serving server's id, or "local" for the box the API runs on —
 * different servers keep issuing in parallel.
 */
export function acmeIssueLockKey(scope: string): string {
  return `ssl:acme:${scope}`;
}

/**
 * A cert is "comfortably valid" for REUSE when it's present, parses, and has
 * more life left than the renewal window — i.e. the renewer wouldn't touch it
 * yet. Verify reuses such a cert instead of spending a fresh ACME issuance.
 * (readCertInfo reports `verified:true` for any parseable cert even if expired,
 * so the expiry comparison must live here, not in the adapter.)
 */
export function certComfortablyValid(result: SslResult): boolean {
  if (!result.verified || !result.expiresAt) return false;
  const daysLeft = (new Date(result.expiresAt).getTime() - Date.now()) / 86_400_000;
  return daysLeft > SYSTEM.DOMAINS.SSL_RENEW_BEFORE_DAYS;
}

export type DomainSslAction = "provision" | "renew" | "verify";

/** Why a domain's TLS is not certbot's job on the serving box. */
export type TlsIssuedElsewhere = "external_ingress" | "manual_cert" | "managed_edge";

/**
 * Is TLS for this domain issued/terminated somewhere OTHER than certbot on the box
 * that serves it? Returns the reason, or null when we really do issue it here.
 *
 * THE one place this question is answered. It used to be answered five times, in
 * five vocabularies, by whoever happened to be calling: `skipSsl` in the routing
 * planner, `external` in the route planner and in `verifyDomain`, a `skipCert`
 * boolean threaded through the self-app edge provisioner, and an inline
 * `domainType !== "free"` in the boot reconcile. Each new cert caller had to
 * rediscover it, and the one that forgot burned a Let's Encrypt attempt on a
 * hostname whose A record points at someone else's edge.
 *
 *   externalIngress → TLS terminates at the operator's own proxy/CDN; ACME can't
 *                     run here (origin :80 may be firewalled to CDN IPs).
 *   manualSsl       → operator-uploaded cert (BYO / Cloudflare Origin CA). certbot
 *                     never issued it, so `renew` would error and flip it to
 *                     "error".
 *   free            → a managed `*.opsh.io` host: Openship Cloud's edge terminates
 *                     TLS and forwards to plain :80 here. The box usually has no
 *                     public A record for the name at all, so HTTP-01 cannot pass.
 */
export function tlsIssuedElsewhere(domain: {
  domainType?: string | null;
  externalIngress?: boolean | null;
  manualSsl?: boolean | null;
}): TlsIssuedElsewhere | null {
  if (domain.externalIngress) return "external_ingress";
  if (domain.manualSsl) return "manual_cert";
  if (domain.domainType === "free") return "managed_edge";
  return null;
}

/** Verification also finishes TLS when ownership is already proven. A retained
 * active certificate with a failed last check is re-read before any new order. */
export function needsDomainSslCheck(domain: {
  domainType?: string | null;
  externalIngress?: boolean | null;
  manualSsl?: boolean | null;
  sslStatus?: string | null;
  sslExpiresAt?: Date | string | null;
  lastVerifyError?: string | null;
}): boolean {
  return (
    !tlsIssuedElsewhere(domain) &&
    (domain.sslStatus !== "active" ||
      !!domain.lastVerifyError ||
      (!!domain.sslExpiresAt && new Date(domain.sslExpiresAt).getTime() <= Date.now()))
  );
}

/** Operator-facing one-liner for {@link tlsIssuedElsewhere}. */
export function describeTlsIssuedElsewhere(where: TlsIssuedElsewhere, hostname: string): string {
  switch (where) {
    case "external_ingress":
      return `TLS for ${hostname} terminates at your own ingress — no certificate is issued here.`;
    case "manual_cert":
      return `${hostname} serves an uploaded certificate — certbot is not run for it.`;
    default:
      return `TLS for ${hostname} is handled by Openship Cloud — no local certificate needed.`;
  }
}

export interface DomainSslOptions {
  action: DomainSslAction;
  force?: boolean;
  /** Restrict to a specific project (defense-in-depth; route layer
   *  already verified access). */
  projectId?: string;
  /** Restrict to a specific discovery server (server-scoped domains). */
  serverId?: string;
  /** Mail admin operations must resolve back to the server authorized at the boundary. */
  mailServerId?: string;
  /** Skip the "must be verified first" guard. Only the ACME-as-verification
   *  path (self-hosted verifyDomain) sets this — there, issuing the cert IS the
   *  verification, so it necessarily runs before `verified` is set. */
  allowUnverified?: boolean;
  /** Force a specific challenge type: "http-01" | "dns-01" */
  challenge?: "http-01" | "dns-01";
  /** Optional custom DNS auth hook command/script */
  dnsAuthHook?: string;
  /** Optional custom DNS cleanup hook command/script */
  dnsCleanupHook?: string;
  onLog?: (message: string) => void;
}

/** The lock scope for the box the API itself runs on. */
export const LOCAL_ACME_SCOPE = "local";

/** An SSL provider plus the ACME lock scope of the box it drives. */
interface ResolvedSslProvider {
  ssl: SslProvider;
  /**
   * The SAME platform's routing surface — the box that serves the certificate
   * is the box that owns the vhost, so vhost-conf signals (route activation
   * proof, cert-path selection) resolve through it, never a second platform.
   */
  routing: Platform["routing"];
  /** {@link acmeIssueLockKey} scope — the serving server's id, or "local". */
  lockScope: string;
  /** Present only for a platform this operation resolved and must release. */
  ownedPlatform?: Platform;
}

/** `domain.ownerType` for the `mail.<base>` host of a mail server. */
export const MAIL_DOMAIN_OWNER = "mail";

/**
 * Who owns a domain for SSL purposes.
 *
 * Almost every row is project-owned and resolves its provider from the project's
 * active deployment. A MAIL-owned row has no project at all — the mail wizard's
 * `mail.<base>` host is a certificate on a box, not an app — so it resolves from
 * the mail server directly.
 */
type SslOwner =
  | { kind: "project"; project: Project }
  | { kind: "mail"; serverId: string; organizationId: string }
  | {
      kind: "server";
      serverId: string;
      organizationId: string;
      isLocal: boolean;
      workspaceId: string | null;
    };

/**
 * Thrown by the server-domain TLS gate when the discovered backend cannot
 * support a new ACME order right now: binding missing/suppressed, or the
 * container is stopped/unobservable on a FRESH inspection. Callers treat this
 * as "defer", never "failed": a deliberate stop retains certificate material,
 * expiry and retry state (docs: "without treating a deliberate stop as a
 * renewal failure").
 */
export class DiscoveryBackendUnavailableError extends AppError {
  constructor(message: string) {
    super(message, 409, "DISCOVERY_BACKEND_UNAVAILABLE");
    this.name = "DiscoveryBackendUnavailableError";
  }
}

/**
 * The mail server behind a `mail.<base>` hostname, or null when there isn't one.
 *
 * Derived from the hostname rather than an FK on the row: `mail.<base>` is already
 * the convention the wizard builds and step 13 symlinks certs by, and
 * `mail_servers` is already the canonical base-domain → server record — so a
 * fourth owner column on `domain` would only be a second copy of that mapping,
 * free to drift.
 */
export async function resolveMailOwner(
  hostname: string,
): Promise<Extract<SslOwner, { kind: "mail" }> | null> {
  const base = hostname
    .trim()
    .toLowerCase()
    .replace(/^mail\./, "");
  if (base === hostname.trim().toLowerCase()) return null; // not a mail.<base> host
  const mail = await repos.mailServer.findByDomain(base).catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/engine/lib/domain-ssl"); return undefined; });
  if (!mail) return null;
  const server = await repos.server.get(mail.serverId).catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/engine/lib/domain-ssl"); return undefined; });
  if (!server?.organizationId) return null;
  return { kind: "mail", serverId: mail.serverId, organizationId: server.organizationId };
}

/** The "must be verified first" gate. A helper rather than a hoisted check
 *  because each owner branch runs it at its OWN position relative to the other
 *  per-branch checks — moving it earlier would change that precedence. */
function assertVerified(domainRecord: Domain, opts: DomainSslOptions): void {
  if (!opts.allowUnverified && !domainRecord.verified) {
    throw new ForbiddenError("Domain must be verified before SSL can be managed");
  }
}

async function resolveAuthorizedDomain(hostname: string, opts: DomainSslOptions) {
  const domainRecord = await repos.domain.findByHostname(hostname);
  if (!domainRecord) throw new NotFoundError("Domain", hostname);

  // A mail-owned row has no project, so the project lookup below would reject it
  // outright — which is how the mail certificate ended up with no renewal path.
  // It is NOT waved through: it still has to resolve to a real mail server and a
  // real organization, and `opts.projectId` (the defence-in-depth project scope)
  // can never match a project-less row, so a caller passing one is refused.
  if (domainRecord.ownerType === MAIL_DOMAIN_OWNER) {
    if (env.CLOUD_MODE) throw new NotFoundError("Domain", hostname);
    if (opts.projectId) throw new NotFoundError("Domain", hostname);
    assertVerified(domainRecord, opts);
    const owner = await resolveMailOwner(domainRecord.hostname);
    if (!owner) throw new NotFoundError("Domain", hostname);
    if (opts.mailServerId && owner.serverId !== opts.mailServerId) throw new NotFoundError("Domain", hostname);
    return { domainRecord, owner: owner as SslOwner };
  }

  if (opts.mailServerId) throw new NotFoundError("Domain", hostname);

  // Server-scoped discovery domains: the owner is the SERVER row. They never
  // have a project (a projectId opt-in can never match, mirroring mail) and
  // their verification is the first successful ACME issuance.
  if (domainRecord.ownerType === "server") {
    if (opts.projectId) throw new NotFoundError("Domain", hostname);
    if (opts.serverId && domainRecord.serverId !== opts.serverId) throw new NotFoundError("Domain", hostname);
    assertVerified(domainRecord, opts);
    const server = domainRecord.serverId
      ? await repos.server.get(domainRecord.serverId).catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/engine/lib/domain-ssl"); return undefined; })
      : undefined;
    if (!server?.organizationId) throw new NotFoundError("Domain", hostname);
    return {
      domainRecord,
      owner: {
        kind: "server",
        serverId: server.id,
        organizationId: server.organizationId,
        isLocal: server.isLocal,
        workspaceId: server.workspaceId,
      } as SslOwner,
    };
  }

  const project = await repos.project.findById(domainRecord.projectId);
  if (!project) throw new NotFoundError("Domain", hostname);

  // Access verification is enforced at the route boundary
  // (requirePermission middleware checks org membership before the
  // controller runs). The optional projectId is a defense-in-depth scope.
  if (opts.projectId && domainRecord.projectId !== opts.projectId) {
    throw new NotFoundError("Domain", hostname);
  }

  assertVerified(domainRecord, opts);

  return { domainRecord, owner: { kind: "project", project } as SslOwner };
}

type AuthorizedDomain = Awaited<ReturnType<typeof resolveAuthorizedDomain>>;

/**
 * Run a remote domain mutation under the same project lock as teardown.
 *
 * The first resolution identifies and authorizes the owner. Project-owned rows
 * are then resolved again under the lock so an operation queued behind DELETE
 * cannot recreate a certificate or vhost after the project row was removed.
 * Mail certificates have no project lifecycle and therefore run directly.
 */
async function withAuthorizedDomainRuntime<T>(
  hostname: string,
  opts: DomainSslOptions,
  mutate: (authorized: AuthorizedDomain) => Promise<T>,
): Promise<T> {
  const authorized = await resolveAuthorizedDomain(hostname, opts);
  // Server-scoped discovery domains have no project lifecycle to race (the
  // binding and domain outlive container churn; retirement is the reconciler's
  // explicit job), so like mail they run directly.
  if (authorized.owner.kind !== "project") return mutate(authorized);

  const result = await withLiveProjectRuntimeMutation(authorized.owner.project.id, async () => {
    const current = await resolveAuthorizedDomain(hostname, opts);
    // Certificate installation and activation can both rewrite the vhost.
    // Ownership may have changed while this operation waited for the lock.
    if (current.domainRecord.operatorManagedOrigin)
      throw new ValidationError("Manage the certificate on your own origin.");
    return mutate(current);
  });
  if (result === undefined) throw new NotFoundError("Domain", hostname);
  return result;
}

/**
 * Decide how to persist an SSL outcome WITHOUT clobbering a healthy domain on a
 * transient failure. Returns the `updateSsl` patch, or `null` meaning "leave the
 * current row untouched". The single source of truth for SSL-status transitions,
 * shared by the on-demand path (manageDomainSsl) and the deploy-time tracker
 * (createTrackedSslProvider). Rules:
 *   - verified cert read     → "active" (+ expiry, issuer)
 *   - transient read failure → null (a redeploy that briefly can't read the cert
 *                              must NOT downgrade a live "active" to "provisioning")
 *   - no cert BY DESIGN      → null (TLS is issued elsewhere; "provisioning" would
 *                              overwrite a correct "external" and make the UI show
 *                              a cert lifecycle nobody is driving)
 *   - cert genuinely missing → "provisioning" (still being issued)
 */
export function resolveSslPatch(
  _currentStatus: string | null | undefined,
  result: SslResult,
): { sslStatus: string; sslIssuer?: string; sslExpiresAt?: Date } | null {
  if (result.reason === "not_local") return null;
  if (result.verified && result.expiresAt) {
    if (new Date(result.expiresAt).getTime() <= Date.now()) return { sslStatus: "error" };
    return {
      sslStatus: "active",
      sslIssuer: result.issuer,
      sslExpiresAt: new Date(result.expiresAt),
    };
  }
  if (result.reason === "read_error") {
    return null;
  }
  return { sslStatus: "provisioning", sslIssuer: result.issuer };
}

/**
 * The result for "we didn't issue anything, and that's correct".
 *
 * `verified: true` because from the caller's point of view TLS for this hostname is
 * handled — the wizard should show success, not a failure it can't act on. No
 * `expiresAt`, because we don't own that cert's lifecycle and must not claim to.
 */
function notLocalResult(hostname: string): SslResult {
  return { domain: hostname, expiresAt: "", issuer: "", verified: true, reason: "not_local" };
}

export async function persistSslResult(
  domainId: string,
  currentStatus: string | null | undefined,
  result: SslResult,
) {
  const patch = resolveSslPatch(currentStatus, result);
  // A negative probe is not an issuance in progress. Its caller records the
  // completed failure once, with its reason. Only proof or an explicitly pending
  // provider request updates certificate state here.
  if (patch && (patch.sslStatus === "active" || result.reason === "pending")) {
    await repos.domain.updateSsl(domainId, patch);
  }
}

/**
 * Put a mail server's `mail.<base>` certificate on the renewer's list.
 *
 * The mail certificate is issued through `platform.ssl` like every other one, but a
 * mail server has no project and so had no row in `domain` — which is the table
 * `renewExpiringCerts` reads. The result was a certificate that worked perfectly
 * and then expired ~90 days after install, silently, with nothing to renew it.
 * (On a bare box the distro's certbot package shipped a `certbot.timer` that
 * covered this by accident; a containerized edge has no such timer, and the host
 * certbot it relied on is gone.) This row is what closes that.
 *
 * `verified: true` because a completed ACME issuance IS proof the hostname resolves
 * to this box and :80 is reachable — the same reasoning self-hosted custom-domain
 * verification relies on. Idempotent: re-running step 12 refreshes the expiry.
 *
 * Best-effort by contract. Bookkeeping must never fail an install step that already
 * succeeded — the certificate is on disk either way, and a missed row is recoverable
 * by re-running the step, whereas a failed step is not.
 */
export async function recordMailCertDomain(hostname: string, result: SslResult): Promise<void> {
  try {
    const row = await ensureMailCertDomain(hostname);
    if (result.verified && result.expiresAt && new Date(result.expiresAt).getTime() <= Date.now()) {
      // An adopted expired cert still needs its expiry recorded. updateSsl(error)
      // intentionally preserves metadata, so use the explicit observation here.
      await repos.domain.update(row.id, {
        sslStatus: "error", sslExpiresAt: new Date(result.expiresAt), sslIssuer: result.issuer,
        lastVerifyError: "The mail certificate has expired.",
      });
      return;
    }
    await persistSslResult(row.id, row.sslStatus, result);
  } catch (err) {
    errorDiagnostics.warn("platform/engine/lib/domain-ssl",
      `[MAIL] could not record the certificate for ${hostname} — renewal may not be ` +
        `scheduled until step 12 is re-run: ${safeErrorMessage(err)}`, err,
    );
  }
}

/** Strict registration for admin/scheduled operations; never borrow another owner's row. */
export async function ensureMailCertDomain(hostname: string): Promise<Domain> {
  const row = await repos.domain.findOrCreate({ hostname, ownerType: MAIL_DOMAIN_OWNER, domainType: "custom", status: "active", verified: true });
  if (row.ownerType !== MAIL_DOMAIN_OWNER) {
    throw new ForbiddenError(`${hostname} is already registered as a ${row.ownerType} domain.`);
  }
  return row;
}

/**
 * Bookkeeping recovery for an issuance attempt that THREW: ask the disk what
 * happened instead of believing the exception.
 *
 * A throw is not proof that no certificate was issued. The ACME order can complete
 * and a step AFTER it fail — the vhost rewrite, the reload, or the post-issue read
 * of `live/<domain>` itself. When that happens the persist is skipped, so the row
 * keeps `sslStatus: "provisioning"` and a NULL `sslExpiresAt` — and the renewal
 * sweep keys off both (`renewOrgCerts` skips anything not active with an expiry).
 * Renewal therefore never fires while a perfectly valid certificate sits on the
 * edge counting down: TLS expires ~90 days later, silently, with the UI showing a
 * domain that looks like it never got a cert at all.
 *
 * Re-read the certificate and confirm its route activation before reporting
 * success. A readable PEM cannot prove a failed vhost reload recovered. A
 * near-expiry certificate may be the one issuance failed to replace.
 */
async function recoverIssuedCert(
  ssl: SslProvider,
  domainRecord: { id: string; hostname: string; sslStatus?: string | null },
  err: unknown,
): Promise<SslResult> {
  return createProvisionLock(sslIssueLockKey(domainRecord.hostname)).run(async () => {
    const onDisk = await ssl.verifyCert(domainRecord.hostname).catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/engine/lib/domain-ssl"); return null; });
    if (!onDisk || !certComfortablyValid(onDisk)) throw err;
    await ssl.activateCert?.(domainRecord.hostname);
    errorDiagnostics.warn("platform/engine/lib/domain-ssl",
      `[SSL] ${domainRecord.hostname}: issuance reported an error but a valid certificate ` +
        `(expires ${onDisk.expiresAt.slice(0, 10)}) is active on the edge — recording it so renewal ` +
        `stays scheduled. The error was: ${safeErrorMessage(err)}`,
    );
    await persistSslResult(domainRecord.id, domainRecord.sslStatus, onDisk);
    return onDisk;
  });
}

/** Keep the resolved platform alive until the last SSL operation finishes. */
async function resolveSslOnly(
  meta: DeploymentMeta,
  organizationId: string,
): Promise<Pick<ResolvedSslProvider, "ssl" | "routing" | "ownedPlatform">> {
  const { platform } = await resolveDeploymentPlatform(meta, { organizationId });
  return { ssl: platform.ssl, routing: platform.routing, ownedPlatform: platform };
}

/**
 * The server-domain ACME gate: a NEW certificate order may open only when the
 * discovered backend is confirmed running on a FRESH inspection of the target
 * engine — a cached running flag alone is insufficient (docs), and an order
 * queued before a container stopped must not open (docs). Called INSIDE the
 * per-hostname issue lock, right before certbot runs, so a stop racing the
 * queue is still caught. Transport failures also defer: unknown inspection
 * state waits for a successful inventory instead of burning an order.
 */
export async function assertDiscoveryBackendFresh(
  owner: Extract<SslOwner, { kind: "server" }>,
  hostname: string,
): Promise<void> {
  // Discovery disabled on this server: automatic issuance/renewal stops (docs:
  // "Disabled bindings retain certificate files but stop automatic
  // issuance/renewal"). The queue predicates already exclude it; this is the
  // last line before an order for rows selected on stale eligibility.
  const settings = await repos.discovery.getSettings(owner.serverId);
  if (!settings?.enabled) {
    throw new DiscoveryBackendUnavailableError(
      `Discovery is disabled on this server; certificate issuance for ${hostname} is paused.`,
    );
  }
  const binding = await repos.discovery.getBindingForDomain(owner.serverId, hostname);
  if (
    !binding ||
    binding.observationStatus !== "observed" ||
    !binding.containerRunning ||
    !binding.containerId
  ) {
    throw new DiscoveryBackendUnavailableError(
      `The discovered backend for ${hostname} is not running (state: ${binding?.observationStatus ?? "no binding"}); new certificate orders are paused until it starts.`,
    );
  }
  let rt: Awaited<ReturnType<typeof createServerDockerRuntime>> | null = null;
  try {
    rt = await createServerDockerRuntime(owner.serverId, owner.organizationId);
    const view = await rt.getDiscoveryContainerView(binding.containerId);
    if (!view || !view.running) {
      throw new DiscoveryBackendUnavailableError(
        `The discovered container behind ${hostname} is not running right now; certificate issuance is deferred until it starts.`,
      );
    }
  } catch (error) {
    if (error instanceof DiscoveryBackendUnavailableError) throw error;
    // Unreachable engine = unknown state: defer without failing the certificate.
    observeCaughtError(error, "platform/engine/lib/domain-ssl");
    throw new DiscoveryBackendUnavailableError(
      `The discovery engine for ${hostname} could not be inspected (${safeErrorMessage(error)}); certificate issuance is deferred until the next successful inventory.`,
    );
  } finally {
    await rt?.dispose().catch(() => {});
  }
}

/**
 * Re-read the CURRENT persisted TLS policy and wildcard intent under the
 * final issuance lock. The dispatch gate in manageAuthorizedDomainSsl runs on
 * a domain snapshot loaded BEFORE this hostname queued behind the
 * per-hostname and per-box ACME locks — a policy can switch to Cloudflare
 * Origin CA (or declare a wildcard source) while an ACME provision/renew
 * waits. The guard must hold at the MOMENT the order opens, not at enqueue:
 * this mirrors assertDiscoveryBackendFresh's under-lock recheck for provider
 * intent, on both the provision and the renew path. Defers through the same
 * durable vocabulary — material and retry state retained, nothing counted as
 * failed, the (future) provider dispatch owns the domain from here.
 */
async function assertTlsPolicyStillAcmeEligible(
  owner: Extract<SslOwner, { kind: "server" }>,
  domainId: string,
  hostname: string,
): Promise<void> {
  const current = await repos.domain.findById(domainId);
  // Row gone while this job waited: the order has no owner to serve. The
  // post-issuance persist would miss too — defer rather than issue into limbo.
  if (!current) {
    throw new DiscoveryBackendUnavailableError(
      `The domain record for ${hostname} disappeared while issuance was queued; the order is deferred.`,
    );
  }
  if (current.tlsProvider === "cloudflare-origin-ca") {
    throw new DiscoveryBackendUnavailableError(
      `The TLS policy for ${hostname} switched to Cloudflare Origin CA while this issuance waited; no Let's Encrypt order is opened. The domain waits for its provider dispatch.`,
    );
  }
  const binding = await repos.discovery.getBindingForDomain(owner.serverId, hostname);
  if (binding?.tlsDeclaredWildcard != null) {
    throw new DiscoveryBackendUnavailableError(
      `${hostname} requests the shared wildcard certificate ${binding.tlsDeclaredWildcard} (declared while this issuance waited); an exact-host certificate is never ordered as a fallback.`,
    );
  }
}

/** Release transports and the SSH hold after success, recovery, or failure. */
async function withSslProvider<T>(
  owner: SslOwner,
  work: (provider: ResolvedSslProvider) => Promise<T>,
): Promise<T> {
  const provider = await resolveSslProvider(owner);
  try {
    return await work(provider);
  } finally {
    disposePlatform(provider.ownedPlatform);
  }
}

/**
 * Resolve the SSL provider that runs on the SAME host that serves the domain.
 *
 * certbot must execute on the box whose OpenResty serves the vhost and whose
 * `/var/www/acme` webroot answers the ACME HTTP-01 challenge. For a self-hosted
 * deploy targeting a remote SSH server, that box is the DEPLOY TARGET — not the
 * orchestrator the API booted on. The global `platform()` is the orchestrator,
 * so using it would run certbot on the wrong host (no vhost, no webroot → the
 * challenge can never succeed). Resolve the project's active-deployment platform
 * instead — the same per-server resolution the deploy itself used.
 *
 * Falls back to the global platform when the project has no active deployment
 * yet (single-box installs resolve to the same local provider either way).
 */
async function resolveSslProvider(owner: SslOwner): Promise<ResolvedSslProvider> {
  // A mail server IS the box — no deployment to resolve through, and no
  // local-host fallback to want: the cert lives on that server's edge or nowhere.
  // `lockScope` is the server id so mail issuance takes the same per-box ACME lock
  // as the apps sharing that edge (they contend for one standalone challenge port).
  if (owner.kind === "mail") {
    const provider = await resolveSslOnly(
      { serverId: owner.serverId } as DeploymentMeta,
      owner.organizationId,
    );
    return { ...provider, lockScope: owner.serverId };
  }

  // Server-scoped discovery domains issue on their serving server's edge —
  // the exact box the reconciler wrote the route to. Same per-box ACME lock
  // scope as mail; no local fallback, or a remote domain's order would run
  // against an edge that does not serve it.
  if (owner.kind === "server") {
    const provider = await resolveSslOnly(
      { serverId: owner.serverId } as DeploymentMeta,
      owner.organizationId,
    );
    return { ...provider, lockScope: owner.serverId };
  }

  const project = owner.project;
  const depId = project.activeDeploymentId;
  if (depId) {
    const dep = await findActiveDeployment(project);
    if (dep) {
      let meta = (dep.meta ?? {}) as DeploymentMeta;
      if (env.CLOUD_MODE && !meta.serverId && (!meta.deployTarget || meta.deployTarget === "server")) {
        const target = await resolveProjectLiveDeployTarget(project, dep);
        if (target.deployTarget === "server" && target.serverId)
          meta = { ...meta, deployTarget: "server", serverId: target.serverId };
      }
      try {
        const provider = await resolveSslOnly(meta, dep.organizationId);
        return { ...provider, lockScope: meta.serverId ?? LOCAL_ACME_SCOPE };
      } catch (err) {
        // An explicit deployment destination must never fall back to the API's
        // certificate store. A connection failure says nothing about the certs
        // on that server; preserve the cause and the last known domain state.
        if (
          env.CLOUD_MODE ||
          meta.serverId ||
          meta.deployTarget === "server" ||
          meta.deployTarget === "cloud" ||
          project.workspaceId
        ) {
          throw err;
        }
        // Legacy local deployments may still use the host-anchored provider.
        errorDiagnostics.warn("platform/engine/lib/domain-ssl",
          `[domain-ssl] could not resolve the deployment platform for ${owner.kind === "project" ? owner.project.id : "domain"}` +
            `${meta.serverId ? ` (server ${meta.serverId})` : ""} — falling back to the host edge: ${safeErrorMessage(err)}`, err,
        );
      }
    }
  }

  // A never-deployed project bound to a server issues on that server's edge, where it will serve.
  const workspaceId = env.CLOUD_MODE ? project.workspaceId : null;
  const boundTarget = project.serverId ?? workspaceId;
  if (!depId && boundTarget) {
    const provider = await resolveSslOnly({
      serverId: project.serverId ?? undefined,
      managedWorkspaceId: workspaceId ?? undefined,
    }, project.organizationId);
    return { ...provider, lockScope: boundTarget };
  }
  if (env.CLOUD_MODE) {
    throw new AppError("A serving deployment or bound server is required to manage this domain's certificate.", 409, "DOMAIN_SSL_TARGET_REQUIRED");
  }

  // Fallback anchor. `platform().ssl` is the API's OWN context — for a
  // containerized API that's the API container (no edge/OpenResty there) or a
  // DockerEdgeExecutor for a non-existent `openship-edge`, so certbot's HTTP-01
  // never resolves and issuance/verify silently fails. Resolve the self-hosted
  // instance's LOCAL host-server instead (createHostExecutor → the bare host's
  // OpenResty + /etc/letsencrypt), which is where the edge actually lives.
  //
  // NOT in desktop mode: there the "local host" is the user's LAPTOP, not the
  // remote server whose edge serves the domain — a project's edge always lives
  // on its deployment server (resolved above via serverId → SSH). The primary
  // path handles that; this local anchor is only for a server-host install.
  if (env.DEPLOY_MODE !== "desktop") {
    const local = await repos.server.findLocal(project.organizationId).catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/engine/lib/domain-ssl"); return null; });
    if (local) {
      try {
        const provider = await resolveSslOnly(
          { serverId: local.id } as DeploymentMeta,
          project.organizationId,
        );
        return { ...provider, lockScope: local.id };
      } catch (err) {
        // Host-server unresolvable — last resort below.
        errorDiagnostics.warn("platform/engine/lib/domain-ssl",
          `[domain-ssl] could not resolve the local host-server (${local.id}) edge — ` +
            `falling back to the API's own context: ${safeErrorMessage(err)}`, err,
        );
      }
    }
  }
  // Last resort: the API's OWN platform. This is correct only for a single-box
  // bare install where the API IS the edge host; for a containerized API or a
  // takeover'd/remote-target project it points at an edge that does not serve this
  // domain, so certbot/verify runs against the wrong (or a non-existent) edge and
  // the SSL action fails with no obvious cause. Left non-throwing so the single-box
  // case still works, but logged so the misfire is traceable when it isn't that.
  errorDiagnostics.warn("platform/engine/lib/domain-ssl",
    `[domain-ssl] resolving SSL via the API's own edge context (last resort) for ` +
      `${owner.kind === "project" ? owner.project.id : "domain"} — if this instance's edge runs ` +
      `elsewhere (containerized API, remote deploy target, or a post-takeover host), this action ` +
      `may not reach the edge that serves the domain.`,
  );
  const localPlatform = platform();
  return { ssl: localPlatform.ssl, routing: localPlatform.routing, lockScope: LOCAL_ACME_SCOPE };
}

export interface DnsHookScripts {
  authHookScript: string;
  cleanupHookScript: string;
}

/** Build hook bodies only. NginxProvider writes them through its executor, so
 * they exist in the same local/SSH/container filesystem in which Certbot runs. */
export function createDnsHookScripts(manager: MatchedDnsManager): DnsHookScripts {
  switch (manager.provider.name) {
    case "aws-compute":
    case "azure-compute":
      throw new ValidationError("Cloud-account DNS challenges run on the controller.");
    case "digitalocean":
      return digitaloceanHookScripts(manager);
    case "cloudflare":
      return cloudflareHookScripts(manager);
  }
}

/** Shared tail of every auth hook. Wait for the public resolver to observe the
 * exact value: a fixed sleep makes issuance flaky when provider propagation is
 * slower than usual. */
const DNS_PROPAGATION_WAIT = `ATTEMPT=0
while [ "$ATTEMPT" -lt 30 ]; do
  ANSWER=$(curl -s -S --connect-timeout 5 --max-time 15 --get "https://cloudflare-dns.com/dns-query" \\
    -H "Accept: application/dns-json" \\
    --data-urlencode "name=\${RECORD_NAME}" --data-urlencode "type=TXT" || true)
  if echo "$ANSWER" | grep -Fq "$CERTBOT_VALIDATION"; then
    exit 0
  fi
  ATTEMPT=$((ATTEMPT + 1))
  sleep 2
done
echo "Timed out waiting for \${RECORD_NAME} TXT propagation" >&2
exit 1
`;

/** Shared cleanup hook: delete the record the auth hook saved, by ID. Only the
 * provider's records collection URL differs. Both arguments are validated by the
 * caller before they are embedded in shell. */
function dnsCleanupHookScript(recordsUrl: string, apiToken: string): string {
  return `#!/bin/sh
if [ -f "$OPENSHIP_DNS_RECORD_FILE" ]; then
  RECORD_ID=$(cat "$OPENSHIP_DNS_RECORD_FILE")
  case "$RECORD_ID" in ''|*[!A-Za-z0-9_-]*) rm -f "$OPENSHIP_DNS_RECORD_FILE"; exit 0 ;; esac
  if [ -n "$RECORD_ID" ]; then
    curl -s -S -o /dev/null --connect-timeout 5 --max-time 15 -X DELETE "${recordsUrl}/\${RECORD_ID}" \\
      -H "Authorization: Bearer ${apiToken}" \\
      -H "Content-Type: application/json" || true
  fi
  rm -f "$OPENSHIP_DNS_RECORD_FILE"
fi
`;
}

function cloudflareHookScripts(manager: MatchedDnsManager): DnsHookScripts {
  // Both values are embedded in a POSIX script. Cloudflare issues identifiers
  // and API tokens from this alphabet; reject anything else rather than allow a
  // malformed credential to become shell syntax on the edge host.
  if (!/^[A-Za-z0-9_-]+$/.test(manager.zone.id)) {
    throw new Error("DNS provider returned an invalid zone identifier");
  }
  if (!manager.credentials.apiToken || !/^[A-Za-z0-9_-]+$/.test(manager.credentials.apiToken)) {
    throw new Error("DNS provider returned an invalid API token");
  }
  const authScript = `#!/bin/sh
set -e
DOMAIN="\${CERTBOT_DOMAIN#\\*.}"
RECORD_NAME="_acme-challenge.\${DOMAIN}"
case "$DOMAIN" in ''|*[!A-Za-z0-9.-]*) echo "Invalid ACME domain" >&2; exit 1;; esac
case "$CERTBOT_VALIDATION" in ''|*[!A-Za-z0-9_-]*) echo "Invalid ACME validation value" >&2; exit 1;; esac
DNS_PAYLOAD=$(printf '%s' '{"type":"TXT","name":"' "$RECORD_NAME" \\
  '","content":"\\"' "$CERTBOT_VALIDATION" '\\"","ttl":60,"comment":"Managed by Openship"}')
RES=$(curl -s -S --connect-timeout 5 --max-time 15 -X POST "https://api.cloudflare.com/client/v4/zones/${manager.zone.id}/dns_records" \\
  -H "Authorization: Bearer ${manager.credentials.apiToken}" \\
  -H "Content-Type: application/json" \\
  --data "$DNS_PAYLOAD")
if ! echo "$RES" | grep -q '"success":true'; then
  echo "Cloudflare rejected the ACME TXT record request" >&2
  exit 1
fi
RECORD_ID=$(echo "$RES" | grep -o '"id":"[^"]*' | head -n 1 | cut -d'"' -f4)
if [ -z "$RECORD_ID" ]; then
  echo "Cloudflare created no ACME TXT record id" >&2
  exit 1
fi
echo "$RECORD_ID" > "$OPENSHIP_DNS_RECORD_FILE"

${DNS_PROPAGATION_WAIT}`;

  const cleanupScript = dnsCleanupHookScript(
    `https://api.cloudflare.com/client/v4/zones/${manager.zone.id}/dns_records`,
    manager.credentials.apiToken,
  );
  return { authHookScript: authScript, cleanupHookScript: cleanupScript };
}

function digitaloceanHookScripts(manager: MatchedDnsManager): DnsHookScripts {
  // Both values are embedded in a POSIX script. A DigitalOcean zone ID is its domain
  // name and its tokens are `dop_v1_` plus hex; reject anything else rather than allow
  // a malformed value to become shell syntax on the edge host.
  const zone = manager.zone.id.toLowerCase();
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(zone)) {
    throw new Error("DNS provider returned an invalid zone identifier");
  }
  if (!manager.credentials.apiToken || !/^[A-Za-z0-9_-]+$/.test(manager.credentials.apiToken)) {
    throw new Error("DNS provider returned an invalid API token");
  }
  const authScript = `#!/bin/sh
set -e
DOMAIN="\${CERTBOT_DOMAIN#\\*.}"
ZONE="${zone}"
if ! python3 -c 'import json' >/dev/null 2>&1; then
  echo "Python 3 is required for DigitalOcean DNS challenges" >&2
  exit 1
fi
RECORD_NAME="_acme-challenge.\${DOMAIN}"
case "$DOMAIN" in ''|*[!A-Za-z0-9.-]*) echo "Invalid ACME domain" >&2; exit 1;; esac
case "$CERTBOT_VALIDATION" in ''|*[!A-Za-z0-9_-]*) echo "Invalid ACME validation value" >&2; exit 1;; esac
# DigitalOcean names records relative to the zone.
if [ "$DOMAIN" = "$ZONE" ]; then
  RELATIVE_NAME="_acme-challenge"
else
  case "$DOMAIN" in
    *."$ZONE") RELATIVE_NAME="_acme-challenge.\${DOMAIN%.$ZONE}" ;;
    *) echo "ACME domain is outside the DNS zone" >&2; exit 1 ;;
  esac
fi
DNS_PAYLOAD=$(printf '%s' '{"type":"TXT","name":"' "$RELATIVE_NAME" \\
  '","data":"' "$CERTBOT_VALIDATION" '","ttl":30}')
RES=$(curl -s -S --connect-timeout 5 --max-time 15 -X POST "https://api.digitalocean.com/v2/domains/${zone}/records" \\
  -H "Authorization: Bearer ${manager.credentials.apiToken}" \\
  -H "Content-Type: application/json" \\
  --data "$DNS_PAYLOAD")
RECORD_ID=$(printf '%s' "$RES" | python3 -c 'import json, sys
try:
    record_id = json.load(sys.stdin)["domain_record"]["id"]
except Exception:
    sys.exit(1)
if type(record_id) is not int or record_id <= 0:
    sys.exit(1)
print(record_id)' 2>/dev/null || true)
case "$RECORD_ID" in ''|*[!0-9]*) RECORD_ID="" ;; esac
if [ -z "$RECORD_ID" ]; then
  echo "DigitalOcean rejected the ACME TXT record request" >&2
  exit 1
fi
echo "$RECORD_ID" > "$OPENSHIP_DNS_RECORD_FILE"

${DNS_PROPAGATION_WAIT}`;

  const cleanupScript = dnsCleanupHookScript(
    `https://api.digitalocean.com/v2/domains/${zone}/records`,
    manager.credentials.apiToken,
  );
  return { authHookScript: authScript, cleanupHookScript: cleanupScript };
}

async function resolveDns01Hooks(
  organizationId: string,
  domainRecord: Domain,
  opts?: { dnsAuthHook?: string; dnsCleanupHook?: string },
): Promise<
  Pick<
    ProvisionCertOptions,
    "dnsAuthHook" | "dnsCleanupHook" | "dnsAuthHookScript" | "dnsCleanupHookScript" | "issueDnsCertificate"
  >
> {
  if (opts?.dnsAuthHook) {
    return {
      dnsAuthHook: opts.dnsAuthHook,
      dnsCleanupHook: opts.dnsCleanupHook,
    };
  }

  // A manual setup can be selected while this operation waits for issuance's
  // lock. Read the current preference before touching the DNS provider.
  const current = await repos.domain.findByHostname(domainRecord.hostname);
  if (!current || current.id !== domainRecord.id) throw new NotFoundError("Domain", domainRecord.hostname);
  if (current.sslDnsMode === "manual") {
    throw new ValidationError("This domain uses manual TXT verification. Open its DNS challenge details to prepare or confirm the TXT record. Connect a DNS provider and choose Automatic to enable unattended renewal.");
  }

  const dnsLookup = await resolveDnsManager(organizationId, domainRecord.hostname);
  if (dnsLookup.status === "matched") {
    if (dnsLookup.manager.credentials.cloudDns) {
      const { issueManagedDnsCertificate } = await import("../modules/domains/dns-certificate-order");
      return { issueDnsCertificate: provider => issueManagedDnsCertificate(organizationId, domainRecord.hostname, dnsLookup.manager, provider) };
    }
    const hooks = createDnsHookScripts(dnsLookup.manager);
    return {
      dnsAuthHookScript: hooks.authHookScript,
      dnsCleanupHookScript: hooks.cleanupHookScript,
    };
  }

  if (dnsLookup.status === "unauthorized") {
    if (dnsLookup.reconnect) await markCredentialInvalid(organizationId, dnsLookup.credentialId);
    throw new Error(`DNS provider credential rejected: ${dnsLookup.reason}`);
  }
  if (dnsLookup.status === "unavailable") {
    throw new Error(`DNS provider unavailable: ${dnsLookup.reason}`);
  }
  throw new Error(
    `DNS-01 for ${domainRecord.hostname} needs a connected DNS provider in Settings → Connections, or choose Manual TXT in the domain's HTTPS setup.`,
  );
}

/** Deployments already own a provider for their selected target, which may not
 * be active yet. Supply the same DNS credentials as interactive verification
 * without resolving a different (previously active) deployment's SSL provider. */
export async function domainDnsProvisionOptions(hostname: string, projectId: string): Promise<ProvisionCertOptions> {
  const { domainRecord, owner } = await resolveAuthorizedDomain(hostname, {
    action: "provision", projectId, allowUnverified: true,
  });
  const organizationId = owner.kind === "project" ? owner.project.organizationId : owner.organizationId;
  return { challenge: "dns-01", ...await resolveDns01Hooks(organizationId, domainRecord) };
}

async function executeSslAction(
  ssl: SslProvider,
  hostname: string,
  action: DomainSslAction,
  opts?: ProvisionCertOptions,
): Promise<SslResult> {
  const hasOpts = opts && Object.keys(opts).length > 0;
  switch (action) {
    case "renew":
      // HTTP renewal keeps the historical one-argument contract. DNS renewal
      // must receive the fresh generated hooks because its prior paths were
      // intentionally removed after issuance.
      return opts?.challenge === "dns-01" ? ssl.renewCert(hostname, opts) : ssl.renewCert(hostname);
    case "verify":
      return ssl.verifyCert(hostname);
    default:
      return hasOpts ? ssl.provisionCert(hostname, opts) : ssl.provisionCert(hostname);
  }
}

// NOTE on the toolchain (certbot/OpenResty): we deliberately do NOT install it
// here. Installing certbot can take 30–90s, which blows the renew HTTP request's
// timeout. Toolchain install lives in the DEPLOY step chain instead. The first
// deploy prepares it for every local-certbot custom route, including a pending
// one whose certificate issuance is deferred until verification. This
// on-demand path can therefore issue/renew later without requiring a redeploy.
//
// EXACTLY ONE hostname per call. This used to take `includeWww` and issue the
// sibling's certificate in the same call — unguarded, so a www failure threw
// AFTER the apex had already succeeded and the caller reported the apex as
// broken. `www.<apex>` is its own domain row with its own verification, DNS
// record and certificate; callers that want both ask twice and report both.
export async function manageDomainSsl(
  hostname: string,
  opts: DomainSslOptions,
): Promise<SslResult> {
  return withAuthorizedDomainRuntime(hostname, opts, async (authorized) => {
    let result: SslResult;
    try {
      result = await manageAuthorizedDomainSsl(authorized, opts);
      if (authorized.owner.kind === "mail" && opts.action !== "verify" && result.verified && result.expiresAt && new Date(result.expiresAt).getTime() > Date.now()) {
        const { applyMailCertificate } = await import("../modules/mail/mail-certificate.service");
        await applyMailCertificate(authorized.owner.serverId, authorized.domainRecord.hostname);
      }
    } catch (error) {
      // The server-domain ACME gate DEFERS (deliberate stop, unreadable engine):
      // certificate material, expiry and retry state are retained untouched —
      // never recorded as a failure (docs). Rethrow for the caller to skip.
      if (error instanceof DiscoveryBackendUnavailableError) throw error;
      await repos.domain.recordSslFailure(
        authorized.domainRecord.id, safeErrorMessage(error), opts.action === "verify" ? "unknown" : "operation",
      );
      throw error;
    }
    if (result.reason === "pending") return result;
    const expired = !!result.expiresAt && new Date(result.expiresAt).getTime() <= Date.now();
    if (result.reason !== "not_local" && (!result.verified || !result.expiresAt || expired)) {
      await repos.domain.recordSslFailure(
        authorized.domainRecord.id,
        result.detail ?? (expired
          ? "The HTTPS certificate on the server has expired. Retry to renew it."
          : result.reason === "read_error"
            ? "The HTTPS certificate could not be read on the server. Check the server connection and retry."
            : "No usable HTTPS certificate was found on the server. Check DNS and the certificate configuration, then retry."),
        result.reason === "read_error" ? "unknown"
          : expired || result.reason === "missing" || result.reason === "invalid" || result.reason === "edge_invalid"
            ? "invalid" : "operation",
      );
      return { ...result, verified: false };
    }
    return result;
  });
}

async function manageAuthorizedDomainSsl(
  { domainRecord, owner }: AuthorizedDomain,
  opts: DomainSslOptions,
): Promise<SslResult> {
  // THE gate, and it lives here rather than in each caller: this is the single
  // entrypoint that can open an ACME order (manual Provision/Verify, the ssl:renew
  // scheduler, the self-app edge provisioner, the boot reconcile), and it used to
  // run certbot for whatever hostname it was handed. Every caller was expected to
  // know not to ask — so the gate belongs where the row is already loaded.
  //
  // `verify` is exempt: it's a read-only inspection of whatever cert is on disk,
  // which is exactly what you want for an uploaded one.
  const elsewhere = opts.action === "verify" ? null : tlsIssuedElsewhere(domainRecord);
  if (elsewhere) {
    // Deliberately NOT persisted: there is nothing new to record, and writing a
    // status here would overwrite a correct `external` with `provisioning`.
    return notLocalResult(domainRecord.hostname);
  }

  // Interim managed-provider dispatch gate (docs/cloudflare-origin-ca-discovery-plan.md):
  // until provider/source dispatch exists, this entrypoint is ACME-only. A
  // server-scoped discovery domain whose desired provider is Cloudflare Origin
  // CA — or whose binding declares an explicit wildcard certificate source —
  // must never open an exact Let's Encrypt order: no ACME fallback for Origin
  // CA, and no exact-host fallback for a wildcard source. Defer with the
  // durable discovery-defer vocabulary (certificate material and retry state
  // retained, the queue rotates, nothing is counted as renewed or failed).
  // `verify` stays exempt: read-only inspection of installed material.
  if (opts.action !== "verify" && owner.kind === "server") {
    if (domainRecord.tlsProvider === "cloudflare-origin-ca") {
      throw new DiscoveryBackendUnavailableError(
        `Cloudflare Origin CA issuance for ${domainRecord.hostname} is not dispatched yet; the domain waits for its provider configuration instead of falling back to Let's Encrypt.`,
      );
    }
    const declarationBinding = await repos.discovery.getBindingForDomain(owner.serverId, domainRecord.hostname);
    if (declarationBinding?.tlsDeclaredWildcard != null) {
      throw new DiscoveryBackendUnavailableError(
        `${domainRecord.hostname} requests the shared wildcard certificate ${declarationBinding.tlsDeclaredWildcard}; wildcard source issuance is not dispatched yet, and an exact-host certificate is never ordered as a fallback.`,
      );
    }
  }

  // Provision and Verify share the same read-before-issue gate and locks.
  // Stale SSL metadata must not open a new order when a usable cert is already
  // on the serving host, or require DNS credentials merely to rediscover it.
  if (opts.action === "provision") {
    return provisionAuthorizedDomainCert({ domainRecord, owner }, opts);
  }

  return withSslProvider(owner, async ({ ssl, lockScope }) => {
    // `verify` is a read-only cert inspection (no ACME) → no lock. The remaining
    // `renew` action opens an ACME order, so serialize it per-hostname on the shared
    // issue lock — this is what stops the ssl:renew scheduler (which calls us with
    // action:"renew") from racing a manual Verify on the same domain — and then on
    // the per-box ACME lock, which stops it racing a DIFFERENT hostname for the
    // shared standalone challenge port.
    if (opts.action === "verify") {
      const result = await executeSslAction(ssl, domainRecord.hostname, opts.action);
      await persistSslResult(domainRecord.id, domainRecord.sslStatus, result);
      return result;
    }

    const isDns = ssl.certificateManagement !== "provider" && (
      opts.challenge === "dns-01" ||
      domainRecord.sslChallenge === "dns-01" ||
      isWildcardHostname(domainRecord.hostname));

    try {
      const result = await createProvisionLock(sslIssueLockKey(domainRecord.hostname)).run(async () => {
        const dnsHooks = isDns ? await resolveDns01Hooks(
          owner.kind === "project" ? owner.project.organizationId : owner.organizationId,
          domainRecord,
          opts,
        ) : {};
        const provOpts: ProvisionCertOptions = {
          ...(opts.onLog ? { onLog: opts.onLog } : {}),
          force: true,
          ...(ssl.certificateManagement === "provider" ? {} :
            isDns ? { challenge: "dns-01" } : opts.challenge ? { challenge: opts.challenge } : {}),
          ...dnsHooks,
        };
        // `renew` opens an ACME order exactly like provision: the server-domain
        // gate runs INSIDE the per-box lock so a container that stopped while
        // this hostname waited for the lock (or for the scheduler batch) cannot
        // have its order opened anyway. Every order-opening path is gated.
        return createProvisionLock(acmeIssueLockKey(lockScope)).run(async () => {
          if (owner.kind === "server") {
            await assertDiscoveryBackendFresh(owner, domainRecord.hostname);
            await assertTlsPolicyStillAcmeEligible(owner, domainRecord.id, domainRecord.hostname);
          }
          return executeSslAction(ssl, domainRecord.hostname, opts.action, provOpts);
        });
      });
      await persistSslResult(domainRecord.id, domainRecord.sslStatus, result);
      return result;
    } catch (err) {
      observeCaughtError(err, "platform/engine/lib/domain-ssl");
      // Issuance may have succeeded and a LATER step failed — never leave a valid
      // cert unrecorded. See {@link recoverIssuedCert}. Rethrows when it really failed.
      return recoverIssuedCert(ssl, domainRecord, err);
    }
  });
}

/**
 * ACME-as-verification for a self-hosted custom domain: obtain the cert for a
 * NOT-YET-VERIFIED domain. A successful issuance IS the proof that the hostname
 * resolves to this box and :80 is reachable — and it holds behind a CDN:
 * Cloudflare forwards the HTTP-01 challenge (proxied by the edge to certbot's
 * standalone server) to origin. That's why self-hosted verify drives this
 * instead of digging DNS, which a proxy in front would answer with the CDN's own
 * IP. `onLog` streams certbot's output live to the verify modal. Returns the
 * SslResult ({verified} on success); propagates the summarized certbot failure
 * so the caller can surface an actionable "not yet" message. Persisted on exit.
 */
/**
 * PROVIDER-SWITCH bookkeeping after a successful server-domain ACME run:
 * commit the letsencrypt provider inventory (releasing the replaced Origin CA
 * certificate for cleanup) — but ONLY with POSITIVE proof of the desired
 * provider, carrying the generation captured BEFORE issuance, fenced
 * transactionally:
 *
 *  - PROOF: the result must be RENEWABLE — issued by a public ACME CA. The
 *    ACME reuse path can hand back a still-valid ORIGIN CA certificate (it
 *    was already on the edge), and issuer DISPLAY strings cannot be trusted
 *    to distinguish (the bundled roots reduce to "CloudFlare, Inc." — a
 *    pattern on them misses real labels and a pattern on "Cloudflare" would
 *    match unrelated names). A non-renewable result is not proof; no commit.
 *  - GENERATION: the caller passes the policy generation captured BEFORE the
 *    order opened, INSIDE the issue lock. Reading the newest generation here
 *    would authorize a stale result after an intervening Cloudflare
 *    activation; the captured one refuses it.
 *  - FENCE: the transaction re-checks server ownership, provider, and that
 *    captured generation under the row lock.
 */
async function commitServerDomainActivation(
  owner: Extract<SslOwner, { kind: "server" }>,
  domainRecord: Domain,
  result: SslResult,
  expectedGeneration: number,
): Promise<void> {
  if (result.renewable !== true) return; // not provably Let's Encrypt material — never release inventory
  const landed = await repos.domain.commitServerDomainProvider({
    domainId: domainRecord.id,
    provider: "letsencrypt",
    expectedServerId: owner.serverId,
    expectedTlsProvider: "letsencrypt",
    expectedPolicyGeneration: expectedGeneration,
  });
  if (!landed) {
    errorDiagnostics.warn(
      "platform/engine/lib/domain-ssl",
      `[domain-ssl] provider-switch inventory commit for ${domainRecord.hostname} was fenced out (policy or generation moved on); the newer activation owns the bookkeeping.`,
    );
  }
}

export async function provisionDomainCertForVerify(
  hostname: string,
  opts: {
    projectId?: string;
    onLog?: (line: string) => void;
    force?: boolean;
    challenge?: "http-01" | "dns-01";
    dnsAuthHook?: string;
    dnsCleanupHook?: string;
  } = {},
): Promise<SslResult> {
  const authorization: DomainSslOptions = {
    action: "provision",
    projectId: opts.projectId,
    allowUnverified: true,
  };
  return withAuthorizedDomainRuntime(hostname, authorization, (authorized) =>
    provisionAuthorizedDomainCert(authorized, opts),
  );
}

async function provisionAuthorizedDomainCert(
  { domainRecord, owner }: AuthorizedDomain,
  opts: {
    projectId?: string;
    onLog?: (line: string) => void;
    force?: boolean;
    challenge?: "http-01" | "dns-01";
    dnsAuthHook?: string;
    dnsCleanupHook?: string;
  },
): Promise<SslResult> {
  return withSslProvider(owner, async ({ ssl, lockScope }) => {
    const isDns = ssl.certificateManagement !== "provider" && (
      opts.challenge === "dns-01" ||
      domainRecord.sslChallenge === "dns-01" ||
      isWildcardHostname(domainRecord.hostname));

    // Serialize issuance AND its activation bookkeeping per-hostname: one lock
    // acquisition covers the issue decision, the order, the persistence, and
    // the provider-switch commit. Releasing the lock between issuance and
    // bookkeeping would let an intervening Cloudflare activation interleave —
    // which is exactly why the commit fences on the generation captured BELOW,
    // BEFORE the order opened (reading the newest generation at commit time
    // would authorize a stale result).
    //
    // The nested per-box lock covers the OTHER collision: a different hostname on
    // the same box (the www sibling, the pending-SSL sweep) running certbot at the
    // same time and losing the race for the shared standalone port.
    // The policy generation captured BEFORE the order opens (inside the lock)
    // — the recovery path's commit fences on it too, hence the outer scope.
    let capturedGeneration = 0;
    try {
      return await createProvisionLock(sslIssueLockKey(domainRecord.hostname)).run(
        async () => {
          // Capture the policy generation NOW — before any order — for the
          // activation fence (server domains only; harmless otherwise).
          if (owner.kind === "server") {
            const policyNow = await repos.domain.getTlsPolicy(domainRecord.id);
            capturedGeneration = policyNow?.tlsPolicyGeneration ?? 0;
          }
          if (!opts.force) {
            const existing = await ssl.verifyCert(domainRecord.hostname).catch((diagnosticFailure) => {
              observeCaughtError(diagnosticFailure, "platform/engine/lib/domain-ssl");
              // An unreachable provider API cannot authorize another order.
              return ssl.certificateManagement === "provider" ? {
                domain: domainRecord.hostname, verified: false, expiresAt: "", issuer: "", reason: "read_error" as const,
                // Structured operation failures already carry safe recovery
                // guidance. Keep it instead of claiming a connection outage.
                ...(diagnosticFailure instanceof AppError ? { detail: safeErrorMessage(diagnosticFailure) } : {}),
              } : null;
            });
            // An issued provider certificate served incorrectly is an edge
            // problem. Automatic sweeps may observe it, never burn another
            // issuance on every retry. Connection loss is not evidence that a
            // fresh order is needed either. Explicit Renew retains its path.
            if (ssl.certificateManagement === "provider" && existing &&
              ["edge_invalid", "read_error", "pending"].includes(existing.reason ?? "")) return existing;
            // REUSE must be provider-aware: for a server-owned domain, a
            // healthy certificate that is NOT provably ACME-renewable may be
            // the Cloudflare Origin CA certificate while the policy already
            // says letsencrypt — a switch in flight. Returning it as success
            // would end the switch WITHOUT ever requesting the replacement
            // (the destructive relabel is prevented elsewhere; this is the
            // silent no-op variant). Fall through to issuance — the under-lock
            // eligibility gate still refuses orders for CF/wildcard intents.
            // Operator-uploaded (manualSsl) certificates are exempt: they are
            // legitimate final material and must not be replaced by ACME.
            const reuseBlockedByProviderSwitch =
              owner.kind === "server" &&
              existing !== null &&
              !("reason" in existing) &&
              existing.renewable !== true &&
              domainRecord.manualSsl !== true;
            if (existing && certComfortablyValid(existing) && !reuseBlockedByProviderSwitch) {
              await ssl.activateCert?.(domainRecord.hostname);
              opts.onLog?.(
                `A valid certificate is already present for ${domainRecord.hostname}` +
                  (existing.expiresAt ? ` (expires ${existing.expiresAt.slice(0, 10)})` : "") +
                  " — reusing it. No new certificate requested.",
              );
              // The reused certificate may BE the Origin CA one (provider
              // switch in flight): commitServerDomainActivation's positive
              // proof (renewable) refuses to release its inventory.
              await persistSslResult(domainRecord.id, domainRecord.sslStatus, existing);
              if (owner.kind === "server" && existing.verified) {
                await repos.domain.markServerDomainVerified(domainRecord.id).catch(() => {});
                await commitServerDomainActivation(owner, domainRecord, existing, capturedGeneration);
              }
              return existing;
            }
          }
          const dnsHooks = isDns
            ? await resolveDns01Hooks(
                owner.kind === "project" ? owner.project.organizationId : owner.organizationId,
                domainRecord,
                opts,
              )
            : {};
          // Decided to issue (missing / near-expiry / forced): pass `force` so the
          // adapter runs certbot even when a stale cert file is present on disk —
          // otherwise its file-exists short-circuit would return the old cert and a
          // near-expiry renewal would silently no-op. The server-domain ACME gate
          // runs INSIDE the per-box lock, immediately before the order: the
          // container can stop while this hostname waited for the lock, and a
          // queued order must not open for a backend that is no longer running.
          const result = await createProvisionLock(acmeIssueLockKey(lockScope)).run(async () => {
            if (owner.kind === "server") {
              await assertDiscoveryBackendFresh(owner, domainRecord.hostname);
              await assertTlsPolicyStillAcmeEligible(owner, domainRecord.id, domainRecord.hostname);
            }
            return ssl.provisionCert(domainRecord.hostname, {
              onLog: opts.onLog,
              force: true,
              ...(ssl.certificateManagement === "provider" ? {} : { challenge: isDns ? "dns-01" as const : "http-01" as const }),
              ...dnsHooks,
            });
          });
          // Activation bookkeeping INSIDE the hostname lock: persist, verify
          // (ACME-as-verification), and the FENCED provider-switch commit.
          await persistSslResult(domainRecord.id, domainRecord.sslStatus, result);
          if (owner.kind === "server" && result.verified) {
            await repos.domain.markServerDomainVerified(domainRecord.id).catch((diagnosticFailure) => {
              observeCaughtError(diagnosticFailure, "platform/engine/lib/domain-ssl");
            });
            await commitServerDomainActivation(owner, domainRecord, result, capturedGeneration);
          }
          return result;
        },
      );
    } catch (err) {
      observeCaughtError(err, "platform/engine/lib/domain-ssl");
      // This is the path that lost TLS: a cert was issued, the post-issue read threw,
      // and the row stayed `provisioning`/null-expiry — invisible to the renewer. See
      // {@link recoverIssuedCert}. Rethrows when issuance really failed, so the caller
      // still surfaces the summarized certbot cause.
      const recovered = await recoverIssuedCert(ssl, domainRecord, err);
      if (owner.kind === "server" && recovered.verified) {
        await repos.domain.markServerDomainVerified(domainRecord.id).catch(() => {});
        // Recovery runs after the lock released — re-acquire it for the
        // bookkeeping, still fenced on the captured generation.
        await createProvisionLock(sslIssueLockKey(domainRecord.hostname))
          .run(() => commitServerDomainActivation(owner, domainRecord, recovered, capturedGeneration))
          .catch(() => {});
      }
      opts.onLog?.(
        `A valid certificate for ${domainRecord.hostname} is present on the edge (expires ` +
          `${recovered.expiresAt.slice(0, 10)}) — recorded it, renewal is scheduled.`,
      );
      return recovered;
    }
  });
}

/**
 * Install a SHARED wildcard certificate under its pattern directory. The
 * wildcard pattern has NO domain row of its own — authorization runs through
 * the REQUESTING CHILD (a discovered, enrolled domain on this server), while
 * the material itself installs to certDir/<pattern> where every sibling
 * resolves it through the parent-wildcard lookup. Verification reads the
 * pattern through the provider directly (a child's read could return its own
 * exact certificate). Recovery mirrors the exact flow: a staged pair whose
 * fingerprint matches skips installation. MUST be called under the per-
 * hostname lock of the PATTERN.
 */
export async function installSharedWildcardCert(
  childHostname: string,
  wildcard: string,
  cert: ManualCert,
  opts: { serverId: string; expectedFingerprint: string; children?: string[]; replaceCertbot?: boolean },
): Promise<{ outcome: "installed" | "recovered"; result: SslResult }> {
  const { owner } = await resolveAuthorizedDomain(childHostname, {
    action: "provision",
    allowUnverified: true,
    serverId: opts.serverId,
  });
  if (owner.kind !== "server") {
    throw new ForbiddenError("Shared wildcard installation is restricted to server-owned domains.");
  }
  await assertDiscoveryBackendFresh(owner, childHostname);
  return withSslProvider(owner, async ({ ssl }) => {
    if (!ssl.installSharedWildcardCert) {
      throw new AppError(
        `This server's edge provider cannot host shared wildcard certificates.`,
        502,
        "DISCOVERY_CERT_INSTALL_FAILED",
      );
    }
    // Crash recovery probe: does the pattern directory already hold our pair?
    const current = await ssl.verifyCert(wildcard);
    const recovered = current.verified && current.fingerprint === opts.expectedFingerprint;
    // ALWAYS run the install, even on a recovered pair: a crash between
    // staging and activation leaves exactly this state — material present,
    // child routes never switched. Re-staging identical material is harmless
    // (snapshot + atomic stage), and the activation pass runs with rollback.
    const result = await ssl.installSharedWildcardCert(wildcard, cert, {
      children: opts.children,
      replaceCertbot: opts.replaceCertbot,
    });
    if (!result.verified) {
      throw new AppError(
        `The shared certificate for ${wildcard} could not be installed; the previous certificate remains on the edge.`,
        502,
        "DISCOVERY_CERT_INSTALL_FAILED",
      );
    }
    // Verify THROUGH the requesting child: the adapter re-registered child
    // routes to inherit the pattern, so the child's own read must now report
    // the shared fingerprint — proving children USE the wildcard, not merely
    // that files exist under the pattern directory.
    const serving = await ssl.verifyCert(childHostname);
    if (!serving.verified || serving.fingerprint !== opts.expectedFingerprint) {
      throw new AppError(
        `The shared certificate for ${wildcard} installed, but ${childHostname} does not serve it yet; activation retries.`,
        502,
        "DISCOVERY_CERT_INSTALL_FAILED",
      );
    }
    return { outcome: recovered ? "recovered" : "installed", result: { ...result, fingerprint: serving.fingerprint } };
  });
}

/**
 * Switch every sibling route of a SHARED wildcard certificate to serving it.
 * Used on the REUSE path: the pattern directory is already healthy on the
 * edge (proven through the requesting child), but a sibling whose route was
 * never activated — newly enrolled, or superseded before its own operation
 * ran — would stay without TLS forever, because its dispatch would REUSE and
 * only commit database inventory. Authorized through the REQUESTING CHILD
 * (the wildcard has no domain row); each activation re-registers that
 * sibling's vhost with TLS and reloads, with the adapter's own rollback
 * (a refused config test never reaches a reload).
 */
export async function activateSharedWildcardChildren(
  childHostname: string,
  wildcard: string,
  siblings: string[],
  opts: { serverId: string },
): Promise<void> {
  const { owner } = await resolveAuthorizedDomain(childHostname, {
    action: "provision",
    allowUnverified: true,
    serverId: opts.serverId,
  });
  if (owner.kind !== "server") {
    throw new ForbiddenError("Shared wildcard activation is restricted to server-owned domains.");
  }
  await assertDiscoveryBackendFresh(owner, childHostname);
  return withSslProvider(owner, async ({ ssl }) => {
    for (const sibling of siblings) {
      await ssl.activateCert?.(sibling);
    }
  });
}

/**
 * Install an operator-supplied certificate on the host that serves the domain
 * (resolved the same way as manageDomainSsl). Infra-only — the caller owns the
 * domain-row update (manualSsl flag + ssl status). Enforces the same ownership
 * + verified guards as the other SSL actions.
 */
export async function installDomainCert(
  hostname: string,
  cert: ManualCert,
  opts: {
    projectId?: string;
    allowUnverified?: boolean;
    beforeInstall?: () => Promise<void>;
    onInstalled?: (domain: Domain, result: SslResult) => Promise<void>;
  } = {},
): Promise<SslResult> {
  const authorization: DomainSslOptions = {
    action: "provision",
    projectId: opts.projectId,
    allowUnverified: opts.allowUnverified,
  };
  return withAuthorizedDomainRuntime(hostname, authorization, async ({ domainRecord, owner }) => {
    return withSslProvider(owner, ({ ssl }) =>
      createProvisionLock(sslIssueLockKey(domainRecord.hostname)).run(async () => {
        await opts.beforeInstall?.();
        const result = await ssl.installCert(domainRecord.hostname, cert);
        if (result.verified) await opts.onInstalled?.(domainRecord, result);
        return result;
      }),
    );
  });
}

/**
 * Re-activate the serving route for a discovered domain's certificate: an
 * idempotent re-register that resolves the certificate NOW and reloads (a
 * route already referencing the resolved material rewrites identical config).
 * The TLS reuse paths need this because a certificate READ is resolved through
 * certDir — an inherited parent-wildcard pair satisfies it even while the
 * live vhost still serves the enrollment bootstrap pair — so only a
 * re-register makes the route reference the material the inventory records.
 * Read-only failures of the route lookup leave an absent route untouched
 * (certificate-only enrollment is valid before the first apply).
 */
export async function activateServerDomainCert(
  hostname: string,
  opts: { serverId: string },
): Promise<void> {
  const { owner } = await resolveAuthorizedDomain(hostname, {
    action: "provision",
    allowUnverified: true,
    serverId: opts.serverId,
  });
  if (owner.kind !== "server") {
    throw new ForbiddenError("Server-domain certificate activation is restricted to server-owned domains.");
  }
  await assertDiscoveryBackendFresh(owner, hostname);
  return withSslProvider(owner, async ({ ssl }) => {
    await ssl.activateCert?.(hostname);
  });
}

/**
 * Read the certificate currently on the SERVER edge for a discovered domain
 * (read-only, no lock): the rotation/repair decision's source of truth. The
 * database's active inventory can lie after a server rebuild — the edge is
 * what actually answers TLS. Returns the provider's SslResult (verified,
 * fingerprint, reason taxonomy: "missing"/"invalid"/"read_error").
 */
export async function readServerDomainCert(
  hostname: string,
  opts: { serverId: string },
): Promise<SslResult> {
  const { owner } = await resolveAuthorizedDomain(hostname, {
    action: "verify",
    allowUnverified: true,
    serverId: opts.serverId,
  });
  if (owner.kind !== "server") {
    throw new ForbiddenError("Server-domain certificate reads are restricted to server-owned domains.");
  }
  return withSslProvider(owner, ({ ssl }) => ssl.verifyCert(hostname));
}

/**
 * What the server edge's MANAGED vhost for a discovered domain is CONFIGURED
 * to serve, compared against the expected certificate source — the
 * route-activation proof the TLS lifecycle was missing. Material reads
 * (`readServerDomainCert`, `manageDomainSsl("verify")`) resolve through the
 * certificate DIRECTORY, so healthy files never prove the route selects them:
 * a route still on its enrollment bootstrap pair, or pointing at an outdated
 * exact/shared source, reads as healthy while visitors get the wrong
 * certificate.
 *
 * The signal itself is a CONFIG-FILE inspection (`ssl_certificate` in the
 * generated conf): it proves the configured selection, never what a running
 * listener serves — callers must not word outcomes as listener verification.
 * All answers stay distinguishable so callers can decide between "queue
 * activation repair", "leave it alone", and "fall back to the files-only
 * decision":
 *
 *  - "expected"         — the managed vhost selects the expected source
 *                         (exact hostname, or the declared shared wildcard).
 *  - "drifted"          — the managed vhost CONFIRMABLY selects another source
 *                         (bootstrap, a foreign directory, an outdated path).
 *  - "no_tls_listener"  — a managed vhost exists but has no ssl_certificate
 *                         (an HTTP-only conf for a hostname whose TLS is ours).
 *  - "no_route"         — no managed vhost at all. NOT drift: restoring a
 *                         missing route is the repair sweep's own state, and
 *                         activation would silently no-op (it re-registers
 *                         from the sidecar, which is gone with the route).
 *  - "unavailable"      — the serving edge keeps no generated config (cloud
 *                         API, no-edge desktop): there is no signal, and the
 *                         files-only decision of the caller's existing proof
 *                         stands unchanged.
 *  - "unproven"         — the conf exists but could not be read (transport).
 *                         Never drift and never health — retryable, and the
 *                         caller decides like its other unprovable reads.
 *
 * Transport failures are REPORTED, not thrown: this is a decision input, and
 * callers already own the vocabulary for unprovable reads (queue durable work
 * on the ensure path; skip this cycle on the periodic audit). Authorization
 * and ownership failures (vanished row, foreign owner) still propagate.
 */
export type ServerDomainVhostCertProbe =
  | { status: "expected" }
  | { status: "drifted"; certPath: string }
  | { status: "no_tls_listener" }
  | { status: "no_route" }
  | { status: "unavailable" }
  | { status: "unproven" };

export async function probeServerDomainVhostCert(
  hostname: string,
  opts: { serverId: string; expectedCertDomain: string },
): Promise<ServerDomainVhostCertProbe> {
  const { owner } = await resolveAuthorizedDomain(hostname, {
    action: "verify",
    allowUnverified: true,
    serverId: opts.serverId,
  });
  if (owner.kind !== "server") {
    throw new ForbiddenError("Server-domain vhost certificate reads are restricted to server-owned domains.");
  }
  return withSslProvider(owner, async (provider) => {
    // Same platform, same resolution: the box that serves the certificate owns
    // the vhost conf. No signal (cloud API, no-edge desktop) is a clean
    // "unavailable" — never drift, and never a reason to queue repair work
    // that could not be classified.
    if (!provider.routing.readVhostCertSelection) return { status: "unavailable" };
    try {
      const selection = await provider.routing.readVhostCertSelection(hostname, {
        expectedCertDomain: opts.expectedCertDomain,
      });
      if (selection === null) return { status: "no_route" };
      if (selection.selection === "expected") return { status: "expected" };
      if (selection.selection === "no_tls_listener") return { status: "no_tls_listener" };
      return { status: "drifted", certPath: selection.certPath };
    } catch (error) {
      observeCaughtError(error, "platform/engine/lib/domain-ssl");
      return { status: "unproven" };
    }
  });
}

/**
 * Install an Origin CA certificate (candidate inventory) on the SERVER edge
 * that serves a discovered domain — the discovery counterpart of
 * installDomainCert, with the phases the queue's install dispatch needs:
 *
 *  1. AUTHORIZATION, fresh: the domain row is re-resolved NOW (owner must be
 *     the server the operation claims; the row must still exist). This is the
 *     immediate-before-install owner recheck, not the one from enqueue time.
 *  2. BACKEND FRESHNESS: the same fresh-inspection gate ACME uses — a stopped
 *     or unobservable discovered backend refuses installation (defer, not
 *     fail).
 *  3. CRASH RECOVERY: if the on-disk certificate already matches the
 *     expected fingerprint, installation is SKIPPED — but files are not
 *     proof of activation (a crash between staging and reload leaves the
 *     staged pair unloaded), so recovery EXPLICITLY activates the matching
 *     certificate before reporting success. The fingerprint comparison is
 *     the proof that the pair is exactly our candidate (SHA-256).
 *  4. INSTALLATION through the shared provider path with its snapshot +
 *     rollback protection: a failed install restores the previous cert pair
 *     and reload — working TLS is preserved, the caller defers, nothing in
 *     the database advanced. Domain verification converges through the
 *     activation commit (markActive sets verified with the inventory), so
 *     both the fresh and recovery paths end identically.
 *
 * MUST be called while holding sslIssueLockKey(hostname) — the queue's
 * dispatch holds it across issuance + installation; acquiring it here again
 * would deadlock on the non-reentrant keyed mutex.
 */
export async function installDiscoveryServerCert(
  hostname: string,
  cert: ManualCert,
  opts: {
    /** Must match the domain row's serverId (ownership scope). */
    serverId: string;
    /** The candidate's SHA-256 fingerprint — the crash-recovery comparison. */
    expectedFingerprint: string;
  },
): Promise<{ outcome: "installed" | "recovered"; result: SslResult }> {
  const { owner } = await resolveAuthorizedDomain(hostname, {
    action: "provision",
    allowUnverified: true, // discovery verification is issuance-shaped; the queue owns eligibility
    serverId: opts.serverId,
  });
  if (owner.kind !== "server") {
    throw new ForbiddenError("Discovery certificate installation is restricted to server-owned domains.");
  }
  // Running-backend gate: same fresh-inspection contract as issuance.
  await assertDiscoveryBackendFresh(owner, hostname);

  return withSslProvider(owner, async ({ ssl }) => {
    // Crash recovery BEFORE any disk write: does the on-disk pair match our
    // candidate? Files alone are NOT proof of activation — a crash between
    // staging and reload leaves the new files on disk while the edge still
    // serves the old certificate. Recovery therefore EXPLICITLY activates
    // (re-registers the route + reloads; idempotent) so the matching cert is
    // genuinely live before the caller commits. A provider without
    // activation cannot prove liveness — fall through to a full install.
    const current = await ssl.verifyCert(hostname);
    const onDiskMatches = current.verified && current.fingerprint && current.fingerprint === opts.expectedFingerprint;
    if (onDiskMatches && ssl.activateCert) {
      // Complete the interrupted renewal-ownership takeover BEFORE activating
      // (mirrors writeCert's stage → remove renewal record → activate): a
      // crash between staging and the removal otherwise leaves Certbot able
      // to REPLACE the Origin CA certificate on its next run.
      await ssl.takeoverRenewalOwnership?.(hostname);
      await ssl.activateCert(hostname);
      return { outcome: "recovered", result: current };
    }
    // Install (validate → snapshot → stage → activate, with rollback on any
    // failure — the provider restores the previous pair and reload).
    const result = await ssl.installCert(hostname, cert);
    if (!result.verified) {
      throw new AppError(
        `The certificate for ${hostname} could not be installed; the previous certificate remains on the edge.`,
        502,
        "DISCOVERY_CERT_INSTALL_FAILED",
      );
    }
    // Belt and braces: what was staged must be exactly the candidate.
    if (result.fingerprint && result.fingerprint !== opts.expectedFingerprint) {
      throw new AppError(
        `The installed certificate for ${hostname} does not match the issued candidate; the previous certificate remains on the edge.`,
        502,
        "DISCOVERY_CERT_INSTALL_FAILED",
      );
    }
    return { outcome: "installed", result };
  });
}

/** Preparing/finalizing an ACME order does not mutate the runtime. Retain the
 * provider only for that bounded request, never while waiting for manual DNS. */
export async function withDomainDnsCertificateProvider<T>(
  hostname: string,
  projectId: string,
  work: (provider: DnsCertificateProvider) => Promise<T>,
): Promise<T> {
  const { domainRecord, owner } = await resolveAuthorizedDomain(hostname, {
    action: "provision", projectId, allowUnverified: true,
  });
  if (tlsIssuedElsewhere(domainRecord)) throw new ValidationError("TLS for this domain is managed externally; a local DNS challenge is not needed.");
  return withSslProvider(owner, async ({ ssl }) => {
    if (!ssl.dnsChallengeProvider) throw new ValidationError("Manual DNS certificates are unavailable on this deployment target. Its edge provider manages HTTPS.");
    return work(await ssl.dnsChallengeProvider());
  });
}

/**
 * Check whether a usable cert for this hostname is ALREADY present on the
 * host that serves it (e.g. left by a prior deploy of the same box)? No
 * issuance, no ACME rate-limit cost. Allows a not-yet-verified row — the
 * migration/first-publish reuse path (domain.service → reuseServerCertForDomain)
 * runs before the domain is verified, so it can't use manageDomainSsl (which
 * gates on `verified`). Read-only by default; explicit verification may also
 * activate the route under the normal runtime and hostname locks.
 */
export async function verifyExistingCert(
  hostname: string,
  opts: { projectId?: string; activate?: boolean } = {},
): Promise<SslResult> {
  const authorization: DomainSslOptions = {
    action: "verify",
    projectId: opts.projectId,
    allowUnverified: true,
  };
  const inspect = ({ domainRecord, owner }: AuthorizedDomain) => withSslProvider(owner, async ({ ssl }) => {
    const result = await ssl.verifyCert(domainRecord.hostname);
    if (result.verified && opts.activate) await ssl.activateCert?.(domainRecord.hostname);
    await persistSslResult(domainRecord.id, domainRecord.sslStatus, result);
    return result;
  });
  return opts.activate
    ? withAuthorizedDomainRuntime(hostname, authorization, (authorized) =>
      createProvisionLock(sslIssueLockKey(authorized.domainRecord.hostname)).run(() => inspect(authorized)))
    : inspect(await resolveAuthorizedDomain(hostname, authorization));
}
