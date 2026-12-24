export async function manualCachedKlines(symbol: string, interval: string, limit: number, tail = false) {
  const params = new URLSearchParams({ symbol, interval, limit: String(limit), tail: tail ? "1" : "0" });
  const response = await fetch("http://manual-kline-cache:3115/klines?" + params, { signal: AbortSignal.timeout(2000), cache: "no-store" });
  if (!response.ok) throw Error("系统 K 线缓存暂不可用");
  return await response.json() as { receivedAt: number; snapshotAt?: number; partial: boolean; candles: {
    openTime: number; open: number; high: number; low: number; close: number; volume: number; quoteVolume: number;
  }[] };
}
