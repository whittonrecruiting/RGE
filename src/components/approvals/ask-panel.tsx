"use client";

import { useState } from "react";
import type { AskMessage, AskSuggestion } from "@/lib/drafting/ask";
import { outlineButton } from "./draft-card";
import { NETWORK_ERROR, type FeedActions } from "./types";

/** Messages the panel keeps per draft, in the browser only (plan call 10). */
export const ASK_HISTORY_MAX = 10;

type Entry = AskMessage & {
  suggestion?: AskSuggestion | null;
  problem?: string | null;
  error?: boolean;
  applied?: string | null;
};

const suggestionLabel = (s: AskSuggestion) =>
  s.kind === "confirm_fact" ? `Confirm this fact: ${s.factText}` : `Add to the never-say list: ${s.text}`;

type Props = {
  draft: { draftId: string; companyName: string } | null;
  open: boolean;
  onClose: () => void;
  ask: FeedActions["ask"];
  applySuggestion: FeedActions["applySuggestion"];
  /** Called when an edit wrote a new version, so the feed can load it in place of the old one. */
  onNewVersion: (draftId: string) => void;
};

/**
 * Ask RGE, scoped to the card in focus. Docked right at 1024 px and wider; below that a bottom
 * sheet opened by the AI button. Suggestions are applied by a button that calls the fact action.
 */
export function AskPanel({ draft, open, onClose, ask, applySuggestion, onNewVersion }: Props) {
  const [threads, setThreads] = useState<Record<string, Entry[]>>({});
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const entries = draft ? (threads[draft.draftId] ?? []) : [];

  const push = (draftId: string, add: Entry[]) =>
    setThreads((t) => ({ ...t, [draftId]: [...(t[draftId] ?? []), ...add].slice(-ASK_HISTORY_MAX) }));
  const patch = (draftId: string, index: number, p: Partial<Entry>) =>
    setThreads((t) => ({ ...t, [draftId]: (t[draftId] ?? []).map((e, i) => (i === index ? { ...e, ...p } : e)) }));

  async function onSend(e: React.FormEvent) {
    e.preventDefault();
    const message = text.trim();
    if (!draft || message === "" || busy) return;
    const id = draft.draftId;
    const history: AskMessage[] = entries.filter((m) => !m.error).map(({ role, text: t }) => ({ role, text: t }));
    setBusy(true);
    setText("");
    push(id, [{ role: "user", text: message }]);
    try {
      const res = await ask(id, message, history);
      if (!res.ok) push(id, [{ role: "assistant", text: res.error, error: true }]);
      else {
        push(id, [{ role: "assistant", text: res.reply, suggestion: res.suggestion, problem: res.problem }]);
        if (res.newVersion) onNewVersion(id);
      }
    } catch {
      push(id, [{ role: "assistant", text: NETWORK_ERROR, error: true }]);
    } finally {
      setBusy(false);
    }
  }

  async function onApply(index: number, s: AskSuggestion) {
    if (!draft) return;
    const id = draft.draftId;
    patch(id, index, { applied: "Saving." });
    try {
      const res = await applySuggestion(id, s);
      patch(id, index, { applied: res.ok ? "Saved to the MPC." : res.error });
    } catch {
      patch(id, index, { applied: NETWORK_ERROR });
    }
  }

  return (
    <aside
      aria-label="Ask RGE"
      data-ask-panel
      className={`${open ? "flex" : "hidden"} fixed inset-x-0 bottom-0 z-50 max-h-[80dvh] min-w-0 flex-col rounded-t-xl border-t border-line bg-surface lg:fixed lg:inset-x-auto lg:top-0 lg:right-0 lg:bottom-0 lg:z-30 lg:flex lg:max-h-none lg:w-[360px] lg:rounded-none lg:border-t-0 lg:border-l`}
    >
      <div className="flex items-center justify-between gap-2 border-b border-line px-4 py-3">
        <div className="min-w-0">
          <h2 className="text-sm font-semibold uppercase tracking-[0.14em] text-text">Ask RGE</h2>
          <p className="text-xs text-muted [overflow-wrap:anywhere]">{draft ? `About ${draft.companyName}` : "Choose a draft to ask about it."}</p>
        </div>
        <button type="button" onClick={onClose} className={`${outlineButton} lg:hidden`}>
          Close
        </button>
      </div>
      <ol aria-label="Messages" className="flex min-h-0 min-w-0 flex-1 flex-col gap-3 overflow-y-auto px-4 py-3">
        {entries.length === 0 && (
          <li className="text-sm text-muted">
            Ask why RGE chose this company, or ask for a change, such as swapping a bullet for another fact. RGE cannot change the template or send.
          </li>
        )}
        {entries.map((m, i) => (
          <li key={i} className={`flex min-w-0 flex-col gap-2 ${m.role === "user" ? "items-end" : "items-start"}`}>
            <p
              className={`max-w-full rounded-xl px-3 py-2 text-sm [overflow-wrap:anywhere] ${
                m.role === "user" ? "bg-hover text-text" : m.error ? "border border-line text-deny" : "border border-line text-text-soft"
              }`}
            >
              {m.text}
            </p>
            {m.problem && <p className="text-sm text-flag [overflow-wrap:anywhere]">{m.problem}</p>}
            {m.suggestion &&
              (m.applied ? (
                <p className="text-sm text-text-soft [overflow-wrap:anywhere]">{m.applied}</p>
              ) : (
                <button type="button" onClick={() => onApply(i, m.suggestion!)} className={`${outlineButton} h-auto py-2 text-left normal-case tracking-normal [overflow-wrap:anywhere]`}>
                  {suggestionLabel(m.suggestion)}
                </button>
              ))}
          </li>
        ))}
        {busy && <li className="text-sm text-muted">RGE is thinking.</li>}
      </ol>
      <form onSubmit={onSend} className="flex min-w-0 flex-col gap-2 border-t border-line p-4 pb-[calc(1rem+env(safe-area-inset-bottom))]">
        <textarea
          aria-label="Message"
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              e.currentTarget.form?.requestSubmit();
            }
          }}
          maxLength={1000}
          rows={2}
          disabled={!draft}
          placeholder={draft ? "Ask about this draft or request a change" : ""}
          className="min-h-11 w-full min-w-0 resize-none rounded border border-line bg-bg px-3 py-2 text-sm text-text focus:border-text-soft focus:outline-none disabled:opacity-60"
        />
        <div className="flex justify-end">
          <button type="submit" disabled={!draft || busy || text.trim() === ""} className={outlineButton}>
            Send
          </button>
        </div>
      </form>
    </aside>
  );
}
