-- Each matched execution has its own receipt. The request-key claim and the
-- account revision in the same transaction make delivery idempotent.
DROP INDEX IF EXISTS paper_one_fill_per_order;
--> statement-breakpoint
ALTER TABLE paper_fills ADD COLUMN execution_event_id TEXT REFERENCES paper_execution_events(event_id);
--> statement-breakpoint
CREATE UNIQUE INDEX paper_fills_event_idx ON paper_fills(execution_event_id) WHERE execution_event_id IS NOT NULL;
