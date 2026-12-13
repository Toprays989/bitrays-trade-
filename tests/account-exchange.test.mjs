import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { accountKeyContext, isExchange } from "../lib/account-exchange.ts";
import { getTradeReadiness } from "../lib/trade-readiness.ts";
import { flexBalance, parseFlexWallet } from "../lib/kraken-futures.ts";

test("Kraken account snapshots keep USD margin and collateral quantities separate", () => {
  const flex = { initialMargin: 4, initialMarginWithOrders: 5, availableMargin: 10,
    marginEquity: 15, futuresPnl: -2, balanceValue: 17, portfolioValue: 15,
    currencies: { USDT: { quantity: 18 } } };
  const balance = flexBalance(parseFlexWallet({ result: "success", accounts: { flex } }));
  assert.equal(balance.totalOpenOrderInitialMargin, 1);
  assert.equal(balance.flexUsd, null);
  assert.equal(balance.flexUsdt, 18);
  assert.equal(balance.availableBalance, 10);
});

test("Kraken read permissions cannot enable Binance routing or trading", () => {
  assert.equal(isExchange("KRAKEN_FUTURES"), true);
  assert.equal(isExchange("OTHER"), false);
  const context = venue => accountKeyContext("test", "abc", "api-key", venue);
  assert.equal(context("BINANCE_USDM"), "nexusquant:test:abc:api-key:v1");
  assert.notEqual(context("KRAKEN_FUTURES"), context("BINANCE_USDM"));
  const check = getTradeReadiness({ accountType: "STRATEGY", isActive: true }, {
    exchange: "KRAKEN_FUTURES", connectionStatus: "VERIFIED", liveTradingEnabled: true,
    positionMode: "HEDGE", lastVerifiedAt: Date.now(),
  }, true);
  assert.equal(check.liveReady, false);
  assert.equal(check.credentialState, "HEALTHY");
});

test("account migration preserves venue by owner, including legacy unconfigured rows", () => {
  const db = new DatabaseSync(":memory:");
  try {
    for (const f of readdirSync("drizzle").filter(f => f.endsWith(".sql")).sort()) {
      if (f.startsWith("0090_")) {
        db.exec("INSERT INTO trading_accounts(owner_email,account_id,name,created_at,updated_at) VALUES ('a','same','A',1,1),('b','same','B',1,1)");
        db.exec("INSERT INTO exchange_credentials(owner_email,account_id,exchange,label,api_key_ciphertext,api_key_iv,secret_key_ciphertext,secret_key_iv,api_key_mask,created_at,updated_at) VALUES ('a','same','BINANCE_SPOT','fixture','x','x','x','x','x',1,1)");
      }
      db.exec(readFileSync("drizzle/" + f, "utf8"));
    }
    assert.deepEqual(db.prepare("SELECT exchange FROM trading_accounts WHERE account_id='same' ORDER BY owner_email").all().map(r => r.exchange), ["BINANCE_SPOT", null]);
    assert.throws(() => db.exec("UPDATE trading_accounts SET exchange='unknown'"));
  } finally { db.close(); }
});
