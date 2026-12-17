"use client";
import {ORDER_PAGE_VERSION} from "../client/order-audit";
import { TradeRefresh } from "./trade-controls";
import { useEffect, useState, useRef } from "react";
import type {
  ExchangeCredential,
  TradingAccount,
} from "../client/workspace-model";
import {
  shareable,minimum,
  rounded,
  targets,
  up,
  validate,
  type Rule,
  type Job,
  type Plan,
  type Band,
} from "../../lib/desk-plan";
import {deskGross} from "../../lib/desk-ledger";
import { contractMatches } from "../../lib/desk-catalog";
import "./trading-desk.css";

const venues = {
  BINANCE_USDM: "Binance 合约",
  BINANCE_SPOT: "Binance 现货",
  KRAKEN_FUTURES: "Kraken Flex",
};
const endpoint = "/api/control/desk";
function draft(grid: boolean, c?: ExchangeCredential): Plan {
  const venue = c?.exchange ?? "BINANCE_USDM";
  const band = { enabled: true, low: 0, high: 0, minShift: 0, maxShift: 0 };
  return {
    venue,
    credentialId: c?.id ?? 0,
    accountId: c?.accountId ?? "",
    name: "",
    mode: grid ? "GRID" : "MANUAL",
    symbol: venue === "KRAKEN_FUTURES" ? "PF_XBTUSD" : "BTCUSDT",
    side: "LONG",
    type: "MARKET",
    price: 0,
    quantity: 0,
    at: 0,
    leverage: venue === "BINANCE_USDM" ? Math.min(2, c?.maxLeverage ?? 2) : 1,
    margin: "CROSSED",
    take: grid ? 8 : 15,
    stop: -20,
    split: false,
    start: 5,
    end: 15,
    parts: 3,
    trail: false,
    floor: 6,
    cells: 6,
    hits: 1,
    rounds: 1,
    multiple: 1,
    LONG: { ...band },
    SHORT: { ...band, enabled: venue !== "BINANCE_SPOT" },
    cap: c?.maxOrderNotionalUsdt ?? 0,
  };
}
type Bar = { time: number; close: number; volume: number; interest?: number };
async function api<T>(path = "", body?: object): Promise<T> {
  const response = await fetch(endpoint + path, {
    cache: "no-store",
    signal: AbortSignal.timeout(20000),
    ...(body
      ? {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({...body,entryPoint:"TRADING_DESK",pageVersion:ORDER_PAGE_VERSION}),
        }
      : {}),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error ?? "请求失败");
  return data;
}
function Field({
  label,
  value,
  set,
  step = 1,
  disabled = false,
}: {
  label: string;
  value: number;
  set: (x: number) => void;
  step?: number;
  disabled?: boolean;
}) {
  return (
    <label>
      <span>{label}</span>
      <span className="td-step">
        <button
          type="button"
          aria-label={"减少" + label}
          disabled={disabled}
          onClick={() => set(rounded(value - step))}
        >
          −
        </button>
        <input
          aria-label={label}
          type="number"
          step={step}
          disabled={disabled}
          value={Number.isFinite(value) ? value : ""}
          onChange={(e) => set(e.target.valueAsNumber)}
        />
        <button
          type="button"
          aria-label={"增加" + label}
          disabled={disabled}
          onClick={() => set(rounded(value + step))}
        >
          ＋
        </button>
      </span>
    </label>
  );
}
function chartLine(rows: Bar[], key: "close" | "interest", color: string) {
  const values = rows
    .map((x) => x[key])
    .filter((x): x is number => x != null && Number.isFinite(x));
  const min = Math.min(...values),
    range = Math.max(...values) - min || 1;
  return (
    <polyline
      fill="none"
      stroke={color}
      strokeWidth="2.5"
      points={rows
        .map((x, i) =>
          x[key] == null
            ? ""
            : 12 +
              i * 20 +
              "," +
              (174 - (155 * (Number(x[key]) - min)) / range),
        )
        .join(" ")}
    />
  );
}
const fmt = (x?: number) =>
  x == null ? "—" : x.toLocaleString("zh-CN", { maximumFractionDigits: 10 });
const date = (x?: number) =>
  x ? new Date(x).toLocaleString("zh-CN", { hour12: false }) : "—";
const bandText = (b: Band) =>
  b.enabled ? fmt(b.low) + " – " + fmt(b.high) : "—";
function status(s: Job["state"]) {
  return s.done
    ? "已结束"
    : s.ticket
      ? s.error
        ? "待核对"
        : s.ticket.cancel
          ? "撤单中"
          : "委托中"
      : s.leg
        ? s.paused
          ? "暂停开仓 · 持仓中"
          : "持仓中"
        : s.paused
          ? "已暂停"
          : "运行中";
}
type Props = {
  grid: boolean;
  accounts: TradingAccount[];
  credentials: ExchangeCredential[];
  symbols: string[];
  serverEnabled: boolean;
  refresh: number;
};
export function TradingDesk({
  grid,
  accounts,
  credentials,
  symbols,
  serverEnabled,
  refresh,
}: Props) {
  const choices = credentials.filter((c) =>
    accounts.some(
      (a) =>
        a.accountId === c.accountId &&
        a.isActive &&
        a.accountType === "STRATEGY",
    ),
  );
  const [form, setForm] = useState<Plan>(() => draft(grid));
  const [open, setOpen] = useState(!grid),
    [editing, setEditing] = useState<Job>();
  const [rule, setRule] = useState<Rule>(),
    [bars, setBars] = useState<Bar[]>([]);
  const [refreshing, setRefreshing] = useState(true);
  const [listState, setListState] = useState<"loading" | "ready" | "error">("loading");
  const [jobs, setJobs] = useState<Job[]>([]),
    [online, setOnline] = useState(false);
  const [error, setError] = useState(""),
    [quoteError, setQuoteError] = useState(""),
    [notice, setNotice] = useState("");
  const [version, reload] = useState(0),
    [busy, setBusy] = useState(false);
  const [dialog, setDialog] = useState<{
    action: string;
    job?: Job;
    p: Plan;
    id: string;
  }>();
  const [expanded, expand] = useState("");
  const sending = useRef(false);
  const venue = form.venue,
    symbol = form.symbol,
    spot = venue === "BINANCE_SPOT",
    usd = venue === "KRAKEN_FUTURES";
  const [contracts, setContracts] = useState<{symbol:string;price:number}[]>([]);
  const [catalogRetry,retryCatalog]=useState(0);
  const [cached,setCached]=useState(false);
  const [catalogError, setCatalogError] = useState("");
  useEffect(() => {
    if (!open || !usd || !form.credentialId) return;
    let alive = true;
    const key="kraken-symbols-v1";
    async function load() {
      try {
        const data = await api<{contracts: typeof contracts}>("?venue=KRAKEN_FUTURES&catalog=1");
        if (alive) {
          setContracts(data.contracts);
          setCached(false);
          try{sessionStorage.setItem(key,JSON.stringify({at:Date.now(),rows:data.contracts.map(x=>x.symbol)}))}catch{/* Storage is optional. */}
          setCatalogError("");
        }
      } catch (e) {
        if (!alive) return;
        setCached(true);
        setCatalogError((e as Error).message);
        try{
          const saved=JSON.parse(sessionStorage.getItem(key) || "null");
          if (Array.isArray(saved?.rows) && Date.now()-saved.at<86400000)
            setContracts(saved.rows.filter((x:unknown)=>typeof x==="string"&&/^PF_[A-Z0-9]+USD$/.test(x)).map((symbol:string)=>({symbol,price:0})));
        }catch{/* Keep the last in-memory list. */}
      }
    }
    void load();
    const timer = setInterval(load, 60000);
    return () => { alive = false; clearInterval(timer); };
  }, [open, usd, form.credentialId, version, refresh,catalogRetry]);
  const searching = usd && (!/^PF_[A-Z0-9]+USD$/.test(symbol) || (contracts.length>0 && !cached && !contracts.some(x=>x.symbol===symbol)));
  const matches = usd ? contractMatches(contracts, symbol) : [];
  function chooseSymbol(value: string) {
    setRule(undefined);
    setBars([]);
    setQuoteError("");
    change({
      symbol: value.toUpperCase().trim(), quantity: 0, price: 0,
      LONG: { ...form.LONG, low: 0, high: 0 },
      SHORT: { ...form.SHORT, low: 0, high: 0 },
    });
  }
  const c = choices.find((x) => x.id === form.credentialId);
  const first = choices[0];
  const q = !searching && rule?.symbol === symbol ? rule : undefined;
  const [clock, setClock]=useState(()=>Date.now());
  const current = q && clock-q.time<15000;
  useEffect(()=>{
    const timer=setInterval(()=>setClock(Date.now()),2000);
    return ()=>clearInterval(timer);
  },[]);
  function change(values: Partial<Plan>) {
    setForm((prev) => ({ ...prev, ...values }));
    setError("");
    setNotice("");
  }
  useEffect(() => {
    if (!form.credentialId && first) {
      const timer=setTimeout(()=>setForm(draft(grid,first)),0);
      return ()=>clearTimeout(timer);
    }
  }, [first, form.credentialId, grid]);
  useEffect(() => {
    let alive = true, pending = false;
    async function poll() {
      if (pending) return;
      pending = true;
      try {
        const data = await api<{ jobs: Job[]; online: boolean }>();
        if (alive) {
          setJobs(data.jobs);
          setListState("ready");
          setOnline(data.online);
        }
      } catch {
        if (alive) {
          setOnline(false);
          setListState("error");
        }
      } finally {
        pending = false;
        if (alive) setRefreshing(false);
      }
    }
    void poll();
    const timer = setInterval(poll, 4000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [refresh, version]);
  useEffect(() => {
    if (!open || !symbol || !form.credentialId || searching) return;
    let alive = true,
      loading = false;
    const path = "?" + new URLSearchParams({ venue, symbol });
    async function poll() {
      if (loading) return;
      loading = true;
      try {
        const { rule: r } = await api<{ rule: Rule }>(path);
        if (!alive) return;
        setQuoteError("");
        setRule(r);
        const mid = rounded(Math.round(r.price / r.tick) * r.tick);
        setForm((f) => ({
          ...f,
          quantity: f.quantity === 0 ? minimum(r) : f.quantity,
          price: f.price === 0 ? mid : f.price,
          LONG:
            f.LONG.high === 0
              ? {
                  ...f.LONG,
                  low: rounded(Math.round((mid * 0.97) / r.tick) * r.tick),
                  high: mid,
                }
              : f.LONG,
          SHORT:
            f.SHORT.high === 0
              ? {
                  ...f.SHORT,
                  low: mid,
                  high: rounded(Math.round((mid * 1.03) / r.tick) * r.tick),
                }
              : f.SHORT,
        }));
      } catch (e) {
        if (alive) {
          setRule(undefined);
          setQuoteError((e as Error).message);
        }
      } finally {
        loading = false;
      }
    }
    const timer = setInterval(poll, venue === "BINANCE_SPOT" ? 10000 : 4000);
    const start = setTimeout(() => void poll(), 250);
    const history = () =>
      api<{ bars: Bar[] }>(path + "&chart=1")
        .then((data) => {
          if (alive) setBars(data.bars ?? []);
        })
        .catch(() => {
          if (alive) setBars([]);
        });
    if (!grid) void history();
    const interval = setInterval(() => {
      if (!grid) void history();
    }, usd ? 10000 : 60000);
    return () => {
      alive = false;
      clearTimeout(start);
      clearInterval(timer);
      clearInterval(interval);
    };
  }, [symbol, venue, open, grid, form.credentialId, version, refresh, searching, usd]);
  function reset(p: Plan, job?: Job) {
    setRule(undefined);
    setBars([]);
    setQuoteError("");
    setError("");
    setNotice("");
    setEditing(job);
    setForm(p);
    setOpen(true);
  }
  function request(action: string, job?: Job) {
    setError("");
    setNotice("");
    const p = job?.config ?? form;
    try {
      if (!job) {
        if (!q || !current || !c) throw new Error("请选择账户并等待实时行情");
        validate(p, q);
        if (p.at && p.at <= Date.now())
          throw new Error("定时下单需选择未来时间");
      }
      const target = job ?? editing;
      setDialog({
        action,
        job: target,
        p,
        id: target?.id ?? Array.from(crypto.getRandomValues(new Uint8Array(18)),x=>x.toString(16).padStart(2,"0")).join(""),
      });
    } catch (e) {
      setError((e as Error).message);
    }
  }
  async function confirm() {
    if (!dialog || sending.current) return;
    const { action, id, p, job } = dialog;
    sending.current = true;
    setBusy(true);
    try {
      await api("", {
        action,
        id,
        revision: job?.revision,
        ticketId:job?.state.ticket?.id,legId:job?.state.lastAt,environment:"LIVE",
        config: p,
        confirmation: "LIVE " + p.accountId + " " + p.symbol + " " + action,
      });
      if (action === "SAVE") {
        setOpen(false);
        setEditing(undefined);
      }
      if (action === "SUBMIT") change({ at: 0 });
      setNotice(
        action === "SAVE"
          ? "网格已保存，当前暂停"
          : action === "SUBMIT"
            ? "已加入执行队列，请在下方核对交易所回报"
            : "操作已记录",
      );
      setDialog(undefined);
      reload((x) => x + 1);
    } catch (e) {
      setError((e as Error).message);
      setDialog(undefined);
      reload((x) => x + 1);
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }
  const refreshButton = (
    <TradeRefresh busy={refreshing} scope={grid ? "网格列表" : "手动下单"} onClick={() => { setRefreshing(true); reload((x) => x + 1); }} />
  );
  const qty = q
    ? grid
      ? rounded(minimum(q, q.price, true) * form.multiple)
      : form.quantity
    : 0;
  const at = form.at
    ? new Date(form.at - new Date(form.at).getTimezoneOffset() * 60000)
        .toISOString()
        .slice(0, 16)
    : "";
  const min = q
    ? minimum(q, form.type === "LIMIT" && form.price > 0 ? form.price : q.price)
    : 0;
  const message = (
    <>
      {error && (
        <p role="alert" className="td-warn">
          {error}
        </p>
      )}
      {notice && <p role="status">{notice}</p>}
    </>
  );
  const accountFields = (
    <>
      <label>
        交易币种
        <input
          list="td-symbols"
          value={symbol}
          onFocus={e=>{if(usd)e.target.select()}}
          placeholder={usd ? "搜索 BTC、AAVE 或完整合约" : "BTCUSDT"}
          onChange={(e) => chooseSymbol(e.target.value)}
          onKeyDown={(e) => {
            if (searching && e.key === "Enter") {
              e.preventDefault();
              if (matches.length === 1) chooseSymbol(matches[0].symbol);
            }
          }}
        />
        {usd && <small>{catalogError || (contracts.length ? "Kraken · " + contracts.length + " 个可交易合约" : "正在加载 Kraken 合约…")}</small>}
      </label>
      <datalist id="td-symbols">
        {(usd ? contracts.map(x => x.symbol) : symbols).map((x) => (
          <option key={x} value={x} />
        ))}
      </datalist>
      {usd && catalogError && <button type="button" onClick={()=>retryCatalog(x=>x+1)}>刷新 Kraken 合约{contracts.length>0?"（当前使用缓存）":""}</button>}
      {searching && contracts.length > 0 && (
        <div className="td-matches">
          {matches.length ? matches.slice(0, 8).map(x => (
            <button type="button" key={x.symbol} onClick={() => chooseSymbol(x.symbol)}>
              {x.symbol}{!cached && " · "+rounded(x.price)+" USD"}
            </button>
          )) : "无匹配的 Kraken USD 线性永续合约，可能暂停交易或暂缺报价"}
        </div>
      )}
      <label>
        账户
        <select
          value={form.credentialId}
          onChange={(e) => {
            const next = choices.find((x) => x.id === Number(e.target.value));
            if (next) reset({ ...draft(grid, next), name: form.name }, editing);
          }}
        >
          {!c && <option value={form.credentialId}>请选择交易子账户</option>}
          {choices.map((x) => (
            <option key={x.id} value={x.id}>
              {accounts.find((a) => a.accountId === x.accountId)?.name} ·{" "}
              {x.accountId}
            </option>
          ))}
        </select>
      </label>
      <label>
        AppKey
        <input readOnly value={c ? c.label + " · " + c.apiKeyMask : "未绑定"} />
      </label>
      {!grid && (
        <label>
          持仓模式
          <input
            readOnly
            value={
              spot
                ? "现货"
                : usd
                  ? "净持仓"
                  : !c?.positionMode
                    ? "待校验"
                    : c.positionMode === "HEDGE"
                      ? "双向"
                      : "单向"
            }
          />
        </label>
      )}
    </>
  );
  const editor = (
    <section className="panel td-panel">
      <header>
        <h2>
          {grid ? (editing ? "编辑网格" : "新增网格") : "手动下单 / 定时下单"}
        </h2>
        <span className={current ? "positive" : "muted"}>
          {current ? "行情已连接" : "等待行情"}
        </span>
        {grid && (
          <button aria-label="关闭" onClick={() => setOpen(false)}>
            ×
          </button>
        )}
      </header>
      <div className="td-fields">
        {grid && (
          <label>
            网格名称
            <input
              maxLength={48}
              placeholder="例如 ETH 日内双向网格"
              value={form.name}
              onChange={(e) => change({ name: e.target.value })}
            />
          </label>
        )}
        {accountFields}
      </div>
      <p className="td-warn">
        {venues[venue]} · {serverEnabled ? "实盘总控已开启" : "实盘总控关闭"} ·{" "}
        {c?.liveTradingEnabled
          ? "已授权实盘"
          : "未授权，请在子账号管理中校验并启用"}
        。默认由服务器轮询止盈止损，停机期间无法执行。{usd && "成交后可在仓位管理单独确认启用 Kraken 原生保护。"}
      </p>
      {quoteError && <p role="alert">{quoteError}</p>}
      <div className="td-fields">
        {grid ? (
          <>
            <Field
              label="格子数量"
              value={form.cells}
              set={(cells) => change({ cells })}
            />
            <Field
              label="每格最多触发"
              value={form.hits}
              set={(hits) => change({ hits })}
            />
            <Field
              label="创建次数"
              value={form.rounds}
              set={(rounds) => change({ rounds })}
            />
            <label>
              下单量倍数
              <select
                value={form.multiple}
                onChange={(e) => change({ multiple: +e.target.value })}
              >
                {[1, 2, 3, 4, 5].map((x) => (
                  <option value={x} key={x}>
                    {x} 倍
                  </option>
                ))}
              </select>
            </label>
          </>
        ) : (
          <>
            <Field
              label="数量"
              value={form.quantity}
              step={q?.step}
              set={(quantity) => change({ quantity })}
            />
            <label>
              类型
              <select
                value={form.type}
                onChange={(e) =>
                  change({ type: e.target.value as Plan["type"] })
                }
              >
                <option value="MARKET">市价</option>
                <option value="LIMIT">限价</option>
              </select>
            </label>
            <Field
              label="限价"
              value={form.price}
              step={q?.tick}
              set={(price) => change({ price })}
              disabled={form.type !== "LIMIT"}
            />
            <label>
              方向
              <select
                value={form.side}
                onChange={(e) =>
                  change({ side: e.target.value as Plan["side"] })
                }
              >
                <option value="LONG">{spot ? "买入" : "做多"}</option>
                {!spot && <option value="SHORT">做空</option>}
              </select>
            </label>
          </>
        )}
      </div>
      <p className="td-hint">
        {usd ? "标记价" : "最新价"} {fmt(q?.price)} · 最小数量 {fmt(min)} · 步长 {fmt(q?.step)} ·
        预计名义价值{" "}
        {fmt(
          q ? qty * (form.type === "LIMIT" ? form.price : q.price) : undefined,
        )}{" "}
        {usd ? "USD" : "USDT"}
        {!grid && q && (
          <button
            onClick={() =>
              change({
                quantity: up(Math.max(min, form.quantity || 0), q.step),
                price: up(form.price || q.price, q.tick),
              })
            }
          >
            校正数量与价格
          </button>
        )}
      </p>
      <div className="td-fields">
        <Field
          label="杠杆"
          value={form.leverage}
          set={(leverage) => change({ leverage })}
          disabled={spot || usd}
        />
        <label>
          保证金模式
          <select
            disabled={spot || usd}
            value={form.margin}
            onChange={(e) =>
              change({ margin: e.target.value as Plan["margin"] })
            }
          >
            <option value="CROSSED">
              {spot ? "无杠杆" : usd ? "沿用 Flex 设置" : "全仓"}
            </option>
            <option value="ISOLATED">逐仓</option>
          </select>
        </label>
        <Field
          label="止盈比例 %"
          value={form.take}
          disabled={form.split}
          set={(take) => change({ take })}
        />
        <Field
          label="止损比例 %"
          value={form.stop}
          set={(stop) => change({ stop })}
        />
        <Field
          label={"单笔名义上限 " + (usd ? "USD" : "USDT")}
          value={form.cap}
          set={(cap) => change({ cap })}
        />
        <label className="td-toggle">
          分批止盈
          <input
            role="switch"
            type="checkbox"
            checked={form.split}
            onChange={(e) => change({ split: e.target.checked, trail: false })}
          />
        </label>
      </div>
      {form.split && (
        <>
          <div className="td-fields">
            <Field
              label="起始止盈 %"
              value={form.start}
              set={(start) => change({ start })}
            />
            <Field
              label="结束止盈 %"
              value={form.end}
              set={(end) => change({ end })}
            />
            <Field
              label="止盈格数"
              value={form.parts}
              set={(parts) => change({ parts })}
            />
            {grid && (
              <label className="td-toggle">
                最后格回撤
                <input
                  type="checkbox"
                  role="switch"
                  checked={form.trail}
                  onChange={(e) => change({ trail: e.target.checked })}
                />
              </label>
            )}
            {form.trail && (
              <Field
                label="回撤盈利 %"
                value={form.floor}
                set={(floor) => change({ floor })}
              />
            )}
          </div>
          <p className="td-hint">
            {form.parts >= 2 && form.parts <= 100
              ? targets(form)
                  .map((x) => fmt(x) + "%")
                  .join(" → ")
              : "请填写 2–100 格"}
            。每格平一份，末格平余量。
            {form.trail && "进入最后一格后回落至设定盈利率也会平仓。"}
          </p>
        </>
      )}
      {grid ? (
        (["LONG", "SHORT"] as const)
          .filter((side) => !spot || side === "LONG")
          .map((side) => {
            const b = form[side],
              label = side === "LONG" ? "做多" : "做空";
            const patch = (x: Partial<Band>) =>
              change({ [side]: { ...b, ...x } });
            return (
              <fieldset key={side}>
                <legend>{label}区间</legend>
                <label className="td-toggle">
                  启用{label}
                  <input
                    role="switch"
                    type="checkbox"
                    checked={b.enabled}
                    onChange={(e) => patch({ enabled: e.target.checked })}
                  />
                </label>
                {b.enabled && (
                  <div className="td-fields">
                    <Field
                      label="下限价格"
                      value={b.low}
                      step={q?.tick}
                      set={(low) => patch({ low })}
                    />
                    <Field
                      label="上限价格"
                      value={b.high}
                      step={q?.tick}
                      set={(high) => patch({ high })}
                    />
                    <Field
                      label="平移最小比例 %"
                      value={b.minShift}
                      step={0.1}
                      set={(minShift) => patch({ minShift })}
                    />
                    <Field
                      label="平移最大比例 %"
                      value={b.maxShift}
                      step={0.1}
                      set={(maxShift) => patch({ maxShift })}
                    />
                  </div>
                )}
              </fieldset>
            );
          })
      ) : (
        <label className="td-time">
          定时下单 · 留空立即执行
          <input
            type="datetime-local"
            value={at}
            onChange={(e) =>
              change({
                at: e.target.value ? new Date(e.target.value).getTime() : 0,
              })
            }
          />
        </label>
      )}
      {grid && (
        <p className="td-hint">
          价格下穿做多、上穿做空。每次只触发最近一格，平仓后再开下一笔。满格后重建，多区间下移、空区间上移，平移比例由最小值逐轮增至最大值。
        </p>
      )}
      {message}
      <footer>
        {grid ? (
          <button onClick={() => setOpen(false)}>取消</button>
        ) : (
          refreshButton
        )}
        <button
          className="primary-btn"
          disabled={
            !current ||
            !c ||
            busy ||
            (!grid && (!online || !serverEnabled || !c.liveTradingEnabled))
          }
          onClick={() => request(grid ? "SAVE" : "SUBMIT")}
        >
          {grid ? "保存" : "下单"}
        </button>
      </footer>
    </section>
  );

  const list = jobs.filter((j) => j.config.mode === (grid ? "GRID" : "MANUAL"));
  const labels: Record<string, string> = {
    START: "启动网格",
    SUBMIT: "提交实盘订单",
    PAUSE: "暂停开仓",
    CANCEL: "撤销委托",
    DELETE: "删除计划",
    SAVE: "保存网格",
    CLOSE: "市价平仓",
  };
  const heads = grid
    ? [
        "网格名称",
        "币种",
        "账户 / AppKey",
        "状态",
        "格子数",
        "每格最多触发",
        "创建进度",
        "下单量倍数",
        "做多区间",
        "做空区间",
      ]
    : [
        "交易币种",
        "账户 / AppKey",
        "状态",
        "方向 / 类型",
        "委托数量",
        "执行时间",
      ];
  const chart = bars.filter(
    (b) => new Date(b.time).toDateString() === new Date().toDateString(),
  );
  const max = Math.max(1, ...chart.map((x) => x.volume));
  return (
    <div className="work-page td-page">
      {!grid && editor}
      {!grid && (
        <section className="panel td-panel">
          <header>
            <h2>币种行情</h2>
            <small>{q ? date(q.time) : "等待报价"}</small>
          </header>
          <div className="td-fields">
            {[
              ["合约 / 交易对", symbol],
              [usd ? "标记价格" : "最新价格", fmt(q?.price)],
              ["24 小时最高 / 最低", fmt(q?.high) + " / " + fmt(q?.low)],
              ["最小下单量", fmt(min)],
            ].map(([a, b]) => (
              <div key={a}>
                <small>{a}</small>
                <h3>{b}</h3>
              </div>
            ))}
          </div>
          <h3>今日 30 分钟走势</h3>
          {chart.length ? (
            <>
              <p>橙线 · 收盘价　{!usd && "绿线 · 持仓价值　"}蓝柱 · 成交量</p>
              <svg
                role="img"
                aria-label="今日三十分钟行情"
                viewBox={
                  "0 0 " + Math.max(300, chart.length * 20 + 12) + " 210"
                }
                style={{ width: "100%", maxHeight: 300 }}
              >
                {[20, 60, 100, 140, 180].map((y) => (
                  <line
                    key={y}
                    x1="0"
                    x2="100%"
                    y1={y}
                    y2={y}
                    stroke="#8393ad"
                    opacity=".2"
                  />
                ))}
                {chart.map((b, i) => (
                  <g key={b.time}>
                    <rect
                      x={i * 20 + 5}
                      width={14}
                      rx={3}
                      height={(b.volume / max) * 158}
                      y={180 - (b.volume / max) * 158}
                      fill="#76aafa"
                      opacity=".65"
                    >
                      <title>
                        {date(b.time) +
                          " · 价格 " +
                          fmt(b.close) +
                          " · 成交量 " +
                          fmt(b.volume) +
                          " · 持仓价值 " +
                          fmt(b.interest)}
                      </title>
                    </rect>
                    {i % 4 === 0 && (
                      <text
                        x={i * 20}
                        y="202"
                        fontSize="10"
                        fill="currentColor"
                      >
                        {new Date(b.time).toTimeString().slice(0, 5)}
                      </text>
                    )}
                  </g>
                ))}
                {chartLine(chart, "close", "#ed940c")}
                {chartLine(chart, "interest", "#0db28d")}
              </svg>
            </>
          ) : (
            <p>暂无该市场的 30 分钟历史数据</p>
          )}
        </section>
      )}
      <section className="panel td-panel">
        <header>
          <h2>{grid ? "网格自动下单" : "手动下单记录"}</h2>
          <span className="trade-state" data-tone={listState !== "ready" ? "pending" : online ? "ok" : "error"}>
            {listState === "loading" ? "同步中…" : listState === "error" ? "执行器状态未知" : online ? "执行器在线" : "执行器离线"}
          </span>
          {refreshButton}
          {grid && (
            <button
              className="primary-btn"
              onClick={() => reset(draft(true, first))}
            >
              ＋ 新增网格
            </button>
          )}
        </header>
        {grid && (
          <p className="td-warn">
            触发时按交易所最低名义价值与 5 计价单位的较大值计算，预留 2%
            后向上对齐步长，再乘倍数。暂停只阻止新开仓。
          </p>
        )}
        {grid && !open && message}
        {listState === "error" && <p role="alert" className="td-warn">列表刷新失败，已有记录可能过期。请刷新核对后再操作。</p>}
        <div className="td-scroll" role="region" aria-label={grid ? "网格列表" : "手动委托列表"} tabIndex={0}>
          <table>
            <thead>
              <tr>
                {[
                  ...heads,
                  "杠杆 / 保证金",
                  "止盈 / 止损",
                  "分批止盈",
                  "累计触发",
                  "最近触发",
                  "最近错误",
                  "操作",
                ].map((x) => (
                  <th key={x}>{x}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {list.map((job) => {
                const { config: p, state: s, id } = job;
                const realized=deskGross(job);
                const other = grid && s.paused && !s.done && !s.leg && !s.ticket
                  ? jobs.find(x=>x.active && x.id!==id && x.config.accountId===p.accountId && x.config.symbol===p.symbol && !shareable(p,x))
                  : undefined;
                const conflict = other ? "同账户 "+p.symbol+" 已有"+(other.config.mode==="MANUAL"?"手动":"网格")+
                  (other.state.leg ? (other.state.leg.side==="LONG"?"多仓 ":"空仓 ")+fmt(other.state.leg.left) : "活动计划")+
                  "，请核对仓位与挂单，或更换账户或合约" : "";
                const account = (
                  <td>
                    {p.accountId}
                    <small>
                      {credentials.find((x) => x.id === p.credentialId)
                        ?.label ?? "凭据已移除"}
                    </small>
                  </td>
                );
                const state = (
                  <td>
                    <span
                      className="trade-state"
                      data-tone={s.error ? "error" : s.ticket ? "pending" : s.paused || s.done ? "neutral" : "ok"}
                    >
                      {status(s)}
                    </span>
                    {p.venue==="KRAKEN_FUTURES" && realized!=null && <small className={realized>0?"position-gain":realized<0?"position-loss":""}>已实现毛盈亏 {realized} USD</small>}
                    {s.leg && (
                      <small>
                        {s.leg.side === "LONG" ? "多" : "空"} · 剩余{" "}
                        {fmt(s.leg.left)} @ {fmt(s.leg.price)}
                      </small>
                    )}
                    {s.ticket && (
                      <small>
                        已成交 {fmt(s.ticket.filled)} / {fmt(s.ticket.size)}
                      </small>
                    )}
                  </td>
                );
                return (
                  <tr key={id}>
                    {grid && <td>{p.name}</td>}
                    <td>
                      {p.symbol}
                      <small>{venues[p.venue]}</small>
                    </td>
                    {account}
                    {state}
                    {grid ? (
                      <>
                        <td>{p.cells}</td>
                        <td>{p.hits}</td>
                        <td>
                          {s.round} / {p.rounds}
                        </td>
                        <td>{p.multiple} 倍</td>
                        <td>{bandText(p.LONG)}</td>
                        <td>{bandText(p.SHORT)}</td>
                      </>
                    ) : (
                      <>
                        <td>
                          {p.side === "LONG" ? "买入" : "卖出"} ·{" "}
                          {p.type === "MARKET" ? "市价" : fmt(p.price)}
                        </td>
                        <td>{fmt(p.quantity)}</td>
                        <td>{p.at ? date(p.at) : "立即"}</td>
                      </>
                    )}
                    <td>
                      {p.leverage}x /{" "}
                      {p.venue === "BINANCE_USDM"
                        ? p.margin === "CROSSED"
                          ? "全仓"
                          : "逐仓"
                        : p.venue === "KRAKEN_FUTURES"
                          ? "Flex"
                          : "现货"}
                    </td>
                    <td>
                      {p.split ? "分批" : p.take + "%"} / {p.stop}%
                    </td>
                    <td>
                      {p.split
                        ? p.start +
                          "% ~ " +
                          p.end +
                          "% / " +
                          p.parts +
                          " 格" +
                          (p.trail ? " / 末格回撤 " + p.floor + "%" : "")
                        : "—"}
                    </td>
                    <td>{s.total}</td>
                    <td>{date(s.lastAt)}</td>
                    <td>{conflict || s.error || "—"}</td>
                    <td>
                      {!s.leg && !s.ticket && (s.paused || s.done) && (
                        <>
                          {grid && (
                            <button onClick={() => reset(p, job)}>编辑</button>
                          )}
                          {grid && !s.done && (
                            <button
                              title={conflict || undefined}
                              disabled={
                                !!other ||
                                !online ||
                                !serverEnabled ||
                                !credentials.find(
                                  (x) => x.id === p.credentialId,
                                )?.liveTradingEnabled
                              }
                              onClick={() => request("START", job)}
                            >
                              {other ? "合约占用" : "启动"}
                            </button>
                          )}
                          <button
                            className="negative"
                            onClick={() => request("DELETE", job)}
                          >
                            删除
                          </button>
                        </>
                      )}
                      {!s.done && !s.paused && (
                        <button onClick={() => request("PAUSE", job)}>
                          {grid ? "暂停" : "停止开仓"}
                        </button>
                      )}
                      {s.ticket && !s.ticket.close && !s.ticket.cancel && (
                        <button onClick={() => request("CANCEL", job)}>
                          撤单
                        </button>
                      )}
                      {s.leg && !s.ticket && (
                        <button onClick={() => request("CLOSE", job)}>
                          平仓
                        </button>
                      )}
                      <button onClick={() => expand(expanded === id ? "" : id)}>
                        明细
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        {listState === "ready" && !list.length && (
          <p className="td-empty">{grid ? "暂无网格配置" : "暂无委托记录"}</p>
        )}
        {list
          .filter((x) => x.id === expanded)
          .map(({ id, state: s }) => (
            <div key={id} className="td-hint">
              <strong>订单明细 · {id}</strong>
              {s.ticket && (
                <p>
                  待核对 {s.ticket.id} /{" "}
                  {s.ticket.exchangeId ?? "尚未收到交易所订单号"}
                </p>
              )}
              {!Array.isArray(s.history) ? <p role="alert">历史回报暂不可用</p> : !s.history.length && !s.ticket && <p>暂无回报</p>}
              {Array.isArray(s.history) && s.history.map((x) => (
                <p key={x.id}>
                  {date(x.time)} · {x.close ? "平仓" : "开仓"} · {x.id} ·{" "}
                  {x.status} · {fmt(x.size)} @ {fmt(x.price)}
                </p>
              ))}
            </div>
          ))}
      </section>
      {grid && open && (
        <div
          className="td-shade"
          role="dialog"
          aria-modal="true"
          aria-label="网格配置"
        >
          {editor}
        </div>
      )}
      {dialog && (
        <div
          className="td-shade"
          role="dialog"
          aria-modal="true"
          aria-label="确认操作"
        >
          <section className="panel td-confirm">
            <h2>确认{labels[dialog.action]}？</h2>
            <p>
              {venues[dialog.p.venue]} · {dialog.p.accountId} ·{" "}
              {dialog.p.symbol}
            </p>
            <p>
              {grid
                ? dialog.p.name +
                  " · " +
                  dialog.p.cells +
                  " 格 · " +
                  dialog.p.multiple +
                  " 倍"
                : (dialog.p.side === "LONG" ? "买入" : "卖出") +
                  " " +
                  fmt(dialog.p.quantity) +
                  " · " +
                  (dialog.p.type === "LIMIT"
                    ? "限价 " + dialog.p.price
                    : "市价") +
                  " · " +
                  (dialog.p.at ? date(dialog.p.at) : "立即")}
            </p>
            {dialog.p.venue==="KRAKEN_FUTURES" && ["SUBMIT","START"].includes(dialog.action) && <p>同合约可共享一份手动市价计划与一份同向网格。共享时按计划独立记账，反向开仓信号跳过，仅由服务器止盈止损。</p>}
            {["SUBMIT", "START", "SAVE"].includes(dialog.action) && (
              <>
                {grid && (
                  <p>
                    做多 {bandText(dialog.p.LONG)} · 做空{" "}
                    {bandText(dialog.p.SHORT)} · 每格 {dialog.p.hits} 次，共{" "}
                    {dialog.p.rounds} 轮
                  </p>
                )}
                <p>
                  {dialog.p.leverage}x ·{" "}
                  {dialog.p.margin === "ISOLATED"
                    ? "逐仓"
                    : dialog.p.venue === "BINANCE_USDM"
                      ? "全仓"
                      : "账户默认"}{" "}
                  · 单笔上限 {dialog.p.cap}{" "}
                  {dialog.p.venue === "KRAKEN_FUTURES" ? "USD" : "USDT"}
                </p>
                <p>
                  止盈 {targets(dialog.p).join(" / ")}%　止损 {dialog.p.stop}%
                </p>
              </>
            )}
            <p className="td-warn">
              {dialog.action === "SAVE"
                ? "仅保存，需另行启动。编辑将重置本轮进度。"
                : dialog.action === "PAUSE"
                  ? "停止开仓，不撤已有委托，继续监控持仓。"
                  : dialog.action === "DELETE"
                    ? "删除后将从列表移除。"
                    : "这是实盘操作，可能产生真实成交和费用。请核对账户、方向和数量。"}
            </p>
            <footer>
              <button disabled={busy} onClick={() => setDialog(undefined)}>
                取消
              </button>
              <button disabled={busy} className="primary-btn" onClick={confirm}>
                {busy ? "处理中…" : "确认" + labels[dialog.action]}
              </button>
            </footer>
          </section>
        </div>
      )}
    </div>
  );
}
