/** Paired quote observations only. Never reserves funds or submits exchange orders. */
export class PaperLimitStudy {
  constructor() {
    this.pending = [];
    this.groups = new Map();
  }

  observe(at, quotes) {
    this.quotes = new Map((quotes ?? []).filter(q => q[2] <= at && at-q[2] <= 2000 &&
      q[3] > 0 && q[5] >= q[3] && q[4] >= 0 && q[6] >= 0).map(q => [q[0],q]));
    this.pending = this.pending.filter(order => {
      const quote = this.quotes.get(order.symbol);
      if (at > order.deadline) {
        if (order.lastSeen < order.deadline-5000) order.incomplete=true;
        const stats=order.stats;
        if (order.incomplete) stats.unknown++;
        else if (order.left === order.size) stats.missed++;
        else if (order.left > 0) stats.partial++;
        else stats.full++;
        return false;
      }
      if (!quote || quote[1] <= order.update || quote[2] <= order.started) return true;
      if (at-order.lastSeen>5000) order.incomplete=true;
      order.lastSeen=at;
      order.update=quote[1];
      const price=order.buy?quote[5]:quote[3],size=order.buy?quote[6]:quote[4];
      // Require the opposite quote to trade through the level. A touch alone cannot prove a fill.
      if (order.buy?price<order.limit:price>order.limit) {
        order.left=Math.max(0,order.left-size);
        if (order.left<order.size*1e-10) {
          if(order.incomplete)order.stats.unknown++;else order.stats.full++;
          return false;
        }
      }
      return true;
    });
  }

  start(kind,symbol,buy,size,at,structure,box) {
    const q=this.quotes?.get(symbol);
    if(!q || !(size>0))return;
    const levels=[0,5,10,20,30].map(offset=>({
      label:String(offset),price:(buy?q[3]:q[5])*(1+(buy?-1:1)*offset/10000),
    }));
    if(kind==="entry" && Number.isFinite(structure) && structure>0 &&
       (buy?structure<=q[3]:structure>=q[5]))levels.push({label:"closed15m",price:structure});
    if(kind==="entry" && box && box.high>box.low){
      const width=box.high-box.low;
      for(const fraction of [0,0.1,0.25]){
        const price=buy?box.low+width*fraction:box.high-width*fraction;
        const label="box45m_"+Math.round(fraction*100);
        // A passive entry must still be on the valid side of the original signal.
        if(buy?price<=structure:price>=structure){
          const key="entry_"+label;
          const stats=this.groups.get(key)??{started:0,full:0,partial:0,missed:0,unknown:0};
          stats.invalidStructure=(stats.invalidStructure??0)+1;
          this.groups.set(key,stats);
        }else if(buy?price<=q[3]:price>=q[5])levels.push({label,price});
      }
    }
    for(const {label,price:limit} of levels){
      const key=kind+"_"+label;
      const stats=this.groups.get(key)??{started:0,full:0,partial:0,missed:0,unknown:0};
      stats.started++;
      this.groups.set(key,stats);
      // Zero joins the best passive price. Other variants seek a better price.
      this.pending.push({stats,symbol,buy,limit,size,left:size,started:at,lastSeen:at,deadline:at+30000,update:q[1]});
    }
  }
}
