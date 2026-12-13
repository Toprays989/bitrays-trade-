import assert from "node:assert/strict";
import test from "node:test";
import { verificationQuantity } from "../lib/binance-verification.ts";

const rule = { price: 47836.1, minOrderQty: 0.001, quantityStep: 0.001, minNotionalUsdt: 50 };
test("test order clears notional and rounds up to a valid lot", () => {
  assert.equal(verificationQuantity(rule), 0.002);
  assert.equal(verificationQuantity({ ...rule, price: 60000 }), 0.001);
  assert.equal(verificationQuantity({ ...rule, minOrderQty: 0.005 }), 0.005);
  assert.equal(verificationQuantity({ ...rule, minNotionalUsdt: 100 }), 0.003);
  for (const key of Object.keys(rule)) {
    for (const value of [0, -1, NaN, Infinity, undefined])
      assert.equal(verificationQuantity({ ...rule, [key]: value }), null);
  }
});
