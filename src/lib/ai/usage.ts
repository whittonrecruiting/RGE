import { and, count, eq, gt, gte, sql } from "drizzle-orm";
import { aiUsage } from "@/db/schema";
import { withAgency } from "@/db/with-agency";
import type { Member } from "@/lib/auth";
import type { Tx } from "@/db/client";
import { costUsd, MODELS, NO_USAGE, PRICES, type AiUsage, type ModelId } from "./models";

/** Paid AI calls (extraction, Find more and sample pitches together), over rolling windows. The only place to change them. */
export const AI_LIMITS = { perUserPerHour: 30, perAgencyPerDay: 300 } as const;

export const USER_HOURLY_LIMIT_ERROR = "You've hit the hourly limit for AI lookups. Try again later.";
export const AGENCY_DAILY_LIMIT_ERROR = "Your agency has hit today's limit for AI lookups. Try again tomorrow.";

/** Month-to-date estimated AI and web search cost per recruiter at which research stops paid AI steps. */
export const RESEARCH_COST_CEILING_USD = 100;

export type AiPurpose = "extraction" | "find_more" | "sample_pitch" | "research_discovery" | "research_contact" | "drafting" | "draft_check" | "ask_rge";

/**
 * Returns the error to show when the member or their agency is at a limit, otherwise null. Run it
 * right before the model call. Two calls racing past the check can both run; the limit is a cost
 * guard, not an exact quota.
 */
export async function aiLimitError(member: Member): Promise<string | null> {
  return withAgency(member.agencyId, async (tx) => {
    const [user] = await tx
      .select({ n: count() })
      .from(aiUsage)
      .where(and(eq(aiUsage.userId, member.userId), gt(aiUsage.createdAt, sql`now() - interval '1 hour'`)));
    if (user.n >= AI_LIMITS.perUserPerHour) return USER_HOURLY_LIMIT_ERROR;
    const [agency] = await tx
      .select({ n: count() })
      .from(aiUsage)
      .where(gt(aiUsage.createdAt, sql`now() - interval '24 hours'`));
    if (agency.n >= AI_LIMITS.perAgencyPerDay) return AGENCY_DAILY_LIMIT_ERROR;
    return null;
  });
}

/** Records one paid call, success or failure. */
export async function recordAiUsage(
  member: Member,
  purpose: AiPurpose,
  usage: AiUsage = NO_USAGE,
  model: ModelId = MODELS.extract,
): Promise<void> {
  await withAgency(member.agencyId, (tx) =>
    tx.insert(aiUsage).values({
      agencyId: member.agencyId,
      userId: member.userId,
      purpose,
      model,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      webSearches: usage.webSearches,
    }),
  );
}

/**
 * Runs one paid call: checks the limits first, then always records a usage row (0s when the call
 * failed before usage was known). Returns the limit error instead of calling when over a limit.
 */
export async function meteredAiCall<T>(
  member: Member,
  purpose: AiPurpose,
  call: (onUsage: (u: AiUsage) => void) => Promise<T>,
  model: ModelId = MODELS.extract,
): Promise<{ limited: string } | { value: T }> {
  const limited = await aiLimitError(member);
  if (limited) return { limited };
  let usage: AiUsage = NO_USAGE;
  try {
    return { value: await call((u) => (usage = u)) };
  } finally {
    await recordAiUsage(member, purpose, usage, model);
  }
}

/**
 * Records one paid call made by a background step, which has no signed-in member. The caller
 * passes the agency and the user to bill (the MPC owner), inside its own agency transaction.
 */
export async function recordSystemAiUsage(
  tx: Tx,
  row: { agencyId: string; userId: string; purpose: AiPurpose; model: ModelId; usage: AiUsage },
): Promise<void> {
  await tx.insert(aiUsage).values({
    agencyId: row.agencyId,
    userId: row.userId,
    purpose: row.purpose,
    model: row.model,
    inputTokens: row.usage.inputTokens,
    outputTokens: row.usage.outputTokens,
    webSearches: row.usage.webSearches,
  });
}

/** The UTC instant at which the calendar month containing `now` began in `timeZone`. */
export function startOfLocalMonth(now: Date, timeZone: string): Date {
  const offsetMs = (at: Date) => {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
    }).formatToParts(at);
    const v = (t: string) => Number(parts.find((p) => p.type === t)!.value);
    return Date.UTC(v("year"), v("month") - 1, v("day"), v("hour"), v("minute"), v("second")) - Math.floor(at.getTime() / 1000) * 1000;
  };
  const local = new Date(now.getTime() + offsetMs(now));
  const naive = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), 1);
  // The offset at the start of the month can differ from now's (daylight saving), so refine once.
  let guess = naive - offsetMs(new Date(naive - offsetMs(now)));
  guess = naive - offsetMs(new Date(guess));
  return new Date(guess);
}

/**
 * Estimated AI and web search cost in USD of one user's usage rows in the current local calendar
 * month. Interactive calls count too. Rows with a model that has no price (old seed data) count 0.
 */
export async function recruiterMonthCostUsd(tx: Tx, userId: string, now: Date, timeZone: string): Promise<number> {
  const since = startOfLocalMonth(now, timeZone);
  const rows = await tx
    .select({
      model: aiUsage.model,
      inputTokens: sql<number>`coalesce(sum(${aiUsage.inputTokens}), 0)`.mapWith(Number),
      outputTokens: sql<number>`coalesce(sum(${aiUsage.outputTokens}), 0)`.mapWith(Number),
      webSearches: sql<number>`coalesce(sum(${aiUsage.webSearches}), 0)`.mapWith(Number),
    })
    .from(aiUsage)
    .where(and(eq(aiUsage.userId, userId), gte(aiUsage.createdAt, since)))
    .groupBy(aiUsage.model);
  let total = 0;
  for (const r of rows) {
    if (r.model in PRICES) total += costUsd(r.model as ModelId, r);
  }
  return total;
}
