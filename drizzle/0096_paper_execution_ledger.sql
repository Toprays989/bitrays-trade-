ALTER TABLE paper_accounts ADD COLUMN revision INTEGER NOT NULL DEFAULT 1;
--> statement-breakpoint
ALTER TABLE paper_accounts ADD COLUMN ledger_opening_balance_usdt REAL;
--> statement-breakpoint
UPDATE paper_accounts SET ledger_opening_balance_usdt=balance_usdt;
--> statement-breakpoint
ALTER TABLE paper_positions ADD COLUMN revision INTEGER NOT NULL DEFAULT 1;
--> statement-breakpoint
CREATE UNIQUE INDEX paper_one_open_position ON paper_positions(paper_account_id,symbol) WHERE status='OPEN';
--> statement-breakpoint
ALTER TABLE paper_orders ADD COLUMN take_profit_plan_json TEXT NOT NULL DEFAULT '[]';
--> statement-breakpoint
ALTER TABLE paper_orders ADD COLUMN stop_loss_plan_json TEXT NOT NULL DEFAULT '[]';
--> statement-breakpoint
ALTER TABLE paper_orders ADD COLUMN position_id INTEGER;
--> statement-breakpoint
ALTER TABLE paper_orders ADD COLUMN exit_reason TEXT;
--> statement-breakpoint
ALTER TABLE paper_orders ADD COLUMN realized_pnl_usdt REAL NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE paper_orders ADD COLUMN fee_usdt REAL NOT NULL DEFAULT 0;
--> statement-breakpoint
UPDATE paper_orders SET fee_usdt=coalesce((SELECT SUM(fee_usdt) FROM paper_fills WHERE paper_order_id=paper_orders.id),0);
--> statement-breakpoint
CREATE TABLE paper_execution_events (
 event_id TEXT PRIMARY KEY, request_key TEXT NOT NULL UNIQUE,
 paper_account_id INTEGER NOT NULL REFERENCES paper_accounts(id),
 client_order_id TEXT NOT NULL, intent_json TEXT NOT NULL,
 gross_pnl_usdt REAL NOT NULL DEFAULT 0, fee_usdt REAL NOT NULL DEFAULT 0,
 created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX paper_events_account ON paper_execution_events(paper_account_id,created_at);
--> statement-breakpoint
CREATE UNIQUE INDEX paper_one_fill_per_order ON paper_fills(paper_order_id);
--> statement-breakpoint
CREATE TABLE paper_runner_heartbeat(id INTEGER PRIMARY KEY, seen INTEGER NOT NULL, checked INTEGER NOT NULL, errors INTEGER NOT NULL);
