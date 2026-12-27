/** Small pure helpers shared across modules. */

export function nodeIdFromLink(link: string | null | undefined): number | null {
  if (!link) return null;
  const match = /\/node\/(\d+)/.exec(link);
  if (!match) return null;
  const id = Number(match[1]);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

// Best-effort: first check "@ Store" and delivery "… via Store";
// otherwise accept a trailing "via Store Name" with 2+ capitalised words.
// Single capitalised words (e.g. "via USB-C") are too ambiguous to treat as a store.
function cleanMerchantTail(tail: string): string {
  const cut = tail
    .split("|", 1)[0]
    .trim()
    .replace(/^[-–—\s]+|[-–—\s]+$/g, "");
  return cut.slice(0, 80);
}

export function extractMerchant(title: string): string {
  const trimmed = title.trim();
  const at = trimmed.lastIndexOf("@");
  if (at >= 0) return cleanMerchantTail(trimmed.slice(at + 1));
  const deliveryVia =
    /\b(?:delivery|delivered|shipping|shipped)\s+via\s+([^|]+?)(?:\s*\|.*)?$/i.exec(trimmed);
  if (deliveryVia) return cleanMerchantTail(deliveryVia[1]);
  const namedVia = /\s+via\s+([A-Z][A-Za-z0-9&'.-]*(?:\s+[A-Z][A-Za-z0-9&'.-]*)+)\s*$/.exec(
    trimmed,
  );
  if (namedVia) return cleanMerchantTail(namedVia[1]);
  return "";
}

/** Normalised lookup key for a store name ("Harvey  Norman" -> "harvey norman"). */
export function merchantKey(merchant: string): string {
  return merchant
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[.,!?;:]+$/g, "");
}

export function htmlEscape(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function truncate(value: string, max: number): string {
  if (max <= 1 || value.length <= max) return value.slice(0, Math.max(0, max));
  return value.slice(0, max - 1).trimEnd() + "…";
}

export const CATEGORY_LABELS: Record<string, string> = {
  electronics: "Electronics",
  gaming: "Gaming",
  home: "Home",
  tools_auto: "Tools & Auto",
  fashion: "Fashion",
  health_beauty: "Health & Beauty",
  groceries: "Groceries",
  kids_pets: "Kids & Pets",
  travel: "Travel",
  finance: "Finance",
  services: "Services",
  other: "Other",
};

export function categoryLabel(category: string): string {
  const key = category.trim().toLowerCase();
  return CATEGORY_LABELS[key] ?? (category.trim() || "Other");
}

export function knownCategoryKeys(): string[] {
  return Object.keys(CATEGORY_LABELS).filter((key) => key !== "other");
}

export function fitLabel(matchScore: number): string {
  if (matchScore >= 3.5) return "Excellent fit";
  if (matchScore >= 2.5) return "Good fit";
  if (matchScore >= 1.5) return "Partial fit";
  if (matchScore >= 0.5) return "Weak fit";
  return "No fit";
}

/** Constant-time-ish comparison for secrets (length + XOR over UTF-8 bytes). */
export function safeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const ea = enc.encode(a);
  const eb = enc.encode(b);
  let diff = ea.length ^ eb.length;
  const len = Math.max(ea.length, eb.length);
  for (let i = 0; i < len; i++) {
    diff |= (ea[i] ?? 0) ^ (eb[i] ?? 0);
  }
  return diff === 0;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
