import assert from 'node:assert/strict';
import {tradingFixture} from './trading-db.mjs';
import {runStrategyPaperPipeline} from '../../lib/strategy-paper-pipeline.ts';
import {runPaperCycle} from '../../lib/paper-engine.ts';
import {closePaper} from '../../lib/paper-ledger.ts';
import paperReceipts from '../../scripts/paper-ledger-receipts.cjs';

const {sql,db,bind} = tradingFixture();
const now = Date.now();
for (const [id,symbol] of [[1,'AAAUSDT'],[2,'BBBUSDT']]) {
  const market = {symbol,eventAtMs:now,contractRule:{quantityStep:1,minOrderQty:1,minNotionalUsdt:1},
    dailyVolumeRank:1,markPrices:Array.from({length:11},(_,i)=>100-i),
    oneMinuteCandles:[{open:10,close:9},{open:9,close:8},{open:8,close:8.2}],currentMarkPrice:8.2};
  const result = await runStrategyPaperPipeline(db,bind(id),[market],new Map([[symbol,8.2]]),now);
  assert.equal(result.decisions[0].outcome,'FILLED');
}
const position = sql.prepare('select id from paper_positions where strategy_id=1').get();
await closePaper(db,'owner',position.id,9,'MANUAL_CLOSE','manual-strategy-close');
const cycle = await runPaperCycle(db,async()=>new Map([['BBBUSDT',8]]));
assert.equal(cycle.closed,1);
const account = sql.prepare('select balance_usdt,available_balance_usdt from paper_accounts').get();
assert.equal(account.balance_usdt,account.available_balance_usdt);
console.log(JSON.stringify({...paperReceipts(sql,0,Date.now()),balance:account.balance_usdt}));
sql.close();
