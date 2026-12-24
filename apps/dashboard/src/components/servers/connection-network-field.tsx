"use client";

import { useId } from "react";
import { Icon } from "@repo/ui/icons";
import type { SshConnectionNetwork } from "@repo/core";
import { useI18n } from "@/components/i18n-provider";
import { CustomSelect } from "@/components/ui/CustomSelect";

/**
 * Which network the direct SSH dial uses. Ordinary SSH credentials and host-key
 * verification apply in both modes — Tailscale is the network layer, never a
 * different SSH authentication. Shown only while the transport is direct SSH;
 * Cloudflare Access has no tailnet semantics.
 */
export function ConnectionNetworkField({
  value,
  onChange,
  disabled,
}: {
  value: SshConnectionNetwork;
  onChange: (value: SshConnectionNetwork) => void;
  disabled?: boolean;
}) {
  const { t } = useI18n();
  const id = useId();
  const copy = t.servers.connectionNetwork;
  return (
    <div>
      <label htmlFor={id} className="block text-sm font-medium text-muted-foreground mb-1.5">
        {copy.label}
      </label>
      <CustomSelect
        id={id}
        aria-label={copy.label}
        variant="input"
        value={value}
        disabled={disabled}
        onChange={onChange}
        options={[
          {
            value: "default",
            label: copy.default,
            icon: <Icon name="server" className="size-4 text-muted-foreground" />,
          },
          {
            value: "tailscale",
            label: copy.tailscale,
            icon: <Icon name="network" className="size-4 text-muted-foreground" />,
          },
        ]}
      />
      {value === "tailscale" && <p className="mt-2 text-xs text-muted-foreground">{copy.help}</p>}
    </div>
  );
}
