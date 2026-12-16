import {requirePermission,isResponse} from "../shared";
import {getBinanceLiveContractUniverse} from "../../../../lib/binance-usdm-live";
export const dynamic="force-dynamic";
export async function GET(request:Request){
 const user=await requirePermission(request,"trade:dashboard:view");if(isResponse(user))return user;
 try{const rows=await getBinanceLiveContractUniverse();return Response.json({contracts:rows.map(c=>({symbol:c.symbol,name:c.displayName,price:c.price,quantityStep:c.quantityStep,minOrderQty:c.minOrderQty,minNotionalUsdt:c.minNotionalUsdt})).sort((a,b)=>a.symbol.localeCompare(b.symbol))});}
 catch{return Response.json({error:"系统币安合约缓存暂不可用，请刷新重试"},{status:503});}
}
