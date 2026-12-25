"use client";

import { useId } from "react";
import { Icon } from "@repo/ui/icons";
import type { SshConnectionChoice } from "@repo/core";
import { useI18n } from "@/components/i18n-provider";
import { CustomSelect } from "@/components/ui/CustomSelect";

/**
 * The three ways a server can be reached: ordinary SSH, SSH over Tailscale, or
 * SSH through Cloudflare Access. A presentation choice — Tailscale is not a
 * different SSH authentication, only a different network — and the one place
 * that turns the choice into the transport + network pair the API stores.
 */
export function SshTransportField({
  value,
  onChange,
  disabled,
  offerTailscale = true,
}: {
  value: SshConnectionChoice;
  onChange: (value: SshConnectionChoice) => void;
  disabled?: boolean;
  /** Off where the tailnet picker cannot run: the first-run wizard is pre-auth. */
  offerTailscale?: boolean;
}) {
  const { t } = useI18n();
  const id = useId();
  const copy = t.servers.sshTransport;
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
            value: "ssh",
            label: copy.direct,
            icon: <Icon name="server" className="size-4 text-muted-foreground" />,
          },
          ...(offerTailscale
            ? [
                {
                  value: "tailscale" as const,
                  label: copy.tailscale,
                  icon: <Icon name="network" className="size-4 text-muted-foreground" />,
                },
              ]
            : []),
          {
            value: "cloudflare",
            label: "Cloudflare Access",
            icon: <Icon name="cloud" className="size-4 text-warning" />,
          },
        ]}
      />
      {value === "cloudflare" && <p className="mt-2 text-xs text-muted-foreground">{copy.help}</p>}
      {value === "tailscale" && (
        <p className="mt-2 text-xs text-muted-foreground">{copy.tailscaleHelp}</p>
      )}
    </div>
  );
}
