CREATE TABLE desk_plans (
 id TEXT PRIMARY KEY, owner TEXT NOT NULL, account TEXT NOT NULL, symbol TEXT NOT NULL,
 credential_iv TEXT NOT NULL, config TEXT NOT NULL, state TEXT NOT NULL,
 active INTEGER NOT NULL DEFAULT 0, revision INTEGER NOT NULL DEFAULT 1,
 due INTEGER NOT NULL, updated INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0
);
--> statement-breakpoint
CREATE UNIQUE INDEX desk_one_active ON desk_plans(owner, account, symbol) WHERE active=1;
--> statement-breakpoint
CREATE INDEX desk_due ON desk_plans(active,due);
--> statement-breakpoint
CREATE TABLE desk_heartbeat (id INTEGER PRIMARY KEY, seen INTEGER NOT NULL);
--> statement-breakpoint
CREATE TABLE desk_reservations (
 client_id TEXT PRIMARY KEY, owner TEXT NOT NULL, account TEXT NOT NULL, created INTEGER NOT NULL,
 notional REAL NOT NULL CHECK(notional>0)
);
--> statement-breakpoint
CREATE INDEX desk_daily ON desk_reservations(owner,account,created);
