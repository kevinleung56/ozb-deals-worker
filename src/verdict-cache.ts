/** Near-identical repost verdict reuse against recent AI classifications. */
import {
  DUPLICATE_TITLE_THRESHOLD,
  PRICE_IMPROVEMENT_RATIO,
  sameStore,
  titlePrice,
  titleSimilarity,
} from "./dedupe";
import type { CachedVerdict } from "./repo";

/**
 * Best recent classification whose normalised title matches closely enough.
 * A materially cheaper repost is never reused: a price drop can change the
 * verdict, so it goes back through the AI.
 */
export function findCachedVerdict(
  title: string,
  merchant: string,
  entries: CachedVerdict[],
): CachedVerdict | null {
  const candidatePrice = titlePrice(title);
  let best: CachedVerdict | null = null;
  let bestScore = 0;
  for (const entry of entries) {
    if (!sameStore(merchant, entry.merchant)) continue;
    const score = titleSimilarity(title, entry.title);
    if (score < DUPLICATE_TITLE_THRESHOLD) continue;
    if (candidatePrice !== null) {
      const cachedPrice = titlePrice(entry.title);
      if (cachedPrice !== null && candidatePrice <= cachedPrice * (1 - PRICE_IMPROVEMENT_RATIO)) {
        continue;
      }
    }
    if (score > bestScore) {
      best = entry;
      bestScore = score;
    }
  }
  return best;
}
