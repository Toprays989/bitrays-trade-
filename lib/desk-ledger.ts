import type { Job } from "./desk-plan";

export function deskGross(job: Job) {
  if (!Array.isArray(job.state.history)) return undefined;
  const closed = deskLedger(job, Date.now()).orders.filter(
    (o) =>
      o.settled &&
      o.close &&
      o.size > 0 &&
      o.accountId === job.config.accountId &&
      o.symbol === job.config.symbol &&
      o.venue === job.config.venue,
  );
  if (closed.some((o) => o.gross == null)) return undefined;
  return Number(closed.reduce((sum, o) => sum + (o.gross ?? 0), 0).toFixed(10));
}
export function deskLedger(job: Job, now: number) {
  const { config: p, state: s } = job;
  // History is newest first. Native fill snapshots are cumulative.
  const seen = new Set<string>();
  const events = (Array.isArray(s.history) ? s.history : [])
    .filter((e) => e.id !== s.ticket?.id && e.id !== s.protectionTicket?.id)
    .filter((e) => {
      if (seen.has(e.id)) return false;
      seen.add(e.id);
      return true;
    })
    .reverse();
  const inventory = new Map<string, { quantity: number; average: number }>();
  const base = {
    accountId: p.accountId,
    symbol: p.symbol,
    venue: p.venue,
    planName: p.name,
    mode: p.strategy?"STRATEGY" as const:p.mode,
    strategyId:p.strategy?.id,
    plan: job.id,
  };
  const orders = events.map((e) => {
    const key = JSON.stringify([
      e.venue ?? p.venue,
      e.accountId ?? p.accountId,
      e.symbol ?? p.symbol,
      e.side,
    ]);
    let { quantity, average } = inventory.get(key) ?? {
      quantity: 0,
      average: 0,
    };
    const basis =
      e.basis ??
      (e.close && quantity >= e.size - 1e-10 && average > 0
        ? average
        : undefined);
    const gross =
      e.close && basis && e.size > 0 && e.price > 0
        ? (e.price - basis) * e.size * (e.side === "LONG" ? 1 : -1)
        : undefined;
    if (e.size > 0 && e.price > 0) {
      if (e.close) {
        quantity = Math.max(0, quantity - e.size);
        if (quantity < 1e-10) quantity = average = 0;
      } else {
        average = (average * quantity + e.size * e.price) / (quantity + e.size);
        quantity += e.size;
      }
    }
    inventory.set(key, { quantity, average });
    return {
      ...base,
      ...e,
      settled: true,
      basis,
      gross,
      purpose: e.purpose ?? (e.close ? "平仓" : "开仓"),
      deviation:
        e.signalPrice && e.signalPrice > 0 && e.price > 0 && e.size > 0
          ? (e.price / e.signalPrice - 1) *
            100 *
            ((e.side === "LONG") !== e.close ? 1 : -1)
          : undefined,
    };
  });
  for (const t of [s.ticket, s.protectionTicket]) {
  if (t)
    orders.push({
      ...base,
      settled: false,
      id: t.id,
      exchangeId: t.exchangeId,
      time: t.sent,
      requested: t.size,
      size: t.filled ?? 0,
      limit: t.limit,
      signalPrice: t.signalPrice,
      deviation: undefined,
      price: t.average ?? 0,
      side: t.side,
      close: t.close,
      status: s.error
        ? "待核对"
        : t.cancel
          ? "撤单中"
          : t.filled
            ? "部分成交"
            : "待回报",
      purpose: t.close ? "平仓" : t.key === "ADD" ? "加仓" : "开仓",
      gross: undefined,
      basis: undefined,
      trigger: undefined,
    });
  }
  if (s.native)
    for (const o of s.native.orders) {
      if (orders.some((e) => e.id === o.id)) continue;
      orders.push({
        ...base,
        settled: false,
        id: o.id,
        exchangeId: o.exchangeId,
        time: o.sent ?? 0,
        requested: o.size,
        size: o.filled ?? 0,
        deviation: undefined,
        price: 0,
        side: s.native.side,
        close: true,
        status: s.error
          ? "待核对"
          : o.filled === o.size
            ? "已成交"
            : o.filled
              ? "部分成交"
              : o.exchangeId
                ? "已受理"
                : o.sent
                  ? "待回报"
                  : "待提交",
        purpose: o.kind === "stp" ? "原生止损" : "原生止盈",
        gross: undefined,
        basis: s.native.basis,
        trigger: o.trigger,
      });
    }
  const l = s.leg,
    mark =
      s.observed && now >= s.observed && now - s.observed < 20000
        ? s.previous
        : undefined;
  const position = l
    ? {
        ...base,
        ...l,
        mark,
        gross:
          mark === undefined
            ? undefined
            : (mark - l.price) * l.left * (l.side === "LONG" ? 1 : -1),
        error: s.error,
      }
    : undefined;
  return { position, orders };
}
