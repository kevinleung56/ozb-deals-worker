/** Shopper profile + learned-feedback prompt building. */
import type { ClassificationResult, LearnedContext, Profile } from "./types";
import { truncate } from "./util";

export interface MerchantStat {
  merchant: string;
  n: number;
  likes: number;
}

export interface CategoryStat {
  category: string;
  n: number;
  likes: number;
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

/** Turn repeated negative merchant feedback into short note lines. */
export function formatMerchantNotes(stats: MerchantStat[], max = 3): string[] {
  return stats
    .filter((s) => s.n >= 2 && s.likes === 0)
    .slice(0, max)
    .map(
      (s) =>
        `Rejected ${plural(s.n, "deal")} from ${s.merchant} and liked none in the last 30 days.`,
    );
}

/** Turn repeated category feedback into short note lines (both negative and positive). */
export function formatCategoryNotes(stats: CategoryStat[], max = 3): string[] {
  const notes: string[] = [];
  for (const s of stats) {
    if (notes.length >= max) break;
    if (s.likes === 0 && s.n >= 2) {
      notes.push(
        `Rejected ${plural(s.n, s.category + " deal")} and liked none in the last 30 days.`,
      );
    } else if (s.likes >= 2 && s.likes >= s.n * 0.6) {
      notes.push(`Liked ${s.likes} of ${s.n} recent ${s.category} deals.`);
    }
  }
  return notes;
}

function cleanList(values: string[] | undefined, itemMax = 160): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values ?? []) {
    const value = truncate(String(raw).replace(/\s+/g, " ").trim(), itemMax);
    if (!value) continue;
    const key = value.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(value);
  }
  return out;
}

export function hasBaseProfile(profile: Profile): boolean {
  return Boolean(profile.about.trim()) || profile.want.length > 0 || profile.avoid.length > 0;
}

export interface LearningPhase {
  active: boolean;
  startedAt: number | null;
  endsAt: number | null;
  day: number;
}

/** Time-boxed onboarding phase; ends by elapsed time only, never by rating count. */
export function learningPhaseInfo(
  startedAt: number | null,
  days: number,
  now: number,
): LearningPhase {
  if (days <= 0 || startedAt === null) {
    return { active: false, startedAt, endsAt: null, day: 0 };
  }
  const endsAt = startedAt + days * 86_400;
  const active = now < endsAt;
  const elapsedDays = Math.max(0, Math.floor((now - startedAt) / 86_400));
  const day = active ? Math.min(days, elapsedDays + 1) : days;
  return { active, startedAt, endsAt, day };
}

/** During onboarding, push every `maybe` as well as confident `alert`s. */
export function learningPushEligible(
  result: Pick<ClassificationResult, "verdict" | "confidence">,
  minConfidence: number,
): boolean {
  return (
    result.verdict === "maybe" ||
    (result.verdict === "alert" && result.confidence >= minConfidence)
  );
}

export interface ShopperStateInput {
  profile: Profile;
  extraWant?: string[];
  extraAvoid?: string[];
  learned?: LearnedContext;
}

export const MAX_SHOPPER_STATE_CHARS = 4000;

// Per-section character budgets keep every section present even when the user adds
// many preferences or feedback rows. Order = priority when the total is trimmed.
const ABOUT_BUDGET = 350;
const WANTS_BUDGET = 950;
const AVOIDS_BUDGET = 750;
const LIKED_BUDGET = 650;
const REJECTED_BUDGET = 650;
const NOTES_BUDGET = 550;

function section(label: string, items: string[], separator: string, budget: number): string {
  if (items.length === 0) return "";
  const room = Math.max(0, budget - label.length);
  const body = truncate(items.join(separator), room);
  return body ? label + body : "";
}

/**
 * Compact shopper block placed at the top of the classifier prompt.
 * Keep it short: small models lose accuracy with long prompts.
 */
export function buildShopperState(input: ShopperStateInput): string {
  const about = (input.profile.about ?? "").replace(/\s+/g, " ").trim();
  const wants = cleanList([...(input.profile.want ?? []), ...(input.extraWant ?? [])]);
  const avoids = cleanList([...(input.profile.avoid ?? []), ...(input.extraAvoid ?? [])]);
  const learned = input.learned;
  const liked = cleanList(learned?.likedExamples, 180).slice(0, 5);
  const disliked = cleanList(learned?.dislikedExamples, 180).slice(0, 5);
  const notes = cleanList(learned?.notes, 200).slice(0, 5);

  const parts = [
    about ? section("About: ", [truncate(about, 600)], " ", ABOUT_BUDGET) : "",
    section("Wants: ", wants.slice(0, 20), "; ", WANTS_BUDGET),
    section("Avoids: ", avoids.slice(0, 20), "; ", AVOIDS_BUDGET),
    section("Liked deals (most recent first): ", liked, " | ", LIKED_BUDGET),
    section("Rejected deals (most recent first): ", disliked, " | ", REJECTED_BUDGET),
    section("Learned notes: ", notes, " ", NOTES_BUDGET),
  ].filter(Boolean);

  return truncate(parts.join("\n"), MAX_SHOPPER_STATE_CHARS);
}
