import { TEMPLATE_BULLETS_ERROR, type DraftContent, type DraftKind } from "./types";

export type FillValues = {
  firstName: string | null;
  location: string;
  roleType: string;
  background: string | null;
  bullets: (string | null)[];
};

const lowerFirst = (s: string) => (/^[A-Z][a-z]/.test(s) ? s[0].toLowerCase() + s.slice(1) : s);
const TOKEN = /\[First Name\]|\[location\]|\[role type\]|\[specific background\]|\[bullet\]/g;

/**
 * Fills the agency pitch template in one pass, so inserted values are never rescanned for tokens.
 * A null value leaves its placeholder. The template must hold exactly three [bullet] tokens.
 */
export function fillTemplate(template: string, v: FillValues): { ok: true; body: string } | { ok: false; error: string } {
  if ((template.match(/\[bullet\]/g) ?? []).length !== 3) return { ok: false, error: TEMPLATE_BULLETS_ERROR };
  let n = 0;
  const body = template.replace(TOKEN, (token) => {
    switch (token) {
      case "[First Name]":
        return v.firstName ?? token;
      case "[location]":
        return v.location;
      case "[role type]":
        return lowerFirst(v.roleType);
      case "[specific background]":
        return v.background ?? token;
      default:
        return v.bullets[n++] ?? token;
    }
  });
  return { ok: true, body };
}

const SUBJECT_CAP = 80;

function finishSubject(title: string): string {
  const t = Array.from(title).slice(0, SUBJECT_CAP).join("").replace(/[?\s]+$/, "");
  return `${t}?`;
}

/** Collapses whitespace and drops trailing question marks. */
function cleanTitle(raw: string): string {
  return raw.replace(/\s+/g, " ").trim().replace(/[?\s]+$/, "");
}

/**
 * The posted role title as a question. Trailing parentheses holding a digit (requisition numbers,
 * year ranges) are removed; whitespace is collapsed and the title capped at 80 characters.
 */
export function advertisedSubject(postingTitle: string): string {
  let t = cleanTitle(postingTitle);
  for (;;) {
    const next = t.replace(/\s*\([^()]*\d[^()]*\)$/, "").replace(/[?\s]+$/, "");
    if (next === t) break;
    t = next;
  }
  return finishSubject(t);
}

/** The candidate's role type as a question, whitespace collapsed and capped at 80 characters. */
export function speculativeSubject(headlineRole: string): string {
  return finishSubject(cleanTitle(headlineRole));
}

/** The first token of a name when it is 1 to 30 letters, apostrophes or hyphens; otherwise null. */
export function firstNameOf(name: string | null): string | null {
  const token = (name ?? "").normalize("NFC").trim().split(/\s+/)[0] ?? "";
  if (!/^[\p{L}'\u2019-]{1,30}$/u.test(token) || !/\p{L}/u.test(token)) return null;
  return token;
}

export type RenderDraftInput = FillValues & {
  template: string;
  kind: DraftKind;
  /** The posting title for advertised drafts, the MPC headline role for speculative drafts. */
  subjectSource: string;
  inboxId: string;
  toEmail: string;
  signatureHtml: string | null;
  postalAddress: string;
  optOut: string;
};

export function renderDraft(input: RenderDraftInput): { ok: true; content: DraftContent } | { ok: false; error: string } {
  const filled = fillTemplate(input.template, input);
  if (!filled.ok) return filled;
  const subject = input.kind === "advertised" ? advertisedSubject(input.subjectSource) : speculativeSubject(input.subjectSource);
  if (subject === "?") return { ok: false, error: "No subject: the role title is empty." };
  return {
    ok: true,
    content: {
      inboxId: input.inboxId,
      toEmail: input.toEmail,
      subject,
      body: filled.body,
      signatureHtml: input.signatureHtml,
      postalAddress: input.postalAddress,
      optOut: input.optOut,
    },
  };
}
