-- Management-network choice for servers ("connectionNetwork"): which network
-- layer the direct SSH dial uses. "default" dials the saved host as-is;
-- "tailscale" dials the peer's tailnet address (100.64.0.0/10 or MagicDNS)
-- through the dedicated resolver. Additive: existing rows keep "default".
ALTER TABLE "servers" ADD COLUMN "connection_network" text DEFAULT 'default' NOT NULL;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "servers" ADD CONSTRAINT "servers_connection_network_check" CHECK ("servers"."connection_network" IN ('default', 'tailscale'));
EXCEPTION WHEN duplicate_object THEN null; END $$;
