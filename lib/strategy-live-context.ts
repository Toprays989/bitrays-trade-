import {and,eq} from "drizzle-orm";
import {getDb} from "../db";
import {exchangeCredentials,tradingAccounts,userAccess} from "../db/schema";
import {getTradeReadiness} from "./trade-readiness";
import {liveTradingAllowedByServer} from "./live-trading-control";
import {resolveStoredAccess} from "./control-access-policy";
import {tradingAssert} from "./unified-trading-policy";
import {credentialContext,decryptCredential} from "./credential-vault";

export async function strategyLiveContext(owner:string,accountId:string,entry:boolean){
 const [row]=await getDb().select({account:tradingAccounts,credential:exchangeCredentials,user:userAccess}).from(tradingAccounts)
  .innerJoin(exchangeCredentials,and(eq(exchangeCredentials.ownerEmail,tradingAccounts.ownerEmail),eq(exchangeCredentials.accountId,tradingAccounts.accountId)))
  .innerJoin(userAccess,eq(userAccess.email,tradingAccounts.ownerEmail))
  .where(and(eq(tradingAccounts.ownerEmail,owner),eq(tradingAccounts.accountId,accountId))).limit(1);
 tradingAssert(row&&row.account.exchange==="BINANCE_USDM"&&row.credential.exchange==="BINANCE_USDM"&&row.account.executionMode==="LIVE"&&row.credential.environment==="LIVE","仅支持已绑定的 Binance USDT 合约实盘子账户");
 const readiness=getTradeReadiness(row.account,row.credential,await liveTradingAllowedByServer());
 tradingAssert(readiness.liveReady,readiness.blockers.join("；"));
 const rights=resolveStoredAccess(row.user).permissions;
 tradingAssert(row.user.isActive&&!row.user.mustChangePassword&&(["trade:live_order:create","trade:position:close","trade:manual:create"] as const).every(p=>rights.includes(p)),"实盘执行权限不足");
 if(entry){tradingAssert(rights.includes("trade:automation:run"),"未授权策略自动交易");tradingAssert(!row.account.riskLocked,"账户已被风控锁定");}
 return {...row,keys:{apiKey:await decryptCredential(row.credential.apiKeyCiphertext,row.credential.apiKeyIv,credentialContext(owner,accountId,"api-key")),secretKey:await decryptCredential(row.credential.secretKeyCiphertext,row.credential.secretKeyIv,credentialContext(owner,accountId,"secret-key"))}};
}
