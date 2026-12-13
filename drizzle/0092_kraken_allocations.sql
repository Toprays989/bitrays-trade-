-- Each exclusive plan occupies both slots. Only Kraken market plans without
-- exchange-native exits may occupy a single slot.
CREATE UNIQUE INDEX desk_manual_slot ON desk_plans(owner,account,symbol)
WHERE active=1 AND NOT (
 json_extract(config,'$.venue') IS 'KRAKEN_FUTURES' AND json_extract(config,'$.type') IS 'MARKET'
 AND json_extract(config,'$.mode') IS 'GRID' AND json_extract(state,'$.native') IS NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX desk_grid_slot ON desk_plans(owner,account,symbol)
WHERE active=1 AND NOT (
 json_extract(config,'$.venue') IS 'KRAKEN_FUTURES' AND json_extract(config,'$.type') IS 'MARKET'
 AND json_extract(config,'$.mode') IS 'MANUAL' AND json_extract(state,'$.native') IS NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX desk_pending_slot ON desk_plans(owner,account,symbol)
WHERE active=1 AND json_extract(state,'$.ticket') IS NOT NULL;
--> statement-breakpoint
DROP INDEX desk_one_active;
