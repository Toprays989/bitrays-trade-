// One public feed per server process. No private data enters this cache.
const origin = "https://futures.kraken.com";
const api = origin + "/derivatives/api/v3/";
const period = 1800000;
export function marketDesk(privateTransport) {
  const cache = new Map(),
    pending = new Map(),
    active = new Map();
  let socket,
    timer,
    retry = 0,
    failures = 0,
    last = 0,
    ping = 0,
    blocked = 0,
    budget = [];
  const pause = (ms) => Math.max(blocked, Date.now() + ms);
  async function read(key, url, ttl) {
    const now = Date.now(),
      hit = cache.get(key);
    if (hit && hit.until > now) return hit;
    if (pending.has(key)) return pending.get(key);
    budget = budget.filter((t) => now - t < 60000);
    if (now < blocked || budget.length >= 20 || pending.size >= 4)
      throw Error("public throttle");
    budget.push(now);
    const task = (async () => {
      const response = await fetch(url, {
        redirect: "error",
        signal: AbortSignal.timeout(8500),
      });
      if (response.status === 429 || response.status === 503) {
        const wait = response.headers.get("retry-after");
        blocked = pause(
          Math.max(
            60000,
            Number(wait) * 1000 || Date.parse(wait) - Date.now() || 0,
          ),
        );
      }
      if (!response.ok) throw Error("market unavailable");
      const data = await response.json();
      if (
        !(key.startsWith("bars:")
          ? Array.isArray(data.candles)
          : data.result === "success" &&
            Array.isArray(data[key]) &&
            data[key].length)
      )
        throw Error("invalid market data");
      const value = { data, time: now, until: now + ttl };
      cache.set(key, value);
      return value;
    })()
      .catch((e) => {
        blocked = pause(15000);
        throw e;
      })
      .finally(() => pending.delete(key));
    pending.set(key, task);
    return task;
  }
  const instruments = () => read("instruments", api + "instruments", 900000);
  function send(event, feed, product_ids) {
    if (socket?.readyState === 1)
      socket.send(JSON.stringify({ event, feed, product_ids }));
  }
  function disconnect(ws) {
    if (socket !== ws) return;
    socket = undefined;
    retry =
      Date.now() +
      Math.min(120000, 5000 * 2 ** Math.min(failures++, 5)) +
      Math.random() * 2000;
    for (const [symbol, item] of active) {
      const bars = cache.get("bars:" + symbol);
      if (bars)
        bars.until = Math.min(
          bars.until,
          Math.max(Date.now(), bars.time + 60000),
        );
      item.seq = -1;
      item.seed = undefined;
      item.sub = false;
      item.trades = false;
      item.quote = null;
      item.bar = null;
    }
    ws.close();
  }
  function tick() {
    const now = Date.now();
    if (now - last > 45000 && socket) disconnect(socket);
    const add = [],
      trades = [],
      drop = [],
      stop = [];
    for (const [symbol, item] of active) {
      if (now - item.touch > 120000) {
        if (item.sub) drop.push(symbol);
        if (item.trades) stop.push(symbol);
        active.delete(symbol);
        cache.delete("bars:" + symbol);
        continue;
      }
      if (!item.sub) add.push(symbol);
      if (item.chart && !item.trades) trades.push(symbol);
    }
    if (!active.size) {
      clearInterval(timer);
      timer = null;
      const ws = socket;
      socket = null;
      ws?.close();
      return;
    }
    if (!socket && now >= retry && now >= blocked) {
      last = now;
      const ws = (socket = new WebSocket("wss://futures.kraken.com/ws/v1"));
      ws.onclose = ws.onerror = () => disconnect(ws);
      ws.onmessage = ({ data }) => {
        if (socket !== ws) return;
        let m;
        try {
          m = JSON.parse(data);
        } catch {
          return;
        }
        if (m.event === "error") {
          disconnect(ws);
          return;
        }
        last = Date.now();
        const item = active.get(m.product_id);
        if (
          !item ||
          !Number.isFinite(m.time) ||
          m.time > last + 3000 ||
          last - m.time > 15000
        )
          return;
        if (
          m.feed === "ticker" &&
          m.markPrice > 0 &&
          m.time >= (item.quote?.time ?? 0)
        ) {
          failures = 0;
          item.quote = {
            symbol: m.product_id,
            time: m.time,
            markPrice: m.markPrice,
            high24h: m.high,
            low24h: m.low,
            suspended: m.suspended !== false,
            postOnly: m.post_only === true,
          };
        }
        if (
          m.feed === "trade" &&
          item.chart &&
          m.price > 0 &&
          m.qty > 0 &&
          Number.isFinite(m.seq)
        ) {
          if (m.seq <= item.seq) return;
          item.seq = m.seq;
          const time = Math.floor(m.time / period) * period;
          if (!item.bar || item.bar.time < time)
            item.bar = {
              time,
              open: m.price,
              close: m.price,
              high: m.price,
              low: m.price,
              volume: 0,
            };
          const b = item.bar;
          if (b.time !== time) return;
          b.close = m.price;
          b.high = Math.max(b.high, m.price);
          b.low = Math.min(b.low, m.price);
          b.volume += m.qty;
        }
      };
    }
    if (socket?.readyState !== 1) return;
    if (now - ping > 25000) {
      socket.send(JSON.stringify({ event: "ping" }));
      ping = now;
    }
    if (drop.length) send("unsubscribe", "ticker", drop);
    if (stop.length) send("unsubscribe", "trade", stop);
    if (add.length) {
      send("subscribe", "ticker", add);
      for (const s of add) active.get(s).sub = true;
    }
    if (trades.length) {
      send("subscribe", "trade", trades);
      for (const s of trades) active.get(s).trades = true;
    }
  }
  function watch(symbol, chart) {
    let item = active.get(symbol);
    if (!item) {
      if (active.size >= 64) throw Error("watch limit");
      item = { seq: -1 };
      active.set(symbol, item);
    }
    item.touch = Date.now();
    if (chart) item.chart = true;
    if (!timer) {
      timer = setInterval(tick, 2000);
      timer.unref();
      tick();
    }
    return item;
  }
  let refresh;
  return async (request) => {
    const url = request.url;
    if (
      request.method !== "GET" ||
      ![api + "instruments", api + "tickers"].includes(url)
    )
      return privateTransport(request);
    try {
      const rules = await instruments();
      if (!refresh) {
        refresh = setInterval(() => void instruments().catch(() => {}), 901000);
        refresh.unref();
      }
      if (url === api + "instruments") return Response.json(rules.data);
      const symbol = request.headers.get("x-desk-symbol");
      const chart = request.headers.get("x-desk-chart") === "1";
      if (
        symbol &&
        (!/^PF_[A-Z0-9]+USD$/.test(symbol) ||
          !rules.data.instruments.some(
            (x) => x.symbol === symbol && x.tradeable,
          ))
      )
        return new Response(null, { status: 400 });
      const item = symbol && watch(symbol, chart);
      if (chart && item) {
        const key = "bars:" + symbol;
        const now = Date.now(),
          start = Math.floor(now / period) * period;
        const history = await read(
          key,
          origin +
            "/api/charts/v1/trade/" +
            symbol +
            "/30m?from=" +
            Math.floor((now - 86400000) / 1000),
          Math.max(60000, start + period + 5000 - now),
        );
        const rows = history.data.candles.map((b) => ({
          time: Number(b.time),
          open: +b.open,
          high: +b.high,
          low: +b.low,
          close: +b.close,
          volume: +b.volume,
        }));
        const tail = rows.at(-1);
        if (tail?.time === start && item.seed !== history.time) {
          item.bar = { ...tail };
          item.seed = history.time;
        }
        if (item.bar && item.bar.time >= start) {
          if (item.bar.time === tail?.time) rows.pop();
          rows.push(item.bar);
        }
        return Response.json({ bars: rows.slice(-48) });
      }
      if (item?.quote && Date.now() - item.quote.time < 12000)
        return Response.json({
          result: "success",
          tickers: [item.quote],
          time: item.quote.time,
        });
      const snapshot = await read("tickers", api + "tickers", 60000);
      if (symbol && Date.now() - snapshot.time >= 12000) {
        for (let i = 0; i < 20; i++) {
          if (item.quote && Date.now() - item.quote.time < 12000)
            return Response.json({
              result: "success",
              tickers: [item.quote],
              time: item.quote.time,
            });
          await new Promise((resolve) => setTimeout(resolve, 250));
        }
        throw Error("stale");
      }
      return Response.json({
        result: "success",
        time: snapshot.time,
        tickers: snapshot.data.tickers.filter(
          (x) => !symbol || x.symbol === symbol,
        ),
      });
    } catch {
      return new Response(null, { status: 503 });
    }
  };
}
