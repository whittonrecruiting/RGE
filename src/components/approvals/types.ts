import type { DecisionResult } from "@/lib/drafting/actions";
import type { AskMessage, AskResult, AskSuggestion } from "@/lib/drafting/ask";
import type { FeedCard } from "@/lib/drafting/queries";
import type { FactActionResult } from "@/lib/mpc/fact-actions";

/**
 * The server actions the feed calls, passed in as props so the dev page can hand in stubs.
 * The real page passes the actions from src/lib/drafting/actions.ts and ask.ts.
 */
export type FeedActions = {
  approve: (draftId: string, hash: string) => Promise<DecisionResult>;
  deny: (draftId: string) => Promise<DecisionResult>;
  undo: (draftId: string) => Promise<DecisionResult>;
  approveAll: (items: { draftId: string; hash: string }[]) => Promise<{ ok: true; approved: number; skipped: number } | { ok: false; error: string }>;
  denyAll: (draftIds: string[], confirmed: true) => Promise<{ ok: true; denied: number; skipped: number } | { ok: false; error: string }>;
  retryHeld: (draftId: string) => Promise<DecisionResult>;
  ask: (draftId: string, message: string, history: AskMessage[]) => Promise<AskResult>;
  applySuggestion: (draftId: string, suggestion: AskSuggestion) => Promise<FactActionResult>;
};

/** A card as the feed holds it: the server's card plus what the screen knows before the server answers. */
export type CardState = FeedCard & { busy: boolean; error: string | null; updating: boolean };

export const NETWORK_ERROR = "Could not reach RGE. Try again.";
