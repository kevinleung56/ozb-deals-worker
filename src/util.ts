/** Small pure helpers shared across modules. */

export function nodeIdFromLink(link: string | null | undefined): number | null {
  if (!link) return null;
  const match = /\/node\/(\d+)/.exec(link);
  if (!match) return null;
  const id = Number(match[1]);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

/** Best-effort store name from an OzBargain title (the part after the last '@'). */
export function extractMerchant(title: string): string {
  if (!title.includes("@")) return "";
  const tail = title.slice(title.lastIndexOf("@") + 1).trim();
  const cut = tail.split("|", 1)[0].trim().replace(/^[-–—\s]+|[-–—\s]+$/g, "");
  return cut.slice(0, 80);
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
