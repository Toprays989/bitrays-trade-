import assert from "node:assert/strict";
import test from "node:test";
import { coordinateSimpleReboundCycle } from "../lib/simple-rebound-coordinator.ts";
import { applyStrategyDefaultParameters } from "../lib/strategy-default-parameters.ts";

test("independent rebound sizing is not overwritten by generic defaults", () => {
  const config = { leverage: 5, orderNotionalUsdt: 20 };
  assert.deepEqual(applyStrategyDefaultParameters(config, "SIMPLE_REBOUND"), config);
  assert.ok(applyStrategyDefaultParameters({}, "LIQUIDATION_WINDOW").risk);
});

test("rebound exit actions are executable reasons, excluding HOLD", () => {
  const slots = [{ slotId: 1, symbol: "ETHUSDT", entryPrice: 100, openedAtMs: 0 }];
  const actions = (currentMarkPrice, nowMs) => coordinateSimpleReboundCycle({
    slots, nowMs, market: [{ symbol: "ETHUSDT", dailyVolumeRank: 1,
      markPrices: [], oneMinuteCandles: [], currentMarkPrice }],
  }).exits.map(exit => exit.action);
  assert.deepEqual(actions(101, 100), []);
  assert.deepEqual(actions(101, 180000), ["EXIT_PROFIT"]);
  assert.deepEqual(actions(100, 180000), ["EXIT_TIME"]);
  assert.deepEqual(actions(99, 100), ["EXIT_ADVERSE"]);
});
