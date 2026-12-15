"use client";

import { useEffect, useRef } from "react";
import { goldButton, outlineButton } from "./draft-card";

const denyAllButton =
  "min-h-11 rounded-md border border-line px-3 text-xs font-semibold uppercase tracking-[0.14em] text-deny hover:bg-hover disabled:opacity-50";

type Props = {
  ready: number;
  flagged: number;
  waiting: number;
  busy: boolean;
  message: string | null;
  confirmOpen: boolean;
  onAi: () => void;
  onApproveAll: () => void;
  onDenyAll: () => void;
  onConfirmDenyAll: () => void;
  onCancelDenyAll: () => void;
};

/** The fixed bar: AI button (phone and tablet), counts, Approve N for clean drafts, and Deny all behind a confirm. */
export function BottomBar({ ready, flagged, waiting, busy, message, confirmOpen, onAi, onApproveAll, onDenyAll, onConfirmDenyAll, onCancelDenyAll }: Props) {
  const cancel = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (confirmOpen) cancel.current?.focus();
  }, [confirmOpen]);

  return (
    <>
      <div className="fixed inset-x-0 bottom-[calc(3.5rem+env(safe-area-inset-bottom))] z-30 border-t border-line bg-surface md:bottom-0 md:left-[220px] lg:right-[360px]">
        {message && (
          <p role="status" className="border-b border-line px-4 py-2 text-sm text-text-soft [overflow-wrap:anywhere] md:px-10">
            {message}
          </p>
        )}
        <div className="flex min-w-0 items-center gap-2 px-4 py-2 md:gap-3 md:px-10">
          <button type="button" onClick={onAi} className={`${outlineButton} px-3 lg:hidden`}>
            AI
          </button>
          <p className="min-w-0 flex-1 text-xs text-text-soft md:text-sm">
            <span className="font-semibold text-gold">{ready} ready</span> · {flagged} flagged<span className="hidden md:inline"> wait for you</span>
          </p>
          <button type="button" onClick={onDenyAll} disabled={busy || waiting === 0} className={denyAllButton}>
            Deny all
          </button>
          <button type="button" onClick={onApproveAll} disabled={busy || ready === 0} className={`${goldButton} px-3`}>
            Approve {ready}
          </button>
        </div>
      </div>
      {confirmOpen && (
        <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/60 p-4 md:items-center">
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="deny-all-title"
            onKeyDown={(e) => e.key === "Escape" && onCancelDenyAll()}
            className="flex w-full max-w-md min-w-0 flex-col gap-4 rounded-xl border border-line bg-card p-5"
          >
            <h2 id="deny-all-title" className="text-sm font-semibold uppercase tracking-[0.14em] text-text">
              Deny all waiting drafts?
            </h2>
            <p className="text-sm text-text-soft">
              This denies {waiting} {waiting === 1 ? "draft" : "drafts"} on screen, flagged ones included. You can undo each one afterward.
            </p>
            <div className="flex justify-end gap-2">
              <button ref={cancel} type="button" onClick={onCancelDenyAll} className={outlineButton}>
                Cancel
              </button>
              <button type="button" onClick={onConfirmDenyAll} className={denyAllButton}>
                Deny all
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
