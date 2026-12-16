import { env } from "cloudflare:workers";
import { loadSimpleReboundMarketRows } from "./simple-rebound-market-adapter";
import { paperMarks } from "./paper-runtime";
import { runStrategyPaperPipeline,type StrategyBinding } from "./strategy-paper-pipeline";

export async function runBoundPaperStrategies(strategyId?:number){
  const bindings=(await env.DB.prepare("SELECT b.* FROM strategy_execution_bindings b JOIN strategies s ON s.id=b.strategy_id AND s.owner_email=b.owner_email WHERE b.environment='PAPER' AND s.strategy_type='SIMPLE_REBOUND' AND s.status<>'ARCHIVED' AND (? IS NULL OR b.strategy_id=?) ORDER BY coalesce(b.last_seen,0),b.strategy_id LIMIT 20").bind(strategyId??null,strategyId??null).all<StrategyBinding>()).results;
  if(!bindings.length)return null;
  const active=bindings.filter(b=>b.enabled);
  const blocked=async(reason:string)=>{
    const results=[];
    for(const binding of active){
      const result={environment:"PAPER",strategyId:binding.strategy_id,error:reason};
      await env.DB.prepare("UPDATE strategy_execution_bindings SET last_seen=?,last_result_json=? WHERE strategy_id=? AND revision=?").bind(Date.now(),JSON.stringify(result),binding.strategy_id,binding.revision).run();
      results.push(result);
    }
    return {environment:"PAPER",readOnly:!active.length,blocked:true,reason,results};
  };
  const heartbeat=await env.DB.prepare("SELECT seen,errors FROM paper_runner_heartbeat WHERE id=1").first<{seen:number;errors:number}>();
  if(active.length&&(!heartbeat||Date.now()-heartbeat.seen>20000||heartbeat.errors))return blocked("后台仓位保护未就绪，禁止新增风险");
  let market:Awaited<ReturnType<typeof loadSimpleReboundMarketRows>>=[];
  let marks=new Map<string,number>();
  try{
    market=active.length?await loadSimpleReboundMarketRows():[];
    marks=await paperMarks(market.map(row=>row.symbol));
  }catch{return blocked("系统 WebSocket 缓存读取失败，策略未提交订单");}
  const results=[];
  for(const binding of bindings){
    try{
      const result=await runStrategyPaperPipeline(env.DB,binding,market,marks);
      await env.DB.prepare("UPDATE strategy_execution_bindings SET last_seen=?,last_result_json=? WHERE strategy_id=? AND revision=?").bind(Date.now(),JSON.stringify(result),binding.strategy_id,binding.revision).run();
      results.push(result);
    }catch(error){
      const result={environment:"PAPER",strategyId:binding.strategy_id,error:error instanceof Error?error.message:"策略运行失败"};
      await env.DB.prepare("UPDATE strategy_execution_bindings SET last_seen=?,last_result_json=? WHERE strategy_id=? AND revision=?").bind(Date.now(),JSON.stringify(result),binding.strategy_id,binding.revision).run();
      results.push(result);
    }
  }
  return {environment:"PAPER",readOnly:!active.length,results};
}
