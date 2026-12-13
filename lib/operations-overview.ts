import type { Job, Plan } from "./desk-plan";
import { deskLedger } from "./desk-ledger.ts";
import {
  chinaTradingDayWindow,
  chinaTradingMonthStartedAt,
} from "./trading-calendar.ts";

type Venue = Plan["venue"];
export type BalanceInput = {
  exchange: Venue;
  totalMarginBalance: number | null;
  availableBalance: number | null;
  totalUnrealizedProfit: number | null;
  balanceSyncedAt: Date | null;
};
export const marketNames = {
  BINANCE_USDM: "币安合约",
  BINANCE_SPOT: "币安现货",
  KRAKEN_FUTURES: "Kraken 合约",
};

export function summarizeBalances(credentials: BalanceInput[], now: number) {
  return (Object.keys(marketNames) as Venue[]).flatMap((venue) => {
    const accounts = credentials.filter((c) => c.exchange === venue);
    if (!accounts.length) return [];
    const spot = venue === "BINANCE_SPOT";
    const current = accounts.filter((c) => {
      const age = now - (c.balanceSyncedAt?.getTime() ?? NaN);
      return (
        age >= 0 &&
        age < 90000 &&
        Number.isFinite(c.availableBalance) &&
        (spot || Number.isFinite(c.totalMarginBalance))
      );
    });
    function sum(
      field:
        "availableBalance" | "totalMarginBalance" | "totalUnrealizedProfit",
    ) {
      if (
        current.length !== accounts.length ||
        current.some((c) => !Number.isFinite(c[field]))
      )
        return null;
      return current.reduce((acc, c) => acc + (c[field] ?? 0), 0);
    }
    return [
      {
        venue,
        accounts: accounts.length,
        fresh: current.length,
        expiresInMs: current.map(
          (c) => (c.balanceSyncedAt?.getTime() ?? 0) + 90000 - now,
        ),
        unit: venue === "KRAKEN_FUTURES" ? "USD" : "USDT",
        equity: spot ? null : sum("totalMarginBalance"),
        available: sum("availableBalance"),
        floating: spot ? null : sum("totalUnrealizedProfit"),
      },
    ];
  });
}
export function summarizeDesk(
  jobs: Job[],
  accountIds: Set<string>,
  now: number,
) {
  const day = chinaTradingDayWindow(now).startedAt.getTime(),
    month = chinaTradingMonthStartedAt(now).getTime();
  const markets = (Object.keys(marketNames) as Venue[]).map((venue) => ({
    venue,
    legs: 0,
    grids: 0,
    pending: 0,
    errors: 0,
    fills: 0,
    exits: 0,
    unknown: 0,
    gross: 0,
  }));
  for (const job of jobs) {
    if (!Array.isArray(job.state.history))
      throw new Error("Missing desk history");
    const m = markets.find((row) => row.venue === job.config.venue);
    if (m && accountIds.has(job.config.accountId) && job.active) {
      if (job.state.leg) m.legs++;
      if (job.config.mode === "GRID" && !job.state.paused && !job.state.done)
        m.grids++;
      if (job.state.ticket) m.pending++;
      if (job.state.error) m.errors++;
    }
    for (const order of deskLedger(job, now).orders) {
      if (
        !order.settled ||
        !accountIds.has(order.accountId) ||
        !(order.size > 0) ||
        !(order.time >= month && order.time <= now)
      )
        continue;
      const target = markets.find((row) => row.venue === order.venue);
      if (!target) continue;
      if (order.time >= day) target.fills++;
      if (order.close) {
        target.exits++;
        if (order.gross == null) target.unknown++;
        else target.gross += order.gross;
      }
    }
  }
  return markets.filter(
    (m) => m.legs || m.grids || m.pending || m.errors || m.fills || m.exits,
  );
}
