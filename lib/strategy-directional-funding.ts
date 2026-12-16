import {getBinanceFundingHistory} from './binance-usdm-live';
import {attributeDirectionalFunding} from './strategy-funding-attribution';
import type {SettlementFunding,SettlementTrade} from './strategy-live-settlement';

export async function directionalDeskFunding(input:{symbol:string;side:'LONG'|'SHORT';start:number;end:number;orders:{exchangeId?:string;size:number;close:boolean}[];trades:Map<string,SettlementTrade[]>;funding:SettlementFunding[]}){
  // USD-M funding intervals are whole hours. A position entirely inside one
  // hour and with no exchange charges has no funding boundary to attribute.
  if(!input.funding.length&&Math.floor(input.start/3600000)===Math.floor(input.end/3600000))return [];
  // Immediately after an hourly boundary, an empty income/history response may
  // just be a delayed publication. It is not evidence of zero funding fees.
  if(!input.funding.length&&Date.now()<Math.floor(input.end/3600000)*3600000+300000)throw Error('资金费边界后的账单仍在发布，暂不确认净收益');
  const rates=await getBinanceFundingHistory(input.symbol,Math.max(1,input.start-60000),input.end);
  return attributeDirectionalFunding(input.symbol,input.side,input.orders,input.trades,input.funding,rates);
}
