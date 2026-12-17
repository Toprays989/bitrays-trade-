"""Read-only forward comparison of DESK exits on a fixed cohort of actual fills."""
import bisect
import collections
import decimal
import glob
import json
import os
import subprocess
import time
from pathlib import Path

data = Path("/var/lib/nexus-paper-paired")
start = int((data / "desk-forward-start").read_text())
query = """
const fs=require('fs'),path=require('path'),{DatabaseSync}=require('node:sqlite');
const dir='/var/lib/nexus-quant/wrangler/state/v3/v3/d1/miniflare-D1DatabaseObject';
for(const file of fs.readdirSync(dir).filter(f=>f.endsWith('.sqlite')&&f!=='metadata.sqlite')){
 const db=new DatabaseSync(path.join(dir,file),{readOnly:true});
 if(!db.prepare("SELECT name FROM sqlite_master WHERE name='strategy_live_jobs'").get()){db.close();continue;}
 const rows=db.prepare("SELECT d.id,d.symbol,d.active,d.config,d.state,j.settlement_json,j.settlement_state FROM strategy_live_jobs j JOIN desk_plans d ON d.id=j.desk_plan_id AND d.owner=j.owner_email AND d.account=j.account_id AND d.symbol=j.symbol WHERE j.strategy_id=9 AND d.account='bys04' AND json_extract(d.config,'$.venue')='BINANCE_USDM' AND d.updated>=?").all(START);
 const out=[];
 for(const r of rows){
  const s=JSON.parse(r.state),v=JSON.parse(r.settlement_json||'null'),h=(s.history||[]).filter(x=>x.size>0).sort((a,b)=>a.time-b.time);
  const e=h.find(x=>!x.close);if(!e||(v?.firstFillAt??e.time)<START)continue;
  out.push({id:r.id,symbol:r.symbol,h,side:e.side,entry:v?.firstFillAt??e.time,
    complete:!r.active&&!s.leg&&!s.ticket&&!s.protectionTicket&&r.settlement_state==='SYNCED'&&v?.priced,
    v,settings:JSON.parse(r.config).strategy?.exitPolicy?.trend});
 }
 console.log(JSON.stringify(out.sort((a,b)=>a.entry-b.entry||a.id.localeCompare(b.id)).slice(0,30)));db.close();break;
}
""".replace("START",str(start))
rows = json.loads(subprocess.check_output(["docker","exec","-i","nexus-quant-contract-trader","node","-"],input=query.encode()))
rules = {r["symbol"]:r for r in json.loads((data/"header.json").read_text())["rules"]}
marks, books = collections.defaultdict(list),collections.defaultdict(list)
symbols = {r["symbol"] for r in rows}|{"BTCUSDT"}
files=sorted(glob.glob(str(data/"ticks-*.jsonl")))
for i,file in enumerate(files) if rows else []:
    if i+1<len(files) and int(Path(files[i+1]).name.split("-")[1])<start:continue
    for line in open(file):
        try: rec=json.loads(line)
        except ValueError:continue
        t=rec.get("at",0)
        if t<start:continue
        for s,p,event,*_ in rec.get("rows",[]):
            if s in symbols and 0<=t-event<=5000 and p>0 and (not marks[s] or t>marks[s][-1][0]):marks[s].append((t,p))
        for s,_,event,b,bq,a,aq in rec.get("quotes",[]):
            if s in symbols and 0<=t-event<=3000 and 0<b<=a and (not books[s] or t>books[s][-1][0]):books[s].append((t,event,b,bq,a,aq))

def recent(series,t,age):
    i=bisect.bisect_left(series,(t+1,))-1
    return series[i] if i>=0 and t-series[i][0]<=age else None

def replay(row,mode):
    h=row["h"]; entry=[x for x in h if not x["close"]]; exits=[x for x in h if x["close"]]
    if len(entry)!=1 or not exits:return {"status":"incomplete_history"}
    qty=entry[0]["size"];v=row["v"];base=v["netUsdt"]
    if abs(sum(x["size"] for x in exits)-qty)>1e-8:return {"status":"quantity_mismatch"}
    s=row["symbol"];sign=1 if row["side"]=="LONG" else -1
    if mode=="original":return {"status":"ok","net":base}
    series=marks[s];remain=qty;cash=0;index=0;stage=0;pending=None;weak=None;previous=None;changed=False;blocked=False
    funding_unknown=False;fallback=0;params=row["settings"] or {}
    begin=row["entry"];end=v["lastFillAt"]; covered=0
    rate=v["feesUsdt"]/sum(x["size"]*x["price"] for x in h)
    for t,p in series[bisect.bisect_left(series,(begin,)):bisect.bisect_left(series,(end,))]:
        if previous is None or t-previous>10000:weak=None;pending=None
        else:covered+=t-previous
        previous=t
        while index<len(exits) and exits[index]["time"]<=t:
            x=exits[index];q=min(remain,x["size"]);cash+=q*x["price"];remain-=q;index+=1;pending=None
        if remain<1e-9:break
        if pending:
            trigger,q=pending;pending=None
            if t-trigger<=5000 and (index>=len(exits) or exits[index]["time"]>t):
                b=recent(books[s],t,3000)
                if b and trigger<b[1]<=t and (b[3] if sign==1 else b[5])>=q:px=b[2] if sign==1 else b[4]
                else:px=p*(1-sign*.0005);fallback+=1
                cash+=q*px;remain-=q;changed=True;stage+=1;weak=None
                funding_unknown|=t//3600000!=end//3600000
                if remain<1e-9:break
                continue
        if stage==0:
            bound=t//60000*60000
            if bound-180000<begin:continue
            candles=[recent(marks["BTCUSDT"],bound-j*60000-1,6000) for j in (2,1,0)]
            if not all(candles):continue
            a,b,c=[x[1] for x in candles]
            if not (sign*(b-a)<0 and sign*(c-b)<0 and sign*(c/a-1)<=-.0005):continue
            q=remain
            if mode=="half":
                rule=rules.get(s)
                if not rule:blocked=True;continue
                step=decimal.Decimal(str(rule["quantity_step"]))
                q=float((decimal.Decimal(str(remain))/2//step)*step)
                if min(q,remain-q)<float(rule["min_order_qty"]) or min(q,remain-q)*p<float(rule["min_notional_usdt"]):blocked=True;continue
            pending=t,q
        elif mode=="half":
            old=recent(series,t-params.get("trendWindowMs",30000),5000)
            if old and sign*(p/old[1]-1)*10000<params.get("minTrendBps",1):
                if weak is None:weak=t
                if t-weak>=params.get("weakConfirmMs",10000):pending=t,remain
            else:weak=None
    for x in exits[index:]:
        q=min(remain,x["size"]);cash+=q*x["price"];remain-=q
    original=sum(x["size"]*x["price"] for x in exits)
    return {"status":"ok","net":base+(sign-rate)*(cash-original) if changed else base,"overlayFills":stage,"changed":changed,"fallback":fallback,
            "couldNotSplit":blocked,"fundingEstimated":funding_unknown,"sampleMsBeforeExit":covered}

results=[]
for row in rows:
    item={k:row[k] for k in ("id","symbol","side","entry")}
    if row["complete"]:
        for mode in ("original","full","half"):item[mode]=replay(row,mode)
    results.append(item)
summary={}
for side in ("LONG","SHORT","ALL"):
    group=[r for r in results if (side=="ALL" or r["side"]==side) and all(r.get(m,{}).get("status")=="ok" for m in ("original","full","half"))]
    summary[side]={}
    for mode in ("original","full","half"):
        pairs=[(r["original"]["net"],r[mode]["net"]) for r in group]
        summary[side][mode]={"closed":len(pairs),"net":sum(b for a,b in pairs),"lossReductionOnOriginalLosers":sum(min(0,b)-a for a,b in pairs if a<0),
            "winningToNonpositive":sum(a>0>=b for a,b in pairs),"profitSacrificedOnWinners":sum(max(0,a-b) for a,b in pairs if a>0)}
report={"start":start,"updated":int(time.time()*1000),"cohortLimit":30,"entered":len(rows),"summary":summary,"orders":results}
tmp=data/"desk-forward.json.tmp";tmp.write_text(json.dumps(report));os.replace(tmp,data/"desk-forward.json")
