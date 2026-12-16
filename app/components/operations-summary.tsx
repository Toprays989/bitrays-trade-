"use client";
import type { OverviewData } from "../client/workspace-model";
import { marketNames } from "../../lib/operations-overview";
const format = new Intl.NumberFormat("zh-CN", {
  minimumFractionDigits: 2,
  maximumFractionDigits: 8,
});
function money(n: number | null, signed = false) {
  if (n === null) return <b>—</b>;
  return (
    <b
      className={!signed || !n ? "" : n > 0 ? "position-gain" : "position-loss"}
    >
      {signed && n > 0 ? "+" : ""}
      {format.format(n)}
    </b>
  );
}
export function OperationsSummary({
  data,
  stale,
  ageSeconds = 0,
}: {
  ageSeconds?: number;
  data: OverviewData;
  stale: boolean;
}) {
  const {
    marketBalances,
    deskActivity,
    deskAllowed,
    deskOnline,
    deskLimited,
    scopedVenues,
  } = data.operations;
  const freshCount = (row: (typeof marketBalances)[number]) =>
    stale ? 0 : row.expiresInMs.filter((ms) => ms > ageSeconds * 1000).length;
  const checks: string[] = [];
  if (stale) checks.push("总览数据已过期，请刷新");
  if (!data.systemStatus?.riskHeartbeatHealthy)
    checks.push("后台风控心跳待核对");
  if (deskAllowed && deskOnline === false)
    checks.push("手动与网格执行器心跳异常");
  if (deskAllowed && !deskActivity) checks.push("手动与网格记录暂不可用");
  if (data.orderHealth.status === "ATTENTION")
    checks.push("策略工作订单待核对");
  const errors = deskActivity?.reduce((sum, r) => sum + r.errors, 0);
  if (errors) checks.push(errors + " 个活动计划有异常");
  const missing = marketBalances.reduce(
    (sum, m) => sum + m.accounts - freshCount(m),
    0,
  );
  if (missing) checks.push(missing + " 个账户资金快照过期或不完整");
  return (
    <section className="panel operations-summary" aria-label="运营快照">
      <header>
        <h2>资金与执行</h2>
        <span
          className="trade-state"
          data-tone={checks.length ? "pending" : "ok"}
        >
          {checks.length ? checks.length + " 项待核对" : "已检查项目无异常"}
        </span>
        <small>北京时间 · 余额取自最近 90 秒的授权账户快照</small>
      </header>
      {checks.length > 0 && (
        <ul role="status">
          {checks.map((check) => (
            <li key={check}>{check}</li>
          ))}
        </ul>
      )}
      <div className="operations-markets">
        {scopedVenues.map((venue) => {
          const b = marketBalances.find((m) => m.venue === venue);
          const ready = b && freshCount(b) === b.accounts;
          const spot = venue === "BINANCE_SPOT";
          const unit = venue === "KRAKEN_FUTURES" ? "USD" : "USDT";
          const activity = deskActivity?.find((m) => m.venue === venue);
          return (
            <article key={venue}>
              <header>
                <h3>{marketNames[venue]}</h3>
                <small>{unit}</small>
              </header>
              <div className="operations-amount">
                <span>{spot ? "可用 USDT" : "保证金权益"}</span>
                {money(!ready ? null : spot ? b.available : b.equity)}
              </div>
              <small>
                {b
                  ? `有效快照 ${freshCount(b)} / ${b.accounts} 个实盘账户`
                  : "暂无已启用、通过校验且已授权的账户"}
              </small>
              {!spot ? (
                <div className="operations-pair">
                  <span>可用保证金{money(!ready ? null : b.available)}</span>
                  <span>
                    未实现盈亏{money(!ready ? null : b.floating, true)}
                  </span>
                </div>
              ) : (
                <p>仅展示可用 USDT。其他资产未折算，不计入合约权益。</p>
              )}
              {deskAllowed && deskActivity && (
                <div className="operations-desk">
                  <strong>人工 / 网格 / 策略</strong>
                  {activity ? (
                    <>
                      <div className="operations-pair">
                        <span>
                          今日成交回报<b>{activity.fills} 笔</b>
                        </span>
                        <span>
                          本月已实现毛盈亏
                          {money(
                            activity.unknown || !activity.exits
                              ? null
                              : activity.gross,
                            true,
                          )}
                        </span>
                      </div>
                      <small>
                        持仓计划 {activity.legs} · 运行网格 {activity.grids} ·
                        待回报 {activity.pending}
                      </small>
                      {activity.unknown > 0 && (
                        <small>{activity.unknown} 笔成本不完整，未汇总</small>
                      )}
                    </>
                  ) : (
                    <small>当前范围暂无持仓计划或成交回报</small>
                  )}
                </div>
              )}
            </article>
          );
        })}
      </div>
      {!scopedVenues.length && <p>当前范围暂无交易子账户。</p>}
      {deskAllowed && deskActivity && (
        <footer>
          {deskLimited ? "历史记录达到上限，仅统计可见记录。" : ""}
          手动与网格按北京时间统计已记录的成交回报，最多 200 个计划、每个计划
          100
          条。毛盈亏未扣手续费及资金费，与策略账本分列。持仓计划数不等于交易所仓位数。
        </footer>
      )}
    </section>
  );
}
