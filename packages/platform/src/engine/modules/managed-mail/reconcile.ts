import { repos } from "@repo/db";
import { diagnostics } from "@repo/core/diagnostics";
import { scheduleSystemJob } from "../../lib/system-jobs";
import { isCpuSaturated, isLoopSaturated } from "../../lib/event-loop-pressure";
import { reconcileSending } from "./sending";
import { warmMailFleet } from "./fleet";
import { reconcileMailChange } from "./plan-change";

export async function startManagedMail() {
  await scheduleSystemJob({
    jobId: "managed-mail:prepare",
    cronExpression: "* * * * *",
    run: async () => {
      // Advisory backpressure: provisioning work is durable (rows carry their
      // state), so deferring a tick under CPU/loop pressure only delays it.
      if (isCpuSaturated() || isLoopSaturated()) return { ok: true, deferred: true };
      await warmMailFleet();
      return { ok: true };
    },
  });
  await scheduleSystemJob({
    jobId: "managed-mail:plan-changes",
    cronExpression: "* * * * *",
    run: async () => {
      // Advisory backpressure: plan changes retry from durable rows.
      if (isCpuSaturated() || isLoopSaturated()) return { ok: true, deferred: true };
      for (const { organizationId, target } of await repos.managedMail.unfinishedChanges()) {
        if (!organizationId) continue;
        try {
          await reconcileMailChange(organizationId, target);
        } catch (error) {
          diagnostics.warn(
            "managed-mail",
            "Mail subscription change will retry.",
            { target },
            error,
          );
        }
      }
      return { ok: true };
    },
  });
  await scheduleSystemJob({
    jobId: "managed-mail:renew",
    cronExpression: "*/15 * * * *",
    run: async () => {
      const accounts = await repos.managedMail.senders();
      let failed = 0;
      for (const { organizationId } of accounts) {
        try {
          await reconcileSending(organizationId);
        } catch {
          // diagnostics-ignore: aggregate per-workspace failures into the retry warning below.
          failed++;
        }
      }
      if (failed)
        diagnostics.warn("managed-mail", "Mail allowance reconciliation will retry.", { failed });
      return { accounts: accounts.length, failed };
    },
  });
}
