-- Pulumi remote state — the platform's implementation of the S3 wire protocol
-- (the four operations Pulumi's `s3://` backend uses). One row per object,
-- keyed by project + object key: Pulumi addresses its state as
-- `s3://openship/<projectId>` with `.pulumi/…` keys underneath, so a project
-- token can only ever reach its own objects. See docs/pulumi-integration-plan.md §10.

CREATE TABLE "pulumi_state_objects" (
  "id" text PRIMARY KEY NOT NULL,
  "project_id" text NOT NULL REFERENCES "project"("id") ON DELETE CASCADE,
  "key" text NOT NULL,
  "data" "bytea" NOT NULL,
  "etag" text NOT NULL,
  "size" integer NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "pulumi_state_objects_project_key_uq" UNIQUE ("project_id", "key")
);
