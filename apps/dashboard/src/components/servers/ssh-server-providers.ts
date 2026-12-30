import { INFRASTRUCTURE_PROVIDERS, type InfrastructureProviderId } from "@repo/core";

const guides: Partial<Record<InfrastructureProviderId, string>> = {
  digitalocean: "https://docs.digitalocean.com/products/droplets/how-to/connect-with-ssh/",
  "hetzner-cloud":
    "https://docs.hetzner.com/cloud/servers/getting-started/connecting-to-the-server/",
  ovh: "https://github.com/ovh/docs/blob/develop/pages/public_cloud/compute/public-cloud-first-steps/guide.en-gb.md#step-5-connect-to-the-instance",
};

/**
 * Connection-guide providers that are NOT in the infrastructure catalog.
 *
 * Adding Contabo to `INFRASTRUCTURE_PROVIDERS` would claim private-network and
 * MTU capabilities (that catalog drives cluster networking) which no adapter
 * validates, and a cloud account that does not exist. An entry here is
 * presentation and onboarding guidance only: connect an EXISTING VPS/VDS by
 * ordinary SSH — or SSH over Tailscale — through the shared server form. It
 * implies no VM provisioning, no provider credential, and no cluster feature;
 * removing the connection never deletes the machine.
 */
const guideOnlyProviders = [
  {
    id: "contabo",
    name: "Contabo",
    guide: "https://help.contabo.com/en/support/solutions/articles/103000271271-how-do-i-connect-to-my-contabo-server-for-the-first-time-",
  },
] as const;

export interface SshServerGuideProvider {
  id: string;
  name: string;
  guide: string;
}

export const sshServerProviders: SshServerGuideProvider[] = [
  ...INFRASTRUCTURE_PROVIDERS.flatMap(({ id, name }) => {
    const guide = guides[id];
    return guide ? [{ id, name, guide }] : [];
  }),
  ...guideOnlyProviders,
];

export function sshServerSetupHref(provider: string, from?: "integrations" | "providers") {
  const query = new URLSearchParams({ provider });
  if (from) query.set("from", from);
  return `/servers/new?${query}#server-connection`;
}
