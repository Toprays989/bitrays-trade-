import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
export function databaseAdapter(sql){
 return {prepare(query){return {query,values:[],bind(...values){return {...this,values};},async first(){return sql.prepare(this.query).get(...this.values)??null;},async all(){return {results:sql.prepare(this.query).all(...this.values)};},async run(){return {meta:sql.prepare(this.query).run(...this.values)};}};},async batch(statements){sql.exec('BEGIN IMMEDIATE');try{const out=statements.map(s=>({meta:sql.prepare(s.query).run(...s.values)}));sql.exec('COMMIT');return out;}catch(e){sql.exec('ROLLBACK');throw e;}}};
}
export function tradingFixture(){
 const sql=new DatabaseSync(':memory:');
 sql.exec("PRAGMA foreign_keys=ON; CREATE TABLE strategies(id INTEGER PRIMARY KEY,owner_email TEXT,strategy_type TEXT,published_version INTEGER,status TEXT)");
 sql.exec("CREATE TABLE live_positions(id INTEGER PRIMARY KEY,owner_email TEXT,account_id TEXT,symbol TEXT,status TEXT,source_event_id INTEGER,quantity REAL,entry_price REAL,leverage REAL,position_side TEXT); CREATE TABLE live_order_events(id INTEGER PRIMARY KEY,owner_email TEXT,account_id TEXT,symbol TEXT,status TEXT,test_only INTEGER,estimated_notional REAL,created_at INTEGER,updated_at INTEGER); CREATE TABLE manual_entry_grid_plans(id INTEGER PRIMARY KEY,owner_email TEXT,account_id TEXT,symbol TEXT,status TEXT)");
 for(const f of ['0087_paper_trading_core.sql','0088_paper_protection_plans.sql','0091_desk_plans.sql','0092_kraken_allocations.sql','0093_position_management_ownership.sql','0096_paper_execution_ledger.sql','0097_unified_trading_pipeline.sql','0098_strategy_live_desk_bridge.sql','0099_quick_strategy_costs.sql','0100_live_reservation_snapshot_coverage.sql','0101_paper_trend_exit_state.sql','0102_strategy_directional_positions.sql','0103_live_fill_flat_coverage.sql','0104_desk_active_peer_lookup.sql','0105_paper_partial_fills.sql'])sql.exec(readFileSync('drizzle/'+f,'utf8'));
 sql.exec("UPDATE strategy_directional_rollout SET live_enabled=1 WHERE id=1; INSERT INTO strategies VALUES(1,'owner','SIMPLE_REBOUND',1,'PAUSED'),(2,'owner','SIMPLE_REBOUND',1,'PAUSED'); INSERT INTO paper_accounts(owner_email,account_id,name,initial_balance_usdt,balance_usdt,available_balance_usdt,ledger_opening_balance_usdt,created_at,updated_at) VALUES('owner','PAPER-TEST','test',1000,1000,1000,1000,0,0)");
 const db=databaseAdapter(sql);
 const policy={maxPositions:2,orderNotionalUsdt:20,maxGrossNotionalUsdt:40,allowedSymbols:['AAAUSDT','BBBUSDT'],holdMs:180000};
 function bind(id=1,patch={}){const row={strategy_id:id,owner_email:'owner',environment:'PAPER',account_id:'PAPER-TEST',enabled:1,config_version:1,policy_json:JSON.stringify(policy),revision:1,...patch};sql.prepare('INSERT OR REPLACE INTO strategy_execution_bindings(strategy_id,owner_email,environment,account_id,enabled,config_version,policy_json,revision,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,0,0)').run(row.strategy_id,row.owner_email,row.environment,row.account_id,row.enabled,row.config_version,row.policy_json,row.revision);return row;}
 return {sql,db,policy,bind};
}
