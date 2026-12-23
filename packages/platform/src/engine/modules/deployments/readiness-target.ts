import { reportCaughtError as observeCaughtError } from "@repo/core/diagnostics";
import type { RuntimeAdapter } from "@repo/adapters";

interface ReadinessTargetOptions {
  runtime: RuntimeAdapter;
  containerId: string;
  primaryPort: number;
  probePort?: number;
}

/**
 * Resolve the address the deployment host can actually dial for readiness.
 *
 * `dialable` says whether that address is a REAL route (published host port,
 * routable container IP, bare host) or the last-resort guess
 * (`127.0.0.1:<containerPort>` on the host, which nothing answers for an
 * unpublished container on a rootless/containerized runtime). A caller that
 * dials a non-dialable target gets a false failure — a healthy deploy
 * destroyed — so it must probe some other way instead.
 */
export async function resolveReadinessTarget(
  options: ReadinessTargetOptions,
): Promise<{ host: string; port: number; dialable: boolean }> {
  const containerPort = options.probePort ?? options.primaryPort;
  if (options.runtime.name === "bare") {
    return { host: "127.0.0.1", port: containerPort, dialable: true };
  }

  try {
    const info = await options.runtime.getContainerInfo(options.containerId);
    // `readiness.port` names a workload/container port. The primary container
    // port is published on the host port, even when it was explicitly selected.
    if (info?.hostPort && containerPort === options.primaryPort) {
      return { host: "127.0.0.1", port: info.hostPort, dialable: true };
    }
    if (options.runtime.supports("containerIp")) {
      const ip = await options.runtime.getContainerIp(options.containerId);
      if (ip) return { host: ip, port: containerPort, dialable: true };
    }
  } catch (diagnosticFailure) {
    observeCaughtError(diagnosticFailure, "platform/engine/modules/deployments/readiness-target");
    // The readiness gate reports the exact fallback address if this also fails.
  }

  return { host: "127.0.0.1", port: containerPort, dialable: false };
}

