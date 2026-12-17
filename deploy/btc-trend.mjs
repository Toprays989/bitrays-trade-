/** Rolling BTC mark returns from a continuous public feed. Discard history on a gap. */
export function createBtcTrend() {
  const samples=[];
  return {
    record(at,price,receivedAt) {
      if (!Number.isFinite(at)||!(price>0)||!Number.isFinite(price)||Math.abs(receivedAt-at)>5000)return;
      const last=samples.at(-1);
      if(last && at<=last.at)return;
      if(last && at-last.at>5000)samples.length=0;
      samples.push({at,price});
      while(samples.length && at-samples[0].at>905000)samples.shift();
    },
    read(now) {
      const last=samples.at(-1);
      if(!last||Math.abs(now-last.at)>5000)return null;
      function change(minutes){
        const target=last.at-minutes*60000;
        const base=samples.findLast(s=>s.at<=target);
        return base && target-base.at<=5000?(last.price/base.price-1)*100:null;
      }
      return {at:last.at,m1:change(1),m5:change(5),m15:change(15)};
    },
  };
}
