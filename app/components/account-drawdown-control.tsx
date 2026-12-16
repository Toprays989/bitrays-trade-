"use client";

import { useState } from "react";
import type { TradingAccount } from "../client/workspace-model";

type Props = {
  account: TradingAccount;
  disabled: boolean;
  onSave: (account: TradingAccount, limit: number, expectedLimit: number) => Promise<boolean>;
};
const amount = (value: number | null | undefined) => value == null ? "—" : value.toLocaleString("en-US", { maximumFractionDigits: 4 });

export function AccountDrawdownControl({ account, disabled, onSave }: Props) {
  const [edit, setEdit] = useState<{ value: string; base: number } | null>(null);
  const protection = account.drawdownProtection;
  const value = edit?.value ?? String(account.dailyLossLimitPercent);
  const numeric = value.trim() ? Number(value) : NaN;
  const valid = Number.isFinite(numeric) && numeric >= 0.01 && numeric <= 100;
  const conflict = edit !== null && edit.base !== account.dailyLossLimitPercent;
  const label = protection?.status === "TRIGGERED" ? "已达回撤上限"
    : protection?.status === "NORMAL" ? "未触发"
    : protection?.status === "STALE" ? "快照过期，仅供参考" : "等待当日权益快照";
  return <section id={`account-drawdown-${account.id}`} className="account-drawdown-control" aria-label={`${account.name} 回撤保护`}>
    <div className="account-drawdown-heading">
      <strong>日内回撤保护</strong>
      <span className={protection?.status === "TRIGGERED" ? "negative" : "muted"}>{label}</span>
    </div>
    <dl className="account-drawdown-metrics">
      <div><dt>当日峰值权益</dt><dd>{amount(protection?.peakEquityUsdt)} <small>USDT</small></dd></div>
      <div><dt>当前权益</dt><dd>{amount(protection?.currentEquityUsdt)} <small>USDT</small></dd></div>
      <div><dt>实际回撤</dt><dd className={protection?.drawdownPercent != null && protection.drawdownPercent >= account.dailyLossLimitPercent ? "negative" : ""}>{amount(protection?.drawdownPercent)}{protection?.drawdownPercent != null ? "%" : ""}</dd></div>
    </dl>
    <form className="account-drawdown-form" onSubmit={async event => {
      event.preventDefault();
      if (disabled || !valid || conflict || numeric === account.dailyLossLimitPercent) return;
      if (await onSave(account, numeric, edit?.base ?? account.dailyLossLimitPercent)) setEdit(null);
    }}>
      <label htmlFor={`drawdown-limit-${account.id}`}>回撤上限（%）</label>
      <input id={`drawdown-limit-${account.id}`} type="number" inputMode="decimal" min="0.01" max="100" step="0.01"
        disabled={disabled} value={value} onChange={event => setEdit({ value: event.target.value, base: edit?.base ?? account.dailyLossLimitPercent })} />
      <button className="primary-btn" disabled={disabled || !valid || conflict || numeric === account.dailyLossLimitPercent}>保存回撤上限</button>
      <small>已保存 {account.dailyLossLimitPercent}% · 可设 0.01–100%</small>
    </form>
    {conflict && <div className="account-drawdown-notice" role="status">上限已在其他页面修改。
      <button type="button" className="text-action" disabled={disabled} onClick={() => setEdit(null)}>使用最新上限</button>
    </div>}
    {protection?.limitEquityUsdt != null && <small>按已保存上限，保护触发权益约 ≤ {amount(protection.limitEquityUsdt)} USDT</small>}
    {protection?.dayKey && <small>{protection.dayKey} · UTC 日 · 快照 {protection.observedAt ? new Date(protection.observedAt).toLocaleTimeString() : "未同步"}</small>}
  </section>;
}
