import type { Ticket } from "./desk-plan.ts";

export type OrderAbsenceEvidence = {
  firstSeenAt: number;
  lastSeenAt: number;
  observations: number;
  confirmedAt?: number;
  reason: "NO_ORDER_NO_TRADE_NO_POSITION";
};

// A single -2013 is never a terminal report. Only a recent, wholly unfilled
// entry with two independent complete account observations can be retired.
export async function confirmMissingDeskEntry(input: {
  ticket: Ticket;
  hasPosition: boolean;
  hasProtection: boolean;
  now: number;
  inspect: () => Promise<{ orders: unknown[]; trades: unknown[]; quantities: number[] }>;
}) {
  const { ticket: t, now } = input;
  if (t.close || t.exchangeId || input.hasPosition || input.hasProtection ||
    (t.booked ?? 0) !== 0 || (t.filled ?? 0) !== 0 ||
    now - t.sent < 300_000 || now - t.sent > 86_400_000 || !Number.isFinite(t.sent)) return false;
  const check = await input.inspect();
  if (!Array.isArray(check.orders) || !Array.isArray(check.trades) || !Array.isArray(check.quantities) ||
    check.orders.length || check.trades.length || check.quantities.some(q => !Number.isFinite(q) || q !== 0)) {
    delete t.absenceEvidence;
    return false;
  }
  const prior = t.absenceEvidence;
  if (!prior || now < prior.lastSeenAt || now - prior.lastSeenAt > 300_000) {
    t.absenceEvidence = { firstSeenAt: now, lastSeenAt: now, observations: 1, reason: "NO_ORDER_NO_TRADE_NO_POSITION" };
    return false;
  }
  if (now - prior.lastSeenAt < 30_000) return false;
  t.absenceEvidence = { ...prior, lastSeenAt: now, observations: prior.observations + 1, confirmedAt: now };
  return true;
}

export class DeskEntryNotSubmittedError extends Error {
  readonly code?: number;
  constructor(code?: number) { super("下单前检查未通过，交易委托尚未发送"); this.code = code; }
}

export async function runPreparedDeskEntry<T>(send: (markOrderRequest: () => void) => Promise<T>) {
  let started = false;
  try { return await send(() => { started = true; }); }
  catch (error) {
    if (!started) throw new DeskEntryNotSubmittedError(error instanceof Error && "code" in error && typeof error.code === "number" ? error.code : undefined);
    throw error;
  }
}
