-- OpenTofu remote state (the built-in `http` backend protocol): one row per
-- project, the state document verbatim, plus the current lock (opaque ID +
-- holder info JSON). The project cascade matches every project-owned table:
-- destroying a project destroys its receipt.
CREATE TABLE IF NOT EXISTS "tofu_state" (
	"id" text PRIMARY KEY,
	"project_id" text NOT NULL REFERENCES "project"("id") ON DELETE CASCADE,
	"data" text,
	"lock_id" text,
	"lock_info" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "uq_tofu_state_project" ON "tofu_state" ("project_id");
