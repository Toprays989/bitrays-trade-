-- Only two opposite QUICK legs of the SAME strategy may share a symbol.
-- Manual/grid and mixed managers keep symbol-wide exclusivity.
CREATE TABLE strategy_directional_rollout(id INTEGER PRIMARY KEY CHECK(id=1),live_enabled INTEGER NOT NULL DEFAULT 0 CHECK(live_enabled IN (0,1)),updated_at INTEGER NOT NULL DEFAULT 0);
--> statement-breakpoint
INSERT INTO strategy_directional_rollout(id,live_enabled) VALUES(1,0);
--> statement-breakpoint
DROP INDEX desk_manual_slot;
--> statement-breakpoint
DROP INDEX desk_grid_slot;
--> statement-breakpoint
DROP INDEX desk_pending_slot;
--> statement-breakpoint
CREATE UNIQUE INDEX desk_manual_slot ON desk_plans(owner,account,symbol) WHERE active=1
 AND NOT (json_extract(config,'$.venue') IS 'BINANCE_USDM' AND json_extract(config,'$.strategy.exitPolicy.model') IS 'QUICK_TREND_15M' AND json_extract(config,'$.mode') IS 'MANUAL')
 AND NOT (json_extract(config,'$.venue') IS 'KRAKEN_FUTURES' AND json_extract(config,'$.type') IS 'MARKET' AND json_extract(config,'$.mode') IS 'GRID' AND json_extract(state,'$.native') IS NULL);
--> statement-breakpoint
CREATE UNIQUE INDEX desk_grid_slot ON desk_plans(owner,account,symbol) WHERE active=1
 AND NOT (json_extract(config,'$.venue') IS 'BINANCE_USDM' AND json_extract(config,'$.strategy.exitPolicy.model') IS 'QUICK_TREND_15M' AND json_extract(config,'$.mode') IS 'MANUAL')
 AND NOT (json_extract(config,'$.venue') IS 'KRAKEN_FUTURES' AND json_extract(config,'$.type') IS 'MARKET' AND json_extract(config,'$.mode') IS 'MANUAL' AND json_extract(state,'$.native') IS NULL);
--> statement-breakpoint
CREATE UNIQUE INDEX desk_pending_slot ON desk_plans(owner,account,symbol,CASE WHEN json_extract(config,'$.venue') IS 'BINANCE_USDM' AND json_extract(config,'$.strategy.exitPolicy.model') IS 'QUICK_TREND_15M' AND json_extract(config,'$.mode') IS 'MANUAL' THEN json_extract(config,'$.side') ELSE 'BOTH' END) WHERE active=1 AND json_extract(state,'$.ticket') IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX desk_one_active_direction ON desk_plans(owner,account,symbol,json_extract(config,'$.side')) WHERE active=1 AND json_extract(config,'$.venue') IS 'BINANCE_USDM' AND json_extract(config,'$.mode') IS 'MANUAL' AND json_extract(config,'$.strategy.exitPolicy.model') IS 'QUICK_TREND_15M';
--> statement-breakpoint
CREATE TRIGGER desk_direction_insert BEFORE INSERT ON desk_plans WHEN NEW.active=1 AND EXISTS(
 SELECT 1 FROM desk_plans d WHERE d.owner=NEW.owner AND d.account=NEW.account AND d.symbol=NEW.symbol AND d.active=1
 AND (json_extract(NEW.config,'$.strategy.exitPolicy.model') IS 'QUICK_TREND_15M' OR json_extract(d.config,'$.strategy.exitPolicy.model') IS 'QUICK_TREND_15M') AND coalesce(
 json_extract(NEW.config,'$.venue')='BINANCE_USDM' AND json_extract(d.config,'$.venue')='BINANCE_USDM'
 AND json_extract(NEW.config,'$.mode')='MANUAL' AND json_extract(d.config,'$.mode')='MANUAL'
 AND json_extract(NEW.config,'$.strategy.exitPolicy.model')='QUICK_TREND_15M' AND json_extract(d.config,'$.strategy.exitPolicy.model')='QUICK_TREND_15M'
 AND json_extract(NEW.config,'$.strategy.id')=json_extract(d.config,'$.strategy.id')
 AND EXISTS(SELECT 1 FROM strategy_directional_rollout WHERE id=1 AND live_enabled=1)
 AND json_extract(NEW.config,'$.side')<>json_extract(d.config,'$.side'),0)=0)
BEGIN SELECT RAISE(ABORT,'DESK_DIRECTION_OWNER_CONFLICT'); END;
--> statement-breakpoint
CREATE TRIGGER desk_direction_update BEFORE UPDATE OF active,config,owner,account,symbol ON desk_plans WHEN NEW.active=1 AND (OLD.active<>1 OR OLD.config<>NEW.config OR OLD.owner<>NEW.owner OR OLD.account<>NEW.account OR OLD.symbol<>NEW.symbol) AND EXISTS(
 SELECT 1 FROM desk_plans d WHERE d.id<>NEW.id AND d.owner=NEW.owner AND d.account=NEW.account AND d.symbol=NEW.symbol AND d.active=1
 AND (json_extract(NEW.config,'$.strategy.exitPolicy.model') IS 'QUICK_TREND_15M' OR json_extract(d.config,'$.strategy.exitPolicy.model') IS 'QUICK_TREND_15M') AND coalesce(
 json_extract(NEW.config,'$.venue')='BINANCE_USDM' AND json_extract(d.config,'$.venue')='BINANCE_USDM'
 AND json_extract(NEW.config,'$.mode')='MANUAL' AND json_extract(d.config,'$.mode')='MANUAL'
 AND json_extract(NEW.config,'$.strategy.exitPolicy.model')='QUICK_TREND_15M' AND json_extract(d.config,'$.strategy.exitPolicy.model')='QUICK_TREND_15M'
 AND json_extract(NEW.config,'$.strategy.id')=json_extract(d.config,'$.strategy.id')
 AND EXISTS(SELECT 1 FROM strategy_directional_rollout WHERE id=1 AND live_enabled=1)
 AND json_extract(NEW.config,'$.side')<>json_extract(d.config,'$.side'),0)=0)
BEGIN SELECT RAISE(ABORT,'DESK_DIRECTION_OWNER_CONFLICT'); END;
--> statement-breakpoint
DROP INDEX paper_one_open_position;
--> statement-breakpoint
CREATE UNIQUE INDEX paper_one_open_direction ON paper_positions(paper_account_id,symbol,direction) WHERE status='OPEN';
--> statement-breakpoint
CREATE TRIGGER paper_direction_insert BEFORE INSERT ON paper_positions WHEN NEW.status='OPEN' AND EXISTS(
 SELECT 1 FROM paper_positions p WHERE p.paper_account_id=NEW.paper_account_id AND p.symbol=NEW.symbol AND p.status='OPEN' AND coalesce(
 NEW.manager_key=p.manager_key AND NEW.manager_key<>'MANUAL' AND NEW.strategy_id=p.strategy_id
 AND json_extract(NEW.exit_policy_json,'$.model')='QUICK_TREND_15M' AND json_extract(p.exit_policy_json,'$.model')='QUICK_TREND_15M'
 AND NEW.direction<>p.direction,0)=0)
BEGIN SELECT RAISE(ABORT,'PAPER_DIRECTION_OWNER_CONFLICT'); END;
--> statement-breakpoint
CREATE TRIGGER paper_direction_update BEFORE UPDATE OF status,manager_key,strategy_id,exit_policy_json,direction ON paper_positions WHEN NEW.status='OPEN' AND EXISTS(
 SELECT 1 FROM paper_positions p WHERE p.id<>NEW.id AND p.paper_account_id=NEW.paper_account_id AND p.symbol=NEW.symbol AND p.status='OPEN' AND coalesce(
 NEW.manager_key=p.manager_key AND NEW.manager_key<>'MANUAL' AND NEW.strategy_id=p.strategy_id
 AND json_extract(NEW.exit_policy_json,'$.model')='QUICK_TREND_15M' AND json_extract(p.exit_policy_json,'$.model')='QUICK_TREND_15M'
 AND NEW.direction<>p.direction,0)=0)
BEGIN SELECT RAISE(ABORT,'PAPER_DIRECTION_OWNER_CONFLICT'); END;
