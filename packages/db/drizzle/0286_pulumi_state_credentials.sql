-- Issued Pulumi state credentials — revocable, expirable SigV4 secrets for ONE
-- project's state backend (docs/pulumi-integration-plan.md §10). The raw
-- secret is returned once at mint; the stored copies are its hash (identity)
-- and its instance-cipher encryption (what wire-layer verification decrypts).

CREATE TABLE "pulumi_state_credentials" (
  "id" text PRIMARY KEY NOT NULL,
  "project_id" text NOT NULL REFERENCES "project"("id") ON DELETE CASCADE,
  "name" text NOT NULL,
  "secret_hash" text NOT NULL,
  "encrypted_secret" text NOT NULL,
  "expires_at" timestamp with time zone,
  "revoked_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "pulumi_state_credentials_project_name_uq" UNIQUE ("project_id", "name")
);
