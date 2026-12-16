# PAPER execution and strategy integration

The PAPER control API, manual board and semi-automatic entry point all submit to
`paper-ledger.ts`. Its only dependencies are the D1 database and the pure execution
model. It cannot access credentials or the exchange order transport.

`paper-trading-runner.mjs` calls the authenticated internal PAPER endpoint every
two seconds. It reads marks from the existing system WebSocket cache; stale or
missing marks prevent execution. Closing a browser does not disable protection.
The heartbeat must be healthy before the public API accepts a new entry.

Every fill commits an idempotency event, order, fill, position and cash update in
one D1 transaction. The account revision serializes competing fills and protection
edits. A position revision prevents a stale protection decision from closing a
changed position. Protective and manual exits cancel queued orders for the same
account and symbol. Pausing entries does not disable protection of open positions.

Cash equals ledger opening cash plus event gross PnL minus event fees. Available
cash subtracts open position notional and queued limit notional. This deliberately
uses conservative 1x collateral; it does not reproduce exchange leverage margin.
Migration 0096 establishes an opening cash baseline for old accounts. It preserves
historic records and does not invent missing pre-migration exit fills or cash.

The current simulator fills an entire order at the fresh mark, charges configured
fees, and closes the entire position at the first triggered protection level.
It does not model queue position, partial fills, spread/slippage, funding, or
exchange outages. Therefore PAPER success alone does not qualify a LIVE strategy.

Before enabling unattended strategies:

- Use a single explicit PAPER/LIVE dispatcher with a stable signal/request ID,
  frozen strategy configuration version, and no automatic fallback to LIVE.
- Enforce per-account capital, exposure and drawdown limits before each entry;
  size exits against the latest position revision, including pending orders.
- Keep the existing LIVE DESK/LIFECYCLE ownership guards and database triggers.
  These prevent competing managers; they do not make both managers' algorithms
  identical. PAPER ownership is isolated by account and symbol.
- Add partial-fill and realistic cost scenarios, recovery/replay tests and
  account-level reconciliation before a restricted LIVE rollout.
- Alert on stale quotes, overdue protection heartbeats and settlement errors.
  Load-test the bounded 100-order/100-position cycle against the required exit SLA.

`tests/paper-execution.test.mjs` executes actual SQLite migrations and settlement
SQL, including rollback, replay, concurrent exits, protection revision changes,
limit cancellation, reversal, paused-account exits and transport isolation.
