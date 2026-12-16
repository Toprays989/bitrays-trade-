export function createFundingHistoryCache(load, now = Date.now) {
  const cache = new Map();
  return async (symbol, start, end) => {
    if (!/^[A-Z0-9]{2,25}USDT$/.test(symbol) || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start <= 0 || end < start || end - start > 7 * 86400000 || end > now() + 2000) throw Error('资金费历史查询范围无效');
    const rows = [];
    for (let day = Math.floor(start / 86400000) * 86400000; day <= end; day += 86400000) {
      const key = `${symbol}:${day}`;
      let entry = cache.get(key);
      if (!entry || entry.expires <= now()) {
        for (const [k, v] of cache) if (v.expires <= now()) cache.delete(k);
        while (cache.size >= 256) cache.delete(cache.keys().next().value);
        const ttl=day+86399999<now()-3600000?21600000:300000;
        entry = { expires: ttl===300000?Math.min(now()+ttl,Math.floor(now()/3600000)*3600000+3600000):now()+ttl, value: Promise.resolve().then(() => load(symbol, day, day + 86399999)) };
        cache.set(key, entry);
      }
      try {
        const data = await entry.value;
        if (!Array.isArray(data) || data.length >= 200 || data.some(r => r.symbol !== symbol || !Number.isFinite(Number(r.fundingRate)) || !Number.isSafeInteger(r.fundingTime) || r.fundingTime < day || r.fundingTime > day + 86399999 || !(Number(r.markPrice) > 0))) throw Error('资金费历史不完整，不能归属');
        rows.push(...data.filter(r => r.fundingTime >= start && r.fundingTime <= end));
      } catch (error) { if (cache.get(key) === entry) cache.delete(key); throw error; }
    }
    return rows;
  };
}
