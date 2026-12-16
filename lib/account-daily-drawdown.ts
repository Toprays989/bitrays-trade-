import type { PaperDb } from "./paper-ledger.ts";

export type AccountDailyDrawdown = {
  status: "NORMAL" | "TRIGGERED" | "STALE" | "UNAVAILABLE";
  dayKey: string;
  peakEquityUsdt: number | null;
  currentEquityUsdt: number | null;
  drawdownPercent: number | null;
  limitPercent: number;
  limitEquityUsdt: number | null;
  observedAt: number | null;
};
type Row = {
  id: number; account_id: string; account_type: string; exchange: string;
  daily_loss_limit_percent: number; updated_at: number;
  day_key: string | null; opening_equity: number | null; peak_equity: number | null;
  equity: number | null; seen: number | null;
};
export type AccountDrawdownConfiguration = {
  id: number; accountId: string; dailyLossLimitPercent: number; updatedAt: number;
  drawdownProtection: AccountDailyDrawdown;
};
export class AccountDrawdownConfigurationError extends Error {
  readonly status: number;
  constructor(message: string, status: number) { super(message); this.status = status; }
}

function limitValid(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0.01 && value <= 100;
}

export function accountDailyDrawdown(row: Pick<Row, "day_key" | "opening_equity" | "peak_equity" | "equity" | "seen" | "daily_loss_limit_percent">, now = Date.now()): AccountDailyDrawdown {
  const dayKey = new Date(now).toISOString().slice(0, 10);
  const result: AccountDailyDrawdown = {
    status: "UNAVAILABLE", dayKey, peakEquityUsdt: null, currentEquityUsdt: null,
    drawdownPercent: null, limitPercent: row.daily_loss_limit_percent,
    limitEquityUsdt: null, observedAt: row.seen,
  };
  if (row.day_key !== dayKey || ![row.opening_equity, row.peak_equity, row.equity, row.seen].every(v => typeof v === "number" && Number.isFinite(v))) return result;
  const peak = Math.max(row.opening_equity!, row.peak_equity!);
  if (!(peak > 0)) return result;
  // Same high-water reference and >= boundary as strategy admission and DESK.
  const drawdown = (peak - row.equity!) / peak * 100;
  return {
    ...result, peakEquityUsdt: peak, currentEquityUsdt: row.equity,
    drawdownPercent: drawdown, limitEquityUsdt: peak * (1 - row.daily_loss_limit_percent / 100),
    status: row.seen! < now - 15_000 || row.seen! > now + 2_000
      ? "STALE" : drawdown >= row.daily_loss_limit_percent ? "TRIGGERED" : "NORMAL",
  };
}

export async function readAccountDrawdownProtections(db: PaperDb, owner: string, now = Date.now()): Promise<AccountDrawdownConfiguration[]> {
  const rows = await db.prepare(`SELECT t.id,t.account_id,t.account_type,t.exchange,t.daily_loss_limit_percent,t.updated_at,
    a.day_key,a.opening_equity,a.peak_equity,a.equity,a.seen
    FROM trading_accounts t LEFT JOIN strategy_live_account_snapshots a ON a.owner_email=t.owner_email AND a.account_id=t.account_id
    WHERE t.owner_email=? AND t.account_type='STRATEGY' AND t.exchange='BINANCE_USDM'`).bind(owner).all<Row>();
  return rows.results.map(row => ({
    id: row.id, accountId: row.account_id, dailyLossLimitPercent: row.daily_loss_limit_percent,
    updatedAt: row.updated_at, drawdownProtection: accountDailyDrawdown(row, now),
  }));
}

export async function updateAccountDrawdownLimit(db: PaperDb, owner: string, input: {
  id?: unknown; dailyLossLimitPercent?: unknown; expectedDailyLossLimitPercent?: unknown;
}, now = Date.now()) {
  if (!Number.isSafeInteger(input.id) || Number(input.id) <= 0 || !limitValid(input.dailyLossLimitPercent) || !limitValid(input.expectedDailyLossLimitPercent)) {
    throw new AccountDrawdownConfigurationError("回撤上限须为 0.01–100% 的有效数字，请刷新后重试", 400);
  }
  const current = await db.prepare("SELECT id,account_type,exchange,daily_loss_limit_percent,updated_at FROM trading_accounts WHERE id=? AND owner_email=?")
    .bind(input.id, owner).first<Pick<Row, "id" | "account_type" | "exchange" | "daily_loss_limit_percent" | "updated_at">>();
  if (!current) throw new AccountDrawdownConfigurationError("交易子账户不存在", 404);
  if (current.account_type !== "STRATEGY" || current.exchange !== "BINANCE_USDM") {
    throw new AccountDrawdownConfigurationError("此回撤保护仅适用于 Binance 合约交易子账户", 400);
  }
  if (current.daily_loss_limit_percent !== input.expectedDailyLossLimitPercent) {
    throw new AccountDrawdownConfigurationError("回撤上限已由其他页面修改，请刷新后重试", 409);
  }
  const result = await db.prepare(`UPDATE trading_accounts SET daily_loss_limit_percent=?,updated_at=?
    WHERE id=? AND owner_email=? AND daily_loss_limit_percent=? AND updated_at=? AND account_type='STRATEGY' AND exchange='BINANCE_USDM'`)
    .bind(input.dailyLossLimitPercent, Math.max(now, current.updated_at + 1), input.id, owner, input.expectedDailyLossLimitPercent, current.updated_at).run();
  if (result.meta.changes !== 1) throw new AccountDrawdownConfigurationError("账户配置已变化，请刷新后重试", 409);
  const accounts = await readAccountDrawdownProtections(db, owner, now);
  return accounts.find(a => a.id === input.id)!;
}
