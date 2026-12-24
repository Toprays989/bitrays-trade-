import http from "node:http";

const durations = { "1m": 60000, "5m": 300000, "15m": 900000, "1h": 3600000 };
const series = new Map();
let socket, subscribed = new Set(), retryAt = 0, warming = false, lastFrame = 0;
function merge(entry, row, fromStream) {
  const [openTime,open,high,low,close,volume,closeTime,quoteVolume] = row.map(Number);
  if (!Number.isSafeInteger(openTime) || openTime % durations[entry.interval] ||
      closeTime !== openTime + durations[entry.interval] - 1 ||
      ![open, high, low, close].every(n => Number.isFinite(n) && n > 0) ||
      ![volume, quoteVolume].every(n => Number.isFinite(n) && n >= 0)) return;
  const previous = entry.rows.get(openTime);
  // Volume is cumulative within a bar. A reconnect snapshot can complete a
  // missed close, but neither an older snapshot nor a delayed frame may rewind it.
  if (previous && (volume < previous.volume ||
      (!fromStream && volume === previous.volume && entry.streamTimes.has(openTime)))) return;
  entry.rows.set(openTime, {openTime, open, high, low, close, volume, quoteVolume});
  if (fromStream) entry.streamTimes.add(openTime);
  while (entry.rows.size > entry.limit) {
    const oldest = Math.min(...entry.rows.keys());
    entry.rows.delete(oldest); entry.streamTimes.delete(oldest);
  }
}
function tick() {
  const now = Date.now();
  for (const [key,entry] of series) {
    if (now-entry.used > 300000) series.delete(key);
    else if (entry.seedDue === Infinity && now - Math.max(entry.eventTime, entry.checkedAt || 0) > 60000) entry.seedDue = 0;
  }
  if (!series.size) { socket?.close();return; }
  if (!socket && now >= retryAt) {
    const ws = new WebSocket("wss://fstream.binance.com/market/stream");
    socket = ws; subscribed = new Set(); lastFrame = now;
    ws.onmessage = event => {
      if (socket !== ws) return;
      let msg;
      try { msg = JSON.parse(event.data); } catch { return; }
      lastFrame = Date.now();
      const k = (msg.data ?? msg).k;
      if (!k) return;
      const entry = series.get(k.s + ":" + k.i);
      if (!entry || Number(msg.E ?? msg.data?.E) < entry.eventTime) return;
      if (entry.lastOpen && k.t > entry.lastOpen + durations[k.i]) entry.seedDue = 0;
      merge(entry,[k.t,k.o,k.h,k.l,k.c,k.v,k.T,k.q],true);
      entry.lastOpen = k.t; entry.eventTime = Number(msg.E ?? msg.data?.E) || lastFrame;
    };
    ws.onerror = () => ws.close();
    ws.onclose = () => { if (socket === ws) { socket = null; retryAt = Date.now()+2000; for (const e of series.values()) e.seedDue=0; } };
  }
  if (socket && now-lastFrame > 45000) socket.close();
  if (socket?.readyState === WebSocket.OPEN) {
    const wanted = new Set([...series.values()].map(e => e.symbol.toLowerCase()+"@kline_"+e.interval));
    function send(method, names) { if (names.length) socket.send(JSON.stringify({method,params:names,id:now})); }
    send("UNSUBSCRIBE",[...subscribed].filter(s=>!wanted.has(s)));
    send("SUBSCRIBE",[...wanted].filter(s=>!subscribed.has(s)));
    subscribed=wanted;
  }
  const entry = [...series.values()].find(e => e.seedDue <= now);
  if (!warming && entry) {
    warming = true; entry.seedDue = now+60000;
    const q = new URLSearchParams({symbol:entry.symbol,interval:entry.interval,limit:String(entry.limit)});
    const limit=entry.limit;
    fetch("http://binance-proxy:3100/live/fapi/v1/klines?"+q,{signal:AbortSignal.timeout(5000)})
      .then(async r => { if(!r.ok) return; const rows=await r.json(); if(!Array.isArray(rows)||!rows.length)return;
        for (const row of rows) merge(entry,row,false);
        entry.checkedAt = now;
        if (entry.rows.size) entry.snapshotAt = now;
        if(entry.limit===limit && entry.seedDue>now) entry.seedDue=Infinity;
      }).catch(()=>{}).finally(()=>{warming=false;});
  }
}
setInterval(tick,500).unref();
http.createServer((req,res)=>{
  const url=new URL(req.url,"http://cache");
  res.setHeader("content-type","application/json");
  if (url.pathname==="/health") return res.end('{"ok":true}');
  const symbol=url.searchParams.get("symbol"), interval=url.searchParams.get("interval"), limit=Number(url.searchParams.get("limit")||240);
  if (req.method!=="GET" || url.pathname!=="/klines" || !/^[A-Z0-9]{2,30}USDT$/.test(symbol) ||
      !Object.hasOwn(durations,interval) || !Number.isInteger(limit) || limit<1 || limit>1440) {res.writeHead(400);return res.end("{}");}
  const key=symbol+":"+interval;
  if (!series.has(key)) {
    if (series.size>=96) {res.writeHead(503);return res.end("{}");}
    series.set(key,{symbol,interval,limit,rows:new Map(),streamTimes:new Set(),eventTime:0,seedDue:0});
  }
  const entry=series.get(key); entry.used=Date.now();
  if(entry.limit<limit){entry.limit=limit;entry.seedDue=0;}
  const tail=url.searchParams.get("tail")==="1" && entry.seedDue===Infinity;
  res.end(JSON.stringify({symbol,interval,receivedAt:entry.eventTime,snapshotAt:entry.snapshotAt ?? 0,source:"SYSTEM_KLINE_CACHE",partial:tail,
    candles:[...entry.rows.values()].sort((a,b)=>a.openTime-b.openTime).slice(-(tail?2:limit))}));
}).listen(3115,"0.0.0.0");
