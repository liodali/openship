/**
 * Probe a deployed workload FROM INSIDE its own container.
 *
 * The deployment host cannot always reach a workload it just started: an
 * unexposed compose service on a rootless/containerized runtime has no
 * published port and often no routable container IP, so every host-side
 * address fails while the workload itself is perfectly healthy. The one
 * address that always exists is the container's own loopback — reachable
 * through the runtime's `inContainerExec` (capability-checked).
 *
 * Verdicts follow the readiness-probe contract:
 *   failure  → the workload never answered inside its own namespaces;
 *              that is a real verdict and the deploy may fail on it.
 *   skipped  → the probe could not RUN (no exec capability, no tool inside
 *              the image, exec channel down) — never a verdict on the
 *              workload, so callers warn and leave the deploy alone.
 */

import { safeErrorMessage } from "@repo/core";
import type { RuntimeAdapter } from "@repo/adapters";
import type { ReadinessProbeVerdict } from "./readiness-probe";

/**
 * The one-shot probe command: `sh -c` this inside the container. Pure and
 * exported for tests. Uses whichever tool the image happens to carry —
 * HTTP-capable first when a path is gated, TCP-only otherwise — and exits
 * 127 with a recognizable marker when there is nothing to probe with.
 */
export function buildProbeCommand(port: number, path: string | undefined, probeTimeoutSec: number): string {
  const url = `http://127.0.0.1:${port}${path ?? ""}`;
  const http = [
    `if command -v curl >/dev/null 2>&1; then curl -fsS -o /dev/null -m ${probeTimeoutSec} "${url}"; exit $?; fi`,
    `if command -v wget >/dev/null 2>&1; then wget -q -T ${probeTimeoutSec} -O /dev/null "${url}"; exit $?; fi`,
  ].join("; ");
  const tcp = [
    `if command -v nc >/dev/null 2>&1; then nc -z -w ${probeTimeoutSec} 127.0.0.1 ${port}; exit $?; fi`,
    `if command -v bash >/dev/null 2>&1; then bash -c "exec 3<>/dev/tcp/127.0.0.1/${port}"; exit $?; fi`,
  ].join("; ");
  const chain = path ? `${http}; ${tcp}` : `${tcp}; ${http}`;
  return `${chain}; echo OPENSHIP_PROBE_NO_TOOL; exit 127`;
}

const NO_TOOL_MARKER = "OPENSHIP_PROBE_NO_TOOL";

export async function probeFromInsideContainer(args: {
  runtime: RuntimeAdapter;
  containerId: string;
  port: number;
  path?: string;
  timeoutMs: number;
  intervalMs: number;
  log: (message: string, level?: "info" | "warn") => void;
  subject: string;
}): Promise<ReadinessProbeVerdict> {
  const { runtime, containerId, port, path, timeoutMs, intervalMs, log, subject } = args;
  if (!runtime.supports("inContainerExec") || !runtime.inContainerExecutor) {
    return {
      failure: null,
      skipped: `the ${runtime.name} runtime cannot exec into containers, so the gate could not be checked from inside`,
    };
  }

  let executor;
  try {
    executor = await runtime.inContainerExecutor(containerId);
  } catch (error) {
    return {
      failure: null,
      skipped: `could not exec into the container to probe: ${safeErrorMessage(error)}`,
    };
  }

  const probeTimeoutSec = Math.max(1, Math.min(5, Math.round(timeoutMs / 1000) || 1));
  const command = buildProbeCommand(port, path, probeTimeoutSec);
  const target = `127.0.0.1:${port}${path ?? ""} inside the container`;
  const seconds = Math.round(timeoutMs / 1000);
  log(`Health check: no dialable address on the deployment host — waiting up to ${seconds}s for ${subject} to answer at ${target} (probed via exec)…\n`);

  const deadline = Date.now() + timeoutMs;
  let sawNoTool = false;
  let lastDetail = "";
  for (;;) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    try {
      await executor.exec(command, { timeout: Math.min(probeTimeoutSec * 1000 + 2000, remaining) });
      // Exit 0: the workload answered from inside its own namespaces.
      log(`Health check passed: ${subject} answered at ${target}.\n`);
      return { failure: null };
    } catch (error) {
      const detail = safeErrorMessage(error);
      if (detail.includes(NO_TOOL_MARKER)) sawNoTool = true;
      lastDetail = detail;
    }
    const waitMs = Math.min(intervalMs, deadline - Date.now());
    if (waitMs <= 0) break;
    try {
      await executor.exec(`sleep ${Math.max(1, Math.round(intervalMs / 1000))}`, {
        timeout: waitMs + 2000,
      });
    } catch {
      // A failed sleep must not mask the probe verdict — the deadline check
      // at the top of the loop is what bounds the wait.
    }
  }

  if (sawNoTool) {
    return {
      failure: null,
      skipped:
        `the image carries no probe tool (curl/wget/nc/bash), so the gate could not be checked from inside the container`,
    };
  }
  return {
    failure:
      `${subject} never answered at ${target} within ${seconds}s (probed via exec; ` +
      `the deployment host had no dialable address). It may have crashed on startup or may not ` +
      `listen on ${port} — check the runtime logs.${lastDetail ? ` Last probe error: ${lastDetail}.` : ""}`,
  };
}
