import {
  buildSimpleReboundExchangeOrder,
  type SimpleReboundOrderPlan,
} from "./simple-rebound-order-plan.ts";
import {normalizeEntryQuantity} from "./unified-trading-policy.ts";

export type SimpleReboundExecutionContext = Readonly<{
  accountId: string;
  credentialId: number;
  ownerEmail: string;
}>;

export type SimpleReboundContractRule = Readonly<{
  minOrderQty: number;
  quantityStep: number;
  minNotionalUsdt: number;
}>;

export function buildSimpleReboundExecutionRequest(
  plan: SimpleReboundOrderPlan,
  context: SimpleReboundExecutionContext,
  rule?: SimpleReboundContractRule,
) {
  const quantity = normalizeEntryQuantity(plan.notionalUsdt,plan.referencePrice,rule??{quantityStep:0.00000001,minOrderQty:0,minNotionalUsdt:0});
  const order = { ...buildSimpleReboundExchangeOrder(plan), quantity };
  return {
    ...context,
    source: "SIMPLE_REBOUND" as const,
    executionMode: "PENDING_CONFIRMATION" as const,
    clientOrderId: plan.clientOrderId,
    order,
  };
}
