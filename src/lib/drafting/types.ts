/** What the model chooses: a background phrase and three bullets, each tied to one fact. */
export type DraftParts = { background: string; bullets: { factId: string; text: string }[] };

/** Everything that goes into one email version. The body is the filled template only. */
export type DraftContent = {
  inboxId: string;
  toEmail: string;
  subject: string;
  body: string;
  signatureHtml: string | null;
  postalAddress: string;
  optOut: string;
};

export type DraftKind = "advertised" | "speculative";

export const TEMPLATE_BULLETS_ERROR = "The pitch template needs three [bullet] lines. Fix it in Settings.";

/** Refusal copy for approval decisions (Task 7). */
export const DRAFT_CHANGED = "This draft changed. Review the new version.";
export const NOT_WAITING = "This draft is not waiting for a decision.";
export const DECISION_LIMIT = 200;
export const DRAFT_NOT_FOUND = "Draft not found.";
export const NOT_DRAFT_OWNER = "Only the recruiter who owns this MPC can decide on its drafts.";
export const MPC_INACTIVE = "This candidate is no longer active.";
export const AUTO_OWNER_ONLY = "Only the recruiter who owns this MPC can turn on Auto.";
