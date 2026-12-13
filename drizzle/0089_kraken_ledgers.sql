CREATE TABLE kraken_paper_ledgers (
  owner_email TEXT PRIMARY KEY NOT NULL,
  version INTEGER NOT NULL,
  state_json TEXT NOT NULL
);
--> statement-breakpoint
CREATE TABLE kraken_order_requests (
  owner_email TEXT NOT NULL,
  account_key TEXT NOT NULL,
  client_id TEXT NOT NULL,
  symbol TEXT NOT NULL,
  intent_json TEXT NOT NULL,
  status TEXT NOT NULL,
  exchange_id TEXT,
  filled REAL NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (owner_email, account_key, client_id)
);
--> statement-breakpoint
CREATE UNIQUE INDEX kraken_unresolved_symbol ON kraken_order_requests(owner_email, account_key, symbol)
WHERE status = 'SENDING';
