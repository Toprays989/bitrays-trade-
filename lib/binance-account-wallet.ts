type ReadResult={data:unknown;latencyMs:number;usedWeight:number|null};
type ReadWallet=(path:"/fapi/v3/account"|"/fapi/v1/accountConfig")=>Promise<ReadResult>;

function record(value:unknown,name:string):Record<string,unknown>{
  if(!value||typeof value!=="object"||Array.isArray(value))throw Error(`${name}返回格式异常`);
  return value as Record<string,unknown>;
}
function amount(row:Record<string,unknown>,field:string){
  const raw=row[field];
  if((typeof raw!=="number"&&typeof raw!=="string")||typeof raw==="string"&&!raw.trim()||!Number.isFinite(Number(raw)))throw Error(`币安余额字段 ${field} 缺失或无效`);
  return Number(raw);
}

// V3 balance data does not attest trading permission. Read the dedicated
// account-configuration endpoint; absence must never be converted to false/true.
export async function loadBinanceAccountWallet(read:ReadWallet){
  const [balance,configuration]=await Promise.all([read("/fapi/v3/account"),read("/fapi/v1/accountConfig")]);
  const wallet=record(balance.data,"币安余额接口"),config=record(configuration.data,"币安账户配置接口");
  if(typeof config.canTrade!=="boolean")throw Error("币安账户配置未返回明确的交易权限");
  if(wallet.canTrade!==undefined&&typeof wallet.canTrade!=="boolean")throw Error("币安余额接口交易权限字段无效");
  const weights=[balance.usedWeight,configuration.usedWeight].filter((x):x is number=>typeof x==="number"&&Number.isFinite(x));
  return {
    canTrade:config.canTrade&&wallet.canTrade!==false,
    totalWalletBalance:amount(wallet,"totalWalletBalance"),
    totalUnrealizedProfit:amount(wallet,"totalUnrealizedProfit"),
    totalMarginBalance:amount(wallet,"totalMarginBalance"),
    totalPositionInitialMargin:amount(wallet,"totalPositionInitialMargin"),
    totalOpenOrderInitialMargin:amount(wallet,"totalOpenOrderInitialMargin"),
    availableBalance:amount(wallet,"availableBalance"),
    latencyMs:Math.max(balance.latencyMs,configuration.latencyMs),
    usedWeight:weights.length?Math.max(...weights):null,
  };
}
