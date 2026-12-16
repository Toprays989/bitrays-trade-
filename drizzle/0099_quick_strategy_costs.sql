-- Additive: existing plans and bindings retain their frozen model and exits.
ALTER TABLE strategy_live_jobs ADD COLUMN management_json TEXT;
--> statement-breakpoint
ALTER TABLE strategy_live_jobs ADD COLUMN management_due INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE strategy_live_jobs ADD COLUMN management_token TEXT;
