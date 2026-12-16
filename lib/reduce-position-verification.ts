import type { NormalizedLivePositionSnapshot } from "./live-position-snapshot.ts";

// An in-process, one-use receipt from a real account read, never a caller-supplied
// quantity or a shared account cache. Slow preparation falls back to a new read.
export function createReducePositionVerificationStore(now = () => performance.now()) {
  const receipts = new WeakMap<object, {
    credentials: object;
    at: number;
    positions: NormalizedLivePositionSnapshot[];
    consumed: Set<string>;
  }>();
  return {
    capture(credentials: object, positions: NormalizedLivePositionSnapshot[], observedAt = now()) {
      const token = Object.freeze({});
      receipts.set(token, {
        credentials, at: observedAt, positions: positions.map(p => ({ ...p })),
        consumed: new Set(),
      });
      return token;
    },
    consume(token: object | undefined, credentials: object, symbol: string, side: "LONG" | "SHORT") {
      const receipt = token && receipts.get(token);
      if (!receipt || receipt.credentials !== credentials) return;
      const age = now() - receipt.at;
      if (!Number.isFinite(age) || age < 0 || age > 250) { receipts.delete(token!); return; }
      const key = `${symbol}:${side}`;
      if (receipt.consumed.has(key)) return;
      const matches = receipt.positions.filter(p => p.symbol === symbol && p.positionSide === side);
      if (matches.length !== 1 || !(matches[0].quantity > 0)) return;
      receipt.consumed.add(key);
      return { ...matches[0] };
    },
  };
}
