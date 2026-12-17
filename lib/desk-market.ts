import { poolRows } from "./kraken-pool";
import { krakenContracts } from "./desk-catalog";
import { env } from "cloudflare:workers";
import { eq } from "drizzle-orm";
import { getDb } from "../db";
import { contractSymbols } from "../db/schema";
import {
  getBinanceLiveContractRule,
  getBinanceLiveMarkPrices,
} from "./binance-usdm-live";
import { getBinanceSpotTicker24h } from "./binance-spot-live";
import { fetchBinanceSpotCatalog } from "./binance-spot-public";
import type { AccountExchange } from "./account-exchange";
import type { Instrument } from "./kraken-execution";
import { check, type Rule } from "./desk-plan";

export function krakenTransport() {
  const service = (env as unknown as { KRAKEN_DESK?: { fetch: typeof fetch } })
    .KRAKEN_DESK;
  check(service, "未配置 Kraken 服务端连接");
  return service.fetch.bind(service);
}
async function publicData(
  resource: "instruments" | "tickers",
  symbol?: string,
  chart = false,
) {
  const response = await krakenTransport()(
    "https://futures.kraken.com/derivatives/api/v3/" + resource,
    {
      method: "GET",
      headers: symbol
        ? { "x-desk-symbol": symbol, "x-desk-chart": chart ? "1" : "0" }
        : {},
      redirect: "manual",
      signal: AbortSignal.timeout(10000),
    },
  );
  check(response.ok, "Kraken 行情服务不可用");
  const data = (await response.json()) as {
    time?: number;
    bars?: unknown[];
    result: string;
    instruments: Instrument[];
    tickers: {
      symbol: string;
      markPrice: number;
      last: number;
      high24h: number;
      low24h: number;
      suspended: boolean;
    }[];
  };
  check(
    chart ? Array.isArray(data.bars) : data.result === "success",
    "Kraken 行情异常",
  );
  return data;
}
export async function krakenBars(symbol: string) {
  check(/^PF_[A-Z0-9]+USD$/.test(symbol), "合约代码无效");
  return (await publicData("tickers", symbol, true)).bars;
}
async function krakenMarketData() {
  const [a, b] = await Promise.all([
    publicData("instruments"),
    publicData("tickers"),
  ]);
  return { instruments: a.instruments, tickers: b.tickers, time: b.time };
}
export async function krakenPoolSnapshot() {
  const { instruments, tickers, time } = await krakenMarketData();
  const rows = poolRows(instruments, tickers);
  check(rows.length && time, "Kraken 暂无合约快照");
  return { rows, time };
}
export async function krakenCatalog() {
  const { instruments, tickers } = await krakenMarketData();
  const rows = krakenContracts(instruments, tickers);
  check(rows.length, "Kraken 暂无可交易合约，请刷新重试");
  return rows;
}
export async function deskRule(
  venue: AccountExchange,
  symbol: string,
): Promise<Rule & { instrument?: Instrument }> {
  check(
    typeof symbol === "string" && /^[A-Z0-9_]{3,30}$/.test(symbol),
    "交易代码无效",
  );
  const time = Date.now();
  if (venue === "KRAKEN_FUTURES") {
    check(/^PF_[A-Z0-9]+USD$/.test(symbol), "仅支持 Kraken USD 线性永续合约");
    const [a, b] = await Promise.all([
      publicData("instruments"),
      publicData("tickers", symbol),
    ]);
    const i = a.instruments.find((x) => x.symbol === symbol);
    const q = b.tickers.find((x) => x.symbol === symbol);
    check(
      i && q && krakenContracts([i], [q]).length === 1,
      "Kraken 合约不可交易或缺少报价",
    );
    const step = 10 ** -i.contractValueTradePrecision;
    return {
      symbol,
      time: b.time ?? time,
      price: q.markPrice,
      high: q.high24h,
      low: q.low24h,
      tick: i.tickSize,
      step,
      minimum: step,
      notional: 0,
      instrument: i,
    };
  }
  if (venue === "BINANCE_SPOT") {
    const [catalog, q] = await Promise.all([
      fetchBinanceSpotCatalog(),
      getBinanceSpotTicker24h(symbol),
    ]);
    const i = catalog.find(
      (x) => x.symbol === symbol && x.status === "TRADING",
    );
    check(i && q.lastPrice > 0, "现货交易对不可用");
    return {
      symbol,
      time,
      price: q.lastPrice,
      high: q.highPrice,
      low: q.lowPrice,
      tick: i.priceTickSize,
      step: i.quantityStep,
      minimum: i.minOrderQty,
      notional: i.minNotionalUsdt,
    };
  }
  check(venue === "BINANCE_USDM", "交易所不受支持");
  const [cached] = await getDb()
    .select()
    .from(contractSymbols)
    .where(eq(contractSymbols.symbol, symbol))
    .limit(1);
  check(
    cached?.isActive && cached.source !== "MANUAL_EXCLUDE",
    "请先在币安合约池启用此币种",
  );
  const [{ contract: c }, prices] = await Promise.all([
    getBinanceLiveContractRule(symbol),
    getBinanceLiveMarkPrices([symbol],{btcTrend:true}),
  ]);
  const q = prices.find((x) => x.symbol === symbol);
  check(
    q &&
      c.symbol === symbol &&
      q.markPrice > 0 &&
      Math.abs(time - q.receivedAt) < 15000,
    "合约行情已过期",
  );
  return {
    symbol,
    time,
    price: q.markPrice,
    btcTrend:q.btcTrend,
    high: c.high,
    low: c.low,
    tick: c.priceTickSize,
    step: c.quantityStep,
    minimum: c.minOrderQty,
    notional: c.minNotionalUsdt,
  };
}
