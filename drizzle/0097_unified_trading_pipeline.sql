-- Forward-only bridge. Existing LIVE positions keep their current manager.
CREATE TABLE unified_exit_commands (
 id TEXT PRIMARY KEY, account_key TEXT NOT NULL, symbol TEXT NOT NULL,
 position_side TEXT NOT NULL, request_id TEXT NOT NULL, intent_json TEXT NOT NULL,
 status TEXT NOT NULL CHECK(status IN ('SUBMITTING','UNKNOWN','PARTIAL','COMPLETE','CANCELED')),
 requested_quantity REAL NOT NULL CHECK(requested_quantity>0),
 filled_quantity REAL NOT NULL DEFAULT 0, response_json TEXT,
 created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX unified_exit_request ON unified_exit_commands(account_key,request_id);
--> statement-breakpoint
CREATE UNIQUE INDEX unified_exit_one_writer ON unified_exit_commands(account_key,symbol,position_side)
 WHERE status IN ('SUBMITTING','UNKNOWN','PARTIAL');
--> statement-breakpoint
CREATE TABLE strategy_execution_bindings (
 strategy_id INTEGER PRIMARY KEY REFERENCES strategies(id), owner_email TEXT NOT NULL,
 environment TEXT NOT NULL CHECK(environment IN ('PAPER','LIVE')),
 account_id TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 0,
 config_version INTEGER NOT NULL, policy_json TEXT NOT NULL,
 revision INTEGER NOT NULL DEFAULT 1, last_seen INTEGER, last_result_json TEXT,
 created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
--> statement-breakpoint
ALTER TABLE paper_positions ADD COLUMN manager_key TEXT NOT NULL DEFAULT 'MANUAL';
--> statement-breakpoint
ALTER TABLE paper_positions ADD COLUMN strategy_id INTEGER;
--> statement-breakpoint
ALTER TABLE paper_positions ADD COLUMN config_version INTEGER;
--> statement-breakpoint
ALTER TABLE paper_positions ADD COLUMN exit_policy_json TEXT NOT NULL DEFAULT '{}';
--> statement-breakpoint
ALTER TABLE paper_orders ADD COLUMN manager_key TEXT NOT NULL DEFAULT 'MANUAL';
--> statement-breakpoint
ALTER TABLE paper_orders ADD COLUMN exit_policy_json TEXT NOT NULL DEFAULT '{}';
--> statement-breakpoint
ALTER TABLE paper_accounts ADD COLUMN max_open_positions INTEGER NOT NULL DEFAULT 20;
--> statement-breakpoint
ALTER TABLE paper_accounts ADD COLUMN max_entry_notional_usdt REAL NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE paper_accounts ADD COLUMN max_gross_notional_usdt REAL NOT NULL DEFAULT 0;
