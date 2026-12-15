import Link from "next/link";
import type { FeedFilter } from "@/lib/drafting/queries";

const FILTERS: { value: FeedFilter; label: string }[] = [
  { value: "all", label: "All" },
  { value: "flagged", label: "Flagged" },
  { value: "advertised", label: "Advertised" },
  { value: "speculative", label: "Speculative" },
];

/** "Mon, Dec 14" for a YYYY-MM-DD local date (no time zone shift). */
export function feedDate(day: string): string {
  const [y, m, d] = day.split("-").map(Number) as [number, number, number];
  return new Intl.DateTimeFormat("en-US", { timeZone: "UTC", weekday: "short", month: "short", day: "numeric" }).format(new Date(Date.UTC(y, m - 1, d)));
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** Date, counts (live from the cards on screen), filter chips, and the amber banner when drafting is blocked. */
export function FeedHeader({
  basePath,
  today,
  counts,
  filter,
  blocked,
}: {
  basePath: string;
  today: string;
  counts: { pending: number; flagged: number; denied: number };
  filter: FeedFilter;
  blocked: string | null;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <p className="text-sm text-text-soft [overflow-wrap:anywhere]">
        {feedDate(today)} · <span className="font-semibold text-gold">{plural(counts.pending, "draft", "drafts")}</span> · {counts.denied} denied ·{" "}
        <span className="font-semibold text-gold">{counts.flagged} need your call</span>
      </p>
      <nav aria-label="Filter" className="flex flex-wrap gap-2">
        {FILTERS.map((f) => (
          <Link
            key={f.value}
            href={f.value === "all" ? basePath : `${basePath}?filter=${f.value}`}
            aria-current={filter === f.value ? "true" : undefined}
            className={`inline-flex min-h-11 items-center rounded-full border px-4 text-xs font-semibold uppercase tracking-[0.14em] ${
              filter === f.value ? "border-text bg-hover text-text" : "border-line text-text-soft hover:bg-hover"
            }`}
          >
            {f.label}
          </Link>
        ))}
      </nav>
      {blocked && (
        <div role="status" className="flex min-w-0 flex-col gap-1 rounded-xl border border-flag bg-flag/10 p-4 text-sm md:flex-row md:items-center md:gap-4">
          <p className="min-w-0 text-flag [overflow-wrap:anywhere]">{blocked}</p>
          <Link href="/settings" className="text-text underline underline-offset-2">
            Open Settings
          </Link>
        </div>
      )}
    </div>
  );
}
