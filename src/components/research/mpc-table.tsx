import Link from "next/link";
import { FlagBadge } from "@/components/mpc/badges";
import type { RunMpcView } from "@/lib/research/queries";
import { card } from "./format";

const COLUMNS: { key: keyof Pick<RunMpcView, "target" | "found" | "clean" | "flagged" | "needsResearch" | "dropped">; label: string }[] = [
  { key: "target", label: "Target" },
  { key: "found", label: "Found" },
  { key: "clean", label: "Clean" },
  { key: "flagged", label: "Flagged" },
  { key: "needsResearch", label: "Needs research" },
  { key: "dropped", label: "Dropped" },
];

/**
 * Per-MPC results of one run. One card per MPC rather than a wide table, so it reads the same at
 * 390 px and 1440 px: headline, counts, the shortfall reason and an Exhausted badge.
 */
export function MpcTable({ rows }: { rows: RunMpcView[] }) {
  if (rows.length === 0) return <p className="text-sm text-muted">No MPCs in this run.</p>;
  return (
    <ul aria-label="MPC results" className="flex min-w-0 flex-col gap-3">
      {rows.map((m) => (
        <li key={m.mpcId} className={`${card} flex flex-col gap-3`}>
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <Link href={`/mpcs/${m.mpcId}`} className="min-w-0 text-sm font-semibold text-text [overflow-wrap:anywhere] hover:text-gold">
              {m.headline}
            </Link>
            {m.exhausted && <FlagBadge>Exhausted</FlagBadge>}
            <span className="text-xs text-muted [overflow-wrap:anywhere]">{m.isMine ? "Yours" : m.ownerName}</span>
          </div>
          <dl className="grid grid-cols-3 gap-2 md:grid-cols-6">
            {COLUMNS.map((c) => (
              <div key={c.key} className="min-w-0">
                <dt className="text-xs text-muted">{c.label}</dt>
                <dd className={`text-sm font-semibold ${c.key === "found" && m.found > 0 ? "text-gold" : "text-text"}`}>{m[c.key]}</dd>
              </div>
            ))}
          </dl>
          {m.shortfallReason && <p className="text-sm text-text-soft [overflow-wrap:anywhere]">{m.shortfallReason}</p>}
          {!m.done && !m.shortfallReason && <p className="text-xs text-muted">Still researching.</p>}
        </li>
      ))}
    </ul>
  );
}
