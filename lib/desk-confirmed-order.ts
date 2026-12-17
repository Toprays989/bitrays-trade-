import type { Leg, Plan, Rule } from "./desk-plan.ts";
import type { ExecutableRiskLevel } from "./risk-grid.ts";

export type ConfirmedOrder = {
  source: "MANUAL" | "SEMI_AUTO" | "GRID";
  take: ExecutableRiskLevel[];
  stop: ExecutableRiskLevel[];
  activation: number;
  giveback: number;
  hardStop: number;
  cancelAfterMs: number;
  analysisId?: number;
};

export function confirmedExit(p: Pick<Plan,"confirmedOrder"|"quantity">, leg: Leg, rule: Pick<Rule,"step"|"minimum"|"price"|"notional">, roe: number) {
  const policy = p.confirmedOrder!;
  leg.peakRoe = Math.max(leg.peakRoe ?? roe, roe);
  if (roe <= -policy.hardStop || (policy.giveback > 0 && leg.peakRoe >= policy.activation && roe <= leg.peakRoe-policy.giveback))
    return { key: "STOP", size: leg.left };
  for (const [kind, levels] of [["LOSS",policy.stop],["GAIN",policy.take]] as const) {
    for (const [i, level] of levels.entries()) {
      if ((kind==="LOSS" ? -roe : roe) < level.triggerPercent) break;
      const key=kind+i;
      const planned=level.closeQuantity * leg.original / p.quantity;
      const booked=leg.confirmedExits?.[key] ?? 0;
      const outstanding=Number((planned-booked).toFixed(12));
      if(outstanding<=0)continue;
      let size=i===levels.length-1 ? leg.left : Math.min(leg.left,Math.floor(outstanding/rule.step+1e-9)*rule.step);
      const min=Math.max(rule.minimum,rule.notional/rule.price);
      if(size<min || leg.left-size<min)size=leg.left;
      return {key,size:Number(size.toFixed(12))};
    }
  }
}

export function confirmedPlan(input: {accountId:string;credentialId:number;symbol:string;side:Plan["side"];type:Plan["type"];price:number;quantity:number;leverage:number;cap:number;policy:ConfirmedOrder}):Plan {
  const {policy,...order}=input;
  const band={enabled:false,low:0,high:0,minShift:0,maxShift:0};
  return {...order,mode:"MANUAL",venue:"BINANCE_USDM",name:policy.source==="SEMI_AUTO"?"半自动确认":"人工下单",at:0,
    margin:"CROSSED",take:policy.take[0].triggerPercent,stop:-policy.hardStop,split:false,start:0,end:0,parts:1,trail:false,floor:0,
    cells:0,hits:1,rounds:1,multiple:1,LONG:band,SHORT:band,confirmedOrder:policy};
}
