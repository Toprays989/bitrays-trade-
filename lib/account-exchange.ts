export const exchanges = ["BINANCE_USDM", "BINANCE_SPOT", "KRAKEN_FUTURES"] as const;
export type AccountExchange = typeof exchanges[number];

export function isExchange(value: unknown): value is AccountExchange {
  return exchanges.some(exchange => exchange === value);
}

// Kraken ciphertext cannot be opened by a Binance-only execution path.
export function accountKeyContext(owner: string, id: string, field: "api-key" | "secret-key", exchange: AccountExchange) {
  const venue = exchange === "KRAKEN_FUTURES" ? "kraken-futures:" : "";
  return `nexusquant:${owner}:${id}:${venue}${field}:v1`;
}
