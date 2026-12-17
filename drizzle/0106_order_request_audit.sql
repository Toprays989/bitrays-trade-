CREATE TABLE order_request_audit (
 attempt_id TEXT PRIMARY KEY, request_id TEXT NOT NULL, operator TEXT NOT NULL,
 account TEXT, environment TEXT NOT NULL, entry_point TEXT NOT NULL, page_version TEXT NOT NULL,
 route TEXT NOT NULL, server_version TEXT NOT NULL, symbol TEXT, plan_id TEXT,
 outcome TEXT NOT NULL, http_status INTEGER, reason TEXT, client_order_id TEXT,
 created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX order_request_account_time ON order_request_audit(account,created_at);
--> statement-breakpoint
CREATE INDEX order_request_plan ON order_request_audit(plan_id) WHERE plan_id IS NOT NULL;
--> statement-breakpoint
CREATE TABLE live_event_audit (
 event_id INTEGER NOT NULL, status TEXT NOT NULL, client_order_id TEXT NOT NULL, principal TEXT NOT NULL,
 account TEXT NOT NULL, environment TEXT NOT NULL, entry_point TEXT NOT NULL, page_version TEXT NOT NULL,
 exchange_order_id TEXT, reason TEXT, recorded_at INTEGER NOT NULL, PRIMARY KEY(event_id,status)
);
--> statement-breakpoint
CREATE VIEW live_event_audit_source AS SELECT id,status,client_order_id,owner_email,account_id,
 CASE WHEN test_only=1 THEN 'TEST' ELSE 'LIVE' END environment,
 CASE WHEN substr(client_order_id,1,6)='mgrid_' THEN 'GRID_RUNNER'
 WHEN substr(client_order_id,1,4)='nqs_' THEN 'STRATEGY_RUNNER'
 WHEN substr(client_order_id,1,4)='nqp_' THEN 'RELATIVE_STRENGTH'
 WHEN substr(client_order_id,1,3)='nq_' THEN 'MANUAL_API'
 ELSE 'UNSPECIFIED' END entry_point,exchange_order_id,
 CASE WHEN json_valid(response_json) THEN substr(json_extract(response_json,'$.error'),1,250) END reason,updated_at
 FROM live_order_events;
--> statement-breakpoint
CREATE TRIGGER audit_live_event_insert AFTER INSERT ON live_order_events BEGIN
 INSERT OR IGNORE INTO live_event_audit SELECT id,status,client_order_id,owner_email,account_id,environment,entry_point,
 CASE WHEN entry_point IN ('GRID_RUNNER','STRATEGY_RUNNER','RELATIVE_STRENGTH') THEN 'BACKGROUND' ELSE 'UNKNOWN' END,
 exchange_order_id,reason,updated_at FROM live_event_audit_source WHERE id=NEW.id;
END;
--> statement-breakpoint
CREATE TRIGGER audit_live_event_transition AFTER UPDATE OF status ON live_order_events WHEN NEW.status<>OLD.status BEGIN
 INSERT OR IGNORE INTO live_event_audit SELECT id,status,client_order_id,owner_email,account_id,environment,entry_point,
 CASE WHEN entry_point IN ('GRID_RUNNER','STRATEGY_RUNNER','RELATIVE_STRENGTH') THEN 'BACKGROUND' ELSE 'UNKNOWN' END,
 exchange_order_id,reason,updated_at FROM live_event_audit_source WHERE id=NEW.id;
END;
--> statement-breakpoint
CREATE TABLE desk_execution_audit (
 plan_id TEXT NOT NULL, client_id TEXT NOT NULL, status TEXT NOT NULL, exchange_id TEXT,
 filled REAL NOT NULL, reason TEXT, recorded_at INTEGER NOT NULL, owner TEXT NOT NULL,
 account TEXT NOT NULL, source TEXT NOT NULL, PRIMARY KEY(plan_id,client_id,status,filled)
);
--> statement-breakpoint
CREATE TRIGGER desk_audit_execution AFTER UPDATE OF state ON desk_plans
WHEN json_extract(NEW.state,'$.history[0].id') IS NOT NULL AND
(json_extract(NEW.state,'$.history[0]') IS NOT json_extract(OLD.state,'$.history[0]'))
BEGIN
 INSERT OR IGNORE INTO desk_execution_audit
 SELECT NEW.id,json_extract(h,'$.id'),json_extract(h,'$.status'),json_extract(h,'$.exchangeId'),
 coalesce(json_extract(h,'$.size'),0),json_extract(h,'$.submissionFailureCode'),json_extract(h,'$.time'),
 NEW.owner,NEW.account,CASE WHEN json_type(NEW.config,'$.strategy')='object' THEN 'STRATEGY' ELSE coalesce(json_extract(NEW.config,'$.confirmedOrder.source'),json_extract(NEW.config,'$.mode')) END
 FROM (SELECT json_extract(NEW.state,'$.history[0]') h);
END;
