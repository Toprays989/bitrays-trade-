import type { PaperDb } from "./paper-ledger.ts";
import { tradingAssert } from "./unified-trading-policy.ts";

type Receipt = { data: { status?: unknown; executedQty?: unknown } };
type Command = { id: string; request_id: string; intent_json: string; status: string; response_json: string | null };
export class ExitSubmissionUncertain extends Error {}
export class ExitDefinitelyNotFilled extends Error {}

export function requireConfirmedExit<T extends Receipt>(receipt:T):T{
  const status=String(receipt.data.status??"").toUpperCase(),filled=Number(receipt.data.executedQty??0);
  if(status==="FILLED"&&Number.isFinite(filled)&&filled>0)return receipt;
  if(["CANCELED","REJECTED","EXPIRED","EXPIRED_IN_MATCH"].includes(status)&&filled===0)throw new ExitDefinitelyNotFilled("退出订单已结束且未成交，仓位保持不变");
  throw new ExitSubmissionUncertain("退出尚未完整确认成交，保留原订单并等待成交对账");
}

// Exchange submission is outside the database transaction. UNKNOWN deliberately
// retains ownership until exchange evidence resolves the original client ID.
export async function coordinateExit<T extends Receipt>(db: PaperDb, input: {
  accountKey: string; symbol: string; side: string; requestId: string; quantity: number;
  orderType: string; price?: number;
}, transport: { submit(): Promise<T>; lookup(requestId: string): Promise<Receipt>; definitelyNotSubmitted?(error:unknown):boolean }): Promise<T> {
  tradingAssert(input.accountKey && input.requestId && Number.isFinite(input.quantity) && input.quantity > 0, "退出意图参数无效");
  const intent = JSON.stringify([input.symbol,input.side,input.quantity,input.orderType,input.price ?? null]);
  const save = async (id: string, result: Receipt, kind: "SUBMIT" | "LOOKUP") => {
    const status = String(result.data.status ?? "").toUpperCase();
    const filled = Number(result.data.executedQty ?? 0);
    tradingAssert(Number.isFinite(filled) && filled >= 0, "交易所退出成交数量无效");
    const next = status === "FILLED"&&filled>0 ? "COMPLETE" : ["CANCELED","REJECTED","EXPIRED","EXPIRED_IN_MATCH"].includes(status) ? "CANCELED" : filled > 0 ? "PARTIAL" : "UNKNOWN";
    await db.prepare("UPDATE unified_exit_commands SET status=?,filled_quantity=?,response_json=?,updated_at=? WHERE id=? AND status NOT IN ('COMPLETE','CANCELED') AND filled_quantity<=?").bind(next,filled,JSON.stringify({kind,receipt:result}),Date.now(),id,filled).run();
    return next;
  };
  const id = crypto.randomUUID(), now = Date.now();
  const claim = await db.prepare("INSERT OR IGNORE INTO unified_exit_commands(id,account_key,symbol,position_side,request_id,intent_json,status,requested_quantity,created_at,updated_at) VALUES(?,?,?,?,?,?,'SUBMITTING',?,?,?)").bind(id,input.accountKey,input.symbol,input.side,input.requestId,intent,input.quantity,now,now).run();
  if (claim.meta.changes !== 1) {
    const prior = await db.prepare("SELECT * FROM unified_exit_commands WHERE account_key=? AND request_id=?").bind(input.accountKey,input.requestId).first<Command>();
    if (prior) tradingAssert(prior.intent_json === intent, "退出请求编号不能更改交易意图");
    if(prior?.status==="CANCELED"&&!prior.response_json)throw new Error("原退出已明确拒绝，请刷新参数后提交新意图");
    if (prior?.response_json && ["COMPLETE","CANCELED"].includes(prior.status)) {
      const saved = JSON.parse(prior.response_json) as { kind: string; receipt: T };
      tradingAssert(saved.kind === "SUBMIT", "退出已对账，请由原仓位管理器核对回执后继续");
      return saved.receipt;
    }
    const active = prior ?? await db.prepare("SELECT * FROM unified_exit_commands WHERE account_key=? AND symbol=? AND position_side=? AND status IN ('SUBMITTING','UNKNOWN','PARTIAL')").bind(input.accountKey,input.symbol,input.side).first<Command>();
    if (active) {
      // Another caller may still be submitting: querying is safe; resubmission is not.
      let receipt:Receipt;
      try{receipt=await transport.lookup(active.request_id);}catch{
        if(active.request_id===input.requestId)throw new ExitSubmissionUncertain("原退出状态仍待对账，禁止重复提交");
        throw new Error("其他退出仍待对账，本次未提交订单");
      }
      await save(active.id, receipt, "LOOKUP");
      throw new Error("已有退出已对账，请由原仓位管理器核对实际成交后继续");
    }
    throw new Error("其他退出正在执行，请先对账");
  }
  try {
    const receipt = await transport.submit();
    await save(id, receipt, "SUBMIT");
    return receipt;
  } catch (error) {
    if(transport.definitelyNotSubmitted?.(error)){
      await db.prepare("UPDATE unified_exit_commands SET status='CANCELED',updated_at=? WHERE id=? AND status='SUBMITTING'").bind(Date.now(),id).run();
      throw error;
    }
    await db.prepare("UPDATE unified_exit_commands SET status='UNKNOWN',updated_at=? WHERE id=? AND status='SUBMITTING'").bind(Date.now(),id).run();
    throw new ExitSubmissionUncertain(`退出提交结果待对账：${error instanceof Error?error.message:"未知错误"}`);
  }
}
