import { domainMatches, domainOf, isFreemail } from "@/lib/ledger/normalize";
import { BOLD, EM_DASH, EMOJI, LINK, PAY, WORK_AUTH, checkBackground, checkBullet, restrictedTerm } from "@/lib/mpc/pitch-guard";
import { fillTemplate } from "./render";
import type { DraftContent, DraftParts } from "./types";

export type GuardContext = {
  template: string;
  firstName: string;
  location: string;
  roleType: string;
  kind: "advertised" | "speculative";
  expectedSubject: string;
  /** Usable and confirmed facts only, by id. */
  facts: Map<string, string>;
  restricted: string[];
  companyDomains: string[];
  /** The prospect's whyCompany and whyPerson. */
  forbiddenText: string[];
};

export type GuardResult = { ok: true } | { ok: false; problems: string[] };

// Whole-word, case-insensitive. Spaces inside a phrase match any run of whitespace.
const HIRING_PHRASES = [
  "hiring", "hire", "hires", "opening", "openings", "vacancy", "vacancies", "posting", "posted", "requisition",
  "headcount", "backfill",
  "open role", "open position", "open seat", "your search", "looking for", "seeking", "recruiting for",
  "the role", "this role", "the position", "this position", "growing your team", "growing the team", "expanding your team",
];
const HIRING = HIRING_PHRASES.map((p) => ({ phrase: p, re: new RegExp(`(?<![\\p{L}\\p{N}])${p.replace(/ /g, "\\s+")}(?![\\p{L}\\p{N}])`, "iu") }));

/** Zero-width characters dropped and hyphens read as spaces, so "hir\u200Bing" and "looking-for" still match. */
const flatten = (text: string) => text.replace(/[\u200B-\u200D\u2060\uFEFF]/g, "").replace(/-/g, " ");

/** Every hiring phrase in the text, in order, lowercase with whitespace collapsed. */
function hiringPhrases(text: string): string[] {
  const t = flatten(text);
  const found: { index: number; phrase: string }[] = [];
  for (const { re } of HIRING) {
    const m = new RegExp(re.source, "giu");
    for (const hit of t.matchAll(m)) found.push({ index: hit.index ?? 0, phrase: hit[0].toLowerCase().replace(/\s+/g, " ") });
  }
  return found.sort((a, b) => a.index - b.index).map((f) => f.phrase);
}

/** The first hiring phrase in the text (lowercase, whitespace collapsed), or null. */
export function hiringLanguage(text: string): string | null {
  return hiringPhrases(text)[0] ?? null;
}

const SUBJECT_MONEY = [/\$\s?\d/, /\b\d[\d,.]*\s?k\b/i, /\b\d{2,3},\d{3}\b/, /\b\d{5,}\b/];

const SUBJECT_MISMATCH = "The subject does not match the role.";

/** Style, pay, work authorization and restricted-term problems in the subject or the email body. */
function textProblems(label: "subject" | "email", text: string, ctx: GuardContext): string[] {
  const out: string[] = [];
  const add = (p: string) => {
    if (!out.includes(p)) out.push(p);
  };
  if (text.includes(EM_DASH)) add(`Remove em dashes from the ${label}.`);
  if (EMOJI.test(text)) add(`Remove emojis from the ${label}.`);
  if (BOLD.test(text)) add(`Remove bold text from the ${label}.`);
  if (LINK.test(text)) add(`Remove links from the ${label}.`);
  if (PAY.some((p) => p.test(text))) add(`Leave pay out of the ${label}.`);
  if (WORK_AUTH.test(text)) add(`Leave visa and work authorization out of the ${label}.`);
  // A dollar figure or a "180k" in the subject is a posting salary. Bullets may cite money, so the body relies on PAY.
  if (label === "subject" && SUBJECT_MONEY.some((m) => m.test(text))) add("Leave pay out of the subject.");
  const term = restrictedTerm(text, ctx.restricted);
  if (term) add(`The ${label} mentions a restricted term: ${term.trim()}.`);
  return out;
}

const subjectHiring = (subject: string): string | null => {
  const hit = hiringLanguage(subject);
  return hit ? `The subject implies the company is hiring: ${hit}.` : null;
};

/**
 * Every guard problem that depends on the subject alone, in checkDraft's order. The subject is
 * fixed by the posting title or headline role, so a problem here fails every drafting attempt.
 */
export function subjectProblems(subject: string, ctx: GuardContext): string[] {
  const out: string[] = [];
  if (subject !== ctx.expectedSubject) out.push(SUBJECT_MISMATCH);
  out.push(...textProblems("subject", subject, ctx));
  if (ctx.kind === "speculative") {
    const hit = subjectHiring(subject);
    if (hit) out.push(hit);
  }
  return out;
}

const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();

/** Sentences of 6 or more words from the research text, normalized for comparison. */
function forbiddenSentences(texts: string[]): string[] {
  const out: string[] = [];
  for (const t of texts) {
    for (const s of t.split(/[.!?]+(?=\s|$)|[;\n]+/)) {
      const n = norm(s);
      if (n.split(" ").filter(Boolean).length >= 6) out.push(n);
    }
  }
  return out;
}

/**
 * The full draft guard (spec section 8). Pure. Runs every check and collects every problem as a
 * plain sentence for the recruiter.
 */
export function checkDraft(content: DraftContent, parts: DraftParts, ctx: GuardContext): GuardResult {
  const problems: string[] = [];
  const add = (p: string) => {
    if (!problems.includes(p)) problems.push(p);
  };

  // 1. Template shape.
  if (parts.bullets.length !== 3) add("The draft needs exactly three bullets.");
  const filled = fillTemplate(ctx.template, {
    firstName: ctx.firstName,
    location: ctx.location,
    roleType: ctx.roleType,
    background: parts.background,
    bullets: parts.bullets.map((b) => b.text),
  });
  if (!filled.ok) add(filled.error);
  else if (content.body !== filled.body) add("The email does not match the pitch template.");

  // 2. Subject.
  if (content.subject !== ctx.expectedSubject) add(SUBJECT_MISMATCH);

  // 3. Bullets.
  const seen = new Set<string>();
  const usedFacts: string[] = [];
  for (const b of parts.bullets) {
    const fact = ctx.facts.get(b.factId);
    if (fact === undefined) {
      add("A bullet points at a fact that is not usable.");
      continue;
    }
    usedFacts.push(fact);
    if (seen.has(b.factId)) add("Each fact can back only one bullet.");
    seen.add(b.factId);
    const p = checkBullet(b.text, fact);
    if (p) add(p);
  }

  // 4. Background.
  const bg = checkBackground(parts.background, usedFacts);
  if (bg) add(bg);

  // 5 to 7. Subject and body.
  for (const p of textProblems("subject", content.subject, ctx)) add(p);
  for (const p of textProblems("email", content.body, ctx)) add(p);

  // 8. Research text copied in.
  const copied = forbiddenSentences(ctx.forbiddenText);
  if (copied.length > 0 && copied.some((s) => norm(content.subject).includes(s) || norm(content.body).includes(s))) {
    add("The email copies research text about the company or contact.");
  }

  // 9. Speculative pitches never claim or imply hiring. The template text is checked with the bullet
  // slots blanked, never by matching lines of the draft. A bullet may use a hiring word only when its own fact does.
  if (ctx.kind === "speculative") {
    const inSubject = subjectHiring(content.subject);
    if (inSubject) add(inSubject);
    const shell = fillTemplate(ctx.template, {
      firstName: ctx.firstName,
      location: ctx.location,
      roleType: ctx.roleType,
      background: parts.background,
      bullets: ["", "", ""],
    });
    const inBody = shell.ok ? hiringLanguage(shell.body) : null;
    if (inBody) add(`The email implies the company is hiring: ${inBody}.`);
    for (const b of parts.bullets) {
      const allowed = new Set(hiringPhrases(ctx.facts.get(b.factId) ?? ""));
      const bad = hiringPhrases(b.text).find((p) => !allowed.has(p));
      if (bad) add(`A bullet implies the company is hiring: ${bad}.`);
    }
  }

  // 10. Recipient.
  const to = content.toEmail;
  const domain = domainOf(to);
  if (/[,;\s<>]/.test(to) || to.split("@").length !== 2 || to.startsWith("@")) add("The recipient must be one work email address.");
  else if (domain !== "" && isFreemail(domain)) add("The recipient must be a work email.");
  else if (domain === "" || !ctx.companyDomains.some((d) => domainMatches(domain, d.trim().toLowerCase()))) {
    add("The recipient is not on the company's domain.");
  }

  // 11. Footer.
  if (content.postalAddress.trim() === "") add("The postal address is missing.");
  if (content.optOut.trim() === "") add("The opt-out line is missing.");

  return problems.length === 0 ? { ok: true } : { ok: false, problems };
}
