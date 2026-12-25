/** Threshold helpers shared by the alert price gate and maybe second-pass. */
export const PRICE_IMPROVEMENT_RATIO = 0.05;

/** True when a candidate price is at least 5% below the previous lowest seen price. */
export function priceGateAllows(priceCents: number, bestSeenPriceCents: number): boolean {
  return priceCents <= bestSeenPriceCents * (1 - PRICE_IMPROVEMENT_RATIO);
}
