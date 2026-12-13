// Used exclusively by /fapi/v1/order/test. Allow 2% for movement since the quote.
export function verificationQuantity(rule: {
  price: number;
  quantityStep: number;
  minOrderQty: number;
  minNotionalUsdt: number;
}) {
  const { price, quantityStep, minOrderQty, minNotionalUsdt } = rule;
  if (![price, quantityStep, minOrderQty, minNotionalUsdt].every(
    value => Number.isFinite(value) && value > 0,
  )) return null;
  const minimum = Math.max(minOrderQty, minNotionalUsdt * 1.02 / price);
  const steps = Math.ceil(minimum / quantityStep);
  const quantity = Number((steps * quantityStep).toFixed(8));
  return Number.isSafeInteger(steps) && Number.isFinite(quantity) &&
    quantity >= minOrderQty && quantity * price >= minNotionalUsdt ? quantity : null;
}
