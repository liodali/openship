import type { CustomerCancellationEmail } from "@repo/db/repos";

/**
 * Compile-time fixture (no runtime code) guarding the mail cancellation scope.
 *
 * `prepareCustomerBillingEmails` (billing.ts) builds the cancellation jsonb
 * payload as `{ ...scope, ...cancellation }`, where `scope` carries the full
 * billing scope union plus a `serviceId` for dedicated mail. The schema's
 * `CustomerCancellationEmail` extends `CustomerBillingResource` precisely so
 * that shape is accepted. A stale narrowed duplicate of the interface
 * (`scope: "hosting" | "management"`, no `serviceId`) used to reject it and
 * surfaced as TS2322 at billing.ts:100 — this fixture turns that regression
 * into a compile error right here.
 */
interface BillingCancellationScope {
  scope: "hosting" | "management" | "mail";
  workspaceId?: string;
  serviceId?: string;
  namespace: string;
  productName: string;
}

type Assert<T extends true> = T;
export type MailCancellationScopeAccepted = Assert<
  // Exactly the spread billing.ts performs before enqueue.
  (BillingCancellationScope & { canceledAt: string; endsAt: string | null }) extends
    CustomerCancellationEmail
    ? true
    : false
>;
