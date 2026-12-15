"use client";

import { ApprovalFeed } from "@/components/approvals/approval-feed";
import type { FeedActions } from "@/components/approvals/types";
import type { FeedFilter, FeedView } from "@/lib/drafting/queries";

// Dev layout checks only: the real feed with actions that change nothing and always succeed.
// Ask RGE answers with a fixed reply and a never-say suggestion; it never writes a new version.
const ok = async () => ({ ok: true as const });
const stubs: FeedActions = {
  approve: ok,
  deny: ok,
  undo: ok,
  retryHeld: ok,
  approveAll: async (items) => ({ ok: true, approved: items.length, skipped: 0 }),
  denyAll: async (ids) => ({ ok: true, denied: ids.length, skipped: 0 }),
  ask: async () => ({
    ok: true,
    reply: "This company has a small legal team and a steady flow of contract work, which matches the candidate's background.",
    newVersion: null,
    suggestion: { kind: "never_say", text: "former employer name" },
    problem: null,
  }),
  applySuggestion: ok,
};

export function FeedPreview({ view, filter }: { view: FeedView; filter: FeedFilter }) {
  return <ApprovalFeed basePath="/dev/approvals" view={view} filter={filter} actions={stubs} />;
}
