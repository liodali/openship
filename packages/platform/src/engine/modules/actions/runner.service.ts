import {
  AppError,
  NotFoundError,
  ValidationError,
  generateId,
  incompatibleActionLabels,
  safeErrorMessage,
} from "@repo/core";
import { diagnostics } from "@repo/core/diagnostics";
import { ensureDockerEmulation, probeActionCapabilities, probeActionRunnerReachability } from "@repo/adapters";
import { repos } from "@repo/db";
import type { Static } from "@sinclair/typebox";
import type { ActionCollectionSchemas } from "@repo/contracts";
import type { ExecutionContext } from "../../../context";
import { withServerExecution } from "../../lib/server-execution";
import { assertJobServersWritable } from "../jobs/job-access";
import { authorizeActionRunners } from "./access";

type RunnerInput = Static<typeof ActionCollectionSchemas.addRunner.input>;

export async function inspectActionDestination(ctx: ExecutionContext, serverId: string) {
  await assertJobServersWritable(ctx, [serverId]);
  return withServerExecution(ctx.organizationId, serverId, probeActionCapabilities);
}

/** Explicit server-admin operation; labels can never install or authorize emulation. */
export async function enableActionEmulation(ctx: ExecutionContext, serverId: string) {
  await assertJobServersWritable(ctx, [serverId]);
  const capabilities = await withServerExecution(ctx.organizationId, serverId, async (executor) => {
    const current = await probeActionCapabilities(executor);
    if (!current.docker)
      throw new ValidationError("CPU emulation requires a working Linux Docker engine");
    const dockerPlatforms = await ensureDockerEmulation(
      executor,
      current.dockerArchitecture ?? current.architecture,
    );
    return { ...current, dockerPlatforms };
  });
  const runner = (await repos.actions.listRunners(ctx.organizationId)).find(
    (row) => row.serverId === serverId,
  );
  if (runner)
    await repos.actions.recordRunnerProbe(ctx.organizationId, runner.id, {
      capabilities,
      error: null,
      checkedAt: new Date(),
    });
  return capabilities;
}

export async function saveActionRunner(ctx: ExecutionContext, input: RunnerInput, id?: string) {
  if (id) await authorizeActionRunners(ctx, [id], true);
  await assertJobServersWritable(ctx, [input.serverId]);
  const existing = id ? await repos.actions.runner(ctx.organizationId, id) : undefined;
  if (existing?.cloudPoolId)
    throw new ValidationError("Cloud runner pools are configured by the instance operator");
  if (existing && (await repos.actions.runnerBusy(ctx.organizationId, existing.id)))
    throw new AppError(
      "Wait for this runner's jobs to finish before changing its configuration",
      409,
      "ACTIONS_RUNNER_BUSY",
    );
  const duplicate = (await repos.actions.listRunners(ctx.organizationId)).find(
    (r) => r.serverId === input.serverId && r.id !== id,
  );
  if (duplicate)
    throw new AppError(
      "This server already has an Actions runner. Edit that runner instead.",
      409,
      "ACTIONS_RUNNER_EXISTS",
    );
  const capabilities = await withServerExecution(
    ctx.organizationId,
    input.serverId,
    probeActionCapabilities,
  );
  const invalid = incompatibleActionLabels(capabilities, input.config);
  if (invalid.length)
    throw new ValidationError(
      `These labels do not match this runner's capabilities: ${invalid.join(", ")}`,
    );
  if (input.config.mode === "container" && (!capabilities.docker || !input.config.image?.trim()))
    throw new ValidationError("Container runners need a working Docker engine and a runner image");
  if (input.config.mode === "native" && !capabilities.git)
    throw new ValidationError("Install Git before adding a native Actions runner");
  if (input.config.mode === "native" && !capabilities.node)
    throw new ValidationError("Install Node.js before adding a native Actions runner");
  return repos.actions.saveRunner({
    id: existing?.id ?? generateId("arunner"),
    organizationId: ctx.organizationId,
    serverId: input.serverId,
    cloudPoolId: null,
    name: input.name.trim(),
    config: input.config,
    capabilities,
    enabled: input.enabled ?? true,
    checkedAt: new Date(),
    error: null,
  });
}

export async function probeActionRunner(ctx: ExecutionContext, id: string) {
  await authorizeActionRunners(ctx, [id], true);
  const row = await repos.actions.runner(ctx.organizationId, id);
  if (!row) throw new NotFoundError("Actions runner", id);
  if (!row.serverId) return row;
  try {
    const capabilities = await withServerExecution(
      ctx.organizationId,
      row.serverId,
      probeActionCapabilities,
    );
    const saved = await repos.actions.recordRunnerProbe(ctx.organizationId, id, {
      capabilities,
      error: null,
      checkedAt: new Date(),
    });
    if (!saved) throw new NotFoundError("Actions runner", id);
    return saved;
  } catch (error) {
    await repos.actions.recordRunnerProbe(ctx.organizationId, id, {
      capabilities: null,
      error: safeErrorMessage(error),
      checkedAt: new Date(),
    });
    throw error;
  }
}

/**
 * `checkedAt` is a heartbeat, not a save-time stamp: this sweep proves every
 * enabled server runner still answers, so a stale value means the destination
 * stopped responding, not merely that nobody edited it. (A frozen value once
 * read as an outage precisely because nothing refreshed it between config
 * saves.)
 *
 * The heartbeat is REACHABILITY ONLY — one trivial exec per destination over
 * the transport every worker operation uses. It deliberately does not run
 * `probeActionCapabilities`: the full probe starts a temporary CPU-emulation
 * test container on any docker destination, and a five-minute cadence must not
 * pay a container start per runner per pass. Stored capabilities belong to
 * runner setup and explicit refresh (`probeActionRunner`, the runner's probe
 * endpoint) and survive a healthy pass untouched; a failed pass records the
 * error and nulls them, which benches the runner in `actionRunnerMismatch`
 * until it answers again.
 *
 * A failed pass benches the runner (capabilities nulled, so
 * `actionRunnerMismatch` rejects every job until restored). Recovery is part
 * of the sweep: the first pass after the destination answers again re-runs the
 * FULL probe to restore capabilities — a lightweight pass would only clear the
 * error and leave the runner unschedulable until a manual refresh nobody
 * schedules. With capabilities present, passes stay lightweight (reachability
 * only).
 *
 * Serial on purpose — one connect per destination per pass, the same shape
 * and reasoning as the analytics scrape sweep. A per-runner failure is recorded
 * on its row and never fails the pass.
 */
export async function probeActionRunnerSweep(): Promise<{ probed: number; failed: number }> {
  const targets = await repos.actions.listServerRunnerDestinations();
  let failed = 0;
  for (const target of targets) {
    try {
      if (!target.capabilities) {
        // Recovery: restore admission with one full probe — then lightweight.
        const capabilities = await withServerExecution(
          target.organizationId,
          target.serverId!,
          probeActionCapabilities,
        );
        await repos.actions.recordRunnerProbe(target.organizationId, target.id, {
          capabilities,
          error: null,
          checkedAt: new Date(),
        });
      } else {
        await withServerExecution(target.organizationId, target.serverId!, (executor) =>
          probeActionRunnerReachability(executor),
        );
        // Healthy pass: stamp liveness and clear any stale error. Omitting
        // capabilities leaves the stored ones untouched (drizzle drops the
        // undefined key — they are not re-derived here).
        await repos.actions.recordRunnerProbe(target.organizationId, target.id, {
          error: null,
          checkedAt: new Date(),
        });
      }
    } catch (error) {
      failed += 1;
      await repos.actions
        .recordRunnerProbe(target.organizationId, target.id, {
          capabilities: null,
          error: safeErrorMessage(error),
          checkedAt: new Date(),
        })
        .catch((recordError) =>
          diagnostics.warn(
            "actions/runner-probe",
            "Failed runner heartbeat could not be recorded",
            recordError,
            { runnerId: target.id },
          ),
        );
      diagnostics.warn("actions/runner-probe", "Actions runner heartbeat failed", error, {
        runnerId: target.id,
      });
    }
  }
  return { probed: targets.length, failed };
}
