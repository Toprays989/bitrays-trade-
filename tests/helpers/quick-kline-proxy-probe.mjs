import http from 'node:http';
const nativeFetch=globalThis.fetch,requests=[];
const boundary=Math.floor(Date.now()/900000)*900000;
const rows=[3,2,1,0].map(i=>[boundary-i*900000,'9','12','8','10','1',boundary-(i-1)*900000-1,'10']);
globalThis.fetch=async(url,options)=>{
 const path=new URL(String(url)).pathname;requests.push({path,method:options?.method??'GET'});
 if(path==='/fapi/v1/klines')return new Response(JSON.stringify(rows),{status:200,headers:{'content-type':'application/json','x-mbx-used-weight-1m':'1'}});
 throw Error('All external network is disabled in this probe');
};
class FakeSocket extends EventTarget{
 static CONNECTING=0;static OPEN=1;static CLOSED=3;
 constructor(){super();this.readyState=0;setTimeout(()=>{this.readyState=1;this.dispatchEvent(new Event('open'));},1);}
 send(raw){const msg=JSON.parse(raw);if(msg.method==='SUBSCRIBE')for(const param of msg.params){if(!param.endsWith('@kline_15m'))continue;const symbol=param.split('@')[0].toUpperCase();const k={s:symbol,i:'15m',t:boundary,T:boundary+900000-1,o:'9',h:'12',l:'8',c:'10',v:'1',x:false};this.dispatchEvent(new MessageEvent('message',{data:JSON.stringify({data:{e:'kline',k}})}));}}
 close(){this.readyState=3;this.dispatchEvent(new Event('close'));}
}
globalThis.WebSocket=FakeSocket;
process.env.PORT='0';
const intervals = [];
const nativeInterval = globalThis.setInterval;
globalThis.setInterval = (...args) => {
  const timer = nativeInterval(...args);
  intervals.push(timer);
  return timer;
};
const original=http.createServer;let ready, listener;
const portPromise=new Promise(resolve=>{ready=resolve;});
http.createServer=(...args)=>{const server=original(...args);listener=server;server.once('listening',()=>ready(server.address().port));return server;};
await import('../../deploy/binance-proxy.mjs');
const port=await portPromise,endpoint=`http://127.0.0.1:${port}/market/strategy-klines?symbols=AAAUSDT`;
await nativeFetch(endpoint);await new Promise(resolve=>setTimeout(resolve,2200));
const data=await(await nativeFetch(endpoint)).json();
for(let i=0;i<4;i++)await nativeFetch(endpoint);
console.log('QUICK_PROXY_PROBE='+JSON.stringify({ready:data.rows[0].ready,closed:data.rows[0].candles.filter(c=>c.closed).length,requests}));
for (const interval of intervals) clearInterval(interval);
await new Promise(resolve => {
  listener.close(resolve);
  listener.closeAllConnections();
});
