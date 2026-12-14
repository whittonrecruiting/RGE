import type { ProspectView } from "@/lib/research/queries";
import { ProspectCard } from "./prospect-list";

/** Prospects RGE could not finish (no decision maker, no verified email, unconfirmed posting), each with its reason. */
export function NeedsResearchList({ rows, showMpc = true }: { rows: ProspectView[]; showMpc?: boolean }) {
  if (rows.length === 0) return <p className="text-sm text-muted">Nothing needs research in this run.</p>;
  return (
    <ul aria-label="Needs research" className="flex min-w-0 flex-col gap-3">
      {rows.map((p) => (
        <ProspectCard key={p.id} p={p} showMpc={showMpc} />
      ))}
    </ul>
  );
}
