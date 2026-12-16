-- One execution owner per account/symbol across the existing lifecycle and desk.
-- Preserve both ledgers and policies; acquisition is atomic with the existing write.
CREATE VIEW position_management_owners AS
SELECT owner_email AS owner, account_id AS account, symbol, 'LIFECYCLE' AS manager,
       'position:' || id AS source FROM live_positions WHERE status='OPEN'
UNION ALL
SELECT owner,account,symbol,'DESK' AS manager,id AS source FROM desk_plans WHERE active=1;
--> statement-breakpoint
CREATE TRIGGER desk_owner_insert BEFORE INSERT ON desk_plans WHEN NEW.active=1 AND (EXISTS (SELECT 1 FROM live_positions p WHERE p.owner_email=NEW.owner AND p.account_id=NEW.account AND p.symbol=NEW.symbol AND p.status='OPEN') OR EXISTS (SELECT 1 FROM live_order_events o WHERE o.owner_email=NEW.owner AND o.account_id=NEW.account AND o.symbol=NEW.symbol AND o.test_only=0 AND (o.status IN ('PENDING','SUBMITTED','NEW','PARTIALLY_FILLED','CANCEL_PENDING','EXECUTION_UNKNOWN') OR (o.status='FILLED' AND NOT EXISTS (SELECT 1 FROM live_positions p WHERE p.source_event_id=o.id)))) OR EXISTS (SELECT 1 FROM manual_entry_grid_plans g WHERE g.owner_email=NEW.owner AND g.account_id=NEW.account AND g.symbol=NEW.symbol AND g.status='ARMED'))
BEGIN SELECT RAISE(ABORT,'POSITION_MANAGEMENT_OWNER_CONFLICT'); END;
--> statement-breakpoint
CREATE TRIGGER desk_owner_update BEFORE UPDATE OF active,owner,account,symbol ON desk_plans WHEN NEW.active=1 AND (OLD.active<>1 OR OLD.owner<>NEW.owner OR OLD.account<>NEW.account OR OLD.symbol<>NEW.symbol) AND (EXISTS (SELECT 1 FROM live_positions p WHERE p.owner_email=NEW.owner AND p.account_id=NEW.account AND p.symbol=NEW.symbol AND p.status='OPEN') OR EXISTS (SELECT 1 FROM live_order_events o WHERE o.owner_email=NEW.owner AND o.account_id=NEW.account AND o.symbol=NEW.symbol AND o.test_only=0 AND (o.status IN ('PENDING','SUBMITTED','NEW','PARTIALLY_FILLED','CANCEL_PENDING','EXECUTION_UNKNOWN') OR (o.status='FILLED' AND NOT EXISTS (SELECT 1 FROM live_positions p WHERE p.source_event_id=o.id)))) OR EXISTS (SELECT 1 FROM manual_entry_grid_plans g WHERE g.owner_email=NEW.owner AND g.account_id=NEW.account AND g.symbol=NEW.symbol AND g.status='ARMED'))
BEGIN SELECT RAISE(ABORT,'POSITION_MANAGEMENT_OWNER_CONFLICT'); END;
--> statement-breakpoint
CREATE TRIGGER live_order_events_desk_owner_insert BEFORE INSERT ON live_order_events
WHEN NEW.test_only=0 AND NEW.status IN ('PENDING','SUBMITTED','NEW','PARTIALLY_FILLED','CANCEL_PENDING','EXECUTION_UNKNOWN') AND EXISTS (SELECT 1 FROM desk_plans d WHERE d.owner=NEW.owner_email AND d.account=NEW.account_id AND d.symbol=NEW.symbol AND d.active=1)
BEGIN SELECT RAISE(ABORT,'POSITION_MANAGEMENT_OWNER_CONFLICT'); END;
--> statement-breakpoint
CREATE TRIGGER live_order_events_desk_owner_update BEFORE UPDATE OF status,owner_email,account_id,symbol,test_only ON live_order_events
WHEN NEW.test_only=0 AND NEW.status IN ('PENDING','SUBMITTED','NEW','PARTIALLY_FILLED','CANCEL_PENDING','EXECUTION_UNKNOWN') AND EXISTS (SELECT 1 FROM desk_plans d WHERE d.owner=NEW.owner_email AND d.account=NEW.account_id AND d.symbol=NEW.symbol AND d.active=1)
BEGIN SELECT RAISE(ABORT,'POSITION_MANAGEMENT_OWNER_CONFLICT'); END;
--> statement-breakpoint
CREATE TRIGGER live_positions_desk_owner_insert BEFORE INSERT ON live_positions
WHEN NEW.status='OPEN' AND EXISTS (SELECT 1 FROM desk_plans d WHERE d.owner=NEW.owner_email AND d.account=NEW.account_id AND d.symbol=NEW.symbol AND d.active=1)
BEGIN SELECT RAISE(ABORT,'POSITION_MANAGEMENT_OWNER_CONFLICT'); END;
--> statement-breakpoint
CREATE TRIGGER live_positions_desk_owner_update BEFORE UPDATE OF status,owner_email,account_id,symbol ON live_positions
WHEN NEW.status='OPEN' AND EXISTS (SELECT 1 FROM desk_plans d WHERE d.owner=NEW.owner_email AND d.account=NEW.account_id AND d.symbol=NEW.symbol AND d.active=1)
BEGIN SELECT RAISE(ABORT,'POSITION_MANAGEMENT_OWNER_CONFLICT'); END;
--> statement-breakpoint
CREATE TRIGGER manual_entry_grid_plans_desk_owner_insert BEFORE INSERT ON manual_entry_grid_plans
WHEN NEW.status='ARMED' AND EXISTS (SELECT 1 FROM desk_plans d WHERE d.owner=NEW.owner_email AND d.account=NEW.account_id AND d.symbol=NEW.symbol AND d.active=1)
BEGIN SELECT RAISE(ABORT,'POSITION_MANAGEMENT_OWNER_CONFLICT'); END;
--> statement-breakpoint
CREATE TRIGGER manual_entry_grid_plans_desk_owner_update BEFORE UPDATE OF status,owner_email,account_id,symbol ON manual_entry_grid_plans
WHEN NEW.status='ARMED' AND EXISTS (SELECT 1 FROM desk_plans d WHERE d.owner=NEW.owner_email AND d.account=NEW.account_id AND d.symbol=NEW.symbol AND d.active=1)
BEGIN SELECT RAISE(ABORT,'POSITION_MANAGEMENT_OWNER_CONFLICT'); END;
--> statement-breakpoint
