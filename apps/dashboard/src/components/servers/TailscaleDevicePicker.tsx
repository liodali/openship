"use client";

import { useEffect, useId, useRef, useState } from "react";
import type { CredentialProvider } from "@repo/core";
import type { TailscaleDevice, TailscaleInventory } from "@repo/contracts";
import { Icon } from "@repo/ui/icons";
import { CredentialForm } from "@/components/credentials/CredentialForm";
import { useI18n } from "@/components/i18n-provider";
import { Button } from "@/components/ui/button";
import { CustomSelect } from "@/components/ui/CustomSelect";
import { SkeletonBlock } from "@/components/ui/Skeleton";
import { authClient } from "@/lib/auth-client";
import { credentialsApi } from "@/lib/api/credentials";
import { systemApi } from "@/lib/api/system";

const MANUAL = "manual";

/** The address the form should dial: the MagicDNS name when there is one, else the tailnet IP. */
export function deviceHost(device: Pick<TailscaleDevice, "name" | "v4">): string {
  return device.name || device.v4 || "";
}

function sameHost(a: string, b: string): boolean {
  const norm = (value: string) => value.trim().toLowerCase().replace(/\.+$/, "");
  return norm(a) !== "" && norm(a) === norm(b);
}

/**
 * Pick a machine from the organization's Tailscale tailnet instead of typing its
 * address. Read-only: it lists what the connected account can see and hands the
 * chosen address to the form, which still proves it with a real connection test.
 *
 * An offered machine is not a promise that it can be reached. The controller host
 * has to be on the tailnet, its policy has to allow the port, and the machine's
 * ordinary SSH server has to answer — so the notes below the list name what the
 * account already knows (offline, port 22 taken by Tailscale SSH, incoming
 * connections blocked, already connected) rather than letting a failed test be
 * the first sign.
 */
export function TailscaleDevicePicker({
  host,
  disabled,
  onBusyChange,
  onChange,
  onDevice,
}: {
  /** The address currently in the form; selects its machine when it matches one. */
  host: string;
  disabled?: boolean;
  /** The embedded account form owns submission while it is open. */
  onBusyChange?: (busy: boolean) => void;
  onChange: (host: string) => void;
  /** What the tailnet account knows about the machine the form points at (null
   *  for none): whether it has Tailscale SSH decides whether the form can offer
   *  sign-in by tailnet identity. */
  onDevice?: (device: TailscaleDevice | null) => void;
}) {
  const { t } = useI18n();
  const copy = t.servers.tailscale;
  const id = useId();
  const [attempt, setAttempt] = useState(0);
  const [inventory, setInventory] = useState<TailscaleInventory | null>(null);
  const [failed, setFailed] = useState(false);
  const [canConnect, setCanConnect] = useState(false);
  const [provider, setProvider] = useState<CredentialProvider | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [detail, setDetail] = useState<TailscaleDevice | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);

  useEffect(() => {
    let current = true;
    setFailed(false);
    void Promise.all([
      systemApi.listTailscaleDevices(),
      authClient.organization.getActiveMemberRole(),
      credentialsApi.providers(),
    ])
      .then(([listed, role, catalog]) => {
        if (!current) return;
        setInventory(listed.data);
        setCanConnect(!role.error && ["owner", "admin"].includes(role.data?.role ?? ""));
        setProvider(catalog.data.find((row) => row.id === "tailscale") ?? null);
      })
      .catch(() => {
        if (!current) return;
        setFailed(true);
      });
    return () => {
      current = false;
    };
  }, [attempt]);

  // Read the full record of the machine the form points at: the list does not
  // say whether native Tailscale SSH is on, and that is the note worth having.
  useEffect(() => {
    const device = inventory?.connected
      ? inventory.devices.find((row) =>
          [row.name, row.v4 ?? ""].some((address) => sameHost(address, host)),
        )
      : undefined;
    setDetail(null);
    if (!device) return;
    let current = true;
    setDetailLoading(true);
    void systemApi
      .getTailscaleDevice(device.id)
      .then((full) => {
        if (current) setDetail(full.data);
      })
      .catch(() => {
        /* the list record is still enough to show the machine */
      })
      .finally(() => {
        if (current) setDetailLoading(false);
      });
    return () => {
      current = false;
    };
  }, [inventory, host]);

  const devices = inventory?.connected ? inventory.devices : [];
  const selected = devices.find((row) =>
    [row.name, row.v4 ?? ""].some((address) => sameHost(address, host)),
  );
  const known = detail ?? selected;
  // Report the machine's facts upward. The callback lives in a ref so this runs
  // when the MACHINE changes, not on every parent render.
  const onDeviceRef = useRef(onDevice);
  onDeviceRef.current = onDevice;
  useEffect(() => {
    onDeviceRef.current?.(known ?? null);
  }, [known]);
  const onlineDot = (online: boolean) => (
    <span
      className={`inline-block size-2 rounded-full shrink-0 ${online ? "bg-emerald-500" : "bg-muted-foreground/40"}`}
    />
  );

  if (!inventory && !failed) {
    return (
      <div>
        <label className="block text-sm font-medium text-muted-foreground mb-1.5">
          {copy.machine}
        </label>
        <SkeletonBlock className="h-10 w-full rounded-[10px]" />
        <SkeletonBlock className="h-3 w-2/3 mt-2" />
      </div>
    );
  }

  if (failed || !inventory) {
    return (
      <div>
        <label className="block text-sm font-medium text-muted-foreground mb-1.5">
          {copy.machine}
        </label>
        <p className="text-xs text-muted-foreground" role="alert">
          {copy.loadFailed}
        </p>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="mt-1 -ms-2"
          disabled={disabled}
          onClick={() => setAttempt((n) => n + 1)}
        >
          {copy.retry}
        </Button>
      </div>
    );
  }

  if (!inventory.connected) {
    return (
      <div className="rounded-xl border border-border/60 bg-muted/30 p-3.5">
        <div className="flex items-start gap-2.5">
          <div className="w-8 h-8 rounded-lg bg-muted/60 flex items-center justify-center shrink-0">
            <Icon name="network" className="size-4 text-muted-foreground" />
          </div>
          <div className="min-w-0 flex-1">
            <p className="text-sm font-medium text-foreground">{copy.connectTitle}</p>
            <p className="mt-0.5 text-xs text-muted-foreground">{copy.connectBody}</p>
          </div>
        </div>
        {connecting && provider ? (
          <div className="mt-3">
            <CredentialForm
              key={provider.id}
              provider={provider}
              tokenCreationUrl="https://console.tailscale.com/admin/settings/trust-credentials"
              onBusyChange={onBusyChange}
              onCancel={() => setConnecting(false)}
              onSaved={() => {
                setConnecting(false);
                // A new connection has no inventory cached yet; read it afresh.
                setAttempt((n) => n + 1);
              }}
            />
          </div>
        ) : (
          <div className="mt-2.5 flex flex-wrap items-center gap-x-3 gap-y-1.5 ps-[42px]">
            {canConnect && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={disabled}
                onClick={() => setConnecting(true)}
              >
                {copy.connectAction}
              </Button>
            )}
            <p className="text-xs text-muted-foreground">
              {canConnect ? copy.orManual : copy.noPermission}
            </p>
          </div>
        )}
      </div>
    );
  }

  if (devices.length === 0) {
    return (
      <p className="text-xs text-muted-foreground">
        {copy.empty} {copy.orManual}
      </p>
    );
  }

  return (
    <div>
      <label htmlFor={id} className="block text-sm font-medium text-muted-foreground mb-1.5">
        {copy.machine}
      </label>
      <CustomSelect
        id={id}
        aria-label={copy.machine}
        variant="input"
        value={selected?.id ?? MANUAL}
        disabled={disabled}
        onChange={(value) => {
          const device = devices.find((row) => row.id === value);
          if (device) onChange(deviceHost(device));
        }}
        options={[
          {
            value: MANUAL,
            label: copy.manual,
            icon: <Icon name="server" className="size-4 text-muted-foreground" />,
          },
          ...devices.map((device) =>
            device.isController
              ? {
                  // The machine Openship runs on. Shown so nobody wonders where it
                  // went; deploying to it uses the local connection, not SSH.
                  value: device.id,
                  label: device.hostname || device.name || device.v4 || device.id,
                  description: [device.v4, copy.current].filter(Boolean).join(" · "),
                  icon: onlineDot(device.online),
                  disabled: true,
                  badge: copy.currentChip,
                }
              : {
                  value: device.id,
                  label: device.hostname || device.name || device.v4 || device.id,
                  description: [
                    device.v4,
                    device.online ? copy.online : copy.offline,
                    device.registeredServerId ? copy.registered : "",
                  ]
                    .filter(Boolean)
                    .join(" · "),
                  icon: onlineDot(device.online),
                },
          ),
        ]}
      />
      {known && (
        <div className="mt-2 space-y-1">
          {known.registeredServerId && (
            <p className="text-xs text-muted-foreground">{copy.registeredNote}</p>
          )}
          {!known.online && <p className="text-xs text-muted-foreground">{copy.offlineNote}</p>}
          {known.blocksIncomingConnections && (
            <p className="text-xs text-warning">{copy.blocksIncomingNote}</p>
          )}
          {detailLoading && !detail && <SkeletonBlock className="h-3 w-3/4" />}
          {known.isController && (
            <p className="text-xs text-muted-foreground">{copy.currentNote}</p>
          )}
          {known.sshEnabled === true && (
            <p className="text-xs text-muted-foreground">{copy.sshEnabledNote}</p>
          )}
          {known.sshEnabled === false && (
            <p className="text-xs text-muted-foreground">{copy.sshDisabledNote}</p>
          )}
        </div>
      )}
    </div>
  );
}
