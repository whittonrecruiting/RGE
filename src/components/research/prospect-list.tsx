import type { ProspectView } from "@/lib/research/queries";
import type { FlagCode, NeedsCode } from "@/lib/research/types";
import { card, chip, codeText, TIER_TEXT } from "./format";

const FLAG_CODES: readonly FlagCode[] = [
  "same_contact_recent",
  "company_contact_recent",
  "company_declined",
  "third_pitch",
  "no_recruiters",
  "no_consent",
  "weak_email_tier",
  "mpc_open_question",
];
const NEEDS_CODES: readonly NeedsCode[] = [
  "no_decision_maker",
  "no_verified_email",
  "posting_unconfirmed",
  "posting_stale",
  "posting_gone",
  "fit_unestablished",
  "provider_failing",
  "preview_no_lookup",
  "budget_reached",
];
const REPEAT_FLAGS: readonly FlagCode[] = ["same_contact_recent", "company_contact_recent", "company_declined", "third_pitch"];

const SCORE_PARTS = [
  { key: "specialty", label: "Specialty", max: 3 },
  { key: "seniority", label: "Seniority", max: 2 },
  { key: "location", label: "Location", max: 2 },
  { key: "pay", label: "Pay", max: 2 },
  { key: "hiringSignal", label: "Hiring signal", max: 2 },
  { key: "decisionMaker", label: "Decision maker", max: 2 },
  { key: "emailTier", label: "Email tier", max: 2 },
] as const;
const SCORE_MAX = SCORE_PARTS.reduce((s, p) => s + p.max, 0);

/** The checks a prospect that reached this list passed, in the spec's order. */
function checksPassed(p: ProspectView): string[] {
  const out = ["Company exclusions (do-not-contact, recruiting firms, clients, excluded companies)"];
  if (!p.codes.some((c) => (REPEAT_FLAGS as readonly string[]).includes(c))) out.push("Repeat and decline rules");
  out.push("Candidate filters (location, license, employer type, experience, pay)");
  if (p.contactName) out.push("Decision maker found");
  if (p.emailTier === "T1" || p.emailTier === "T2") out.push("Verified work email");
  return out;
}

function Codes({ codes, tone }: { codes: string[]; tone: "flag" | "needs" }) {
  const texts = codes.map(codeText).filter((t): t is string => t !== null);
  if (texts.length === 0) return null;
  return (
    <ul className="flex min-w-0 flex-col gap-1">
      {texts.map((t) => (
        <li key={t} className={`text-sm [overflow-wrap:anywhere] ${tone === "flag" ? "text-flag" : "text-text-soft"}`}>
          {t}
        </li>
      ))}
    </ul>
  );
}

export function ProspectCard({ p, showMpc }: { p: ProspectView; showMpc: boolean }) {
  const flags = p.codes.filter((c) => (FLAG_CODES as readonly string[]).includes(c));
  const needs = p.codes.filter((c) => (NEEDS_CODES as readonly string[]).includes(c));
  const infos = p.infos.map(codeText).filter((t): t is string => t !== null);
  return (
    <li className={`${card} flex flex-col gap-2`} data-bucket={p.bucket}>
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <span className={`${chip} ${p.kind === "advertised" ? "border-ok text-ok" : "border-line text-text-soft"}`}>
          {p.kind === "advertised" ? "Advertised" : "Speculative"}
        </span>
        <span className="min-w-0 text-sm font-semibold text-text [overflow-wrap:anywhere]">{p.companyName}</span>
        {p.bucket !== "needs_research" && <span className="text-xs text-muted">Score {p.scoreTotal}</span>}
      </div>
      {showMpc && <p className="text-xs text-muted [overflow-wrap:anywhere]">For {p.mpcHeadline}</p>}
      <p className="text-sm text-text-soft [overflow-wrap:anywhere]">
        {p.contactName ? `${p.contactName}${p.contactTitle ? `, ${p.contactTitle}` : ""}` : "No decision maker yet"}
        {p.emailTier && ` · Email ${TIER_TEXT[p.emailTier]}`}
      </p>
      <Codes codes={needs} tone="needs" />
      <Codes codes={flags} tone="flag" />
      <p className="text-sm text-text [overflow-wrap:anywhere]">{p.whyCompany}</p>
      <details className="min-w-0 text-sm">
        <summary className="cursor-pointer text-xs font-semibold uppercase tracking-[0.14em] text-text-soft hover:text-gold">More</summary>
        <div className="mt-2 flex min-w-0 flex-col gap-2">
          {p.score && (
            <dl className="grid grid-cols-2 gap-x-4 gap-y-1 sm:grid-cols-4">
              {SCORE_PARTS.map((s) => (
                <div key={s.key} className="flex min-w-0 justify-between gap-2">
                  <dt className="text-xs text-muted">{s.label}</dt>
                  <dd className="text-xs text-text">
                    {p.score![s.key]} of {s.max}
                  </dd>
                </div>
              ))}
              <div className="flex min-w-0 justify-between gap-2">
                <dt className="text-xs text-muted">Total</dt>
                <dd className="text-xs font-semibold text-text">
                  {p.score.total} of {SCORE_MAX}
                </dd>
              </div>
            </dl>
          )}
          {p.whyPerson && <p className="text-text-soft [overflow-wrap:anywhere]">{p.whyPerson}</p>}
          {p.contactEmail && <p className="text-text-soft [overflow-wrap:anywhere]">Email: {p.contactEmail}</p>}
          {p.domain && <p className="text-text-soft [overflow-wrap:anywhere]">Website: {p.domain}</p>}
          {p.postingUrl ? (
            <a href={p.postingUrl} target="_blank" rel="noreferrer noopener" className="text-gold underline underline-offset-2 [overflow-wrap:anywhere]">
              {p.postingTitle ?? "View the posting"}
            </a>
          ) : (
            p.kind === "advertised" && <p className="text-muted">No posting link saved.</p>
          )}
          {infos.length > 0 && (
            <ul className="flex flex-col gap-1">
              {infos.map((t) => (
                <li key={t} className="text-text-soft [overflow-wrap:anywhere]">
                  {t}
                </li>
              ))}
            </ul>
          )}
          <div className="min-w-0">
            <p className="text-xs text-muted">Checks passed</p>
            <ul className="mt-1 flex flex-col gap-1">
              {checksPassed(p).map((c) => (
                <li key={c} className="text-text-soft [overflow-wrap:anywhere]">
                  {c}
                </li>
              ))}
            </ul>
          </div>
        </div>
      </details>
    </li>
  );
}

/** Clean and flagged prospects, already in orderProspects order (advertised first, then by score). */
export function ProspectList({ rows, showMpc = true, empty = "No prospects in this run." }: { rows: ProspectView[]; showMpc?: boolean; empty?: string }) {
  if (rows.length === 0) return <p className="text-sm text-muted">{empty}</p>;
  return (
    <ul aria-label="Prospects" className="flex min-w-0 flex-col gap-3">
      {rows.map((p) => (
        <ProspectCard key={p.id} p={p} showMpc={showMpc} />
      ))}
    </ul>
  );
}
