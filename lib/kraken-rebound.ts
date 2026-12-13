import { runSimpleReboundCycle } from "./simple-rebound-runner.ts";
import { submitPaper, type Book, type Ledger } from "./kraken-paper.ts";

export function runPaperRebound(state: Ledger, book: Book, mark: number | undefined, now: number): Ledger {
  const strategy = state.rebound;
  if (!strategy || !mark || !Number.isFinite(mark) || mark <= 0) throw new Error("Kraken 标记价格不可用");
  const { pair, openedAt } = strategy;
  const symbol = pair === "BTC/USD" ? "PF_XBTUSD" : "PF_ETHUSD";
  const last = strategy.samples.at(-1);
  if (last && now - last[0] < 1800) return state;
  const samples: [number, number][] = last && now - last[0] < 5000 ? strategy.samples.slice(-149) : [];
  samples.push([now, mark]);
  const candles = new Map<number, { open: number; close: number }>();
  for (const [time, price] of samples) {
    const minute = Math.floor(time / 60000);
    candles.set(minute, { open: candles.get(minute)?.open ?? price, close: price });
  }
  const position = state.position;
  if (position && (!openedAt || position.direction !== "long" || position.symbol !== pair)) {
    throw new Error("仓位与模拟策略不匹配");
  }
  const cycle = runSimpleReboundCycle({
    market: [{ symbol, dailyVolumeRank: 1, currentMarkPrice: mark,
      // The recovery tick is the current price, separate from the prior ten declines.
      markPrices: samples.slice(-12, -1).map((sample) => sample[1]), oneMinuteCandles: [...candles.values()] }],
    slots: [position && openedAt ? { slotId: 1, symbol, entryPrice: position.average, openedAtMs: openedAt } : null],
    nowMs: now,
  });
  const next = { ...state, rebound: { ...strategy, samples } };
  if (position && cycle.exits.length) {
    const closed = submitPaper(next, {
      symbol: pair, direction: "long", id: "exit-" + openedAt, action: "close", quantity: position.quantity,
    }, book);
    return { ...closed, rebound: { pair, samples: [] } };
  }
  const plan = cycle.orderPlans[0];
  if (position || !plan || samples[0][0] > (Math.floor(now / 60000) - 2) * 60000) return next;
  const quantity = Math.floor(20 / book.ask * 1e8) / 1e8;
  const opened = submitPaper(next, {
    symbol: pair, direction: "long", id: plan.clientOrderId, action: "open", quantity,
  }, book);
  return { ...opened, rebound: { pair, samples, openedAt: now } };
}
