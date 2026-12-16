// All symbols of an account share one bounded funding read. Never cache errors
// or truncated results, and never reuse across the next UTC minute/hour.
export function createFundingQueryCache<T>() {
  const entries = new Map<string, { expires: number; observedAt: number; value: Promise<T[]> }>();
  return async function load(input: {
    accountKey: string; symbol: string; start: number; end: number; now: number;
    query: (start: number, end: number, symbol?: string) => Promise<T[]>;
    onObservedAt?: (at: number) => void;
  }) {
    const { now, start, end } = input;
    if (start < now - 86_400_000 || end > now + 2000) {
      const rows = await input.query(start, end, input.symbol); input.onObservedAt?.(now); return rows;
    }
    const from = Math.floor(start / 86_400_000) * 86_400_000;
    const until = Math.floor(now / 60_000) * 60_000 + 59_999;
    const key = `${input.accountKey}:${from}:${until}`;
    const cached = entries.get(key);
    if (cached && cached.expires > now) { const rows = await cached.value; input.onObservedAt?.(cached.observedAt); return rows; }
    for (const [k, e] of entries) if (e.expires <= now) entries.delete(k);
    while (entries.size >= 128) entries.delete(entries.keys().next().value!);
    const entry = { expires: Math.min(now + 30_000, until + 1), observedAt: now, value: input.query(from, until) };
    entries.set(key, entry);
    try { const rows = await entry.value; input.onObservedAt?.(entry.observedAt); return rows; }
    catch (error) { if (entries.get(key) === entry) entries.delete(key); throw error; }
  };
}
