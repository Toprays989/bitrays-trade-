export const SIMPLE_REBOUND_CONFIG = Object.freeze({
  universeSize: 30,
  maxSlots: 5,
  orderNotionalUsdt: 20,
  leverage: 5,
  minimumHoldSeconds: 180,
  secondDeclinesRequired: 10,
  minimumBearishMinutes: 2,
  maximumBearishMinutes: 3,
  entryDirection: "LONG_ONLY" as const,
});

// Old exports remain for frozen v1 snapshots and their already-open positions.
export const QUICK_THREE_MINUTE_CONFIG=Object.freeze({model:"QUICK_TREND_15M",triggerKind:"SIMPLE_REBOUND",interval:"15m",closedCandles:3,profitAfterSeconds:180,profitWindowSeconds:900,direction:"TREND",symbolSelection:"MANUAL"});
export function isQuickThreeMinuteConfig(value:unknown){
  if(!value||typeof value!=="object")return false;
  const p=value as Record<string,unknown>;
  return Object.entries(QUICK_THREE_MINUTE_CONFIG).every(([k,v])=>p[k]===v);
}

export function validateSimpleReboundConfig(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const input = value as Record<string, unknown>;
  return input.universeSize === SIMPLE_REBOUND_CONFIG.universeSize &&
    input.maxSlots === SIMPLE_REBOUND_CONFIG.maxSlots &&
    input.orderNotionalUsdt === SIMPLE_REBOUND_CONFIG.orderNotionalUsdt &&
    input.leverage === SIMPLE_REBOUND_CONFIG.leverage &&
    input.minimumHoldSeconds === SIMPLE_REBOUND_CONFIG.minimumHoldSeconds &&
    input.secondDeclinesRequired === SIMPLE_REBOUND_CONFIG.secondDeclinesRequired &&
    input.minimumBearishMinutes === SIMPLE_REBOUND_CONFIG.minimumBearishMinutes &&
    input.maximumBearishMinutes === SIMPLE_REBOUND_CONFIG.maximumBearishMinutes &&
    input.entryDirection === SIMPLE_REBOUND_CONFIG.entryDirection;
}
