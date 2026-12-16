import type { AccountDrawdownConfiguration } from "../../lib/account-daily-drawdown";
import type { TradingAccount } from "./workspace-model";

export function mergeAccountDrawdown(account: TradingAccount, protection: AccountDrawdownConfiguration): TradingAccount {
  if (protection.id !== account.id || protection.updatedAt < new Date(account.updatedAt).getTime()) return account;
  return { ...account, dailyLossLimitPercent: protection.dailyLossLimitPercent,
    updatedAt: protection.updatedAt, drawdownProtection: protection.drawdownProtection };
}

export function keepLatestAccountDrawdown(incoming: TradingAccount, previous?: TradingAccount): TradingAccount {
  if (!previous || previous.id !== incoming.id || new Date(incoming.updatedAt).getTime() >= new Date(previous.updatedAt).getTime()) return incoming;
  return { ...incoming, dailyLossLimitPercent: previous.dailyLossLimitPercent,
    updatedAt: previous.updatedAt, drawdownProtection: previous.drawdownProtection };
}
