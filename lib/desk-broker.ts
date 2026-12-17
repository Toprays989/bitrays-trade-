import type { exchangeCredentials } from "../db/schema";
import {env} from "cloudflare:workers";
import {assertStrategyWalletBudget} from "./strategy-live-wallet-budget";
import { assertPositionManager } from "./position-management-owner";
import { credentialContext, decryptCredential } from "./credential-vault";
import { krakenAccountKeys } from "./kraken-account";
import { krakenTransport, deskRule } from "./desk-market";
import {
  readFlexWallet,
  readFuturesSnapshot,
  readResource,
} from "./kraken-futures";
import { signedPost, reconcile, type Intent } from "./kraken-execution";
import {
  getLiveAccountPositionSnapshots,
  protectiveReadClock,
  getBinanceLiveAccountBalance,
  signedLiveRequest,
  submitLiveEntryOrder,
  cancelLiveOrder,
  queryLiveOrder,
  BinanceLiveError,
} from "./binance-usdm-live";
import { submitLiveReduceMarketOrder } from "./execution/exchange-order-gateway";
import { confirmMissingDeskEntry, runPreparedDeskEntry } from "./desk-missing-order";
import { checkDeskDirectionalBook } from "./desk-direction-book";
import type { DeskExitExecutionTrace } from "./desk-execution-timing";
import {
  cancelBinanceSpotOrder,
  getBinanceSpotAccount,
  getBinanceSpotOpenOrders,
  placeBinanceSpotOrder,
  queryBinanceSpotOrder,
} from "./binance-spot-live";
import {
  check,
  nativeFields,
  allocatedSize,
  type Leg,
  rounded,
  type Plan,
  type State,
  type Ticket,
} from "./desk-plan";

type Account = typeof exchangeCredentials.$inferSelect;
type Market = Awaited<ReturnType<typeof deskRule>>;
async function binance(c: Account) {
  check(
    c.exchange === "BINANCE_USDM" || c.exchange === "BINANCE_SPOT",
    "账户与交易所不匹配",
  );
  const [apiKey, secretKey] = await Promise.all([
    decryptCredential(c.apiKeyCiphertext, c.apiKeyIv, credentialContext(c.ownerEmail, c.accountId, "api-key")),
    decryptCredential(c.secretKeyCiphertext, c.secretKeyIv, credentialContext(c.ownerEmail, c.accountId, "secret-key")),
  ]);
  return { apiKey, secretKey };
}
export async function prepareExecution(
  c: Account,
  p: Plan,
  s: State,
  t: Ticket,
  r: Market,
  peer?: Leg,
  peerClientIds: string[] = [],
  peerSettings?: Pick<Plan,'leverage'|'margin'>,
  exitTrace?: DeskExitExecutionTrace,
) {
  const symbol = p.symbol;
  const side =
    (t.side === "LONG") !== t.close ? ("BUY" as const) : ("SELL" as const);
  const type = t.limit ? ("LIMIT" as const) : ("MARKET" as const);
  const adding = t.key === "ADD" && (c.exchange === "KRAKEN_FUTURES" || !!p.entryGrid) && !t.close;
  const value = t.size * Math.max(r.price, t.limit ?? 0);
  check(
    c.exchange === p.venue &&
      c.id === p.credentialId &&
      c.accountId === p.accountId &&
      symbol === r.symbol,
    "账户绑定已变化",
  );
  check(
    t.close
      ? !!s.leg && t.size <= s.leg.left
      : (adding ? !!s.leg : !s.leg) && value <= p.cap + 1e-8,
    "仓位或委托上限不符",
  );
  if (c.exchange === "KRAKEN_FUTURES") {
    await assertPositionManager(c.ownerEmail, p.accountId, p.symbol, "DESK");
    const keys = await krakenAccountKeys(c);
    const [wallet, book] = await Promise.all([
      readFlexWallet(keys),
      readFuturesSnapshot(keys),
    ]);
    const total = allocatedSize([s.leg, peer], t.side);
    const existing = book.positions.filter((x) => x.symbol === symbol);
    check(
      !book.orders.some(
        (x) =>
          x.symbol === symbol &&
          !(t.close && s.ticket && !s.ticket.close && x.clientId === s.ticket.id) &&
          !(
            t.close &&
            x.reduceOnly &&
            s.native?.orders.some(
              (o) => o.exchangeId && o.exchangeId === x.orderId,
            )
          ),
      ),
      "已有同合约挂单",
    );
    check(
      total > 0
        ? existing.length === 1 &&
            existing[0].side.toUpperCase() === t.side &&
            existing[0].size === total
        : !existing.length,
      "Kraken 实际持仓与计划不符",
    );
    check(
      t.close ||
        (wallet.available > value * 1.01 &&
          r.instrument &&
          rounded(t.size + total) <= r.instrument.maxPositionSize),
      "保证金不足或超过合约数量限制",
    );
    const fields = new URLSearchParams({
      symbol,
      cliOrdId: t.id,
      side: side.toLowerCase(),
      size: String(t.size),
      orderType: t.limit ? "lmt" : "mkt",
      reduceOnly: String(t.close),
    });
    if (t.limit) fields.set("limitPrice", String(t.limit));
    return async () => {
      const result = await signedPost(
        keys,
        krakenTransport(),
        "sendorder",
        fields,
      );
      const ack = result.sendStatus;
      return result.result === "success" ? ack?.order_id : undefined;
    };
  }
  const verifyOwner = () => assertPositionManager(c.ownerEmail, p.accountId, p.symbol, "DESK");
  if (c.exchange === "BINANCE_SPOT") {
    const [keys] = await Promise.all([binance(c), verifyOwner()]);
    const [account, orders] = await Promise.all([
      getBinanceSpotAccount(keys),
      getBinanceSpotOpenOrders(keys, symbol),
    ]);
    check(orders.every((o) => t.close && s.ticket && !s.ticket.close && o.clientOrderId === s.ticket.id), "现货已有其他挂单");
    const asset = side === "BUY" ? "USDT" : symbol.slice(0, -4);
    const free = Number(account.balances?.find((x) => x.asset === asset)?.free);
    check(free >= (side === "BUY" ? value * 1.01 : t.size), "现货可用余额不足");
    return async () =>
      String(
        (
          await placeBinanceSpotOrder(keys, {
            symbol,
            side,
            type,
            quantity: t.size,
            newClientOrderId: t.id,
            ...(t.limit ? { price: t.limit, timeInForce: "GTC" as const } : {}),
          })
        ).orderId,
      );
  }
  // After LIVE authorization and binding checks, signed reads can overlap the
  // ownership lookup. All three must succeed before preparing any write.
  const ownership = verifyOwner().then(() => exitTrace?.mark("ownerVerified"));
  const readBook = async () => {
    const [keys, clock] = await Promise.all([
      binance(c),
      t.close ? protectiveReadClock() : undefined,
    ]);
    if (!t.close) await ownership;
    exitTrace?.mark("readKeysReady");
    const readClock = clock ? Promise.resolve(clock) : undefined;
    const [book, orders] = await Promise.all([
      getLiveAccountPositionSnapshots(keys, t.close ? symbol : undefined, {
        readClock, onRequestDispatch: () => exitTrace?.mark("positionReadSent"),
      }).then(book => {
        exitTrace?.mark("positionVerified");
        return book;
      }),
      signedLiveRequest<unknown[]>(keys, "GET", "/fapi/v1/openOrders", {symbol}, {
        readClock, onRequestDispatch: () => exitTrace?.mark("openOrdersReadSent"),
      }).then(orders => {
        exitTrace?.mark("openOrdersVerified");
        return orders;
      }),
    ]);
    return {keys, book, orders};
  };
  const [{keys, book, orders}] = await Promise.all([readBook(), ownership]);
  exitTrace?.mark("exchangeBookReady");
  const positions = book.positions.filter((x) => x.symbol === symbol);
  if(!t.close&&peerSettings)check(p.leverage===peerSettings.leverage&&p.margin===peerSettings.margin,'同合约多空共享杠杆与保证金模式，须与已有反向仓保持一致');
  check(Array.isArray(orders.data),"币安挂单回报无效");
  checkDeskDirectionalBook({plan:p,state:s,ticket:t,positions,hedgeMode:book.hedgeMode,orders:orders.data as {clientOrderId?:string;positionSide?:string}[],peer,peerClientIds});
  const common = {
    symbol,
    positionSide: t.side,
    quantity: t.size,
    clientOrderId: t.id,
  };
  if (t.close)
    return async () => {
      const receipt = await submitLiveReduceMarketOrder(keys, {
            ...common,
            executionScope: { owner: c.ownerEmail, accountId: p.accountId },
            quantityStep: r.step,
            reduceVerification: book.reduceVerification,
            onRequestDispatch: exitTrace?.dispatched,
            onCommandClaimed: () => exitTrace?.mark("exitCommandClaimed"),
          });
      if (exitTrace) {
        exitTrace.proxyDispatched(receipt.proxyDispatchedAt);
        exitTrace.timing.verificationSource = receipt.executionTiming?.verificationSource;
      }
      return String(receipt.data.orderId);
    };
  const wallet = await getBinanceLiveAccountBalance(keys);
  if(p.strategy)await assertStrategyWalletBudget(env.DB,c.ownerEmail,p,wallet.availableBalance,book.positions.map(x=>`${x.symbol}:${x.positionSide}`),wallet.totalMarginBalance);
  check(wallet.availableBalance > (value * 1.01) / p.leverage, "保证金不足");
  return () => runPreparedDeskEntry(async markOrderRequest => {
    try {
      if(!p.confirmedOrder)await signedLiveRequest(keys, "POST", "/fapi/v1/marginType", {
        symbol,
        marginType: p.margin,
      });
    } catch (e) {
      if (!(e instanceof BinanceLiveError && Number(e.code) === -4046)) throw e;
    }
    return String(
      (
        await submitLiveEntryOrder(keys, {
          ...common,
          side,
          orderType: type,
          price: t.limit,
          leverage: p.leverage,
          timeInForce: "GTC",
          positionMode: c.positionMode,
          requireExactLeverage: true,
        }, markOrderRequest)
      ).data.orderId,
    );
  });
}

export async function lookup(c: Account, p: Plan, t: Ticket, state?: State) {
  if (c.exchange === "KRAKEN_FUTURES") {
    const keys = await krakenAccountKeys(c);
    const relay = krakenTransport();
    const [reported, fills] = await Promise.all([
      signedPost(
        keys,
        relay,
        "orders/status",
        new URLSearchParams({ cliOrdIds: t.id }),
      ),
      readResource({ ...keys, reader: relay }, "fills"),
    ]);
    const intent: Intent = {
      symbol: p.symbol as Intent["symbol"],
      direction: t.side === "LONG" ? "long" : "short",
      action: t.close ? "reduce" : "open",
      id: t.id,
      quantity: t.size,
    };
    const result = reconcile(intent, t.exchangeId ?? null, reported, fills);
    const trades =
      (
        fills as {
          fills?: {
            order_id: string;
            symbol: string;
            size: number;
            price: number;
            fill_id: string;
          }[];
        }
      ).fills ?? [];
    const unique = [
      ...new Map(
        trades
          .filter(
            (x) =>
              x.order_id === result.id && x.symbol === p.symbol && x.fill_id,
          )
          .map((x) => [x.fill_id, x]),
      ).values(),
    ];
    const volume = unique.reduce((n, x) => n + x.size, 0);
    const price =
      result.filled && rounded(volume) === rounded(result.filled)
        ? unique.reduce((n, x) => n + x.price * x.size, 0) / volume
        : 0;
    return { ...result, price };
  }
  const keys = await binance(c);
  let row;
  try {
    row = c.exchange === "BINANCE_SPOT"
      ? await queryBinanceSpotOrder(keys, p.symbol, t.id)
      : (await queryLiveOrder(keys, p.symbol, t.id)).data;
  } catch (error) {
    if (c.exchange === "BINANCE_USDM" && state && error instanceof BinanceLiveError && error.status === 400 && error.code === -2013) {
      const confirmed = await confirmMissingDeskEntry({ ticket: t, hasPosition: !!state.leg, hasProtection: !!state.protectionTicket, now: Date.now(), inspect: async () => {
        const params = { symbol: p.symbol, startTime: t.sent - 60_000, endTime: Date.now(), limit: 1000 };
        const orders = await signedLiveRequest<{clientOrderId?:string;positionSide?:string}[]>(keys, "GET", "/fapi/v1/allOrders", params);
        const trades = await signedLiveRequest<{positionSide?:string}[]>(keys, "GET", "/fapi/v1/userTrades", params);
        const positions = await signedLiveRequest<{ positionAmt: string;positionSide?:string }[]>(keys, "GET", "/fapi/v3/positionRisk", { symbol: p.symbol });
        check(Array.isArray(orders.data) && orders.data.length < 1000 && Array.isArray(trades.data) && trades.data.length < 1000 && Array.isArray(positions.data), "缺单核对资料不完整，继续保留预留");
        const opposite=p.strategy?.exitPolicy?.model==='QUICK_TREND_15M'?(t.side==='LONG'?'SHORT':'LONG'):'';
        return { orders: orders.data.filter(x=>x.clientOrderId===t.id||x.positionSide!==opposite), trades: trades.data.filter(x=>x.positionSide!==opposite), quantities: positions.data.filter(x=>x.positionSide!==opposite).map(x => Number(x.positionAmt)) };
      } });
      if (confirmed) return { status: "REJECTED", filled: 0, price: 0, id: null };
    }
    throw error;
  }
  delete t.absenceEvidence;
  check(
    row.clientOrderId === t.id &&
      row.symbol === p.symbol &&
      (!t.exchangeId || String(row.orderId) === t.exchangeId),
    "订单回报不匹配",
  );
  const filled = Number(row.executedQty);
  const price = filled
    ? "avgPrice" in row
      ? Number(row.avgPrice)
      : Number(row.cummulativeQuoteQty) / filled
    : 0;
  return { status: row.status, filled, price, id: String(row.orderId) };
}

export async function cancelTicket(c: Account, p: Plan, t: Ticket) {
  if (c.exchange === "KRAKEN_FUTURES") {
    check(t.exchangeId, "须先核对 Kraken 订单");
    return signedPost(
      await krakenAccountKeys(c),
      krakenTransport(),
      "cancelorder",
      new URLSearchParams({ order_id: t.exchangeId }),
    );
  }
  const keys = await binance(c);
  return c.exchange === "BINANCE_SPOT"
    ? cancelBinanceSpotOrder(keys, p.symbol, t.id)
    : cancelLiveOrder(keys, p.symbol, t.id);
}

// Persist each intent before sending. Never replay a lost acknowledgement.
export async function manageNative(
  c: Account,
  p: Plan,
  s: State,
  persist: () => Promise<void>,
) {
  await assertPositionManager(c.ownerEmail, p.accountId, p.symbol, "DESK");
  const n = s.native!,
    l = s.leg;
  check(
    c.exchange === "KRAKEN_FUTURES" && p.venue === c.exchange,
    "保护单账户不匹配",
  );
  const keys = await krakenAccountKeys(c),
    relay = krakenTransport();
  const book = await readFuturesSnapshot(keys);
  const positions = book.positions.filter((x) => x.symbol === p.symbol);
  const open = book.orders.filter((x) => x.symbol === p.symbol);
  const owned = new Set<(typeof open)[number]>();
  for (const o of n.orders) {
    if (!o.sent) continue;
    const match = open.find((x) =>
      o.exchangeId ? x.orderId === o.exchangeId : x.clientId === o.id,
    );
    if (!match) continue;
    check(
      match.orderId &&
        match.reduceOnly &&
        match.side === (n.side === "LONG" ? "sell" : "buy") &&
        (match.stopPrice == null ||
          Math.abs(match.stopPrice - o.trigger) < 1e-9) &&
        (o.kind === "stp"
          ? ["stp", "stop", "stop_loss"]
          : ["take_profit", "takeprofit"]
        ).includes(match.orderType.toLowerCase()) &&
        match.unfilledSize > 0 &&
        match.unfilledSize <= o.size + 1e-10,
      "原生保护单回报不一致",
    );
    o.exchangeId = match.orderId;
    owned.add(match);
  }
  const missing = n.orders.filter(
    (o) =>
      o.sent &&
      !open.some((x) => x.orderId && x.orderId === o.exchangeId) &&
      o.filled !== o.size,
  );
  if (
    !positions.length ||
    (l && positions[0].size !== l.left) ||
    missing.length
  ) {
    const { fills } = (await readResource(
      { ...keys, reader: relay },
      "fills",
    )) as {
      fills: {
        order_id: string;
        symbol: string;
        fill_id: string;
        size: number;
        price: number;
      }[];
    };
    for (const o of n.orders) {
      if (!o.exchangeId) continue;
      const trades = [
        ...new Map(
          fills
            .filter(
              (f) =>
                f.fill_id &&
                f.order_id === o.exchangeId &&
                f.symbol === p.symbol &&
                f.price > 0 &&
                f.size > 0,
            )
            .map((f) => [f.fill_id, f]),
        ).values(),
      ];
      const size = rounded(trades.reduce((a, f) => a + f.size, 0));
      if (!size || size > o.size) continue;
      const price = trades.reduce((a, f) => a + f.size * f.price, 0) / size;
      const previous = s.history.find((h) => h.id === o.id);
      if (previous && previous.size >= size) continue;
      s.history = [
        {
          id: o.id,
          exchangeId: o.exchangeId,
          basis: n.basis,
          requested: o.size,
          trigger: o.trigger,
          accountId: p.accountId,
          venue: p.venue,
          symbol: p.symbol,
          planName: p.name,
          purpose: o.kind === "stp" ? "原生止损" : "原生止盈",
          time: Date.now(),
          size,
          price,
          side: n.side,
          close: true,
          status: size === o.size ? "FILLED" : "部分成交",
        },
        ...s.history.filter((h) => h.id !== o.id),
      ].slice(0, 100);
    }
  }
  if (!positions.length) {
    n.status = "平仓后清理保护单";
    for (const x of owned) {
      const o = n.orders.find((y) => y.exchangeId === x.orderId)!;
      check(!o.cancelAt || Date.now() - o.cancelAt > 60000, "等待撤单核对");
      o.cancelAt = Date.now();
      await persist();
      const reply = await signedPost(
        keys,
        relay,
        "cancelorder",
        new URLSearchParams({ order_id: o.exchangeId! }),
      );
      check(
        reply.result === "success" &&
          reply.cancelStatus?.status === "cancelled",
        "保护单撤单待核对",
      );
    }
    if (owned.size) return;
    check(!missing.some((o) => !o.exchangeId), "保护单回报未知，请核对交易所");
    delete s.native;
    delete s.leg;
    delete s.forceClose;
    s.paused = true;
    s.done = p.mode === "MANUAL";
    return;
  }
  check(
    l &&
      positions.length === 1 &&
      positions[0].side.toUpperCase() === n.side &&
      owned.size === open.length,
    "存在其他委托或持仓方向已变化",
  );
  const pos = positions[0];
  if (pos.size !== l.left || missing.length) {
    const totals = n.orders.map(
      (o) => s.history.find((h) => h.id === o.id)?.size ?? 0,
    );
    check(
      totals.every(
        (v, i) => v >= (n.orders[i].filled ?? 0) && v <= n.orders[i].size,
      ) && rounded(l.original - totals.reduce((a, b) => a + b, 0)) === pos.size,
      "保护单成交与持仓不一致，请核对",
    );
    n.orders.forEach((o, i) => (o.filled = totals[i]));
    l.left = pos.size;
    l.taken = n.orders.filter(
      (o) => o.kind === "take_profit" && o.filled === o.size,
    ).length;
    check(
      missing.every((o) => o.filled === o.size),
      "保护单缺失或状态未知，禁止重复挂单",
    );
  }
  const rule = await deskRule(p.venue, p.symbol);
  s.previous = rule.price;
  s.observed = rule.time;
  const next = n.orders.find((o) => !o.sent);
  if (!next) {
    check(
      n.orders.every(
        (o) =>
          o.filled === o.size ||
          open.some((x) => x.orderId && x.orderId === o.exchangeId),
      ),
      "原生保护单未全部确认",
    );
    const stop = open.find((x) => x.orderId === n.orders[0].exchangeId);
    check(stop && stop.unfilledSize + 1e-10 >= l.left, "止损数量不足，需核对");
    n.checked = Date.now();
    n.status = "交易所已核对";
    return;
  }
  check(
    n.expires > Date.now() && l.left === l.original && !s.forceClose,
    "保护单提交超时或已减仓，请核对",
  );
  check(
    Math.abs(pos.price - n.basis) <= rule.tick / 2 &&
      Date.now() - rule.time < 15000 &&
      (next.trigger - rule.price) *
        (n.side === "LONG" ? 1 : -1) *
        (next.kind === "stp" ? -1 : 1) >
        0,
    "持仓均价已变化或已触发保护价",
  );
  next.sent = Date.now();
  n.status = "等待交易所确认";
  await persist();
  const result = await signedPost(
    keys,
    relay,
    "sendorder",
    nativeFields(p.symbol, n.side, next),
  );
  const ack = result.sendStatus;
  if (result.result === "success" && ack?.order_id) {
    next.exchangeId = ack.order_id;
    return;
  }
  if (
    !n.orders[0].exchangeId &&
    ack &&
    [
      "invalidSize",
      "invalidPrice",
      "insufficientAvailableFunds",
      "wouldNotReducePosition",
    ].includes(ack.status)
  ) {
    delete s.native;
    throw Error("止损被拒，恢复服务器监控");
  }
  throw Error("保护单回报待核对，禁止重发");
}
