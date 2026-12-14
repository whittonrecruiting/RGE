import type { UsageRow } from "@/lib/research/queries";
import { RESEARCH_COST_CEILING_USD } from "@/lib/ai/usage";
import { card, usd } from "./format";

function Row({ r, total = false }: { r: UsageRow; total?: boolean }) {
  const stats: { label: string; value: string }[] = [
    { label: "AI and web search cost", value: usd(r.aiCostUsd) },
    { label: "Web searches", value: String(r.webSearches) },
    { label: "Apollo lookups today", value: String(r.apolloMatchesToday) },
    { label: "Apollo lookups this month", value: String(r.apolloMatchesMonth) },
    { label: "Cost per prospect", value: r.costPerProspectUsd === null ? "None yet" : usd(r.costPerProspectUsd) },
  ];
  const nearCeiling = !total && r.aiCostUsd >= RESEARCH_COST_CEILING_USD * 0.8;
  return (
    <li className={`${card} flex flex-col gap-2`}>
      <p className={`min-w-0 text-sm font-semibold [overflow-wrap:anywhere] ${total ? "text-gold" : "text-text"}`}>{r.name}</p>
      <dl className="grid grid-cols-2 gap-2 md:grid-cols-5">
        {stats.map((s) => (
          <div key={s.label} className="min-w-0">
            <dt className="text-xs text-muted">{s.label}</dt>
            <dd className="text-sm font-semibold text-text">{s.value}</dd>
          </div>
        ))}
      </dl>
      {nearCeiling && (
        <p className="text-sm text-flag">
          Research stops paid AI steps at {usd(RESEARCH_COST_CEILING_USD)} a month for this recruiter.
        </p>
      )}
    </li>
  );
}

/** This month's research usage per recruiter and for the team. Owners and Admins only. */
export function UsageCard({ rows, total }: { rows: UsageRow[]; total: UsageRow }) {
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <p className="text-sm text-text-soft">This month so far. Costs are estimates from AI and web search usage.</p>
      <ul aria-label="Usage by recruiter" className="flex min-w-0 flex-col gap-3">
        {rows.map((r) => (
          <Row key={r.userId} r={r} />
        ))}
        <Row r={total} total />
      </ul>
    </div>
  );
}
