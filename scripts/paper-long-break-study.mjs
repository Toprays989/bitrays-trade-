/** Follow a long after a confirmed break. Observation only, independent of order handling. */
export class LongBreakStudy {
  constructor(){this.active=new Map();this.results=[];}
  start(signal,symbol,structure,hard,price,time){
    if(![structure,hard,price,time].every(Number.isFinite)||price<=0||price>structure)return;
    this.active.set(signal,{signal,symbol,structure,hard,price,time,last:time,min:price,hardAt:price<=hard?time:null,recoveryAt:null,snapshots:{}});
  }
  observe(at,marks){
    for(const [id,x] of this.active){
      const mark=marks.get(x.symbol);
      if(!mark || mark.t<=x.last){if(at-x.last>5000)this.finish(id,x,"gap");continue;}
      if(mark.t-x.last>5000){this.finish(id,x,"gap");continue;}
      x.last=mark.t;x.min=Math.min(x.min,mark.price);
      if(x.hardAt===null&&mark.price<=x.hard)x.hardAt=mark.t;
      if(x.recoveryAt===null&&mark.price>x.structure)x.recoveryAt=mark.t;
      for(const seconds of [5,15,30,60]){
        if(mark.t-x.time>=seconds*1000 && !x.snapshots[seconds]){
          x.snapshots[seconds]={at:mark.t,returnBps:(mark.price/x.price-1)*10000,
            worstBps:(x.min/x.price-1)*10000,recovered:mark.price>x.structure,
            recoveredBeforeHard:x.recoveryAt!==null&&(x.hardAt===null||x.recoveryAt<x.hardAt),hitHard:x.hardAt!==null};
        }
      }
      if(x.snapshots[60])this.finish(id,x,"complete");
    }
  }
  finish(id,x,status){this.results.push({...x,status});this.active.delete(id);}
}
