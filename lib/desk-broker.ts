import type { exchangeCredentials } from "../db/schema";
import { credentialContext, decryptCredential } from "./credential-vault";
import { krakenAccountKeys } from "./kraken-account";
import { krakenTransport, type deskRule } from "./desk-market";
import {
  readFlexWallet,
  readFuturesSnapshot,
  readResource,
} from "./kraken-futures";
import { signedPost, reconcile, type Intent } from "./kraken-execution";
import {
  getLiveAccountPositionSnapshots,
  getBinanceLiveAccountBalance,
  signedLiveRequest,
  submitLiveEntryOrder,
  submitLiveReduceMarketOrder,
  cancelLiveOrder,
  queryLiveOrder,
  BinanceLiveError,
} from "./binance-usdm-live";
import {
  cancelBinanceSpotOrder,
  getBinanceSpotAccount,
  getBinanceSpotOpenOrders,
  placeBinanceSpotOrder,
  queryBinanceSpotOrder,
} from "./binance-spot-live";
import {
  check,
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
  return {
    apiKey: await decryptCredential(
      c.apiKeyCiphertext,
      c.apiKeyIv,
      credentialContext(c.ownerEmail, c.accountId, "api-key"),
    ),
    secretKey: await decryptCredential(
      c.secretKeyCiphertext,
      c.secretKeyIv,
      credentialContext(c.ownerEmail, c.accountId, "secret-key"),
    ),
  };
}
export async function prepareExecution(
  c: Account,
  p: Plan,
  s: State,
  t: Ticket,
  r: Market,
) {
  const symbol = p.symbol;
  const side =
    (t.side === "LONG") !== t.close ? ("BUY" as const) : ("SELL" as const);
  const type = t.limit ? ("LIMIT" as const) : ("MARKET" as const);
  const adding = t.key === "ADD" && c.exchange === "KRAKEN_FUTURES" && !t.close;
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
    const keys = await krakenAccountKeys(c);
    const [wallet, book] = await Promise.all([
      readFlexWallet(keys),
      readFuturesSnapshot(keys),
    ]);
    const existing = book.positions.filter((x) => x.symbol === symbol);
    check(!book.orders.some((x) => x.symbol === symbol), "已有同合约挂单");
    check(
      t.close || adding
        ? existing.length === 1 &&
            existing[0].side.toUpperCase() === t.side &&
            existing[0].size === s.leg?.left &&
            (!adding || Math.abs(existing[0].price - s.leg.price) <= r.tick / 2)
        : !existing.length,
      "Kraken 实际持仓与计划不符",
    );
    check(
      t.close ||
        (wallet.available > value * 1.01 &&
          r.instrument &&
          rounded(t.size + (adding ? s.leg!.left : 0)) <=
            r.instrument.maxPositionSize),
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
  const keys = await binance(c);
  if (c.exchange === "BINANCE_SPOT") {
    const [account, orders] = await Promise.all([
      getBinanceSpotAccount(keys),
      getBinanceSpotOpenOrders(keys, symbol),
    ]);
    check(!orders.length, "现货已有挂单");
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
  const [book, orders] = await Promise.all([
    getLiveAccountPositionSnapshots(keys),
    signedLiveRequest<unknown[]>(keys, "GET", "/fapi/v1/openOrders", {
      symbol,
    }),
  ]);
  const positions = book.positions.filter((x) => x.symbol === symbol);
  check(Array.isArray(orders.data) && !orders.data.length, "币安已有挂单");
  check(
    t.close
      ? positions.length === 1 &&
          positions[0].positionSide === t.side &&
          positions[0].quantity === s.leg?.left
      : !positions.length,
    "币安实际持仓与计划不符",
  );
  const common = {
    symbol,
    positionSide: t.side,
    quantity: t.size,
    clientOrderId: t.id,
  };
  if (t.close)
    return async () =>
      String(
        (
          await submitLiveReduceMarketOrder(keys, {
            ...common,
            quantityStep: r.step,
          })
        ).data.orderId,
      );
  const wallet = await getBinanceLiveAccountBalance(keys);
  check(wallet.availableBalance > (value * 1.01) / p.leverage, "保证金不足");
  return async () => {
    try {
      await signedLiveRequest(keys, "POST", "/fapi/v1/marginType", {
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
        })
      ).data.orderId,
    );
  };
}

export async function lookup(c: Account, p: Plan, t: Ticket) {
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
  const row =
    c.exchange === "BINANCE_SPOT"
      ? await queryBinanceSpotOrder(keys, p.symbol, t.id)
      : (await queryLiveOrder(keys, p.symbol, t.id)).data;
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
