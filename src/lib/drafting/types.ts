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
