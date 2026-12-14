import Link from "next/link";
import type { CampaignResearch, RunView } from "@/lib/research/queries";
import { card, formatRunDate, link, plural, timeFmt, usd } from "./format";

export const RESEARCH_EMPTY = "Research runs at 5:00 AM on send days once inboxes are connected.";

const localDay = (at: Date, tz: string) =>
  new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(at);

/**
 * The health strip's research line: "Research ran 5:02 AM · 41 prospects", the stop reason when a
 * run was stopped, or null when there is no run.
 */
export function researchHealthText(run: RunView | null, timeZone: string, now = new Date()): string | null {
  if (!run) return null;
  // A run can finish as "done" and still carry a stop reason (no inbox, no key, no active MPC).
  if (run.stopReason !== null || run.status === "stopped" || run.status === "failed") {
    return `Research stopped: ${run.stopReason ?? "it did not finish"}`;
  }
  const time = timeFmt(timeZone).format(run.startedAt);
  const when = run.runDate === localDay(now, timeZone) ? time : `${formatRunDate(run.runDate)}, ${time}`;
  const found = plural(run.found, "prospect", "prospects");
  return run.status === "running" ? `Research running since ${when} · ${found} so far` : `Research ran ${when} · ${found}`;
}

function Stat({ label, value, gold = false }: { label: string; value: string | number; gold?: boolean }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-muted">{label}</dt>
      <dd className={`text-lg font-semibold ${gold ? "text-gold" : "text-text"}`}>{value}</dd>
    </div>
  );
}

const STATUS_TEXT: Record<RunView["status"], string> = {
  running: "Running",
  done: "Finished",
  stopped: "Stopped",
  failed: "Did not finish",
};

/** True when the run stopped early, whatever its status says. */
export const runStopped = (run: RunView | null): boolean =>
  run !== null && (run.stopReason !== null || run.status === "stopped" || run.status === "failed");

/** One run's headline numbers. Gold marks the prospects waiting on the user. */
export function RunSummary({ run, timeZone }: { run: RunView; timeZone: string }) {
  const started = timeFmt(timeZone).format(run.startedAt);
  return (
    <div className={`${card} flex flex-col gap-3`}>
      <p className="text-sm text-text-soft [overflow-wrap:anywhere]">
        {formatRunDate(run.runDate)} · started {started} · {STATUS_TEXT[run.status]}
      </p>
      {run.stopReason && (
        <p role="status" className="text-sm text-flag [overflow-wrap:anywhere]">
          {run.stopReason}
        </p>
      )}
      <dl className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
        <Stat label="Found of target" value={`${run.found} of ${run.target}`} gold={run.found > 0} />
        <Stat label="Clean" value={run.clean} />
        <Stat label="Flagged" value={run.flagged} />
        <Stat label="Needs research" value={run.needsResearch} />
        <Stat label="Dropped" value={run.dropped} />
        <Stat label="Apollo lookups" value={run.apolloMatches} />
      </dl>
      {run.aiCostUsd !== null && <p className="text-xs text-muted">Estimated AI and web search cost: {usd(run.aiCostUsd)}</p>}
    </div>
  );
}

/** The Campaign tab's Research section body: found vs target, shortfalls, exhausted MPCs and Apollo lookups today. */
export function ResearchOverview({ research, timeZone }: { research: CampaignResearch; timeZone: string }) {
  const { run, exhausted, apolloLookupsToday } = research;
  if (!run) {
    return (
      <>
        <p className="text-sm text-muted">{RESEARCH_EMPTY}</p>
        {exhausted.length > 0 && <ExhaustedList exhausted={exhausted} />}
      </>
    );
  }
  return (
    <>
      <p className="text-sm text-text-soft [overflow-wrap:anywhere]">
        {formatRunDate(run.runDate)} · started {timeFmt(timeZone).format(run.startedAt)}
      </p>
      {run.stopReason && (
        <p role="status" className="text-sm text-flag [overflow-wrap:anywhere]">
          {run.stopReason}
        </p>
      )}
      <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Stat label="Found of target" value={`${run.found} of ${run.target}`} gold={run.found > 0} />
        <Stat label="MPCs short of target" value={run.shortfallMpcs} />
        <Stat label="Exhausted MPCs" value={exhausted.length} />
        <Stat label="Apollo lookups today" value={apolloLookupsToday} />
      </dl>
      {exhausted.length > 0 && <ExhaustedList exhausted={exhausted} />}
      <Link href="/campaign/research" className={link}>
        View research
      </Link>
    </>
  );
}

function ExhaustedList({ exhausted }: { exhausted: { id: string; headline: string }[] }) {
  return (
    <div className="min-w-0">
      <p className="text-xs text-muted">No new companies left for these searches:</p>
      <ul className="mt-1 flex flex-col gap-1">
        {exhausted.map((m) => (
          <li key={m.id} className="min-w-0 text-sm [overflow-wrap:anywhere]">
            <Link href={`/mpcs/${m.id}`} className="text-text underline underline-offset-2 hover:text-gold">
              {m.headline}
            </Link>
          </li>
        ))}
      </ul>
    </div>
  );
}
