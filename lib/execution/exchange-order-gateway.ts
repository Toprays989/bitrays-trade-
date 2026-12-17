/**
 * Single application boundary for exchange order mutations and order-state
 * reconciliation. Market-data readers remain in binance-usdm-live; business
 * domains must not import these order operations from the adapter directly.
 */
import { env } from "cloudflare:workers";
import { coordinateExit,ExitSubmissionUncertain,ExitDefinitelyNotFilled,requireConfirmedExit } from "../unified-exit-coordinator.ts";
import {
  submitLiveReduceLimitFokOrder as reduceLimit,
  submitLiveReduceMarketOrder as reduceMarket,
  queryLiveOrder as lookup,
  BinanceLiveError,LOCAL_POSITION_MISSING_CODE,
} from "../binance-usdm-live.ts";

export {
  cancelLiveOrder,
  getLivePositionSnapshot,
  queryLiveOrder,
  submitLiveEntryOrder,
} from "../binance-usdm-live.ts";

type Scope = { executionScope: { owner: string; accountId: string } };
type Credentials = Parameters<typeof reduceMarket>[0];
function accountKey(scope: Scope["executionScope"]) {
  if(!scope?.owner||!scope.accountId)throw Error("退出缺少稳定的账户归属");
  return JSON.stringify(["LIVE",scope.owner,scope.accountId]);
}
const definitelyNotSubmitted=(error:unknown)=>error instanceof BinanceLiveError&&!error.executionUnknown&&[LOCAL_POSITION_MISSING_CODE,-5021].includes(error.code??0);
function mapExitError(error:unknown):never{
  if(error instanceof ExitSubmissionUncertain)throw new BinanceLiveError(error.message,503,undefined,true);
  if(error instanceof ExitDefinitelyNotFilled)throw new BinanceLiveError(error.message,409,undefined,false);
  throw error;
}

export async function submitLiveReduceMarketOrder(credentials: Credentials, order: Parameters<typeof reduceMarket>[1] & Scope & {onCommandClaimed?:()=>void}) {
  try{return requireConfirmedExit(await coordinateExit(env.DB, {accountKey:accountKey(order.executionScope),symbol:order.symbol,side:order.positionSide,requestId:order.clientOrderId,quantity:order.quantity,orderType:"MARKET"}, {
    submit:()=>{order.onCommandClaimed?.();return reduceMarket(credentials,order);},lookup:id=>lookup(credentials,order.symbol,id),definitelyNotSubmitted,
  }));}catch(error){return mapExitError(error);}
}

export async function submitLiveReduceLimitFokOrder(credentials: Credentials, order: Parameters<typeof reduceLimit>[1] & Scope) {
  try{return requireConfirmedExit(await coordinateExit(env.DB, {accountKey:accountKey(order.executionScope),symbol:order.symbol,side:order.positionSide,requestId:order.clientOrderId,quantity:order.quantity,orderType:"LIMIT_FOK",price:order.price}, {
    submit:()=>reduceLimit(credentials,order),lookup:id=>lookup(credentials,order.symbol,id),definitelyNotSubmitted,
  }));}catch(error){return mapExitError(error);}
}

export const EXCHANGE_ORDER_GATEWAY_VERSION =
  "exchange-order-gateway-v2" as const;

