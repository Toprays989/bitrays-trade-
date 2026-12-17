import {evaluateManualGridTick,type ManualGridLevelState} from "./manual-entry-grid.ts";
import {confirmedExit} from "./desk-confirmed-order.ts";
import {trendExitDecision,type TrendExitState} from "./trend-scale-exit.ts";
import type { AccountExchange } from "./account-exchange";
import { positionRoePercent } from "./position-roe.ts";
import {quickExitReason,type QuickExitPolicy,type PositionCosts} from "./quick-three-minute.ts";

export type Direction = "LONG" | "SHORT";
export type Band = {
  enabled: boolean;
  low: number;
  high: number;
  minShift: number;
  maxShift: number;
};
export type BtcTrend = {at:number;m1:number|null;m5:number|null;m15:number|null};
export type Rule = {
  btcTrend?:BtcTrend|null;
  symbol: string;
  price: number;
  high: number;
  low: number;
  step: number;
  tick: number;
  minimum: number;
  notional: number;
  time: number;
};
export type Plan = {
  entryGrid?: {prices:number[];quantities:number[];hysteresisBps:number;expiresAt:number|null};
  confirmedOrder?: import("./desk-confirmed-order.ts").ConfirmedOrder;
  strategy?:{id:number;bindingRevision:number;configVersion:number;signalId:string;expiresAt:number;holdMs:number;deskPlanId?:string;exitPolicy?:QuickExitPolicy};
  mode: "MANUAL" | "GRID";
  venue: AccountExchange;
  accountId: string;
  credentialId: number;
  name: string;
  symbol: string;
  side: Direction;
  type: "MARKET" | "LIMIT";
  price: number;
  quantity: number;
  at: number;
  leverage: number;
  margin: "CROSSED" | "ISOLATED";
  take: number;
  stop: number;
  split: boolean;
  start: number;
  end: number;
  parts: number;
  trail: boolean;
  floor: number;
  cells: number;
  hits: number;
  rounds: number;
  multiple: number;
  LONG: Band;
  SHORT: Band;
  cap: number;
};
export type ManualExitRequest = { actor: "MANUAL"; user: string; requestedAt: number; requestId: string };
export type Ticket = {
  exitActor?: "MANUAL" | "DESK" | "UNKNOWN";
  manualExit?: ManualExitRequest;
  absenceEvidence?: import("./desk-missing-order.ts").OrderAbsenceEvidence;
  reconciliationFailures?: number;
  submissionFailureCode?: number;
  id: string;
  side: Direction;
  size: number;
  close: boolean;
  limit?: number;
  signalPrice?: number;
  average?: number;
  key: string;
  sent: number;
  exchangeId?: string;
  cancel?: boolean;
  filled?: number;
  booked?: number;
  bookedQuote?: number;
  basis?: number;
};
export type Leg = {
  peakRoe?: number;
  confirmedExits?: Record<string, number>;
  side: Direction;
  price: number;
  original: number;
  left: number;
  taken: number;
  takeRemaining?: number;
  stopStarted?: boolean;
  trailing: boolean;
};
export type State = {
  entryGridLevels?:ManualGridLevelState[];
  pendingCells?:number[];
  btcTrend?:BtcTrend|null;
  lastExitExecution?: import("./desk-execution-timing.ts").DeskExitExecutionTiming;
  trendExitState?:TrendExitState;
  trendExitReason?:string;
  trendExitKey?:"STRUCTURE_INVALID"|"STOP"|"TREND_EXIT";
  trendEntryPending?:boolean;
  strategyOpenedAt?:number;
  strategyCosts?:PositionCosts;
  strategyExitReason?:"STRUCTURE_INVALID"|"STRATEGY_EXIT";
  forceCloseReason?:"ACCOUNT_DRAWDOWN";
  native?: {
    orders: GuardOrder[];
    expires: number;
    checked?: number;
    status: string;
    side: Direction;
    basis: number;
  };
  round: number;
  counts: Record<string, number>;
  total: number;
  last?: number;
  lastAt?: number;
  leg?: Leg;
  ticket?: Ticket;
  protectionTicket?: Ticket;
  paused: boolean;
  done?: boolean;
  error?: string;
  realizedGross?: number;
  forceClose?: boolean;
  manualExit?: ManualExitRequest;
  addition?: { size: number; expires: number };
  previous?: number;
  observed?: number;
  history: {
    manualExit?: ManualExitRequest;
    exitActor?: Ticket["exitActor"];
    absenceEvidence?: Ticket["absenceEvidence"];
    submissionFailureCode?: number;
    exchangeId?: string;
    basis?: number;
    requested?: number;
    limit?: number;
    trigger?: number;
    signalPrice?: number;
    purpose?: string;
    accountId?: string;
    venue?: Plan["venue"];
    symbol?: string;
    planName?: string;
    id: string;
    time: number;
    size: number;
    price: number;
    side: Direction;
    close: boolean;
    status: string;
  }[];
};
export type Job = {
  active?: boolean;
  id: string;
  config: Plan;
  state: State;
  revision: number;
};
export const initialState = (): State => ({
  round: 1,
  counts: {},
  total: 0,
  paused: true,
  history: [],
});
export function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
const positive = (x: number) => Number.isFinite(x) && x > 0;
const whole = (x: number, max: number) =>
  Number.isInteger(x) && x >= 1 && x <= max;
export const rounded = (x: number) => Number(x.toFixed(12));
export const up = (x: number, step: number) =>
  rounded(Math.ceil(x / step - 1e-9) * step);
export function minimum(r: Rule, price = r.price, grid = false) {
  return up(
    Math.max(
      r.minimum,
      (Math.max(grid ? 5 : 0, r.notional) * (grid ? 1.02 : 1)) / price,
    ),
    r.step,
  );
}
export function targets(p: Plan) {
  return p.split
    ? Array.from({ length: p.parts }, (_, i) =>
        rounded(p.start + ((p.end - p.start) * i) / (p.parts - 1)),
      )
    : [p.take];
}
export function validate(p: Plan, r: Rule) {
  check(
    p &&
      ["MANUAL", "GRID"].includes(p.mode) &&
      ["LONG", "SHORT"].includes(p.side) &&
      ["MARKET", "LIMIT"].includes(p.type) &&
      ["ISOLATED", "CROSSED"].includes(p.margin),
    "委托类型无效",
  );
  check(
    [r.price, r.tick, r.step, r.minimum].every(positive) &&
      Number.isFinite(r.notional) &&
      r.notional >= 0 &&
      r.symbol === p.symbol &&
      Math.abs(Date.now() - r.time) < 15000,
    "行情已过期或交易规则不完整",
  );
  check(
    [p.split, p.trail, p.LONG?.enabled, p.SHORT?.enabled].every(
      (v) => typeof v === "boolean",
    ),
    "配置开关异常",
  );
  check(
    whole(p.leverage, 125) &&
      positive(p.cap) &&
      Number.isFinite(p.stop) &&
      p.stop < 0,
    "请检查杠杆、单笔名义上限或负数止损",
  );
  if (p.venue !== "BINANCE_USDM")
    check(
      p.leverage === 1 && p.margin === "CROSSED",
      "此账户不支持在本页调整保证金或杠杆",
    );
  if (p.venue === "BINANCE_SPOT")
    check(p.side === "LONG" && !p.SHORT.enabled, "现货只支持买入后卖出");
  if (p.split) {
    check(
      whole(p.parts, 100) &&
        p.parts >= 2 &&
        positive(p.start) &&
        positive(p.end) &&
        p.end > p.start,
      "分批止盈需至少两格，结束比例须大于起始比例",
    );
    if (p.trail)
      check(
        positive(p.floor) && p.floor < targets(p)[p.parts - 2],
        "回撤盈利须低于倒数第二格止盈比例",
      );
  } else check(positive(p.take) && !p.trail, "请检查止盈比例或末格回撤");
  if (p.mode === "GRID") {
    check(
      p.type === "MARKET" &&
        !p.at &&
        typeof p.name === "string" &&
        p.name.trim() &&
        p.name.length <= 48,
      "请填写网格名称",
    );
    check(
      whole(p.cells, 200) &&
        whole(p.hits, 1000) &&
        whole(p.rounds, 1000) &&
        whole(p.multiple, 5),
      "格子 1–200，每格触发和创建次数 1–1000，倍数 1–5",
    );
    check(p.LONG.enabled || p.SHORT.enabled, "至少启用一个方向");
    for (const b of [p.LONG, p.SHORT])
      if (b.enabled) {
        check(
          positive(b.low) &&
            positive(b.high) &&
            b.high - b.low >= (p.cells - 1) * r.tick &&
            b.high > b.low,
          "网格价格区间过窄或无效",
        );
        check(
          Number.isFinite(b.minShift) &&
            Number.isFinite(b.maxShift) &&
            b.minShift >= 0 &&
            b.maxShift >= b.minShift &&
            b.maxShift * (p.rounds - 1) < 100,
          "请检查平移比例和创建次数",
        );
      }
  } else {
    check(Number.isSafeInteger(p.at) && p.at >= 0, "定时时间无效");
    if (p.type === "LIMIT")
      check(
        positive(p.price) &&
          up(p.price, r.tick) === p.price &&
          Math.abs(p.price / r.price - 1) <= 0.2,
        "限价须按价格步长输入且偏离市价不超过 20%",
      );
  }
  const price = p.type === "LIMIT" ? p.price : r.price;
  const qty =
    p.mode === "GRID"
      ? rounded(minimum(r, price, true) * p.multiple)
      : p.quantity;
  check(
    positive(qty) && up(qty, r.step) === qty && qty >= minimum(r, price),
    "数量低于最小下单量或未对齐步长",
  );
  check(qty * price <= p.cap + 1e-9, "超过确认的单笔名义上限");
  if (p.split)
    check(
      qty + 1e-10 >=
        p.parts * (p.venue === "BINANCE_SPOT" ? minimum(r, price) : r.minimum),
      "分批数量不足，请增加数量或减少止盈格数",
    );
  return qty;
}
export function levels(p: Plan, round: number, tick: number) {
  return (["LONG", "SHORT"] as const).flatMap((side) => {
    const b = p[side];
    if (!b.enabled) return [];
    const n = round - 1;
    const shift =
      n *
      (b.minShift +
        ((b.maxShift - b.minShift) * Math.max(0, n - 1)) /
          Math.max(1, p.rounds - 2) /
          2);
    const scale = 1 + ((side === "LONG" ? -1 : 1) * shift) / 100;
    return Array.from({ length: p.cells }, (_, i) => ({
      side,
      key: side + i,
      price: rounded(
        Math.round(
          ((b.low +
            (b.high - b.low) * (p.cells === 1 ? 0.5 : i / (p.cells - 1))) *
            scale) /
            tick +
            1e-9,
        ) * tick,
      ),
    }));
  });
}
export function checkAddition(p: Plan, s: State, r: Rule, size: number) {
  const l = s.leg;
  check(
    p.venue === "KRAKEN_FUTURES" &&
      p.mode === "MANUAL" &&
      l &&
      l.side === p.side &&
      !s.done &&
      !s.ticket &&
      !s.native &&
      !s.forceClose &&
      !s.paused &&
      !l.taken &&
      !l.trailing &&
      l.original === l.left,
    "仅可对未减仓、无未决委托的 Kraken 手动仓位加仓",
  );
  check(
    positive(size) && up(size, r.step) === size && size >= minimum(r),
    "加仓数量不符合合约步长或最小数量",
  );
  check(
    rounded(size + l.left) * r.price <= p.cap,
    "加仓后总名义价值超过原单上限",
  );
}
function exitActor(s: State): Ticket["exitActor"] {
  if (!s.forceClose) return "DESK";
  if (s.manualExit) return "MANUAL";
  return s.forceCloseReason || s.leg?.stopStarted ? "DESK" : "UNKNOWN";
}

export function nextTicket(
  p: Plan,
  s: State,
  r: Rule,
  now = Date.now(),
): Ticket | undefined {
  if (s.ticket || s.done || (s.paused && !s.leg)) return;
  check(
    r.symbol === p.symbol &&
      positive(r.price) &&
      Math.abs(now - r.time) < 15000,
    "行情过期",
  );
  const prev = s.previous;
  s.previous = r.price;
  const fresh = s.observed && now - s.observed < 30000;
  s.observed = r.time;
  if(s.leg && p.strategy && p.venue==="BINANCE_USDM")s.btcTrend=r.btcTrend??null;
  const id = () => "nq" + crypto.randomUUID().replaceAll("-", "");
  if (s.native && !s.forceClose) return;
  const grid=p.entryGrid;
  if(grid && !s.paused){
    if(grid.expiresAt && now>=grid.expiresAt){s.paused=true;s.pendingCells=[];if(!s.leg)s.done=true;}
    else {
      const levels=s.entryGridLevels??grid.prices.map((price,index)=>({price,index,state:"ARMED" as const,triggerCount:0}));
      const tick=evaluateManualGridTick({levels,direction:p.side,currentPrice:r.price,previousPrice:fresh?prev??null:null,hysteresisBps:grid.hysteresisBps});
      s.entryGridLevels=tick.levels;
      s.pendingCells=[...(s.pendingCells??[]),...tick.triggers.map(t=>t.index)];
    }
  }
  function gridEntry():Ticket|undefined{
    if(!grid||s.paused||s.trendEntryPending||s.leg?.taken||s.leg?.confirmedExits&&Object.keys(s.leg.confirmedExits).length)return;
    const cell=s.pendingCells?.shift();
    if(cell===undefined)return;
    const size=grid.quantities[cell];
    if((s.leg?.left??0)+size>p.quantity+1e-10)return;
    return {id:id(),side:p.side,size,close:false,key:s.leg?"ADD":"GRID"+cell,sent:now};
  }
  if (s.leg) {
    const l = s.leg;
    const profit = rounded(positionRoePercent(l.price, r.price, p.leverage, l.side));
    if(p.confirmedOrder){
      const decision=s.forceClose||l.stopStarted ? {key:"STOP",size:l.left}:confirmedExit(p,l,r,profit);
      if(!decision)return gridEntry();
      s.pendingCells=undefined;
      return {id:id(),...decision,close:true,side:l.side,sent:now,exitActor:exitActor(s),manualExit:s.forceClose?s.manualExit:undefined};
    }
    const tp = targets(p);
    const last = l.taken >= tp.length - 1;
    if(p.strategy?.exitPolicy?.trend?.mode==="TREND_SCALE_OUT"){
      s.trendExitState??={};
      const forced=s.forceClose||l.stopStarted;
      const action=forced?{kind:s.trendExitKey??"TREND_EXIT" as const,quantity:l.left,reason:s.trendExitReason??"风险保护退出"}:trendExitDecision({direction:l.side,entryPrice:l.price,price:r.price,quantity:l.left,originalQuantity:l.original,structurePrice:p.strategy.exitPolicy.structurePrice,hardStopPrice:l.price*(1+(l.side==="LONG"?1:-1)*p.stop/(100*p.leverage)),openedAt:s.strategyOpenedAt??s.lastAt??now,now,settings:p.strategy.exitPolicy.trend,costs:s.strategyCosts,step:r.step,minimum:r.minimum,minNotional:r.notional,allowProfit:!s.trendEntryPending},s.trendExitState);
      if(!action)return;
      s.trendExitReason=action.reason;
      if(action.kind!=="TREND_TP")s.trendExitKey=action.kind;
      return {id:id(),exitActor:exitActor(s),manualExit:s.forceClose ? s.manualExit : undefined,side:l.side,close:true,size:action.quantity,key:action.kind,sent:now};
    }
    const quickExit=s.strategyExitReason??(p.strategy?.exitPolicy?quickExitReason({direction:l.side,entryPrice:l.price,price:r.price,quantity:l.left,openedAt:s.strategyOpenedAt??s.lastAt??now,policy:p.strategy.exitPolicy,costs:s.strategyCosts,now}):null);
    if(quickExit)s.strategyExitReason=quickExit;
    const strategyExit=p.strategy?.exitPolicy?!!quickExit:!!p.strategy&&(r.price<l.price||now-(s.strategyOpenedAt??s.lastAt??now)>=p.strategy.holdMs);
    const stop =
      s.forceClose ||
      l.stopStarted ||
      strategyExit ||
      profit <= p.stop ||
      (l.trailing && profit <= p.floor);
    const addition = s.addition;
    delete s.addition;
    if (!stop && (p.strategy?.exitPolicy || profit < tp[l.taken])) {
      if (!addition) return;
      check(now <= addition.expires, "加仓请求过期，未提交");
      checkAddition(p, s, r, addition.size);
      return {
        id: id(),
        side: l.side,
        close: false,
        size: addition.size,
        key: "ADD",
        sent: now,
      };
    }
    const part = rounded(
      Math.floor(l.original / tp.length / r.step + 1e-9) * r.step,
    );
    const all = last || part < r.minimum || l.left - part < r.minimum - 1e-10;

    return {
      id: id(),
      side: l.side,
      close: true,
      exitActor: exitActor(s),
      manualExit: s.forceClose ? s.manualExit : undefined,
      size: stop ? l.left : (l.takeRemaining ?? (all ? l.left : part)),
      key: quickExit==="STRUCTURE_INVALID"?"STRUCTURE_INVALID":strategyExit ? "STRATEGY_EXIT" : stop ? "STOP" : "TP",
      sent: now,
    };
  }
  if(grid)return gridEntry();
  if (p.at && now < p.at) return;
  if (p.at && now - p.at > 60000) throw new Error("定时任务已过期，未追单");
  let side = p.side,
    key = "MANUAL";
  if (p.mode === "GRID") {
    if (prev === undefined || !fresh) return;
    const rows = levels(p, s.round, r.tick);
    const hit = rows
      .filter(
        (x) =>
          (s.counts[x.key] ?? 0) < p.hits &&
          (x.side === "LONG"
            ? prev > x.price && r.price <= x.price
            : prev < x.price && r.price >= x.price),
      )
      .sort(
        (a, b) => Math.abs(a.price - r.price) - Math.abs(b.price - r.price),
      )[0];
    if (!hit) return;
    side = hit.side;
    key = hit.key;
  }
  return {
    id: id(),
    side,
    key,
    size: validate(p, r),
    close: false,
    sent: now,
    limit: p.type === "LIMIT" ? p.price : undefined,
  };
}
export function settle(
  p: Plan,
  s: State,
  r: Rule,
  filled: number,
  price: number,
  status: string,
  terminal = true,
) {
  const t = s.ticket;
  check(
    t &&
      Number.isFinite(filled) &&
      filled >= 0 &&
      filled <= t.size + 1e-10 &&
      (!filled || positive(price)),
    "成交数据异常，请核对",
  );
  const cumulativeFilled = filled;
  const cumulativePrice = price;
  const booked = t.booked ?? 0;
  check(filled >= booked, "累计成交数量回退，禁止重复入账");
  const quote = filled * price;
  filled = rounded(filled - booked);
  price = filled > 0 ? (quote - (t.bookedQuote ?? 0)) / filled : 0;
  check(!filled || positive(price), "新增成交金额异常");
  t.basis ??= t.close ? s.leg?.price : undefined;
  s.history = [
    {
      id: t.id,
      ...(t.close ? { manualExit: t.manualExit, exitActor: t.exitActor } : {}),
      absenceEvidence: t.absenceEvidence?.confirmedAt ? t.absenceEvidence : undefined,
      submissionFailureCode: t.submissionFailureCode,
      requested: t.size,
      limit: t.limit,
      signalPrice: t.signalPrice,
      exchangeId: t.exchangeId,
      basis: t.basis,
      purpose: t.close
        ? s.forceCloseReason==="ACCOUNT_DRAWDOWN"
          ? "账户回撤退出"
          : t.key==="STRUCTURE_INVALID"?"结构失效退出"
          : t.key==="STRATEGY_EXIT"
          ? "策略退出"
          : s.forceClose
          ? "手动平仓"
          : t.key.startsWith("GAIN")?"止盈":t.key.startsWith("LOSS")?"止损":t.key === "TREND_TP"?"趋势首档止盈":t.key === "TREND_EXIT"?s.trendExitReason??"趋势退出":t.key === "TP"
            ? "止盈"
            : "止损"
        : t.key === "ADD"
          ? "加仓"
          : "开仓",
      accountId: p.accountId,
      venue: p.venue,
      symbol: p.symbol,
      planName: p.name,
      time: Date.now(),
      size: cumulativeFilled,
      price: cumulativePrice,
      side: t.side,
      close: t.close,
      status,
    },
    ...s.history.filter((h) => h.id !== t.id),
  ].slice(0, 100);
  if (!cumulativeFilled && terminal) {
    if (t.key !== "ADD") s.paused = true;
    s.error = t.absenceEvidence?.confirmedAt ? "对账确认无订单、成交及仓位，已释放预留" : "订单终止，未成交";
    if (p.mode === "MANUAL" && !s.leg) s.done = true;
  } else if (filled > 0 && (t.key === "ADD" || (!t.close && booked > 0 && s.leg))) {
    const l = s.leg;
    check(l && !t.close && t.side === l.side, "加仓回报与持仓不符");
    const total = rounded(l.left + filled);
    l.price = rounded((l.price * l.left + price * filled) / total);
    if(p.confirmedOrder){
      l.original=rounded(l.original+filled);
      l.left=total;
      if(t.key==="ADD")delete l.peakRoe;
    }else l.left = l.original = total;
    s.lastAt = Math.max(Date.now(), (s.lastAt ?? 0) + 1);
    s.last = price;
  } else if (filled > 0 && !t.close) {
    if(p.strategy)s.strategyOpenedAt??=t.sent;
    s.leg = {
      side: t.side,
      price,
      original: filled,
      left: filled,
      taken: 0,
      trailing: false,
    };
    s.done = false;
    if (!booked) s.total++;
    s.lastAt = Date.now();
    s.last = price;
    if (!booked) s.counts[t.key] = (s.counts[t.key] ?? 0) + 1;
  } else if (filled > 0 && t.close && s.leg) {
    check(filled <= s.leg.left + 1e-10, "平仓成交超过本计划持仓");
    if (p.venue === "KRAKEN_FUTURES")
      s.realizedGross = rounded(
        (s.realizedGross ?? 0) +
          (price - s.leg.price) * filled * (s.leg.side === "LONG" ? 1 : -1),
      );
    s.leg.left = rounded(s.leg.left - filled);
    if(p.confirmedOrder && /^(GAIN|LOSS)\d+$/.test(t.key)){
      const exits=s.leg.confirmedExits??={};
      exits[t.key]=rounded((exits[t.key]??0)+filled);
    }
    if(t.key==="TREND_TP"&&s.trendExitState)s.trendExitState.firstFilledQuantity=rounded((s.trendExitState.firstFilledQuantity??0)+filled);
    // A terminal cancel can still contain fills. Never replay a whole tranche.
    const outstanding = rounded(t.size - cumulativeFilled);
    if (["STOP","STRATEGY_EXIT","STRUCTURE_INVALID","TREND_EXIT"].includes(t.key) && s.leg.left > 1e-10) {
      s.leg.stopStarted = true;
    } else if (terminal &&
      t.key === "TP" &&
      outstanding > 0 &&
      (outstanding >= r.minimum || outstanding === s.leg.left)
    ) {
      s.leg.takeRemaining = outstanding;
    } else if (terminal && t.key === "TP") {
      // Sub-minimum residue stays in the position for the final exit.
      delete s.leg.takeRemaining;
      s.leg.taken++;
      if (p.split && p.trail && s.leg.taken === p.parts - 1)
        s.leg.trailing = true;
    }
    if (s.leg.left <= 1e-10) {
      delete s.leg;
      delete s.forceClose;
      delete s.forceCloseReason;
      delete s.manualExit;
      delete s.strategyExitReason;
      delete s.previous;
      if (!s.protectionTicket) completeFlatPosition(p, s, r);
    }
  }
  // A terminal report can repeat the last partial fill without a new delta.
  if (terminal && filled === 0 && cumulativeFilled > 0 && t.close && s.leg && t.key === "TP") {
    const outstanding = rounded(t.size - cumulativeFilled);
    if (outstanding > 0 && (outstanding >= r.minimum || outstanding === s.leg.left)) s.leg.takeRemaining = outstanding;
    else {
      delete s.leg.takeRemaining;
      s.leg.taken++;
      if (p.split && p.trail && s.leg.taken === p.parts - 1) s.leg.trailing = true;
    }
  }
  t.booked = cumulativeFilled;
  t.bookedQuote = quote;
  t.filled = cumulativeFilled;
  t.average = cumulativePrice || undefined;
  if (terminal) {
    delete s.ticket;
    completeFlatPosition(p, s, r);
  }
}

export function completeFlatPosition(p: Plan, s: State, r: Rule) {
  if (s.leg || s.ticket || s.protectionTicket) return;
  if(p.entryGrid){s.pendingCells=[];return;}
  if (p.mode === "MANUAL") s.done = true;
  else if (levels(p, s.round, r.tick).every((x) => (s.counts[x.key] ?? 0) >= p.hits)) {
    if (s.round >= p.rounds) s.done = true;
    else { s.round++; s.counts = {}; }
  }
}

export type GuardOrder = {
  id: string;
  kind: "stp" | "take_profit";
  size: number;
  trigger: number;
  exchangeId?: string;
  sent?: number;
  filled?: number;
  cancelAt?: number;
};
export function nativeOrders(p: Plan, s: State, r: Rule): GuardOrder[] {
  const l = s.leg;
  check(
    l &&
      !s.done &&
      !s.forceClose &&
      !s.ticket &&
      !s.addition &&
      !s.native &&
      !l.taken &&
      l.original === l.left &&
      !l.trailing &&
      !(p.split && p.trail) &&
      p.venue === "KRAKEN_FUTURES" &&
      p.symbol === r.symbol &&
      p.leverage === 1,
    "仅支持未减仓、无末格回撤的 Kraken 托管仓位",
  );
  const sign = l.side === "LONG" ? 1 : -1,
    levels = targets(p);
  check(
    levels.length <= 10 &&
      r.tick > 0 &&
      r.step > 0 &&
      Math.abs(Date.now() - r.time) < 15000,
    "行情过期或止盈超过十档",
  );
  const part = rounded(
    Math.floor(l.left / levels.length / r.step + 1e-9) * r.step,
  );
  const prices = new Set<number>();
  return [p.stop, ...levels].map((v, i) => {
    const trigger = rounded(
      (sign === 1
        ? Math.ceil((l.price * (1 + v / 100)) / r.tick - 1e-9)
        : Math.floor((l.price * (1 - v / 100)) / r.tick + 1e-9)) * r.tick,
    );
    const size =
      i === 0
        ? l.left
        : i === levels.length
          ? rounded(l.left - part * (i - 1))
          : part;
    check(
      trigger > 0 &&
        (trigger - r.price) * sign * (i ? 1 : -1) > 0 &&
        !prices.has(trigger) &&
        size >= r.minimum &&
        up(size, r.step) === size,
      "已触及保护价、触发价重叠或数量未对齐",
    );
    prices.add(trigger);
    return {
      id: "nqp" + crypto.randomUUID().replaceAll("-", ""),
      kind: i ? "take_profit" : "stp",
      trigger,
      size,
    };
  });
}
export function nativeFields(symbol: string, side: Direction, o: GuardOrder) {
  return new URLSearchParams({
    symbol,
    side: side === "LONG" ? "sell" : "buy",
    orderType: o.kind,
    cliOrdId: o.id,
    reduceOnly: "true",
    triggerSignal: "mark",
    stopPrice: String(o.trigger),
    size: String(o.size),
  });
}

export function shareable(p: Plan, peer: Job) {
  const other = peer.config;
  if (
    p.venue !== "KRAKEN_FUTURES" ||
    other.venue !== p.venue ||
    p.credentialId !== other.credentialId ||
    p.accountId !== other.accountId ||
    p.symbol !== other.symbol ||
    p.mode === other.mode ||
    p.type !== "MARKET" ||
    other.type !== "MARKET" ||
    peer.state.native
  )
    return false;
  const manual = p.mode === "MANUAL" ? p : other;
  const grid = p.mode === "GRID" ? p : other;
  return (
    !!grid[manual.side]?.enabled &&
    (!peer.state.leg || peer.state.leg.side === manual.side)
  );
}

export function allocatedSize(legs: (Leg | undefined)[], side: Direction) {
  return rounded(
    legs.reduce((sum, l) => {
      if (!l) return sum;
      check(l.side === side && positive(l.left), "存在反向仓位，禁止自动对冲");
      return sum + l.left;
    }, 0),
  );
}
