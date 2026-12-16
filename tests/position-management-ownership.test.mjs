import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";

function fixture() {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE live_positions(id INTEGER PRIMARY KEY,owner_email TEXT,account_id TEXT,symbol TEXT,status TEXT,source_event_id INTEGER);
    CREATE TABLE live_order_events(id INTEGER PRIMARY KEY,owner_email TEXT,account_id TEXT,symbol TEXT,status TEXT,test_only INTEGER);
    CREATE TABLE manual_entry_grid_plans(id INTEGER PRIMARY KEY,owner_email TEXT,account_id TEXT,symbol TEXT,status TEXT);`);
  for (const f of ["0091_desk_plans.sql", "0092_kraken_allocations.sql", "0093_position_management_ownership.sql"])
    db.exec(readFileSync("drizzle/" + f, "utf8"));
  return db;
}
const desk = (db, id = "desk", active = 1) => db.prepare("INSERT INTO desk_plans VALUES(?, 'owner', 'a', 'BTCUSDT', 'iv', '{}', '{}', ?,1,0,0,0)").run(id, active);

test("one persisted manager owns a position: legacy fill blocks desk, desk blocks legacy order and grid", () => {
  const db = fixture();
  db.exec("INSERT INTO live_positions VALUES(1,'owner','a','BTCUSDT','OPEN',1)");
  assert.throws(() => desk(db), /OWNER_CONFLICT/);
  desk(db, "draft", 0);
  assert.throws(() => db.exec("UPDATE desk_plans SET active=1 WHERE id='draft'"), /OWNER_CONFLICT/);
  db.exec("UPDATE live_positions SET status='CLOSED'");
  db.exec("UPDATE desk_plans SET active=1 WHERE id='draft'");
  assert.throws(() => db.exec("INSERT INTO live_order_events VALUES(1,'owner','a','BTCUSDT','PENDING',0)"), /OWNER_CONFLICT/);
  assert.throws(() => db.exec("INSERT INTO manual_entry_grid_plans VALUES(1,'owner','a','BTCUSDT','ARMED')"), /OWNER_CONFLICT/);
  assert.throws(() => db.exec("INSERT INTO live_positions VALUES(2,'owner','a','BTCUSDT','OPEN',2)"), /OWNER_CONFLICT/);
  assert.equal(db.prepare("SELECT manager FROM position_management_owners").get().manager, "DESK");
  // Different symbol/account and PAPER rows stay independent.
  db.exec("INSERT INTO live_order_events VALUES(2,'owner','b','BTCUSDT','PENDING',0),(3,'owner','a','ETHUSDT','PENDING',0),(4,'owner','a','BTCUSDT','TEST_ACCEPTED',1)");
  db.close();
});

test("unknown entry and orphan filled order retain ownership across restart until reconciled", () => {
  const db = fixture();
  db.exec("INSERT INTO live_order_events VALUES(1,'owner','a','BTCUSDT','EXECUTION_UNKNOWN',0)");
  assert.throws(() => desk(db), /OWNER_CONFLICT/);
  db.exec("UPDATE live_order_events SET status='FILLED'");
  assert.throws(() => desk(db), /OWNER_CONFLICT/);
  db.exec("INSERT INTO live_positions VALUES(1,'owner','a','BTCUSDT','CLOSED',1)");
  desk(db);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM position_management_owners").get().n, 1);
  db.close();
});

test("competing acquisition serializes, pause with a live leg cannot acquire a second manager", () => {
  const db = fixture();
  db.exec("INSERT INTO manual_entry_grid_plans VALUES(1,'owner','a','BTCUSDT','ARMED')");
  assert.throws(() => desk(db), /OWNER_CONFLICT/);
  db.exec("UPDATE manual_entry_grid_plans SET status='PAUSED'");
  desk(db);
  // This is the same database invariant used by the runner's state claim.
  db.exec("UPDATE desk_plans SET state='{\"paused\":true,\"leg\":{\"left\":4}}' WHERE id='desk'");
  assert.throws(() => db.exec("UPDATE manual_entry_grid_plans SET status='ARMED'"), /OWNER_CONFLICT/);
  db.close();
});
