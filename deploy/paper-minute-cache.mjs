import fs from 'node:fs';
import path from 'node:path';

const directory=process.argv[2];
const {rules}=JSON.parse(fs.readFileSync(path.join(directory,'header.json'),'utf8'));
const symbols=new Set(rules.map(r=>r.symbol));
const file=path.join(directory,'minute-cache.json');
const latest=new Map();
function connect(){
  const socket=new WebSocket('wss://fstream.binance.com/market/stream');
  let last=Date.now();
  const watchdog=setInterval(()=>{if(Date.now()-last>45000)socket.close();},10000);
  socket.onopen=()=>socket.send(JSON.stringify({method:'SUBSCRIBE',params:[...symbols].map(s=>s.toLowerCase()+'@kline_1m'),id:1}));
  socket.onmessage=event=>{
    const packet=JSON.parse(event.data);
    const k=(packet.data??packet).k;
    if(!k||!symbols.has(k.s)||k.i!=='1m')return;
    last=Date.now();
    if(!k.x||k.T!==k.t+59999||k.t%60000)return;
    const values=[k.o,k.h,k.l,k.c].map(Number);
    if(!values.every(v=>v>0&&Number.isFinite(v))||k.t<=(latest.get(k.s)?.[0]??0))return;
    latest.set(k.s,[k.t,...values]);
    fs.writeFileSync(file+'.tmp',JSON.stringify(Object.fromEntries(latest)));
    fs.renameSync(file+'.tmp',file);
  };
  socket.onerror=()=>socket.close();
  socket.onclose=()=>{clearInterval(watchdog);setTimeout(connect,3000);};
}
connect();
