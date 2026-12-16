import { createServer } from "node:http";
const token=process.env.NQ_INTERNAL_RISK_TOKEN;
if(!token||token.length<32)throw Error("Internal PAPER token is required");
const endpoint=process.env.NQ_PAPER_URL||"http://nexus-quant:3000/api/internal/paper-trading";
let lastSuccessAt=0,failures=0,lastResult=null;
createServer((req,res)=>{
  if(req.url!=="/health"){res.writeHead(404);res.end();return;}
  const ok=lastSuccessAt>0&&Date.now()-lastSuccessAt<20000;
  res.writeHead(ok?200:503,{"content-type":"application/json"});
  res.end(JSON.stringify({ok,environment:"PAPER",lastSuccessAt,failures,lastResult}));
}).listen(3211,"127.0.0.1");
async function tick(){
  try{
    const r=await fetch(endpoint,{method:"POST",headers:{authorization:`Bearer ${token}`},signal:AbortSignal.timeout(15000),redirect:"error"});
    if(!r.ok)throw Error(`PAPER worker HTTP ${r.status}`);
    lastResult=await r.json();
    if(lastResult.environment!=="PAPER"||lastResult.errors)throw Error("PAPER market or settlement unavailable");
    lastSuccessAt=Date.now();failures=0;
  }catch{failures++;console.error(JSON.stringify({level:"error",service:"paper-trading-runner",code:"PAPER_CYCLE_FAILED",failures}));}
  finally{setTimeout(tick,failures?5000:2000);}
}
setTimeout(tick,1000);
