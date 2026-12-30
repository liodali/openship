-- Explicit upgrade path for existing fork databases to the upstream v2.1.5 schema.
--
-- Upstream's 0269-0273 are journaled with timestamps that predate the fork's
-- already-applied 0277 entry, so drizzle skips them on deployed databases
-- (drizzle applies journal entries with `when` greater than the last applied
-- `when`). Fresh databases apply 0269-0273 in full, making every statement
-- below a no-op there; deployed databases skip those and apply this file
-- instead. Every statement is therefore idempotent. Content mirrors upstream
-- 0269-0273 statement for statement; the 0272 backfill gains ON CONFLICT DO
-- NOTHING so re-application cannot duplicate rows.

-- from 0269_mail_newsletter_setup
ALTER TABLE "managed_mail_account"
  ADD COLUMN IF NOT EXISTS "newsletter_setup" text DEFAULT 'pending' NOT NULL
  CHECK ("newsletter_setup" IN ('pending', 'configured', 'paused'));
--> statement-breakpoint

-- from 0270_project_static_publisher
ALTER TABLE "project" ADD COLUMN IF NOT EXISTS "static_publisher_key" text;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "uq_project_static_publisher_active" ON "project" ("organization_id")
  WHERE "static_publisher_key" IS NOT NULL AND "deleted_at" IS NULL;
--> statement-breakpoint

-- from 0271_management_trial
ALTER TABLE "management_billing"
  ADD COLUMN IF NOT EXISTS "trial_owner_id" text UNIQUE,
  ADD COLUMN IF NOT EXISTS "trial_ends_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "cloud_customer_email" DROP CONSTRAINT IF EXISTS "cloud_customer_email_kind";
--> statement-breakpoint
ALTER TABLE "cloud_customer_email"
  ADD CONSTRAINT "cloud_customer_email_kind"
  CHECK ("kind" IN ('signup', 'purchase', 'invoice', 'cancellation', 'manage_trial'));
--> statement-breakpoint

-- from 0272_application_failure_reminder
CREATE TABLE IF NOT EXISTS "application_failure_reminder" (
  "organization_id" text NOT NULL,
  "project_id" text NOT NULL,
  "failure_key" text NOT NULL,
  "last_event_at" timestamp with time zone NOT NULL,
  "last_notified_at" timestamp with time zone NOT NULL,
  "streak" integer NOT NULL,
  PRIMARY KEY ("organization_id", "project_id", "failure_key"),
  CONSTRAINT "application_failure_reminder_owner_fk"
    FOREIGN KEY ("project_id", "organization_id") REFERENCES "project" ("id", "organization_id") ON DELETE CASCADE
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "application_failure_reminder_activity_idx" ON "application_failure_reminder" ("last_event_at");
--> statement-breakpoint
INSERT INTO "application_failure_reminder"
  ("organization_id", "project_id", "failure_key", "last_event_at", "last_notified_at", "streak")
SELECT d.organization_id, p.id,
       concat_ws('|', d.payload->>'level', d.payload->>'journey', d.payload->>'code'),
       max(d.created_at)::timestamptz, max(d.created_at)::timestamptz, 1
FROM notification_delivery d
JOIN project p ON p.id = d.payload->>'resourceId' AND p.organization_id = d.organization_id
WHERE d.category = 'application.failure'
  AND d.created_at > localtimestamp - interval '15 minutes'
  AND d.created_at <= localtimestamp
  AND d.payload->>'level' IN ('error', 'warn')
  AND length(d.payload->>'journey') BETWEEN 1 AND 173
  AND d.payload->>'journey' NOT LIKE '%|%'
  AND length(d.payload->>'code') BETWEEN 1 AND 48
  AND d.payload->>'code' NOT LIKE '%|%'
GROUP BY 1, 2, 3
ON CONFLICT ("organization_id", "project_id", "failure_key") DO NOTHING;
--> statement-breakpoint

-- from 0273_server_usage
CREATE TABLE IF NOT EXISTS "server_usage" (
  "id" text PRIMARY KEY NOT NULL,
  "server_id" text NOT NULL REFERENCES "servers"("id") ON DELETE CASCADE,
  "minute" integer NOT NULL,
  "cpu_percent" real DEFAULT 0 NOT NULL,
  "cpu_cores" integer DEFAULT 0 NOT NULL,
  "load1" real DEFAULT 0 NOT NULL,
  "memory_used_mb" real DEFAULT 0 NOT NULL,
  "memory_total_mb" real DEFAULT 0 NOT NULL,
  "disk_used_mb" real DEFAULT 0 NOT NULL,
  "disk_total_mb" real DEFAULT 0 NOT NULL,
  "network_rx_bytes" bigint DEFAULT 0 NOT NULL,
  "network_tx_bytes" bigint DEFAULT 0 NOT NULL,
  "disk_read_bytes" bigint DEFAULT 0 NOT NULL,
  "disk_write_bytes" bigint DEFAULT 0 NOT NULL,
  "top_processes" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "uq_server_usage_server_minute"
  ON "server_usage" ("server_id", "minute");
--> statement-breakpoint
ALTER TABLE "resource_usage" ADD COLUMN IF NOT EXISTS "server_id" text;
