/** Shared dollar-amount extraction for deal prices. */

const PRICE_PATTERN = /\$\s*(\d[\d,]*(?:\.\d+)?)/g;
const NON_PRICE_BEFORE =
  /(?:\b(?:save|saving|savings|was|rrp|worth|valued?|credit|cashback|bonus|gift\s*card|voucher)\b[^$\n]{0,20})$/i;
const NON_PRICE_AFTER =
  /^\s*(?:off\b|cashback\b|credit\b|bonus\b|voucher\b|gift\s*card\b|store\s*credit\b|savings\b|spend\b|minimum\b)/i;

/** Lowest positive dollar amount in a title that isn't explicitly a saving/credit. */
export function lowestDealPriceCents(title: string): number | null {
  let lowest: number | null = null;
  for (const match of title.matchAll(PRICE_PATTERN)) {
    const index = match.index ?? 0;
    const before = title.slice(Math.max(0, index - 40), index);
    const after = title.slice(index + match[0].length, index + match[0].length + 40);
    if (NON_PRICE_BEFORE.test(before) || NON_PRICE_AFTER.test(after)) continue;
    const value = Number(match[1].replace(/,/g, ""));
    if (!Number.isFinite(value) || value <= 0) continue;
    const cents = Math.round(value * 100);
    if (lowest === null || cents < lowest) lowest = cents;
  }
  return lowest;
}
