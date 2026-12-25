import { AppError, isTailscaleSshAuth, normalizeSshConnectionNetwork } from "@repo/core";
import { env } from "../config/env";
import { boxOwningOrgId } from "./box-org";
import { nativeHostExecutionEnabled } from "../native/execution-policy";

interface SshCredentialSettings {
  sshAuthMethod?: string | null;
  sshPrivateKey?: string | null;
  sshKeyPath?: string | null;
  sshTransport?: string | null;
  sshJumpHost?: string | null;
  connectionNetwork?: string | null;
}

/**
 * Whether this caller may use what is the control-plane OPERATOR's own: their
 * key files and agent, their Cloudflare tunnel identity, their tailnet
 * membership. Account-owned credentials — a password, an uploaded key — need
 * none of this and any authorized organization may use them.
 *
 * One predicate, so the question asked when a connection is SAVED and the flag
 * the DIAL enforces cannot drift apart.
 */
export async function mayUseOperatorIdentity(
  organizationId?: string | null,
  localBootstrap = false,
): Promise<boolean> {
  // Match local execution policy for an embedding application's explicit opt-in.
  // SaaS never inherits that permission, even when the native SDK is enabled.
  if (!env.CLOUD_MODE && process.env.OPENSHIP_NATIVE === "true" && nativeHostExecutionEnabled())
    return true;
  // The only bootstrap caller has already proved a local, unconfigured instance.
  if (
    !env.CLOUD_MODE &&
    (localBootstrap || (organizationId && organizationId === (await boxOwningOrgId())))
  )
    return true;
  return false;
}

/**
 * Refuse a connection that would use the operator's own identity to an
 * organization that does not own this box. This gate also protects
 * retained/imported server records.
 *
 * Tailscale is keyed on the NETWORK, not only on the Tailscale SSH label.
 * Reaching a tailnet address rides on the control plane's own tailnet
 * membership, and a Tailscale SSH server signs that identity in WITHOUT asking
 * for a password or key — so a Tailscale connection declared as "password" with
 * any dummy value would be signed in as the operator just the same. Every
 * connection on that network is therefore the operator's to allow.
 */
export async function assertOperatorSshAccess(
  settings: SshCredentialSettings,
  organizationId?: string | null,
  localBootstrap = false,
): Promise<void> {
  const onTailnet =
    isTailscaleSshAuth(settings.sshAuthMethod) ||
    normalizeSshConnectionNetwork(settings.connectionNetwork) === "tailscale";
  const operatorIdentity =
    onTailnet ||
    settings.sshAuthMethod === "agent" ||
    (settings.sshAuthMethod === "key" && !settings.sshPrivateKey && !!settings.sshKeyPath) ||
    settings.sshTransport === "cloudflare" ||
    !!settings.sshJumpHost?.trim();
  if (!operatorIdentity) return;
  if (await mayUseOperatorIdentity(organizationId, localBootstrap)) return;
  throw new AppError(
    onTailnet
      ? "This connection would use the control-plane operator's tailnet identity. Use direct SSH with a password or upload your own private key for this workspace."
      : "This connection uses the control-plane operator's SSH credentials. Use direct SSH with a password or upload your own private key for this workspace.",
    403,
    "OPERATOR_SSH_ACCESS_REQUIRED",
  );
}
