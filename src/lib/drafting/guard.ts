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

/** The first hiring phrase in the text, as written there (case kept, whitespace collapsed), or null. */
export function hiringLanguage(text: string): string | null {
  let best: { index: number; found: string } | null = null;
  for (const { re } of HIRING) {
    const m = re.exec(text);
    if (m && (best === null || m.index < best.index)) best = { index: m.index, found: m[0].replace(/\s+/g, " ") };
  }
  return best?.found ?? null;
}

const SUBJECT_MONEY = [/\$\s?\d/, /\b\d[\d,.]*\s?k\b/i];

const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();

/** Sentences of 6 or more words from the research text, normalized for comparison. */
function forbiddenSentences(texts: string[]): string[] {
  const out: string[] = [];
  for (const t of texts) {
    for (const s of t.split(/[.!?;\n]+/)) {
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
  if (content.subject !== ctx.expectedSubject) add("The subject does not match the role.");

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
  const fields: [string, string][] = [
    ["subject", content.subject],
    ["email", content.body],
  ];
  for (const [label, text] of fields) {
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
  }

  // 8. Research text copied in.
  const copied = forbiddenSentences(ctx.forbiddenText);
  if (copied.length > 0 && copied.some((s) => norm(content.subject).includes(s) || norm(content.body).includes(s))) {
    add("The email copies research text about the company or contact.");
  }

  // 9. Speculative pitches never claim or imply hiring. Bullet lines are fact-backed and exempt.
  if (ctx.kind === "speculative") {
    const bulletTexts = parts.bullets.map((b) => b.text).filter((t) => t.trim() !== "");
    const body = content.body
      .split("\n")
      .filter((line) => !bulletTexts.some((t) => line.includes(t)))
      .join("\n");
    const inSubject = hiringLanguage(content.subject);
    if (inSubject) add(`The subject implies the company is hiring: ${inSubject.toLowerCase()}.`);
    const inBody = hiringLanguage(body);
    if (inBody) add(`The email implies the company is hiring: ${inBody.toLowerCase()}.`);
  }

  // 10. Recipient.
  const domain = domainOf(content.toEmail);
  if (domain !== "" && isFreemail(domain)) add("The recipient must be a work email.");
  else if (domain === "" || !ctx.companyDomains.some((d) => domainMatches(domain, d.trim().toLowerCase()))) {
    add("The recipient is not on the company's domain.");
  }

  // 11. Footer.
  if (content.postalAddress.trim() === "") add("The postal address is missing.");
  if (content.optOut.trim() === "") add("The opt-out line is missing.");

  return problems.length === 0 ? { ok: true } : { ok: false, problems };
}
