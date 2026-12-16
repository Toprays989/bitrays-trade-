-- Strategies delegate all order/position writes to the existing DESK manager.
CREATE TABLE strategy_live_jobs (
 signal_id TEXT PRIMARY KEY, strategy_id INTEGER NOT NULL REFERENCES strategies(id),
 owner_email TEXT NOT NULL, account_id TEXT NOT NULL, symbol TEXT NOT NULL,
 config_version INTEGER NOT NULL, desk_plan_id TEXT NOT NULL UNIQUE,
 policy_json TEXT NOT NULL, created_at INTEGER NOT NULL,
 settlement_state TEXT NOT NULL DEFAULT 'PENDING', settlement_json TEXT,
 next_sync INTEGER NOT NULL DEFAULT 0, sync_token TEXT, last_error TEXT,
 sync_failures INTEGER NOT NULL DEFAULT 0
);
--> statement-breakpoint
CREATE INDEX strategy_live_jobs_account ON strategy_live_jobs(owner_email,account_id,created_at);
--> statement-breakpoint
CREATE TABLE strategy_live_account_snapshots (
 owner_email TEXT NOT NULL, account_id TEXT NOT NULL, day_key TEXT NOT NULL,
 opening_equity REAL NOT NULL, peak_equity REAL NOT NULL, equity REAL NOT NULL,
 available REAL NOT NULL, position_count INTEGER NOT NULL, seen INTEGER NOT NULL,
 position_keys_json TEXT NOT NULL DEFAULT '[]',
 PRIMARY KEY(owner_email,account_id)
);
--> statement-breakpoint
-- Existing binding owners stay unchanged. New rows are created only after an
-- explicit START, never by this migration or by a strategy's legacy RUNNING flag.
CREATE INDEX strategy_live_jobs_strategy ON strategy_live_jobs(strategy_id,created_at);
--> statement-breakpoint
CREATE TABLE strategy_live_funding_claims (
 owner_email TEXT NOT NULL,account_id TEXT NOT NULL,transaction_id TEXT NOT NULL,
 desk_plan_id TEXT NOT NULL, PRIMARY KEY(owner_email,account_id,transaction_id)
);
--> statement-breakpoint
CREATE TRIGGER strategy_funding_owner BEFORE INSERT ON strategy_live_funding_claims
WHEN EXISTS(SELECT 1 FROM strategy_live_funding_claims f WHERE f.owner_email=NEW.owner_email AND f.account_id=NEW.account_id AND f.transaction_id=NEW.transaction_id AND f.desk_plan_id<>NEW.desk_plan_id)
BEGIN SELECT RAISE(ABORT,'FUNDING_ALLOCATION_CONFLICT'); END;
