import { decidePositionExit } from "./unified-trading-policy.ts";
export type PaperDirection = "LONG" | "SHORT";
export type PaperPosition = {
  id: number; direction: PaperDirection; quantity: number; entry_price: number;
  realized_pnl_usdt: number; revision: number; take_profit_plan_json: string; stop_loss_plan_json: string;
};
export function paperCheck(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}
export function checkPaperOrderProtection(body: Record<string, unknown>) {
  const source = body.sourceBusiness;
  const sourcesByEntry = new Map([
    ["MANUAL_BOARD", "MANUAL_ORDER"], ["MANUAL_LEGACY", "MANUAL_ORDER"],
    ["SEMI_AUTO", "SEMI_AUTO"], ["MANUAL_GRID", "GRID"],
  ]);
  const expected = sourcesByEntry.get(String(body.entryPoint));
  paperCheck(!expected || expected === source, "PAPER 下单入口和业务来源不一致");
  paperCheck(["PAPER_TRADING", "MANUAL_ORDER", "SEMI_AUTO", "GRID"].includes(String(source)), "PAPER 下单缺少有效业务来源");
  if (source !== "PAPER_TRADING") {
    paperCheck(body.deskRisk && typeof body.deskRisk === "object" && !Array.isArray(body.deskRisk), "PAPER 下单缺少 DESK 保护参数");
  }
}
export function paperLevels(value: unknown): number[] {
  if (value === undefined) return [];
  paperCheck(Array.isArray(value) && value.length <= 20 && value.every(x => typeof x === "number" && Number.isFinite(x) && x > 0), "止盈止损须为有效的绝对价格数组");
  return value;
}
export function paperExitReason(p: PaperPosition, mark: number) {
  const take = paperLevels(JSON.parse(p.take_profit_plan_json));
  const stop = paperLevels(JSON.parse(p.stop_loss_plan_json));
  return decidePositionExit(p.direction,mark,{take,stop});
}
export function paperTransition(p: PaperPosition | undefined, side: PaperDirection, quantity: number, price: number, feeBps: number) {
  paperCheck(Number.isFinite(quantity) && quantity > 0 && Number.isFinite(price) && price > 0 && Number.isFinite(feeBps) && feeBps >= 0, "虚拟成交参数无效");
  const fee = quantity * price * feeBps / 10000;
  const close = p && p.direction !== side ? Math.min(p.quantity, quantity) : 0;
  const gross = p ? (price - p.entry_price) * close * (p.direction === "LONG" ? 1 : -1) : 0;
  const left = p ? Number((p.quantity - close).toFixed(12)) : 0;
  const opened = Number((quantity - close).toFixed(12));
  const same = p?.direction === side;
  return { fee, gross, cashDelta: gross - fee, close, left,
    newQuantity: same ? Number((p.quantity + quantity).toFixed(12)) : opened,
    newPrice: same ? (p.entry_price * p.quantity + price * quantity) / (p.quantity + quantity) : price,
  };
}
