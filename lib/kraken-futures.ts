export type Credentials = { apiKey: string; secret: string; reader?: typeof fetch };
type Resource = "openpositions" | "openorders" | "accounts" | "fills";

export type FuturesPosition = {
  symbol: string;
  side: "long" | "short";
  size: number;
  price: number;
};

export type FuturesOrder = {
  orderId?: string;
  clientId?: string;
  stopPrice?: number;
  symbol: string;
  side: "buy" | "sell";
  orderType: string;
  filledSize: number;
  unfilledSize: number;
  reduceOnly: boolean;
};

export type FuturesSnapshot = {
  positions: FuturesPosition[];
  orders: FuturesOrder[];
  receivedAt: number;
};

export async function signFuturesRequest(secret: string, resource: Resource | "sendorder" | "cancelorder" | "orders/status", body = "") {
  const key = await crypto.subtle.importKey(
    "raw", Uint8Array.from(atob(secret), (c) => c.charCodeAt(0)),
    { name: "HMAC", hash: "SHA-512" }, false, ["sign"],
  );
  const path = new TextEncoder().encode(body + "/api/v3/" + resource);
  const digest = await crypto.subtle.digest("SHA-256", path);
  const signature = await crypto.subtle.sign("HMAC", key, digest);
  return btoa(String.fromCharCode(...new Uint8Array(signature)));
}

function validAmount(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object") throw new Error("Kraken 数据异常");
  return value as Record<string, unknown>;
}

function rows(value: unknown, key: "openPositions" | "openOrders"): unknown[] {
  const result = record(value);
  const entries = result[key];
  if (result.result !== "success" || !Array.isArray(entries)) {
    throw new Error("Kraken 查询失败");
  }
  return entries;
}

export function parseFuturesSnapshot(positions: unknown, orders: unknown): FuturesSnapshot {
  return {
    receivedAt: Date.now(),
    positions: rows(positions, "openPositions").map((item): FuturesPosition => {
      const { symbol, side, size, price } = record(item);
      if (typeof symbol !== "string" || !symbol || (side !== "long" && side !== "short") ||
          !validAmount(size) || !validAmount(price)) throw new Error("Kraken 持仓数据异常");
      return { symbol, side, size, price };
    }),
    orders: rows(orders, "openOrders").map((item): FuturesOrder => {
      const { symbol, side, orderType, filledSize, unfilledSize, reduceOnly } = record(item);
      if (typeof symbol !== "string" || !symbol || (side !== "buy" && side !== "sell") ||
          typeof orderType !== "string" || !validAmount(filledSize) ||
          !validAmount(unfilledSize) || typeof reduceOnly !== "boolean") {
        throw new Error("Kraken 挂单数据异常");
      }
      const raw=record(item);
      const id = raw.order_id ?? raw.orderId;
      const client=raw.cliOrdId ?? raw.cli_ord_id;
      const trigger=raw.stopPrice ?? raw.stop_price;
      return { symbol, side, orderType, filledSize, unfilledSize, reduceOnly,
        ...(typeof client==="string"?{clientId:client}:{}),
        ...(typeof trigger==="number"?{stopPrice:trigger}:{}),
        ...(typeof id === "string" ? { orderId: id } : {}) };
    }),
  };
}

export async function readResource(credentials: Credentials, resource: Resource) {
  const authent = await signFuturesRequest(credentials.secret, resource);
  const read = credentials.reader ?? fetch;
  const response = await read("https://futures.kraken.com/derivatives/api/v3/" + resource, {
    method: "GET",
    headers: { APIKey: credentials.apiKey, Authent: authent },
    redirect: "manual",
    cache: "no-store",
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw new Error("Kraken HTTP " + response.status);
  return response.json();
}

export async function readFuturesSnapshot(credentials: Credentials) {
  const [positions, orders] = await Promise.all([
    readResource(credentials, "openpositions"),
    readResource(credentials, "openorders"),
  ]);
  return parseFuturesSnapshot(positions, orders);
}

export function parseFlexWallet(value: unknown) {
  const response = record(value);
  if (response.result !== "success") throw new Error("Kraken 账户查询失败");
  const accounts = record(response.accounts);
  const wallet = record(accounts.flex);
  const cash = record(accounts.cash ?? {});
  const cashUsdt = record(cash.balances ?? {}).usdt;
  function amount(field: string) {
    const number = wallet[field];
    if (typeof number !== "number" || !Number.isFinite(number)) {
      throw new Error("Kraken Flex 账户数据不完整");
    }
    return number;
  }
  const currencies = record(wallet.currencies ?? {});
  function quantity(code: "USD" | "USDT") {
    if (!(code in currencies)) return null;
    const value = record(currencies[code]).quantity;
    return typeof value === "number" && Number.isFinite(value) ? value : null;
  }
  return {
    cashUsdt: typeof cashUsdt === "number" && Number.isFinite(cashUsdt) ? cashUsdt : null,
    usdt: quantity("USDT"),
    usd: quantity("USD"),
    balance: amount("balanceValue"),
    portfolio: amount("portfolioValue"),
    available: amount("availableMargin"),
    marginEquity: amount("marginEquity"),
    futuresPnl: amount("futuresPnl"),
    positionMargin: amount("initialMargin"),
    initialMargin: amount("initialMarginWithOrders"),
    receivedAt: Date.now(),
  };
}

export type FlexWallet = ReturnType<typeof parseFlexWallet>;

export async function readFlexWallet(credentials: Credentials) {
  return parseFlexWallet(await readResource(credentials, "accounts"));
}

export function flexBalance(wallet: FlexWallet) {
  return {
    flexUsd: wallet.usd,
    flexUsdt: wallet.usdt,
    cashUsdt: wallet.cashUsdt,
    totalWalletBalance: wallet.balance,
    totalUnrealizedProfit: wallet.futuresPnl,
    totalMarginBalance: wallet.marginEquity,
    totalPositionInitialMargin: wallet.positionMargin,
    totalOpenOrderInitialMargin: Math.max(0, wallet.initialMargin - wallet.positionMargin),
    availableBalance: wallet.available,
  };
}
