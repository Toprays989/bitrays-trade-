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

## 统一主流程：第一阶段实现

本地开发中的迁移 `0097_unified_trading_pipeline.sql` 不改写历史持仓，
默认不创建、启动任何策略绑定。上线前必须先应用迁移，再启动新版本服务。

主流程为：WebSocket 缓存 → 策略信号 → 账户和策略预算 → 显式环境执行
→ 成交回执对账 → 唯一仓位管理者 → 退出和结算。

- `strategy_execution_bindings` 独立保存环境、账户、启停、已发布版本及执行参数。
  `RUNNING` 状态不决定环境。当前新增绑定只开放 PAPER，LIVE 启动保持关闭。
- 策略自动下单页面新增统一执行面板。先创建 Simple Rebound 策略和 PAPER
  账户，再配置允许品种、单笔名义金额、总敞口、席位及持仓时长，保存或启动。
  运行状态与旧实盘策略卡片的状态分别展示，避免把 PAPER 标为实盘运行。
- 后台 runner 批量处理绑定，缓存和行情只共享读取；每个信号使用来源分钟、
  策略、配置版本和品种生成稳定编号。同一分钟不会在平仓后立即重复开仓。
  合约规则也来自系统缓存，PAPER 与实盘适配器共用数量取整及最小量/金额校验；
  不满足规则时记录阻断原因，不自动放大预算。
- 资金预留、账户限额、策略限额、持仓归属和绑定版本检查与虚拟成交处于同一
  账户版本控制事务，避免并发策略各自通过检查后超额占用。限价单也占用预算。
- PAPER 持仓保存 `manager_key`、策略版本和冻结退出参数。人工、其他策略的
  普通订单不能接管它；明确的人工平仓仍可退出。停止绑定或归档策略会停止
  新增风险，撤销未成交挂单，已有仓位由独立保护服务继续管理。
- Simple Rebound 的仓位直接来自虚拟成交账本；策略只生成入场意图，退出
  由统一保护服务评估。页面展示最近评估、成交、无信号、超额、归属冲突等原因。
- `unified_exit_commands` 按实盘账户、品种和方向保持一个在途退出执行者。
  DESK、生命周期保护、人工退出、相对强弱回滚和 Simple Rebound 的 Binance
  合约市价/FOK 退出已接入这个公共网关。请求编号冻结退出参数。
- 回执不确定、部分成交和重启恢复时，先查询原订单，绝不重发新退出。已明确
  未发送的本地空仓拒绝、FOK 拒绝释放执行权；其他不确定错误保持占用待对账。
  对账结果交给原仓位管理器结算，不伪造下单前仓位或执行耗时。
- 网关仅把有明确正成交数量的 FILLED 回执交给原结算路径。NEW、部分成交、
  缺少数量及已撤单但有成交的情况继续对账。席位只能在订单终态且确认实际
  空仓后释放；不能仅凭有部分成交就结束管理。

### 后续迁移边界

这一步统一执行约束与 PAPER 策略闭环，尚未把所有实盘管理算法合并成同一个
策略评估器。既有 DESK/LIFECYCLE 持仓继续由原管理器负责，当前只增加公共退出
约束。现货与 Kraken 的原生退出、交易所原生保护单还没有迁入新协调器。

下一步要将其他策略的信号适配到相同意图，补齐账户按实时权益计算的回撤预算，
以及分档退出、部分成交、滑点和资金费模拟。之后先做只读影子决策比对，明确
原生保护单撤销与成交竞态处理，再迁移新增实盘仓位；不直接接管在途旧仓。

`tests/unified-trading-pipeline.test.mjs` 用真实 SQLite 事务覆盖信号到结算、
重复信号、管理归属、并发预算、冻结配置、暂停撤单、并发退出、超时恢复、
部分成交和乱序回执。LIVE 测试只注入模拟传输，没有真实交易所写入。
