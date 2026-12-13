import { signFuturesRequest, type Credentials, type FuturesSnapshot } from "./kraken-futures.ts";
import type { SimpleReboundOrderPlan } from "./simple-rebound-order-plan.ts";

export const markets = { PF_XBTUSD: "BTC/USD", PF_ETHUSD: "ETH/USD" } as const;
export type Contract = keyof typeof markets;
export type Intent = {
  symbol: Contract;
  direction: "long" | "short";
  action: "open" | "add" | "reduce" | "close" | "stop" | "target";
  quantity: number;
  price?: number;
  id: string;
};
export type Instrument = {
  symbol: string; tradeable: boolean; postOnly: boolean; tickSize: number;
  contractSize: number; contractValueTradePrecision: number; maxPositionSize: number;
};
export type RiskContext = {
  snapshot: FuturesSnapshot; instrument: Instrument; mark: number; available: number; maxUsd: number;
};

function aligned(value: number, step: number) {
  const units = value / step;
  return Number.isFinite(value) && value > 0 && step > 0 && units >= 1 &&
    Number.isSafeInteger(Math.round(units)) && Math.abs(units - Math.round(units)) < 1e-7;
}

export function prepareOrder(intent: Intent, risk: RiskContext) {
  const { symbol, direction, action, quantity, price, id } = intent;
  const { instrument, snapshot, mark, available, maxUsd } = risk;
  if (!Object.hasOwn(markets, symbol) || !["long", "short"].includes(direction) ||
      !["open", "add", "reduce", "close", "stop", "target"].includes(action) ||
      typeof id !== "string" || !/^[a-zA-Z0-9_-]{8,100}$/.test(id)) throw new Error("委托参数无效");
  if (instrument.symbol !== symbol || instrument.tradeable !== true || instrument.postOnly !== false ||
      instrument.contractSize !== 1 || !Number.isInteger(instrument.contractValueTradePrecision) ||
      !Number.isFinite(mark) || mark <= 0 || !Number.isFinite(snapshot.receivedAt) ||
      Math.abs(Date.now() - snapshot.receivedAt) > 15000) throw new Error("合约规则或仓位快照不可用");
  if (!aligned(quantity, 10 ** -instrument.contractValueTradePrecision) ||
      (price !== undefined && !aligned(price, instrument.tickSize))) throw new Error("数量或价格精度不符");
  const positions = snapshot.positions.filter((row) => row.symbol === symbol);
  const position = positions[0];
  if (positions.length > 1 || (position && position.side !== direction)) throw new Error("禁止反向开仓");
  if (action === "open" ? !!position : !position) throw new Error("持仓已变化，请重新核对");
  const reduceOnly = action !== "open" && action !== "add";
  const trigger = action === "stop" || action === "target";
  const orders = snapshot.orders.filter((row) => row.symbol === symbol);
  if (orders.some((row) => !row.reduceOnly)) throw new Error("存在同合约未完成委托");
  if (!reduceOnly) {
    const total = ((position?.size ?? 0) + quantity);
    const value = total * Math.max(mark * 1.01, price ?? 0);
    if (orders.length || !Number.isFinite(maxUsd) || !(value <= maxUsd) ||
        !Number.isFinite(available) || quantity * Math.max(mark * 1.01, price ?? 0) >= available ||
        !(total <= instrument.maxPositionSize)) throw new Error("已有保护单或超过资金、持仓限制");
  } else if (!position || quantity > position.size || (action === "close" && quantity !== position.size) ||
      (action === "reduce" && quantity === position.size)) throw new Error("减仓数量与持仓不符");
  const orderType = action === "stop" ? "stp" : action === "target" ? "take_profit" : price === undefined ? "mkt" : "lmt";
  if (trigger) {
    if (price === undefined || price === mark || (price > mark) !== ((direction === "long") === (action === "target"))) {
      throw new Error("触发价方向不正确");
    }
    if (orders.some((row) => row.orderType === orderType)) throw new Error("已有同类型保护委托");
  }
  const params = new URLSearchParams({
    symbol, cliOrdId: id, orderType, size: String(quantity), reduceOnly: String(reduceOnly),
    side: (direction === "long") !== reduceOnly ? "buy" : "sell",
  });
  if (price !== undefined) params.set(trigger ? "stopPrice" : "limitPrice", String(price));
  if (trigger) params.set("triggerSignal", "mark");
  return params;
}

export function reboundIntent(plan: SimpleReboundOrderPlan, symbol: Contract, risk: RiskContext, usdBudget: number): Intent {
  if (plan.source !== "SIMPLE_REBOUND" || plan.side !== "LONG" ||
      plan.symbol !== symbol ||
      Math.abs(Date.now() - plan.openedAtMs) > 15000 || !Number.isFinite(plan.openedAtMs) ||
      !(usdBudget > 0 && usdBudget <= risk.maxUsd)) throw new Error("策略信号或预算不匹配");
  const scale = 10 ** risk.instrument.contractValueTradePrecision;
  const quantity = Math.floor(usdBudget * scale / (risk.mark * 1.01)) / scale;
  const intent = { symbol, id: "kr_" + plan.clientOrderId, quantity, action: "open", direction: "long" } as const;
  prepareOrder(intent, risk);
  return intent;
}

export async function signedPost(credentials: Credentials, transport: typeof fetch,
  endpoint: "sendorder" | "cancelorder" | "orders/status", fields: URLSearchParams) {
  const body = fields.toString();
  const signature = await signFuturesRequest(credentials.secret, endpoint, body);
  const response = await transport("https://futures.kraken.com/derivatives/api/v3/" + endpoint, {
    method: "POST", redirect: "manual", body, signal: AbortSignal.timeout(12000),
    headers: { APIKey: credentials.apiKey, Authent: signature, "Content-Type": "application/x-www-form-urlencoded" },
  });
  if (!response.ok) throw new Error("委托状态需要核对");
  return response.json() as Promise<{
    result: string;
    sendStatus?: { status: string; order_id?: string };
    cancelStatus?: { status: string; order_id?: string };
    orders?: { status: string; order: { symbol: string; cliOrdId: string; orderId: string; filled: number; quantity: number } }[];
  }>;
}

export function reconcile(intent: Intent, exchangeId: string | null,
  result: Awaited<ReturnType<typeof signedPost>>, fills: unknown) {
  const row = result.result === "success" && result.orders?.find(({ order }) =>
    order.cliOrdId === intent.id && order.symbol === intent.symbol &&
    order.quantity === intent.quantity && (!exchangeId || order.orderId === exchangeId));
  const id = row ? row.order.orderId : exchangeId;
  const trades = fills as { result: string; fills?: { order_id: string; symbol: string; fill_id: string; size: number }[] };
  const unique = new Map<string, number>();
  if (id && trades.result === "success" && Array.isArray(trades.fills)) {
    for (const trade of trades.fills) {
      if (trade.order_id === id && trade.symbol === intent.symbol && trade.fill_id &&
          Number.isFinite(trade.size) && trade.size > 0) unique.set(trade.fill_id, trade.size);
    }
  }
  const total = [...unique.values()].reduce((a, b) => a + b, 0);
  const filled = Math.max(row ? row.order.filled : 0, total);
  if (!Number.isFinite(filled) || filled < 0 || filled > intent.quantity + 1e-10) throw new Error("成交数据异常");
  if (Math.abs(filled - intent.quantity) < 1e-10) return { id, filled, status: "FILLED" };
  if (row && ["CANCELLED", "CANCELED", "EXPIRED"].includes(row.status)) return { id, filled, status: "CANCELLED" };
  if (row && ["ENTERED_BOOK", "OPEN", "PARTIALLY_FILLED", "UNTRIGGERED"].includes(row.status)) {
    return { id, filled, status: filled > 0 ? "PARTIAL" : "OPEN" };
  }
  return { id, filled, status: "UNKNOWN" };
}
