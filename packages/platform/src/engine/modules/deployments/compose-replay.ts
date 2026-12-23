import type { DeployableService } from "../../lib/deployable-service";

/**
 * Which of a deployment's snapshot rows the pipeline may replay into the
 * service table.
 *
 * The admission snapshot freezes every compose row of the project, but a
 * deployment is scoped to `targetServiceIds`: replaying a row outside that
 * scope overwrites whatever an operator, the API, or another rollout saved
 * to it after this snapshot was taken. The rollout that made such an edit
 * replays its own snapshot — scoped to itself — so its write survives; the
 * window this closes is the instant after admission, when two rollouts of
 * one project are both in flight.
 *
 * `DeployableService` carries no row id, so targets are resolved to names
 * through the project's rows — the same key `syncFromCompose` matches on.
 * Target ids that name no current row are ignored (their replay is empty),
 * and rows a target says nothing about are left exactly as they are.
 *
 * Callers keep the full-scope behaviour for a `forceAll` deploy or one that
 * named no subset: those pass the whole list without consulting this.
 */
export function composeReplayScope(
  composeOnly: DeployableService[],
  targetServiceIds: readonly string[],
  rows: ReadonlyArray<{ id: string; name: string }>,
): DeployableService[] {
  const targetIds = new Set(targetServiceIds);
  const targetNames = new Set(rows.filter((r) => targetIds.has(r.id)).map((r) => r.name));
  return composeOnly.filter((s) => targetNames.has(s.name));
}
