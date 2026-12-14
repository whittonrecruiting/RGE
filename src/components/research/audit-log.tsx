import Link from "next/link";
import type { AuditRow } from "@/lib/research/queries";
import { card, dateTimeFmt, link } from "./format";

const STEP_TEXT: Record<string, string> = {
  discovery: "Discovery",
  company_checks: "Company checks",
  hard_filters: "Candidate filters",
  posting: "Posting check",
  apollo_search: "Apollo people search",
  ai_pick: "Decision maker pick",
  web_contact: "Web contact search",
  apollo_match: "Apollo email lookup",
  contact_checks: "Contact checks",
  result: "Result",
};

const json = (v: unknown) => (v === null || v === undefined ? "none" : JSON.stringify(v, null, 2));

function Json({ label, value }: { label: string; value: unknown }) {
  return (
    <div className="min-w-0">
      <p className="text-xs text-muted">{label}</p>
      <pre className="mt-1 max-h-96 min-w-0 overflow-y-auto whitespace-pre-wrap rounded-xl border border-line bg-bg p-3 font-mono text-xs text-text-soft [overflow-wrap:anywhere]">
        {json(value)}
      </pre>
    </div>
  );
}

/** A run's audit log, oldest first. Each row expands to its logged input and output. */
export function AuditLog({
  rows,
  page,
  pages,
  total,
  runId,
  timeZone,
}: {
  rows: AuditRow[];
  page: number;
  pages: number;
  total: number;
  runId: string;
  timeZone: string;
}) {
  const fmt = dateTimeFmt(timeZone);
  const pageHref = (p: number) => `/campaign/research/log?run=${runId}&page=${p}`;
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <p className="text-sm text-text-soft">
        {total === 1 ? "1 step" : `${total} steps`}
        {pages > 1 && ` · page ${page} of ${pages}`}
      </p>
      {rows.length === 0 ? (
        <p className="text-sm text-muted">Nothing was logged for this run.</p>
      ) : (
        <ol aria-label="Audit log" className="flex min-w-0 flex-col gap-2">
          {rows.map((r) => (
            <li key={r.id} className={card}>
              <details className="min-w-0">
                <summary className="flex min-w-0 cursor-pointer flex-col gap-1 md:flex-row md:flex-wrap md:items-baseline md:gap-3">
                  <span className="text-xs text-muted">{fmt.format(r.at)}</span>
                  <span className="text-sm font-semibold text-text">{STEP_TEXT[r.step] ?? r.step}</span>
                  {r.mpcHeadline && <span className="min-w-0 text-sm text-text-soft [overflow-wrap:anywhere]">{r.mpcHeadline}</span>}
                  {r.companyName && <span className="min-w-0 text-sm text-text-soft [overflow-wrap:anywhere]">{r.companyName}</span>}
                  {r.error && <span className="min-w-0 text-sm text-deny [overflow-wrap:anywhere]">{r.error}</span>}
                </summary>
                <div className="mt-3 flex min-w-0 flex-col gap-2">
                  <Json label="Input" value={r.input} />
                  <Json label="Output" value={r.output} />
                </div>
              </details>
            </li>
          ))}
        </ol>
      )}
      {pages > 1 && (
        <nav aria-label="Log pages" className="flex flex-wrap gap-4">
          {page > 1 && (
            <Link href={pageHref(page - 1)} className={link}>
              Earlier steps
            </Link>
          )}
          {page < pages && (
            <Link href={pageHref(page + 1)} className={link}>
              Later steps
            </Link>
          )}
        </nav>
      )}
    </div>
  );
}
