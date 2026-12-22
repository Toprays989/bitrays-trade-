import http from 'node:http';
const nativeFetch=globalThis.fetch;
let upstreamCalls=0,upstreamAt;
globalThis.fetch=async(url,init)=>{
  if(new URL(String(url)).pathname!=='/fapi/v1/order'||init.method!=='POST')throw Error('External network disabled');
  upstreamCalls++;upstreamAt=Date.now();
  await new Promise(resolve=>setTimeout(resolve,15));
  return new Response('{"orderId":"123","status":"FILLED","executedQty":"1"}',{headers:{'x-mbx-used-weight-1m':'2200'}});
};
globalThis.WebSocket=class extends EventTarget{static CONNECTING=0;static OPEN=1;static CLOSED=3;readyState=0;send(){}close(){this.readyState=3;}};
process.env.PORT='0';
const timers = [];
const nativeInterval = globalThis.setInterval;
globalThis.setInterval = (...args) => {
  const timer = nativeInterval(...args);
  timers.push(timer);
  return timer;
};
const createServer=http.createServer;let ready, listener;
const listening=new Promise(resolve=>{ready=resolve;});
http.createServer=(...args)=>{const server=createServer(...args);listener=server;server.once('listening',()=>ready(server.address().port));return server;};
await import('../../deploy/binance-proxy.mjs');
const port=await listening,url=`http://127.0.0.1:${port}/live/fapi/v1/order?symbol=AAAUSDT`;
const before=Date.now(),first=await nativeFetch(url,{method:'POST'});await first.text();
const after=Date.now(),second=await nativeFetch(url,{method:'POST'});await second.text();
console.log('DESK_DISPATCH_PROXY='+JSON.stringify({before,after,upstreamAt,upstreamCalls,firstStatus:first.status,dispatchHeader:first.headers.get('x-nq-order-dispatched-at'),secondStatus:second.status,blockedHeader:second.headers.get('x-nq-order-dispatched-at')}));
for (const timer of timers) clearInterval(timer);
await new Promise(resolve => {
  listener.close(resolve);
  listener.closeAllConnections();
});
