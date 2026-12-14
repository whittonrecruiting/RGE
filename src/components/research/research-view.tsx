import Link from "next/link";
import { Section } from "@/components/mpc/section";
import { quietButton, fieldClass } from "@/components/mpc/ui";
import type { FailureView, ProspectView, RunMpcView, RunView, Scope, UsageRow } from "@/lib/research/queries";
import { formatRunDate, link } from "./format";
import { MpcTable } from "./mpc-table";
import { NeedsResearchList } from "./needs-research-list";
import { ProspectList } from "./prospect-list";
import { RESEARCH_EMPTY, RunSummary } from "./run-summary";
import { UsageCard } from "./usage-card";

export type ResearchViewProps = {
  /** "/campaign/research", or the dev page's own path. */
  basePath: string;
  runs: RunView[];
  detail: { run: RunView; mpcs: RunMpcView[]; prospects: ProspectView[]; needsResearch: ProspectView[]; failures: FailureView[] } | null;
  scope: Scope;
  usage: { rows: UsageRow[]; total: UsageRow } | null;
  canAudit: boolean;
  timeZone: string;
};

const SCOPES: { value: Scope; label: string }[] = [
  { value: "mine", label: "Mine" },
  { value: "team", label: "Team" },
];

function ScopeFilter({ basePath, runId, scope }: { basePath: string; runId: string; scope: Scope }) {
  return (
    <nav aria-label="Owner" className="flex flex-wrap gap-2">
      {SCOPES.map((s) => (
        <Link
          key={s.value}
          href={`${basePath}?run=${runId}&owner=${s.value}`}
          aria-current={scope === s.value ? "true" : undefined}
          className={`inline-flex min-h-11 items-center rounded border px-4 text-xs font-semibold uppercase tracking-[0.14em] ${
            scope === s.value ? "border-gold bg-hover text-gold" : "border-line text-text-soft hover:bg-hover"
          }`}
        >
          {s.label}
        </Link>
      ))}
    </nav>
  );
}

function RunPicker({ basePath, runs, selected, scope }: { basePath: string; runs: RunView[]; selected: RunView; scope: Scope }) {
  // The selected run is listed even when it is not among the newest daily runs (a preview, or an older run).
  const options = runs.some((r) => r.id === selected.id) ? runs : [selected, ...runs];
  return (
    <form method="get" action={basePath} className="flex min-w-0 flex-col gap-2 md:flex-row md:items-end">
      <input type="hidden" name="owner" value={scope} />
      <label className="flex min-w-0 flex-col gap-1 text-xs text-muted md:w-80">
        Run
        <select name="run" defaultValue={selected.id} className={fieldClass}>
          {options.map((r) => (
            <option key={r.id} value={r.id}>
              {formatRunDate(r.runDate)}
              {r.kind === "preview" ? " preview" : ""} · {r.found} of {r.target} found
            </option>
          ))}
        </select>
      </label>
      <div>
        <button type="submit" className={quietButton}>
          Show
        </button>
      </div>
    </form>
  );
}

/** The /campaign/research screen: run picker, per-MPC results, prospects, needs research, failures and usage. */
export function ResearchView({ basePath, runs, detail, scope, usage, canAudit, timeZone }: ResearchViewProps) {
  return (
    <div className="flex min-w-0 flex-col gap-6">
      <Link href="/campaign" className="text-xs font-semibold uppercase tracking-[0.14em] text-text-soft hover:text-gold">
        Back to Campaign
      </Link>
      {!detail ? (
        <Section title="Research">
          <p className="text-sm text-muted">{RESEARCH_EMPTY}</p>
        </Section>
      ) : (
        <>
          <Section title="Run">
            <RunPicker basePath={basePath} runs={runs} selected={detail.run} scope={scope} />
            <ScopeFilter basePath={basePath} runId={detail.run.id} scope={scope} />
            <RunSummary run={detail.run} timeZone={timeZone} />
            {canAudit && (
              <Link href={`/campaign/research/log?run=${detail.run.id}`} className={link}>
                View the audit log
              </Link>
            )}
          </Section>
          <Section title="MPCs">
            <MpcTable rows={detail.mpcs} />
          </Section>
          <Section title="Prospects">
            <ProspectList rows={detail.prospects} />
          </Section>
          <Section title="Needs research">
            <NeedsResearchList rows={detail.needsResearch} />
          </Section>
          {detail.failures.length > 0 && (
            <Section title="Failed">
              <FailureList rows={detail.failures} />
            </Section>
          )}
        </>
      )}
      {usage && (
        <Section title="Usage">
          <UsageCard rows={usage.rows} total={usage.total} />
        </Section>
      )}
    </div>
  );
}

export const NO_RETRY = "RGE will not retry this one.";

/** Candidates research gave up on, each with its reason. */
export function FailureList({ rows }: { rows: FailureView[] }) {
  return (
    <ul aria-label="Failed research" className="flex min-w-0 flex-col gap-2">
      {rows.map((f) => (
        <li key={f.candidateId} className="min-w-0 rounded-xl border border-line bg-surface p-4 text-sm">
          <p className="font-semibold text-text [overflow-wrap:anywhere]">
            {f.companyName} <span className="font-normal text-muted">({f.domain})</span>
          </p>
          <p className="text-xs text-muted [overflow-wrap:anywhere]">For {f.mpcHeadline}</p>
          <p className="mt-1 text-deny [overflow-wrap:anywhere]">{f.reason}</p>
          <p className="text-text-soft">{NO_RETRY}</p>
        </li>
      ))}
    </ul>
  );
}
