"use client";

import { formatRunDate } from "@/components/research/format";
import { EmailPreview } from "./email-preview";
import { MorePanel } from "./more-panel";
import type { CardState } from "./types";

export const goldButton =
  "min-h-11 rounded-md border border-gold bg-gold px-4 text-xs font-semibold uppercase tracking-[0.14em] text-[#0a0a0a] hover:bg-gold-light disabled:opacity-50";
export const outlineButton =
  "min-h-11 rounded-md border border-line px-4 text-xs font-semibold uppercase tracking-[0.14em] text-text-soft hover:bg-hover disabled:opacity-50";
const denyButton =
  "min-h-11 rounded-md border border-line px-4 text-xs font-semibold uppercase tracking-[0.14em] text-deny hover:bg-hover disabled:opacity-50";
const textButton = "min-h-11 px-2 text-xs font-semibold uppercase tracking-[0.14em] text-text hover:underline disabled:opacity-50";

type Props = {
  card: CardState;
  today: string;
  focused: boolean;
  moreOpen: boolean;
  onFocus: () => void;
  onToggleMore: () => void;
  onApprove: () => void;
  onDeny: () => void;
  onUndo: () => void;
  cardRef: (el: HTMLElement | null) => void;
};

function ErrorLine({ text }: { text: string | null }) {
  if (!text) return null;
  return (
    <p role="alert" className="text-sm text-deny [overflow-wrap:anywhere]">
      {text}
    </p>
  );
}

/** One draft: who it goes to, its flags, the email on white, and the decision buttons. */
export function DraftCard({ card, today, focused, moreOpen, onFocus, onToggleMore, onApprove, onDeny, onUndo, cardRef }: Props) {
  const ring = focused ? "ring-2 ring-text-soft ring-offset-2 ring-offset-bg" : "";
  const label = `${card.kind === "advertised" ? "Advertised" : "Speculative"} draft for ${card.companyName}`;

  if (card.status === "denied") {
    return (
      <article
        ref={cardRef}
        tabIndex={-1}
        aria-label={label}
        onFocus={onFocus}
        data-status="denied"
        className={`flex min-w-0 flex-col gap-1 rounded-xl border border-line bg-surface px-4 py-1 focus:outline-none ${ring}`}
      >
        <p className="flex min-w-0 flex-wrap items-center gap-x-1 whitespace-pre-wrap text-sm">
          <span className="text-deny">Denied</span>
          {" · "}
          <span className="min-w-0 text-text-soft [overflow-wrap:anywhere]">{card.companyName}</span>
          {" · "}
          <button type="button" onClick={onUndo} disabled={card.busy} className={textButton}>
            Undo
          </button>
        </p>
        <ErrorLine text={card.error} />
      </article>
    );
  }

  const flagged = card.flagged && card.status === "pending";
  return (
    <article
      ref={cardRef}
      tabIndex={-1}
      aria-label={label}
      onFocus={onFocus}
      onClick={onFocus}
      data-status={card.status}
      className={`flex min-w-0 flex-col gap-3 rounded-xl border bg-surface p-4 focus:outline-none md:p-5 ${
        flagged ? "border-flag" : "border-line"
      } ${ring}`}
    >
      <div className="flex min-w-0 flex-col gap-1">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="inline-block whitespace-nowrap rounded-full border border-line px-2.5 py-0.5 text-xs font-semibold uppercase tracking-[0.1em] text-text-soft">
            {card.kind === "advertised" ? "Advertised" : "Speculative"}
          </span>
          <span className="min-w-0 text-base font-semibold text-text [overflow-wrap:anywhere]">{card.companyName}</span>
          {card.noConsent && (
            <span className="inline-block whitespace-nowrap rounded-full border border-flag px-2.5 py-0.5 text-xs font-semibold text-flag">
              No consent on file
            </span>
          )}
        </div>
        <p className="text-sm text-text-soft [overflow-wrap:anywhere]">
          {card.contactName ?? "No contact name"}
          {card.contactTitle ? ` · ${card.contactTitle}` : ""}
        </p>
        {card.runDate !== today && <p className="text-xs text-muted">Researched {formatRunDate(card.runDate)}</p>}
      </div>

      {flagged && card.flags.length > 0 && (
        <div className="min-w-0 rounded-md border border-flag/40 bg-flag/10 px-3 py-2">
          <p className="text-xs font-semibold uppercase tracking-[0.14em] text-flag">Needs your call</p>
          <ul className="mt-1 flex flex-col gap-1">
            {card.flags.map((f) => (
              <li key={f} className="text-sm text-flag [overflow-wrap:anywhere]">
                {f}
              </li>
            ))}
          </ul>
        </div>
      )}

      <EmailPreview to={card.content.toEmail} subject={card.content.subject} html={card.html} />

      {moreOpen && <MorePanel card={card} />}

      {card.updating && <p className="text-sm text-text-soft">Loading the new version.</p>}
      <ErrorLine text={card.error} />

      {card.status === "approved" ? (
        <div className="flex min-w-0 flex-wrap items-center gap-3">
          <p className="text-sm font-semibold text-ok">{card.autoApproved ? "Approved automatically" : "Approved"}</p>
          <button type="button" onClick={onUndo} disabled={card.busy} className={textButton}>
            Undo
          </button>
          <button type="button" onClick={onToggleMore} aria-expanded={moreOpen} className={`${outlineButton} ml-auto`}>
            More
          </button>
        </div>
      ) : (
        <div className="grid grid-cols-[auto_1fr_1fr] gap-2 md:flex md:justify-end">
          <button type="button" onClick={onToggleMore} aria-expanded={moreOpen} aria-controls={`more-${card.draftId}`} className={outlineButton}>
            More
          </button>
          <button type="button" onClick={onDeny} disabled={card.busy || card.updating} className={denyButton}>
            Deny
          </button>
          <button type="button" onClick={onApprove} disabled={card.busy || card.updating} className={goldButton}>
            Approve
          </button>
        </div>
      )}
    </article>
  );
}
