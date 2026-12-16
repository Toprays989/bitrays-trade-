import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { evaluatePartitionedRestWeightReservation as reserve } from "../deploy/binance-rest-priority.mjs";

function probe(limit) {
  const env = { ...process.env };
  delete env.NQ_BINANCE_REST_WEIGHT_LIMIT;
  delete env.NQ_BINANCE_OBSERVATION_WEIGHT_LIMIT;
  delete env.NQ_BINANCE_GLOBAL_IP_WEIGHT_LIMIT;
  if (limit) env.NQ_BINANCE_REST_WEIGHT_LIMIT = limit;
  const child = spawnSync(process.execPath, ["tests/helpers/weight-limit-proxy-probe.mjs"], {
    env, encoding: "utf8", timeout: 15000,
  });
  assert.equal(child.status, 0, child.stderr);
  return JSON.parse(child.stdout.split("\n").find(line => line.startsWith("WEIGHT_LIMIT_PROBE=")).slice("WEIGHT_LIMIT_PROBE=".length));
}

test("proxy admits trading through 1250 while retaining observation and global guards", () => {
  const m = probe();
  assert.equal(m.admissionLimitPerMinute, 1250);
  assert.equal(m.hardLimitPerMinute, 1290);
  assert.equal(m.safetyReserve, 40);
  assert.equal(m.projectTradingAdmissionLimitPerMinute, 1250);
  assert.equal(m.projectHardLimitPerMinute, 1290);
  assert.equal(m.projectObservationAdmissionLimitPerMinute, 700);
  assert.equal(m.observationWeightLimitPerMinute, 500);
  assert.equal(m.globalIpAdmissionLimitPerMinute, 2100);
  assert.equal(m.globalIpWeightLimitPerMinute, 2200);
  assert.equal(m.globalObservationPauseWeight, 1800);
  assert.match(readFileSync("docker-compose.server.yml", "utf8"), /NQ_BINANCE_REST_WEIGHT_LIMIT: "1290"/);

  const input = {
    method: "GET", pathname: "/fapi/v1/income", tradingUsedWeight: 1249,
    observationUsedWeight: 0, totalLocalUsedWeight: 1249, observedUsedWeight: 0,
    requestWeight: 1, tradingAdmissionLimit: m.admissionLimitPerMinute,
    tradingHardLimit: m.hardLimitPerMinute, observationLimit: 500,
    globalObservationLimit: 1800, globalAdmissionLimit: 2100, globalHardLimit: 2200,
    projectObservationLimit: 700, projectAdmissionLimit: 1250, projectHardLimit: 1290,
  };
  assert.equal(reserve(input).allowed, true);
  assert.equal(reserve({ ...input, requestWeight: 2 }).allowed, false);
  assert.equal(reserve({ ...input, method: "POST", pathname: "/fapi/v1/order", requestWeight: 41 }).allowed, true);
  assert.equal(reserve({ ...input, method: "POST", pathname: "/fapi/v1/order", requestWeight: 42 }).allowed, false);
  assert.equal(reserve({ ...input, observedUsedWeight: 2100 }).reason, "GLOBAL_IP_WEIGHT_LIMIT");
  assert.equal(reserve({ ...input, criticalOverride: true, observedUsedWeight: 2200 }).allowed, false);
});

test("proxy retains explicit lower limits and clamps oversized configuration", () => {
  assert.equal(probe("800").admissionLimitPerMinute, 760);
  assert.equal(probe("5000").admissionLimitPerMinute, 1250);
});

test("proxy charges each dispatched trading request once and preserves valid exchange samples", () => {
  const child = spawnSync(process.execPath, ["tests/helpers/weight-limit-proxy-probe.mjs"], {
    env: {...process.env, WEIGHT_ACCOUNTING_PROBE: "1"}, encoding: "utf8", timeout: 15000,
  });
  assert.equal(child.status, 0, child.stderr);
  const output = child.stdout.split("\n").find(line => line.startsWith("ACCOUNTING="));
  assert.deepEqual(JSON.parse(output.slice("ACCOUNTING=".length)), {
    dispatched: 9,
    samples: [[1,35],[41,35],[46,35],[47,36],[48,1],[48,1],[49,2],[50,2],[51,3]],
  });
});
