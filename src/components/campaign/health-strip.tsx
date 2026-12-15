import Link from "next/link";
import type { InboxView } from "@/lib/inboxes/queries";
import type { RunView } from "@/lib/research/queries";
import { researchHealthText, runStopped } from "@/components/research/run-summary";

const EMPTY = "Research and sending start once inboxes are connected.";

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

function Pill({ tone, children }: { tone: string; children: React.ReactNode }) {
  return (
    <span className={`inline-block rounded-full border px-3 py-1 text-xs font-semibold ${tone}`}>{children}</span>
  );
}

/**
 * Top of the Campaign tab: the latest research run ("Research ran 5:02 AM · 41 prospects", or why it
 * stopped), the drafts waiting for approval, how many inboxes are live, which need attention, and whether mail history is still importing.
 */
export function HealthStrip({
  inboxes,
  research = null,
  timeZone,
  pendingDrafts = 0,
}: {
  inboxes: InboxView[];
  research?: RunView | null;
  timeZone: string;
  /** Drafts waiting for approval across the agency. Hidden at zero. */
  pendingDrafts?: number;
}) {
  const researchText = researchHealthText(research, timeZone);
  const stopped = runStopped(research);
  const connected = inboxes.filter((i) => i.status === "connected");
  const needReconnect = inboxes.filter((i) => i.status === "needs_reconnect").length;
  const importing = connected.some((i) => i.backfillDoneAt === null);
  const anyInbox = connected.length > 0 || needReconnect > 0;

  return (
    <section aria-label="Campaign health" className="flex min-w-0 flex-col gap-3 rounded border border-line bg-card p-4 md:p-6">
      {researchText && (
        <p className={`text-sm [overflow-wrap:anywhere] ${stopped ? "text-flag" : "text-text"}`}>
          {researchText}{" "}
          <Link href="/campaign/research" className="text-gold underline underline-offset-2">
            View research
          </Link>
        </p>
      )}
      {pendingDrafts > 0 && (
        <p className="text-sm text-text">
          <Link href="/approvals" className="font-semibold text-gold underline underline-offset-2">
            {plural(pendingDrafts, "draft", "drafts")}
          </Link>{" "}
          waiting for approval
        </p>
      )}
      {anyInbox ? (
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <Pill tone="border-ok text-ok">{plural(connected.length, "inbox connected", "inboxes connected")}</Pill>
          {needReconnect > 0 && <Pill tone="border-flag text-flag">{needReconnect} need reconnecting</Pill>}
          {importing && <Pill tone="border-line text-text-soft">Importing mail history</Pill>}
          <Link href="/settings#inboxes" className="text-sm text-gold underline underline-offset-2">
            Manage inboxes
          </Link>
        </div>
      ) : (
        <p className="text-sm text-muted">
          {EMPTY}{" "}
          <Link href="/settings#inboxes" className="text-gold underline underline-offset-2">
            Connect an inbox
          </Link>
        </p>
      )}
    </section>
  );
}
