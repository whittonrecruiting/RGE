import Link from "next/link";
import type { MpcResearchView } from "@/lib/research/queries";
import { formatRunDate, link } from "./format";
import { PreviewButton } from "./preview-button";
import { ProspectList } from "./prospect-list";
import { RESEARCH_EMPTY } from "./run-summary";

export const EXHAUSTED_TEXT = "No new companies left for this search. Widen it with more target cities, adjacent specialties or remote.";

/** The MPC page's Research card: last daily result, shortfall, exhausted, preview button and the latest preview. */
export function MpcResearchCard({ mpcId, view }: { mpcId: string; view: MpcResearchView }) {
  const { lastDaily, preview } = view;
  const when = lastDaily ? (lastDaily.isToday ? "today" : `on ${formatRunDate(lastDaily.runDate)}`) : "";
  return (
    <div className="flex min-w-0 flex-col gap-4">
      {lastDaily ? (
        <div className="flex min-w-0 flex-col gap-1">
          <p className="text-sm text-text">
            <span className={lastDaily.found > 0 ? "font-semibold text-gold" : "font-semibold"}>
              Found {lastDaily.found} of {lastDaily.target}
            </span>{" "}
            {when}
            {lastDaily.status === "running" && " so far"}
          </p>
          {lastDaily.shortfallReason && lastDaily.found < lastDaily.target && (
            <p className="text-sm text-text-soft [overflow-wrap:anywhere]">{lastDaily.shortfallReason}</p>
          )}
          <Link href={`/campaign/research?run=${lastDaily.runId}&owner=team`} className={link}>
            View research
          </Link>
        </div>
      ) : (
        <p className="text-sm text-muted">{RESEARCH_EMPTY}</p>
      )}

      {view.exhausted && (
        <div role="status" className="flex min-w-0 flex-col gap-1 rounded-xl border border-flag p-4">
          <p className="text-sm text-text [overflow-wrap:anywhere]">{EXHAUSTED_TEXT}</p>
          {view.canEdit && (
            <Link href={`/mpcs/${mpcId}#profile`} className={link}>
              Edit the search
            </Link>
          )}
        </div>
      )}

      {view.canPreview && (
        <PreviewButton mpcId={mpcId} disabledReason={view.previewedToday ? "This MPC already had a research preview today." : null} />
      )}

      {preview && (
        <div className="flex min-w-0 flex-col gap-3">
          <h3 className="text-sm font-semibold text-text">Preview from {formatRunDate(preview.runDate)}</h3>
          {!preview.finished ? (
            <p className="text-sm text-text-soft">The preview is still running.</p>
          ) : null}
          {(preview.finished || preview.prospects.length > 0) && (
            <ProspectList rows={preview.prospects} showMpc={false} empty="The preview found no companies to show." />
          )}
        </div>
      )}
    </div>
  );
}
