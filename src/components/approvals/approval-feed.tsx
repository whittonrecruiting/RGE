"use client";

import { useRouter } from "next/navigation";
import { useRef, useState, useSyncExternalStore } from "react";
import type { FeedCard, FeedFilter, FeedView } from "@/lib/drafting/queries";
import { AskPanel } from "./ask-panel";
import { BottomBar } from "./bottom-bar";
import { DraftCard } from "./draft-card";
import { liveCounts } from "./feed-counts";
import { FeedHeader } from "./feed-header";
import { FeedKeys, type FeedKey } from "./feed-keys";
import { HeldList } from "./held-list";
import { NETWORK_ERROR, type CardState, type FeedActions } from "./types";

export const FEED_EMPTY = "No drafts waiting. New drafts appear after the morning research run.";
export const FILTER_EMPTY = "No drafts match this filter.";

type Status = FeedCard["status"];

type Props = {
  /** "/approvals", or the dev page's own path. */
  basePath: string;
  view: FeedView;
  filter: FeedFilter;
  actions: FeedActions;
};

const noSubscribe = () => () => {};

const toState = (c: FeedCard): CardState => ({ ...c, busy: false, error: null, updating: false });

/**
 * The approval feed. Decisions update the card at once and are then reconciled with the server:
 * a refusal puts the card back and shows the server's text. The server's revalidated cards replace
 * local state, except for cards with a decision still in flight (busy), which keep their shown status.
 */
export function ApprovalFeed({ basePath, view, filter, actions }: Props) {
  const router = useRouter();
  const [source, setSource] = useState(view.cards);
  const [cards, setCards] = useState<CardState[]>(() => view.cards.map((c) => toState(c)));
  if (source !== view.cards) {
    // New cards from the server (revalidation or refresh): they are the truth, bar decisions in flight.
    setSource(view.cards);
    setCards((cs) =>
      view.cards.map((c) => {
        const local = cs.find((x) => x.draftId === c.draftId);
        return local?.busy ? { ...toState(c), status: local.status, busy: true } : toState(c);
      }),
    );
  }
  const [focusId, setFocusId] = useState<string | null>(null);
  const [more, setMore] = useState<Set<string>>(() => new Set());
  const [askOpen, setAskOpen] = useState(false);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [confirmDeny, setConfirmDeny] = useState(false);
  const refs = useRef(new Map<string, HTMLElement>());
  // False in the server render and during hydration, true once the buttons work (tests wait on it).
  const hydrated = useSyncExternalStore(noSubscribe, () => true, () => false);

  const patch = (ids: string[], p: Partial<CardState>) => setCards((cs) => cs.map((c) => (ids.includes(c.draftId) ? { ...c, ...p } : c)));

  const pending = cards.filter((c) => c.status === "pending");
  const ready = pending.filter((c) => !c.flagged && !c.busy && !c.updating);
  const flaggedWaiting = pending.filter((c) => c.flagged).length;
  const focused = cards.find((c) => c.draftId === focusId) ?? null;
  const askTarget = focused ?? pending[0] ?? null;

  /** Runs one decision optimistically: show `next` now, restore `prev` with the server's text on refusal. */
  async function decide(card: CardState, next: Status, call: () => Promise<{ ok: true } | { ok: false; error: string }>) {
    if (card.busy) return;
    const prev = card.status;
    patch([card.draftId], { status: next, busy: true, error: null });
    let error: string | null = null;
    try {
      const res = await call();
      if (!res.ok) error = res.error;
    } catch {
      error = NETWORK_ERROR;
    }
    patch([card.draftId], error ? { status: prev, busy: false, error } : { busy: false });
  }

  const approve = (c: CardState) => c.status === "pending" && !c.updating && decide(c, "approved", () => actions.approve(c.draftId, c.hash));
  const deny = (c: CardState) => (c.status === "pending" || c.status === "approved") && decide(c, "denied", () => actions.deny(c.draftId));
  const undo = (c: CardState) => (c.status === "approved" || c.status === "denied") && decide(c, "pending", () => actions.undo(c.draftId));

  async function approveAll() {
    // Only the clean, pending cards on screen, each with the hash of the version shown.
    const items = ready.map((c) => ({ draftId: c.draftId, hash: c.hash }));
    if (items.length === 0) return;
    const ids = items.map((i) => i.draftId);
    setBulkBusy(true);
    setMessage(null);
    patch(ids, { status: "approved", busy: true, error: null });
    try {
      const res = await actions.approveAll(items);
      if (!res.ok) {
        patch(ids, { status: "pending", busy: false });
        setMessage(res.error);
      } else {
        patch(ids, { busy: false });
        if (res.skipped > 0) {
          setMessage(`Approved ${res.approved}. ${res.skipped} changed or were already decided; review them again.`);
          router.refresh();
        }
      }
    } catch {
      patch(ids, { status: "pending", busy: false });
      setMessage(NETWORK_ERROR);
    } finally {
      setBulkBusy(false);
    }
  }

  async function denyAll() {
    setConfirmDeny(false);
    const ids = pending.filter((c) => !c.busy).map((c) => c.draftId);
    if (ids.length === 0) return;
    setBulkBusy(true);
    setMessage(null);
    patch(ids, { status: "denied", busy: true, error: null });
    try {
      const res = await actions.denyAll(ids, true);
      if (!res.ok) {
        patch(ids, { status: "pending", busy: false });
        setMessage(res.error);
      } else {
        patch(ids, { busy: false });
        if (res.skipped > 0) {
          setMessage(`Denied ${res.denied}. ${res.skipped} were already decided.`);
          router.refresh();
        }
      }
    } catch {
      patch(ids, { status: "pending", busy: false });
      setMessage(NETWORK_ERROR);
    } finally {
      setBulkBusy(false);
    }
  }

  function moveFocus(step: 1 | -1) {
    if (cards.length === 0) return;
    const at = cards.findIndex((c) => c.draftId === focusId);
    const next = at === -1 ? (step === 1 ? 0 : cards.length - 1) : Math.min(cards.length - 1, Math.max(0, at + step));
    const id = cards[next]!.draftId;
    setFocusId(id);
    const el = refs.current.get(id);
    el?.focus({ preventScroll: true });
    el?.scrollIntoView({ block: "nearest" });
  }

  const toggleMore = (id: string) =>
    setMore((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });

  function onKey(key: FeedKey) {
    if (key === "next") return moveFocus(1);
    if (key === "previous") return moveFocus(-1);
    if (!focused || confirmDeny) return;
    if (key === "approve") approve(focused);
    else if (key === "deny" && focused.status === "pending") deny(focused);
    else if (key === "more" && focused.status !== "denied") toggleMore(focused.draftId);
  }

  function onNewVersion(draftId: string) {
    // The version on screen is no longer current: block decisions on it until the new one loads.
    patch([draftId], { updating: true });
    router.refresh();
  }

  const total = view.counts.pending + view.counts.approvedToday + view.counts.deniedToday;
  return (
    <div data-feed-ready={hydrated ? "true" : undefined} className="flex min-w-0 flex-col gap-4 pb-28 md:pb-24 lg:mr-[360px]">
      <FeedHeader basePath={basePath} today={view.today} counts={liveCounts(view.counts, view.cards, cards)} filter={filter} blocked={view.blocked} />
      {cards.length === 0 ? (
        <p className="rounded-xl border border-line bg-surface p-4 text-sm text-muted">{filter === "all" || total === 0 ? FEED_EMPTY : FILTER_EMPTY}</p>
      ) : (
        <ul aria-label="Drafts" className="flex min-w-0 flex-col gap-4">
          {cards.map((c) => (
            <li key={c.draftId} className="min-w-0">
              <DraftCard
                card={c}
                today={view.today}
                focused={c.draftId === focusId}
                moreOpen={more.has(c.draftId)}
                onFocus={() => setFocusId(c.draftId)}
                onToggleMore={() => toggleMore(c.draftId)}
                onApprove={() => approve(c)}
                onDeny={() => deny(c)}
                onUndo={() => undo(c)}
                cardRef={(el) => {
                  if (el) refs.current.set(c.draftId, el);
                  else refs.current.delete(c.draftId);
                }}
              />
            </li>
          ))}
        </ul>
      )}
      <HeldList key={view.held.map((h) => h.draftId).join(",")} held={view.held} retry={actions.retryHeld} />
      <FeedKeys onKey={onKey} />
      {cards.length > 0 && (
        <BottomBar
          ready={ready.length}
          flagged={flaggedWaiting}
          waiting={pending.filter((c) => !c.busy).length}
          busy={bulkBusy}
          message={message}
          confirmOpen={confirmDeny}
          onAi={() => setAskOpen(true)}
          onApproveAll={approveAll}
          onDenyAll={() => setConfirmDeny(true)}
          onConfirmDenyAll={denyAll}
          onCancelDenyAll={() => setConfirmDeny(false)}
        />
      )}
      <AskPanel
        draft={askTarget ? { draftId: askTarget.draftId, companyName: askTarget.companyName } : null}
        open={askOpen}
        onClose={() => setAskOpen(false)}
        ask={actions.ask}
        applySuggestion={actions.applySuggestion}
        onNewVersion={onNewVersion}
      />
    </div>
  );
}
