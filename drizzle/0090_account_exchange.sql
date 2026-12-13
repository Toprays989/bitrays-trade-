ALTER TABLE trading_accounts ADD COLUMN exchange TEXT
  CHECK (exchange IN ('BINANCE_USDM','BINANCE_SPOT','KRAKEN_FUTURES'));
--> statement-breakpoint
UPDATE trading_accounts SET exchange = (
  SELECT c.exchange FROM exchange_credentials c
  WHERE c.owner_email = trading_accounts.owner_email
    AND c.account_id = trading_accounts.account_id
);
--> statement-breakpoint
ALTER TABLE exchange_credentials ADD COLUMN flex_usdt REAL;
--> statement-breakpoint
ALTER TABLE exchange_credentials ADD COLUMN flex_usd REAL;
--> statement-breakpoint
ALTER TABLE exchange_credentials ADD COLUMN cash_usdt REAL;
