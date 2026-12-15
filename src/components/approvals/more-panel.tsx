import { TIER_TEXT } from "@/components/research/format";
import type { FeedCard } from "@/lib/drafting/queries";

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5 md:flex-row md:gap-4">
      <dt className="shrink-0 text-xs text-muted md:w-36">{label}</dt>
      <dd className="min-w-0 text-sm text-text-soft [overflow-wrap:anywhere]">{children}</dd>
    </div>
  );
}

/** Why this company, why this person, the posting link, email tier, checks passed and score. */
export function MorePanel({ card }: { card: FeedCard }) {
  return (
    <dl id={`more-${card.draftId}`} className="flex min-w-0 flex-col gap-2 rounded-xl border border-line bg-card p-4">
      <Row label="For">{card.mpcHeadline}</Row>
      <Row label="Why this company">{card.whyCompany || "Not recorded."}</Row>
      <Row label="Why this person">{card.whyPerson ?? "Not recorded."}</Row>
      {card.postingUrl ? (
        <Row label="Posting">
          <a href={card.postingUrl} target="_blank" rel="noreferrer noopener" className="text-text underline underline-offset-2">
            View the posting
          </a>
        </Row>
      ) : (
        card.kind === "advertised" && <Row label="Posting">No posting link saved.</Row>
      )}
      <Row label="Email">{card.emailTier ? TIER_TEXT[card.emailTier] : "Not recorded."}</Row>
      <Row label="Checks passed">{card.checksPassed.join(" · ")}</Row>
      <Row label="Score">{card.score}</Row>
      {card.infos.length > 0 && (
        <Row label="Notes">
          <ul className="flex flex-col gap-1">
            {card.infos.map((t) => (
              <li key={t}>{t}</li>
            ))}
          </ul>
        </Row>
      )}
    </dl>
  );
}
