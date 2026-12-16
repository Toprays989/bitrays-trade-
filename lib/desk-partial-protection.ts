import { nextTicket, settle, type Plan, type State, type Rule, type Ticket } from "./desk-plan.ts";

type Report = { id?: string | null; filled: number; price: number; status: string };
export const terminalOrder = (status: string) =>
  ["FILLED", "CANCELLED", "CANCELED", "EXPIRED", "EXPIRED_IN_MATCH", "REJECTED"].includes(status);

// The entry keeps its original ID until reconciled. Protection has a separate,
// persisted reduce-only ticket so an unresolved cancel cannot suspend exits.
export async function protectPartialPosition(input: {
  plan: Plan; state: State; rule: Rule;
  persist: () => Promise<boolean>;
  lookup: (ticket: Ticket) => Promise<Report>;
  prepare: (ticket: Ticket) => Promise<() => Promise<string | undefined>>;
}) {
  const { plan, state, rule } = input;
  const entry = state.ticket;
  if (!entry || entry.close) return;
  if (state.protectionTicket) {
    const ticket = state.protectionTicket;
    const stopPending = state.forceClose || state.leg?.stopStarted || ["STOP","STRATEGY_EXIT","STRUCTURE_INVALID","TREND_EXIT"].includes(ticket.key);
    const report = await input.lookup(ticket);
    if (report.id) ticket.exchangeId = report.id;
    state.ticket = ticket;
    try {
      settle(plan, state, rule, report.filled, report.price, report.status, terminalOrder(report.status));
    } finally { state.ticket = entry; }
    if (stopPending) state.forceClose = true;
    if (terminalOrder(report.status)) delete state.protectionTicket;
    // Pending entry remains active even if the known position was fully closed.
    state.done = false;
    await input.persist();
    return;
  }
  if (!state.leg) return;
  const draft={ ...state, ticket: undefined, done: false, trendEntryPending:true };
  const ticket = nextTicket(plan, draft, rule);
  state.trendExitState=draft.trendExitState;
  state.trendExitReason=draft.trendExitReason;
  state.trendExitKey=draft.trendExitKey;
  if (!ticket?.close) return;
  if (["STOP","STRATEGY_EXIT","STRUCTURE_INVALID","TREND_EXIT"].includes(ticket.key)) {
    state.leg.stopStarted = true;
    state.forceClose = true;
  }
  const send = await input.prepare(ticket);
  state.protectionTicket = ticket;
  if (!(await input.persist())) return;
  ticket.exchangeId = await send();
  await input.persist();
}
