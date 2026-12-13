export type PaperSide = "long" | "short";
export type PaperIntent = "open" | "add" | "reduce" | "close";
export type PaperRequest = {
  symbol: string;
  id: string;
  action: PaperIntent;
  direction: PaperSide;
  quantity: number;
  limit?: number;
  stop?: number;
  target?: number;
};
export type PaperPosition = {
  symbol: string;
  direction: PaperSide;
  quantity: number;
  average: number;
  stop?: number;
  target?: number;
};
export type PaperFill = {
  symbol: string;
  id: string;
  action: PaperIntent;
  price: number;
  quantity: number;
  side: "buy" | "sell";
  realized: number;
};
export type Ledger = {
  position: PaperPosition | null;
  pending: PaperRequest | null;
  balance: number;
  fills: PaperFill[];
  processed: string[];
};
export type Book = { bid: number; ask: number };

export function newLedger(): Ledger {
  return { position: null, pending: null, balance: 10000, fills: [], processed: [] };
}

function positive(value: number) {
  return Number.isFinite(value) && value > 0;
}

function checkBook(book: Book) {
  if (!positive(book.bid) || !positive(book.ask) || book.bid > book.ask) {
    throw new Error("报价无效");
  }
}

function rounded(value: number) {
  return Number(value.toFixed(10));
}

export function orderFields(position: PaperPosition | null, request: PaperRequest) {
  const { action, direction, quantity, limit } = request;
  const reduceOnly = action === "reduce" || action === "close";
  if (!["BTC/USD", "ETH/USD"].includes(request.symbol) || (position && position.symbol !== request.symbol)) {
    throw new Error("模拟合约不匹配");
  }
  if (!request.id || !positive(quantity) || rounded(quantity) !== quantity ||
      (limit !== undefined && !positive(limit))) throw new Error("请检查数量或限价");
  if (position && position.direction !== direction) throw new Error("反向开仓前请先平仓");
  if (action === "open" && position) throw new Error("已有同向仓位，请选择补仓");
  if (action !== "open" && !position) throw new Error("当前无持仓");
  if (position && action === "reduce" && quantity >= position.quantity) {
    throw new Error("部分减仓数量须小于持仓数量");
  }
  if (action === "close" && position?.quantity !== quantity) throw new Error("持仓数量已变化");
  const side = (direction === "long") !== reduceOnly ? "buy" : "sell";
  return { side, reduceOnly, size: quantity, orderType: limit === undefined ? "mkt" : "lmt",
    ...(limit === undefined ? {} : { limitPrice: limit }), cliOrdId: request.id } as const;
}

export function submitPaper(state: Ledger, request: PaperRequest, book: Book): Ledger {
  if (state.processed.includes(request.id)) return state;
  if (state.pending) throw new Error("请先撤销待成交委托");
  checkBook(book);
  const previous = state.position;
  const { side, reduceOnly } = orderFields(previous, request);
  const { direction, quantity, limit, id, action } = request;
  const price = side === "buy" ? book.ask : book.bid;
  const sign = direction === "long" ? 1 : -1;
  const stop = request.stop ?? previous?.stop;
  const target = request.target ?? previous?.target;
  const resting = limit !== undefined && (side === "buy" ? price > limit : price < limit);
  const reference = resting ? limit : price;
  if (!reduceOnly) {
    if (stop !== undefined && (!positive(stop) || sign * (reference - stop) <= 0)) {
      throw new Error("止损价方向错误");
    }
    if (target !== undefined && (!positive(target) || sign * (target - reference) <= 0)) {
      throw new Error("止盈价方向错误");
    }
    const used = previous ? previous.quantity * previous.average : 0;
    if (used + quantity * reference > state.balance) throw new Error("模拟可用资金不足");
  }
  const processed = [...state.processed, id];
  if (resting) return { ...state, processed, pending: request };
  let position: PaperPosition | null;
  let realized = 0;
  if (reduceOnly && previous) {
    realized = rounded((price - previous.average) * sign * quantity);
    position = action === "close" ? null : { ...previous, quantity: rounded(previous.quantity - quantity) };
  } else {
    const total = rounded((previous?.quantity ?? 0) + quantity);
    const cost = previous ? previous.quantity * previous.average : 0;
    position = { symbol: request.symbol, direction, quantity: total, average: (cost + quantity * price) / total, stop, target };
  }
  const fill = { id, symbol: request.symbol, action, price, quantity, side, realized };
  return { position, pending: null, processed, balance: rounded(state.balance + realized), fills: [fill, ...state.fills] };
}

export function evaluateBook(state: Ledger, book: Book): Ledger {
  checkBook(book);
  const p = state.position;
  if (p) {
    const long = p.direction === "long";
    const price = long ? book.bid : book.ask;
    const stopped = p.stop !== undefined && (long ? price <= p.stop : price >= p.stop);
    const targeted = p.target !== undefined && (long ? price >= p.target : price <= p.target);
    if (stopped || targeted) {
      return submitPaper({ ...state, pending: null }, {
        symbol: p.symbol, id: "exit-" + state.fills[0].id, direction: p.direction, quantity: p.quantity, action: "close",
      }, book);
    }
  }
  const pending = state.pending;
  if (!pending) return state;
  const processed = state.processed.filter((id) => id !== pending.id);
  return submitPaper({ ...state, processed, pending: null }, pending, book);
}
