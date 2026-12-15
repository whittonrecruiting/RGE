"use client";

import { useState } from "react";
import type { FeedView } from "@/lib/drafting/queries";
import { outlineButton } from "./draft-card";
import { NETWORK_ERROR, type FeedActions } from "./types";

type Row = FeedView["held"][number] & { state: "idle" | "busy" | "queued"; error: string | null };

/** Drafts RGE could not finish, collapsed under the feed, each with its reason and a Retry. */
export function HeldList({ held, retry }: { held: FeedView["held"]; retry: FeedActions["retryHeld"] }) {
  const [rows, setRows] = useState<Row[]>(() => held.map((h) => ({ ...h, state: "idle", error: null })));
  if (rows.length === 0) return null;
  const set = (id: string, patch: Partial<Row>) => setRows((rs) => rs.map((r) => (r.draftId === id ? { ...r, ...patch } : r)));

  async function onRetry(id: string) {
    set(id, { state: "busy", error: null });
    try {
      const res = await retry(id);
      set(id, res.ok ? { state: "queued" } : { state: "idle", error: res.error });
    } catch {
      set(id, { state: "idle", error: NETWORK_ERROR });
    }
  }

  return (
    <details className="min-w-0 rounded-xl border border-line bg-surface p-4">
      <summary className="min-h-11 cursor-pointer content-center text-xs font-semibold uppercase tracking-[0.14em] text-text-soft">
        Held ({rows.length})
      </summary>
      <ul aria-label="Held drafts" className="mt-2 flex min-w-0 flex-col gap-3">
        {rows.map((r) => (
          <li key={r.draftId} className="flex min-w-0 flex-col gap-2 border-t border-line pt-3 md:flex-row md:items-center md:justify-between">
            <div className="min-w-0">
              <p className="text-sm font-semibold text-text [overflow-wrap:anywhere]">{r.companyName}</p>
              <p className="text-sm text-text-soft [overflow-wrap:anywhere]">{r.reason}</p>
              {r.error && (
                <p role="alert" className="text-sm text-deny [overflow-wrap:anywhere]">
                  {r.error}
                </p>
              )}
            </div>
            {r.state === "queued" ? (
              <p className="text-sm text-text-soft">Queued for another try.</p>
            ) : (
              <button type="button" onClick={() => onRetry(r.draftId)} disabled={r.state === "busy"} className={outlineButton}>
                Retry
              </button>
            )}
          </li>
        ))}
      </ul>
    </details>
  );
}
