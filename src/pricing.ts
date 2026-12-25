/** Canonical product key + price-in-cents helpers for price history. */
import { productTokens } from "./dedupe";

const PRICE_PATTERN = /\$\s*(\d[\d,]*(?:\.\d+)?)/g;

export function productKey(title: string): string | null {
  const tokens = productTokens(title);
  return tokens.length >= 2 ? tokens.join(" ") : null;
}

/** Lowest positive dollar amount in a title, in integer cents. */
export function priceCents(title: string): number | null {
  let lowest: number | null = null;
  for (const match of title.matchAll(PRICE_PATTERN)) {
    const value = Number(match[1].replace(/,/g, ""));
    if (!Number.isFinite(value) || value <= 0) continue;
    const cents = Math.round(value * 100);
    if (lowest === null || cents < lowest) lowest = cents;
  }
  return lowest;
}
