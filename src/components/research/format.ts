import type { EmailTier } from "@/db/schema";
import { CODE_TEXT } from "@/lib/research/types";

/** Shared look for the research screens: cards with a 12 px radius, amber for flags. */
export const card = "min-w-0 rounded-xl border border-line bg-surface p-4";
export const chip = "inline-block whitespace-nowrap rounded-full border px-2.5 py-0.5 text-xs font-semibold";
export const link = "text-sm text-gold underline underline-offset-2";

export const timeFmt = (tz: string) => new Intl.DateTimeFormat("en-US", { timeZone: tz, hour: "numeric", minute: "2-digit" });
export const dateTimeFmt = (tz: string) =>
  new Intl.DateTimeFormat("en-US", { timeZone: tz, month: "short", day: "numeric", hour: "numeric", minute: "2-digit", second: "2-digit" });

/** "Dec 14, 2026" for a YYYY-MM-DD local date (no time zone shift). */
export function formatRunDate(runDate: string): string {
  const [y, m, d] = runDate.split("-").map(Number) as [number, number, number];
  return new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "short", day: "numeric", year: "numeric" }).format(
    new Date(Date.UTC(y, m - 1, d)),
  );
}

export const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export const usd = (n: number) => `$${n.toFixed(2)}`;

export const TIER_TEXT: Record<EmailTier, string> = {
  T1: "T1, verified",
  T2: "T2, verified on a catch-all domain",
  T3: "T3, independently validated",
  T4: "T4, published on the company site",
  T5: "T5, found in sent mail",
  T6: "T6, unverified",
};

/** The plain text of a code, or null for a code the app has no text for (never invented here). */
export function codeText(code: string): string | null {
  return Object.prototype.hasOwnProperty.call(CODE_TEXT, code) ? CODE_TEXT[code as keyof typeof CODE_TEXT] : null;
}
