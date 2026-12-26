/** Near-duplicate alert detection: normalised title fingerprints + store sanity check. */
import { merchantKey } from "./util";

export interface AlertRef {
  nodeId: number;
  title: string;
  merchant: string;
}

export interface DuplicateMatch {
  nodeId: number;
  score: number;
}

/** Jaccard threshold on normalised title tokens. */
export const DUPLICATE_TITLE_THRESHOLD = 0.85;

/** A repost must be at least this much cheaper (5%) to count as a fresh deal. */
export const PRICE_IMPROVEMENT_RATIO = 0.05;

const PRICE_PATTERN = /\$\s*(\d[\d,]*(?:\.\d+)?)/g;

// Boilerplate words that don't identify a product or variant.
const NOISE_WORDS = new Set([
  "a",
  "an",
  "and",
  "at",
  "the",
  "for",
  "with",
  "from",
  "or",
  "of",
  "to",
  "in",
  "on",
  "via",
  "plus",
  "delivery",
  "delivered",
  "shipping",
  "shipped",
  "free",
  "post",
  "posted",
  "now",
  "was",
  "new",
  "sale",
  "deal",
  "deals",
  "price",
  "best",
  "each",
  "per",
  "inc",
  "gst",
  "incl",
  "include",
  "includes",
  "online",
  "store",
  "buy",
  "get",
  "after",
  "before",
  "off",
  "when",
  "spend",
  "save",
  "extra",
  "bonus",
  "using",
  "apply",
  "only",
  "code",
  "coupon",
]);

// Speed classes and other specs that listings often include or omit inconsistently.
const SPEC_WORDS = new Set([
  "u1",
  "u2",
  "u3",
  "v10",
  "v30",
  "v60",
  "v90",
  "a1",
  "a2",
  "uhs",
  "hs",
  "c10",
]);

const UNIT_ALIASES: Record<string, string> = {
  gb: "gb",
  tb: "tb",
  mb: "mb",
  kb: "kb",
  ml: "ml",
  kg: "kg",
  g: "g",
  l: "l",
  mah: "mah",
  wh: "wh",
  kw: "kw",
  w: "w",
  v: "v",
  pk: "pack",
  pack: "pack",
  packs: "pack",
  pc: "pc",
  pcs: "pc",
  ct: "ct",
  inch: "inch",
  inches: "inch",
  mm: "mm",
  cm: "cm",
};

const CAPACITY_TOKEN =
  /^\d+(?:\.\d+)?(?:gb|tb|mb|kb|ml|kg|g|l|mah|wh|kw|w|v|pack|pc|ct|inch|mm|cm)$/;

function titleCore(title: string): string {
  let core = title;
  const at = core.lastIndexOf("@");
  if (at > 0) core = core.slice(0, at);
  // Some listings use "… via Store Name" instead of "@ Store Name".
  core = core.replace(/\s+via\s+[^,|]+$/i, " ");
  return core;
}

function stripPrices(text: string): string {
  return text.replace(/\$\s*\d[\d,]*(?:\.\d+)?/g, " ").replace(/\b\d+(?:\.\d+)?\s*%/g, " ");
}

function normalizeUnits(text: string): string {
  return text.replace(
    /(\d+(?:\.\d+)?)\s*-?\s*(gb|tb|mb|kb|ml|kg|mah|wh|kw|w|l|v|g|packs?|pk|pcs?|pc|ct|inches|inch|mm|cm)\b/gi,
    (_match, num: string, unit: string) =>
      `${num}${UNIT_ALIASES[unit.toLowerCase()] ?? unit.toLowerCase()}`,
  );
}

interface TitleFingerprint {
  tokens: Set<string>;
  capacities: string[];
  models: string[];
}

function fingerprint(title: string): TitleFingerprint {
  const normalized = normalizeUnits(stripPrices(titleCore(title))).toLowerCase();
  const tokens = new Set<string>();
  const capacities = new Set<string>();
  const models = new Set<string>();

  for (const token of normalized.match(/[a-z0-9]+/g) ?? []) {
    if (token.length < 2) continue;
    if (NOISE_WORDS.has(token) || SPEC_WORDS.has(token)) continue;
    tokens.add(token);
    if (CAPACITY_TOKEN.test(token)) {
      capacities.add(token);
    } else if (/^\d{3,}$/.test(token)) {
      models.add(token);
    }
  }

  return {
    tokens,
    capacities: [...capacities].sort(),
    models: [...models].sort(),
  };
}

/** Sorted normalised tokens used to identify a product across listing variants. */
export function productTokens(title: string): string[] {
  return [...fingerprint(title).tokens].sort();
}

function sameStringSet(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

/**
 * 0..1 similarity of two deal titles after removing prices, store suffixes,
 * delivery boilerplate and optional speed-class specs. Conflicting capacities
 * (512GB vs 1TB) or model numbers (990 vs 980) force 0.
 */
export function titleSimilarity(titleA: string, titleB: string): number {
  const a = fingerprint(titleA);
  const b = fingerprint(titleB);
  if (!sameStringSet(a.capacities, b.capacities) || !sameStringSet(a.models, b.models)) return 0;
  if (a.tokens.size === 0 || b.tokens.size === 0) return 0;

  let shared = 0;
  for (const token of a.tokens) {
    if (b.tokens.has(token)) shared += 1;
  }
  if (shared < 2) return 0;
  const union = a.tokens.size + b.tokens.size - shared;
  return shared / union;
}

export function sameStore(a: string, b: string): boolean {
  const ka = merchantKey(a);
  const kb = merchantKey(b);
  // Unknown stores stay comparable (e.g. titles using "via Store" don't parse a merchant).
  if (!ka || !kb) return true;
  if (ka === kb) return true;
  return ka.includes(kb) || kb.includes(ka);
}

/** Lowest dollar amount mentioned in a title (the best proxy for the deal price). */
export function titlePrice(title: string): number | null {
  let lowest: number | null = null;
  for (const match of title.matchAll(PRICE_PATTERN)) {
    const value = Number(match[1].replace(/,/g, ""));
    if (Number.isFinite(value) && value > 0 && (lowest === null || value < lowest)) lowest = value;
  }
  return lowest;
}

/** Find the strongest already-sent/in-flight alert that the candidate duplicates. */
export function findDuplicateAlert(
  candidate: AlertRef,
  existing: AlertRef[],
): DuplicateMatch | null {
  const candidatePrice = titlePrice(candidate.title);
  let best: DuplicateMatch | null = null;
  for (const alert of existing) {
    if (alert.nodeId === candidate.nodeId) continue;
    if (!sameStore(candidate.merchant, alert.merchant)) continue;
    const score = titleSimilarity(candidate.title, alert.title);
    if (score < DUPLICATE_TITLE_THRESHOLD) continue;
    if (candidatePrice !== null) {
      const alertPrice = titlePrice(alert.title);
      if (alertPrice !== null && candidatePrice <= alertPrice * (1 - PRICE_IMPROVEMENT_RATIO)) {
        // Materially cheaper repost of the same product: let it alert as a fresh deal.
        continue;
      }
    }
    if (!best || score > best.score) best = { nodeId: alert.nodeId, score };
  }
  return best;
}
