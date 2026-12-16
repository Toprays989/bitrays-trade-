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

迁移 `0097_unified_trading_pipeline.sql` 不改写历史持仓，
默认不创建、启动任何策略绑定。上线前必须先应用迁移，再启动新版本服务。

主流程为：WebSocket 缓存 → 策略信号 → 账户和策略预算 → 显式环境执行
→ 成交回执对账 → 唯一仓位管理者 → 退出和结算。

- `strategy_execution_bindings` 独立保存环境、账户、启停、已发布版本及执行参数。
  `RUNNING` 状态不决定环境。第一阶段开放 PAPER，第二阶段按下述约束开放 LIVE。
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

## 策略实盘：复用 DESK 执行和仓位管理

迁移 `0098_strategy_live_desk_bridge.sql` 只增加策略执行映射、权益快照及结算
归属表，不迁移在途旧仓、不创建绑定、不自动启动任何策略。

统一策略执行面板支持 Simple Rebound 的 PAPER / LIVE 显式选择。LIVE 目前
限 Binance USDT 永续策略子账户，方向为做多。先发布策略，再选择账户、允许
品种、单笔及总名义金额、席位、杠杆、价格止盈止损及最长持仓时间。保存会
暂停新增；启动须具有现有实盘及自动交易权限，并输入包含账户、策略和已发布
版本的确认口令。已有仓位或在途订单时，账户、环境、版本和保护参数保持冻结。

策略读取系统 WebSocket 行情和规则缓存，不为扫描直接请求交易所行情。每个
策略、版本、品种、来源分钟只有一个信号编号。真实权益快照按账户最多每十秒
刷新；原子事务校验绑定版本、账户预留比例、权益限额、单品种保证金、账户
回撤、账户和策略席位、总敞口及已有 DESK/LIFECYCLE/在途订单，随后同时创建
`strategy_live_jobs` 与 DESK 计划。所有权冲突会回滚两者，不留下孤立的预算。

新增实盘策略只有 DESK 一个仓位管理者，不另建 Simple Rebound 席位或
LIFECYCLE 仓位。复用现有订单客户端编号持久化、发送前私有余额/仓位复核、
累计成交对账、部分成交保护及公共退出协调器。发单前再次检查实际可用资金、
其他在途预留、权益回撤和保证金比例。回执不确定只查询原编号，禁止重发。
人工入口可平仓、撤单或暂停策略计划，但不能伪造策略计划、加仓或改变冻结保护。

策略暂停/归档后撤销未成交余量，已有确认仓位继续保护。价格止盈止损按配置
执行；Simple Rebound 仍会在价格低于入场价或到达最长持仓时间时提前退出，
并单独记录“策略退出”。账户权益达到日内峰值回撤限制时触发“账户回撤退出”。
保护由服务器后台持续执行，未增加 Binance 原生止盈止损单，依赖后台和缓存
持续可用。交易所外人工改仓造成数量不一致时停止写入并报错，须人工核对，
不能擅自接管或伪造结算。关闭账户/服务器实盘权限也会受既有实盘权限闸门约束。

退出后后台使用真实 userTrades 和持仓期间 funding 明细结算，校验成交数量、
订单终态并去重。净盈亏为已实现毛盈亏减手续费加资金费；资金费稳定编号不可
重复归属不同生命周期。成交不全、连接失败会重试；非 USDT 费用标为 UNPRICED，
净盈亏保持空值。退出后五分钟内为待核对；任务创建后二十四小时内继续周期复核，
避免把刚退出时尚未到账的资金费误报为最终零费用。失败使用退避，避免反复查询。

`tests/strategy-live-bridge.test.mjs` 使用真实 SQLite 事务和模拟成交覆盖原子
预留、并发资金/席位、重复信号、旧管理器冲突、冻结配置、暂停后退出、部分
成交与恢复、手工旁路阻断、发单前权益复核、手续费/资金费及结算去重。没有
调用真实交易所写接口。其他策略、现货和 Kraken 尚需各自信号/执行适配，不会
因选择 LIVE 自动改变旧策略的运行状态。

## 3分钟趋势快单：本地优化版本

新模型标记为 `QUICK_TREND_15M`。发布规则和保存执行绑定均需明确操作，不将
已有的 SIMPLE_REBOUND 绑定、在途订单或仓位自动转换。旧代码只为冻结的旧版本
和历史测试保留兼容路径。新链路不使用成交量前30、连续10次下跌、2–3根阴线
和只做多这些入场约束，不新建仓位管理器或绕过统一风控。

配置弹窗只保留策略名称和规则说明；发布后在统一执行面板集中配置合约多选、
PAPER/LIVE账户、金额、杠杆、仓位数、总敞口和硬止损幅度。盈利退出统一按费用后的净收益判断，不配置另一组固定止盈百分比。合约多选关联系统
Binance USDT永续列表，支持搜索、移除和刷新，后台再次验证可交易合约。新规则
不显示爆仓、大户确认、学习、概率、通用触发器或最长持仓强平等无关字段。
该策略的版本表也只显示规则、状态、时间及版本操作，不显示通用爆仓参数对比。

`quick-three-minute.ts` 使用恰好三根连续且已收盘的15分钟交易所K线，并要求
最后一根截止最近的15分钟边界。第三根收盘价高于第一根开盘价则做多，低于则
做空，持平等待。入场时冻结最近一根已收盘K线的低点（多）或高点（空）作为
结构失效价格。行情过期、缺K线或当前价格已经越过该结构时不下单。

行情适配器只读取现有系统代理。共享代理为选中合约维护15分钟K线WebSocket
订阅，验证交易所收盘标记；不以短期标记价采样代替完整K线。历史初始化和断线
缺口修复由共享行情服务经已有权重闸门排队完成，每两秒最多初始化一个品种；
策略扫描请求只读缓存，不逐次请求上游K线。全局最多100个订阅，15分钟无人
读取后回收，行情过期或历史不完整时等待并显示原因。

信号编号由策略、发布版本、合约和15分钟来源K线组成，同根信号退出后不再
重开。同合约持仓或委托保持独占；席位满时停止继续提交。PAPER通过原账本
事务成交；LIVE继续委托原DESK，累计成交、部分成交保护、持久化请求和公共
退出协调器保持原架构。

新仓位保存独立的冻结退出策略，由原PAPER后台/DESK后台统一评估：

- 结构失效、硬止损和账户硬风控可随时退出，不受3分钟窗口限制。
- 满3分钟后评估预计净盈利：毛盈亏减已知开仓费用，加已观察资金费，再减
  预计平仓费用与滑点缓冲；严格大于零才触发这条盈利退出规则。
- 15分钟是观察窗口，不是强制平仓期限；未净盈利继续交给仓位管理，结构
  和硬保护仍有效。也不再以“价格稍低于入场价”自动认定结构恶化。
- LIVE后台通过现有私有查询接口核对开仓成交和资金费，每轮最多一个计划，
  每计划每分钟最多一次；未知、过期或非USDT费用不伪报净盈利。费用查询
  失败不阻断结构止损和硬保护。PAPER使用其账本实际费用，资金费模拟为零。
- 初始平仓费用估计为10bps，另留5bps滑点缓冲，冻结在仓位退出策略中。
  PAPER账户费率更高时采用更高值。触发时仍是估计，真实成交后由原结算器
  核算最终净收益，不能保证市场波动下最终净收益一定为正。

迁移 `0099_quick_strategy_costs.sql` 仅为实盘任务增加成本快照和同步租约字段，
不改写余额、持仓或绑定。新测试包含真实SQLite的多空PAPER闭环、并发/去重、
暂停保护、费用后退出、15分钟后持有、结构失效、DESK部分退出和恢复，以及
在独立进程运行实际代理模块并完全模拟上游，验证重复扫描不重复加载历史。
没有向真实交易所发送测试订单。

### 账户余额与交易权限校验

Binance V3余额响应不用于推断交易权限。系统通过现有签名GET读取
`/fapi/v3/account` 的资金字段，以及 `/fapi/v1/accountConfig` 的 `canTrade`。
缺失权限字段、错误类型或查询失败不会被转换为授权；明确拒绝交易仍被拦截。
余额字段必须为有限数字，空值不能变成零。权限与权益异常分开报告。
账户配置在共享代理按API密钥及账户状态版本隔离缓存30秒，账户写入仍触发
原有缓存失效；资金响应维持原2秒短缓存，不通过下单测试探测余额或交易权限。

### 数量模式及保证金单位

统一执行面板新增“最小合规订单”，同时保留固定金额模式。LIVE金额输入明确为
每笔保证金（最小模式为保证金上限）；后台以保证金乘杠杆得到名义金额，PAPER
仍使用原1倍名义金额账本。策略总名义敞口保持独立限制，不随杠杆自动扩大。
例如LIVE输入5USDT保证金、5倍杠杆，对应25USDT名义金额。固定模式若总名义
敞口仍为20USDT则拒绝保存，不能偷偷提高总预算。

最小模式使用共享数量取整工具，将最小数量、最小名义金额与数量步长合并计算，
并向上对齐。合约选择区显示各品种的最小数量、预计名义金额和保证金。预览
来自系统缓存，提交前仍按新鲜行情与规则复核。订单超过单笔保证金对应的名义
上限、账户限额或策略总敞口时不发单，也不自动提高配置金额。

最小模式的DESK计划按实际最小订单名义金额加1%价格核验余量预留，上限仍不
超过单笔及策略预算；不会把“允许的最大订单”当成每笔实际占用。PAPER继续按
账本实际数量扣费和占用预算。模式与金额变化仍受已有持仓/委托冻结保护。

持久化政策保持使用名义金额。原绑定未保存新配置前继续原有金额和模式，不将
旧的5USDT名义金额自动放大为25USDT。新界面读取旧LIVE绑定时，显示其等值
保证金，例如5USDT名义金额、5倍杠杆显示1USDT保证金。明确保存并启动后才
使用操作人新输入的保证金。省略数量模式的旧绑定继续固定金额；显式选择固定
模式不会改变其政策JSON语义。此改动不需要数据库迁移。


### 历史：当前资金与策略总手数（已由下述策略席位规则替代）

策略的 `maxGrossNotionalUsdt` 是独立的总名义敞口上限；`maxTotalQuantity` 是可选的持仓总手数上限，允许正小数。所有该策略合约按绝对数量相加（LONG/SHORT 不抵消），包括待开仓的数量。例如上限 0.5，已有 0.2，加上待开仓 0.3 已用满；新的 0.1 整笔拒绝，不自动缩量。这里按币安 quantity 单位直接求和，不做不同合约之间的价值折算，价值风险仍由 USDT 敞口限制约束。`maxPositions` 单独限制同时持有的合约数，是整数，界面不再将其笼统称为“持仓数”。

LIVE 在同一原子准入语句内检查总手数、策略敞口、账户资金与席位；DESK 发单前再次检查总手数和实时钱包。部分开仓为已入账持仓加未入账委托余量，退出单不增加手数；成交减仓后才释放对应数量。PAPER 在原有账户 revision 事务中执行同样的策略数量检查，独立于 LIVE 适配器。

当前预算不累计历史已完成交易。历史 FILLED 且没有本地仓位关联的记录，仅在成功账户快照覆盖其最后更新时间后停止重复占用（快照获取开始时间减 5 秒，覆盖 2 秒私有缓存及观测误差）；未覆盖的成交、缺失时间、待成交、部分成交、待撤和执行状态未知仍保留预算。账户快照中的实际持仓和可用资金继续生效，历史记录不删除、不改成交状态、不伪造平仓。迁移 0100 仅替换 DESK 的两个归属触发器：历史孤立 FILLED 只有在更新且新鲜的账户快照确认该品种无仓位后，才不再阻挡该品种的新执行归属；真实或未知持仓仍阻挡。

暂停再启动后的首轮评估必须获取不早于新绑定更新时间的账户快照；准入事务也检查该条件。每轮重算当前预留，不复用旧 BLOCKED 结果，不清空真实未完成任务、成交幂等标识或当日回撤基准。拒绝原因直接来自原子准入所用的同一组条件，不再把所有原因合并为笼统提示。


### 不使用账户滚动日成交额度拦截 DESK 下单

DESK（含统一策略和人工下单）不再读取账户 `maxDailyNotionalUsdt` 或累计 `desk_reservations` 判断是否允许开仓，也不再为新委托写入该旧额度表。旧记录保留用于审计，无需清空或修改账户配置；历史成交金额不会消耗当前开仓预算。账户资料中的旧字段为兼容保留，不再约束此执行链路。

策略下单仍同时检查单笔保证金对应的名义金额上限、策略总名义敞口、总手数及实时可用资金；未完成委托占用当前预算，确认减仓后释放。保留身份权限、实盘开关、账户绑定、市场/账户数据有效性、交易所规则、仓位管理归属、客户端订单号先落库再发送与未知状态只对账不重发等执行保护。其他策略自身明确配置的独立业务预算不在本次账户滚动日限额变更范围内。


### DESK 仓位、保护和退出结算的只读展示

仓位管理页顶部的“统一仓位管理 · 策略 / 人工 / 网格”直接读取 DESK 的真实成交分配。原 `live_positions` 列表继续展示原管理器的仓位；不得为展示复制一份 DESK 仓位到该表，否则会增加第二个退出管理器。`/api/control/desk?ledger=1` 按登录 owner 隔离，只读取数据库，关联策略名、冻结版本、最后评估、管理心跳、结构与硬止损、费用及最终结算，不额外访问交易所或修改持仓。

持仓页每5秒更新，隐藏页面停止请求；过期行情和未知费用不伪装成零净盈亏。快单显示满180秒后净盈利退出、结构退出价和硬止损价，沿用后台实际冻结规则。退出后显示实际成交手续费、资金费、毛盈亏和净盈亏，`PENDING` 标为结算中，只有 `SYNCED` 标为最终已结算，`UNPRICED` 明确提示费用待折算。

没有持仓、委托和成交历史的已停任务显示“已停止 · 未成交”，不再标为“等待执行”。账户合约归属冲突显示可读原因，防重复接管的数据库保护保持不变。展示接口使用 `trade:dashboard:view`；实际下单与修改仍走原有权限、确认和冻结配置检查。

### 趋势分批退出与持续运行（2026-12-16）

新的 QUICK 开仓默认冻结 `TREND_SCALE_OUT`。旧持仓缺少 `trend` 时继续原 `FULL_NET`，不在发布时转换已有仓位。配置可显式选择原净盈利全平模式。首档默认 1R 减半、最终 3R 退出；R 是入场价到结构线与硬止损中较近的初始价格风险。观察 180 秒后才判断盈利退出，不因满 15 分钟强平。净收益扣除分配到余仓的开仓费用、资金费、预计退出手续费及滑点。

共享纯函数 `trendExitDecision` 同时服务 PAPER 与 DESK。它使用现有 WebSocket 缓存标记价的有界采样判断顺势变化，默认窗口 30 秒、转弱确认 10 秒。首档只在实际成交后累计进度；部分成交取消、重启可继续剩余档位。首档后余仓沿趋势持有，默认 1R 激活盈利峰值回吐 35% 的单向收紧保护，并保留最终止盈上限。结构或硬止损始终优先；已激活的保护价在费用暂时不可用时仍有效。新增利润退出需费用新鲜完整。开仓仍在部分成交核对时不执行任意利润减仓，但继续风险退出。

拆单必须同时符合数量步长、最小数量、两侧剩余名义金额；不合规的小仓改成整仓趋势跟随，不提高下单预算、不留零碎仓。PAPER 的管理状态通过迁移 0101 保存，档位、退出订单、成交、仓位及资金在同一原子账本事务更新。无动作的采样更新使用仓位 revision CAS，退出事务同时校验仓位 revision，防止观察与结算竞态。PAPER 不引入实盘适配器或密钥访问。

策略卡片以执行绑定 enabled 为启动/暂停依据。完整配置含账户、环境、合约、数量模式、保证金/名义金额、杠杆、敞口、总手数、席位、硬止损及全部趋势退出参数；趋势采样、费用缓冲等收进高级参数。暂停仅阻止新风险，已有仓位保持后台管理。完整保护配置仍禁止覆盖已持仓冻结规则。

独立 `SYMBOLS` 操作允许运行中增减 1–100 个币安合约列表内的合约。只原子更新 allowedSymbols 和绑定 revision，不改变 enabled、账户、版本、资金和退出限制。移除不清仓，原仓位继续保护；新合约等待共享 K 线缓存就绪后评估。旧 revision 的未准入信号失效；已准入执行仍遵守原管理和对账规则。PAPER 被移除合约的未成交限价单停止执行并取消。LIVE 更改合约要求原账户/版本确认及自动交易权限。同根 15 分钟 K 线的信号幂等，退出后等下一根的有效信号；持续运行不代表每轮强制下单。

仓位管理直接展示运行档位、当前净 R、趋势变化、首档实际成交量和回撤保护价，保留结算状态。代码发布不自动修改生产绑定、杠杆、预算或启动状态。


### 卡片主题与配置分组

策略卡片使用固定400px列宽，小屏最大100%，背景、边框和正文复用系统surface/text/line变量。配置以“账户与合约、下单与资金上限、退出规则”分组切换，右侧固定摘要同步反映全部草稿参数；下单保证金与名义金额换算单独展示，策略总敞口、总手数和同时合约数各附简短说明。退出分批流程可视化显示，趋势与费用参数默认收起。日志和退出结算保留在卡片详情，不挤占配置表单。底部固定保存/启动操作与实盘确认，服务器拒绝原因显示在弹窗内。打开配置时冻结绑定revision，后台轮询发现别处更新后禁用提交，须重新打开，避免覆盖运行中新增的合约。浏览、切换分组、主题切换不保存执行配置。

### 运行中更新策略与最小订单倍数

QUICK 策略可以在同一账户、同一执行环境内随时更新后续开仓参数及已发布规则版本，不再以现有 DESK/PAPER 仓位阻挡保存。原 DESK config/state、PAPER exit_policy_json/stop_loss_plan_json 和仓位版本保持冻结；新绑定不覆盖旧仓保护。已发送委托继续原订单对账，未发送旧信号因绑定 revision 变化失效，未知委托不重发。旧策略管理器仍保留原冻结门禁，持仓期间切换账户或 PAPER/LIVE 环境仍禁止。

运行中 QUICK 的 SAVE 在账户/环境不变时保持 enabled，界面显示“应用新参数并继续运行”；暂停只走独立 PAUSE。运行中 LIVE 的 SAVE 与 START 使用相同权限、账户就绪、执行器心跳及实盘确认校验。暂停策略 SAVE 保持暂停，切换账户或环境保存后保持未启动，不能因编辑意外启动另一个账户。编辑仍冻结 expectedRevision，其他窗口已更新时拒绝覆盖。

EXCHANGE_MINIMUM 增加可选 minimumOrderMultiplier，整数1–10；省略或1保持旧政策JSON语义。先按实时缓存规则计算最小合规数量，再乘倍数，保持数量步长。倍数不是杠杆，不扩大保证金/单笔名义金额、策略总敞口、总手数、席位或实际资金预算；任一超限整笔拒绝，不自动缩量。FIXED_NOTIONAL 保持按固定保证金/名义金额计算，不能叠加倍数。PAPER/LIVE 与界面参考共用 minimumCompliantOrder/strategyEntryQuantity。部署不自动修改生产倍数，现有绑定仍按1倍；需操作人明确应用新参数。

PAPER 策略入场订单的 exit_policy_json 额外冻结 entryBindingRevision。旧限价单在绑定更新后由原 PAPER 账本取消并释放预留资金，不能在新参数下使用旧数量补单；缺失可验证冻结 revision 的旧策略挂单也取消。人工限价单不受影响。仓位退出不依赖新入场绑定，修改/暂停后保护继续。此元数据使用现有JSON列，不需要数据库迁移。


### 当前规则：席位归属策略，取消跨币种总手数

QUICK 的同时持仓合约数可设1–20个整数，以策略为单位统计真实持仓及在途委托。LIVE 原子准入与实际发送前均校验本策略席位和总名义敞口；PAPER 通过账户revision原子账本校验本策略席位。人工或其他策略持仓不消耗本策略席位，策略执行链路不再使用账户 max_open_positions 统一拦截；人工/网格等原业务的账户控制不改。20是可配置的最大席位，不代表资金一定足够开20仓；发布不会自动把现有策略的配置值改为20。旧反弹模型仍保持原五席位算法，不因QUICK扩容被改写。

maxTotalQuantity 停用：不再在准入、执行前钱包确认或PAPER账本中限制任何币种数量。不同币种数量不可跨价格直接相加为风险额度。旧字段只做兼容/审计序列化（避免历史政策JSON比较失效），连旧字段值的校验也不再拦截下单；新配置界面不展示、不提交该字段。旧DESK plan和仓位记录不删除、不改数量或保护。

风险继续由策略单笔保证金/名义金额、策略总名义敞口、每策略席位、账户实际资金及在途预留约束；密钥单笔名义限额、杠杆、权限、白名单、行情新鲜度、归属与未知订单对账保护保留。PAPER账户金额预算保持原规则。配置页明确显示密钥单笔名义限额，运行拦截同时显示执行预留与密钥/策略上限，避免把策略单笔25USDT误认为可覆盖密钥20USDT。
# 缺失委托对账与资金费查询合并（2026-12-16）

DESK 区分下单前的保证金模式/杠杆等准备检查与真正的订单请求。准备阶段失败会记录未发送和交易所错误码，结束零成交计划，释放预留及策略席位。订单请求开始后，超时和丢失回报仍保留原客户端编号，只对账、不重发。

对已有缺少交易所订单号的零成交开仓，单次 `-2013` 不能释放预留。仅在发单意图已超过5分钟且未超过24小时、本地无已确认成交/持仓/保护单时，执行完整的交易所订单历史、成交历史与仓位核对。两次至少间隔30秒的核对均为空，才按内部零成交 `REJECTED` 终态结束。此状态表示系统核对后终止意图，不冒充交易所拒单回报；历史记录保留 `absenceEvidence`、观察次数、时间及确认理由。任何查询失败、数据截断、历史委托/成交或非零仓位都会继续保留预留。原信号记录不删除，防止重放；策略下一根K线的新信号仍需重新通过正常准入。

只有未知且未确认持仓的计划使用最长30秒的指数查询退避；已有持仓及部分成交保护不降低检查频率。资金费查询在同进程按账户和UTC时间窗口合并，所有币种共享最多30秒缓存及在途请求，跨账户隔离，分钟/小时边界刷新，错误和截断结果不缓存。费用管理保留实际查询起始时间，不能用缓存访问时间刷新成本新鲜度。超过24小时的历史区间仍走原按币种查询路径。最终结算仍保留延迟复核，费用不完整不能标记精确收益。

# 同合约双向趋势仓位（2026-12-16）

0103 补充持久化的孤立成交覆盖证明。只有真实账户快照明确显示该成交方向已空仓、快照新鲜且晚于终态成交至少5秒，才能记录证明；PENDING/PARTIAL/UNKNOWN、当前仍持有该方向、缺失成交时间或陈旧快照均不放行。证明绑定订单归属及 created/updated 时间，订单后续修订会使旧证明失效。此后新 DESK 持仓出现不会让历史成交重新抢占执行权；原始成交和金额不修改、不删除。证明随正常账户快照刷新生成，不增加交易所请求。

QUICK 趋势策略按新的15分钟K线信号分别开多或开空，不强制同一信号同时买卖。允许同策略、同账户、同合约的一多一空各自拥有一个 DESK/PAPER 仓位；同方向重复、其他策略、人工、网格或外部未归属仓位仍不能混用。原持仓的结构、硬止损、分批退出与趋势参数保持冻结，新信号不强制结束旧反向仓。

名额按策略内不同合约计数，同合约双腿占一个品种名额；双边名义金额与待开仓金额相加，不能用净头寸抵消。实际可用资金、在途预留、单笔金额/密钥限额和策略总敞口继续约束每一腿。Binance 的当前账户必须为 HEDGE，且两腿沿用相同的合约杠杆和保证金模式；应用不自动切换交易所模式，也不为新仓改变已有反向仓的杠杆。平仓只检查和减少当前方向数量，不等待反向仓的正常委托完成。

0102 是前向迁移：方向唯一索引与排他触发器共同工作，保留 Kraken 手动/网格原分配规则。PAPER 入场按方向挑选仓位，退出按明确 positionId/revision 执行，不再将新的反向策略入场解释为平掉原仓；退出或撤单只影响对应方向。资金与仓位写入仍使用同一账户 revision 事务，LIVE 仍使用原统一退出协调器的 account/symbol/side 锁。

多空资金费不得各自累加同一份合约资金流水。系统费用对账通过共享账户流水缓存、系统资金费历史缓存、真实成交时点数量及已结算费率/标记价格交叉核验。只有方向、金额和唯一交易编号吻合的收费/入账才能归属该 DESK；终态唯一 funding claim 防止重复计费。缺明细、时点成交含糊、合并净额或金额不符时不编造净收益，费用标记待核对；结构与硬止损仍继续。整点后的空账单有发布等待保护，最终结算仍延迟复核。公共费率仅由中央行情服务限频回填并缓存，策略不直接访问交易所行情 REST。依据：[Binance 已结算资金费历史](https://developers.binance.com/docs/derivatives/usds-margined-futures/market-data/rest-api/Get-Funding-Rate-History)、[资金流水](https://developers.binance.com/docs/derivatives/usds-margined-futures/account/rest-api/Get-Income-History)。

LIVE 双向发布闸门 `strategy_directional_rollout.live_enabled` 迁移时默认为0。先部署代码与迁移、完成健康/数据库/PAPER闭环检查，再仅开启这个版本能力闸门，防止发布检查失败回滚前旧版无法接手新建的双向仓。闸门不替代策略启停、用户资金配置或服务器实盘授权。验收失败不得开启；不得通过手工真实订单验证。

收益页按交易所和币种分别显示毛盈亏，并标明未扣费用；每个方向以自己的成交、手续费、资金费和结算状态显示净收益。不同币种不直接相加，未结算费用不按0处理。

