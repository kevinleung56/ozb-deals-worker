/** Canonical product key + price-in-cents helpers for price history. */
import { productTokens } from "./dedupe";
import { lowestDealPriceCents } from "./price-parse";

export function productKey(title: string): string | null {
  const tokens = productTokens(title);
  return tokens.length >= 2 ? tokens.join(" ") : null;
}

/** Lowest positive deal dollar amount in a title, in integer cents. */
export function priceCents(title: string): number | null {
  return lowestDealPriceCents(title);
}
