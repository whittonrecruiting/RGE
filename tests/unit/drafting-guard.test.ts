import { describe, expect, test } from "vitest";
import { DEFAULT_SETTINGS } from "@/lib/settings-defaults";
import { fillTemplate, speculativeSubject, advertisedSubject } from "@/lib/drafting/render";
import { checkDraft, hiringLanguage, type GuardContext } from "@/lib/drafting/guard";
import type { DraftContent, DraftParts } from "@/lib/drafting/types";

const template = DEFAULT_SETTINGS.templates.pitch;
const facts = new Map([
  ["f1", "Won 12 coverage motions in state court"],
  ["f2", "Managed 40 active matters at once"],
  ["f3", "Hired and trained 5 paralegals"],
  ["f4", "Led the claims litigation team"],
]);
const baseParts: DraftParts = {
  background: "insurance coverage litigation",
  bullets: [
    { factId: "f1", text: "Won 12 coverage motions" },
    { factId: "f2", text: "Managed 40 active matters" },
    { factId: "f4", text: "Led the claims litigation team" },
  ],
};
const ctxFor = (kind: "advertised" | "speculative", over: Partial<GuardContext> = {}): GuardContext => ({
  template,
  firstName: "Dana",
  location: "Phoenix",
  roleType: "Litigation associate",
  kind,
  expectedSubject: kind === "speculative" ? speculativeSubject("Litigation associate") : advertisedSubject("Senior Counsel"),
  facts,
  restricted: ["Acme Insurance"],
  companyDomains: ["example.com"],
  forbiddenText: [],
  ...over,
});
const bodyFor = (parts: DraftParts, ctx: GuardContext) => {
  const r = fillTemplate(ctx.template, {
    firstName: ctx.firstName,
    location: ctx.location,
    roleType: ctx.roleType,
    background: parts.background,
    bullets: parts.bullets.map((b) => b.text),
  });
  if (!r.ok) throw new Error(r.error);
  return r.body;
};
const contentFor = (parts: DraftParts, ctx: GuardContext, over: Partial<DraftContent> = {}): DraftContent => ({
  inboxId: "inbox-1",
  toEmail: "dana@example.com",
  subject: ctx.expectedSubject,
  body: bodyFor(parts, ctx),
  signatureHtml: "<b>Sam Example</b>",
  postalAddress: "1 Example Way, Phoenix, AZ 85001",
  optOut: "Reply 'stop' and I'll remove you.",
  ...over,
});
const problems = (c: DraftContent, p: DraftParts, ctx: GuardContext) => {
  const r = checkDraft(c, p, ctx);
  return r.ok ? [] : r.problems;
};
/** Breaks one thing on the passing advertised fixture. */
function problemsFor(over: Partial<DraftContent>, ctxOver: Partial<GuardContext> = {}, parts = baseParts, kind: "advertised" | "speculative" = "advertised") {
  const ctx = ctxFor(kind, ctxOver);
  return problems(contentFor(parts, ctx, over), parts, ctx);
}

describe("checkDraft", () => {
  test("passing fixtures are ok for both kinds", () => {
    for (const kind of ["advertised", "speculative"] as const) {
      const ctx = ctxFor(kind);
      expect(checkDraft(contentFor(baseParts, ctx), baseParts, ctx)).toEqual({ ok: true });
    }
  });

  test("a fourth bullet or a changed template line fails the shape check", () => {
    const four = { ...baseParts, bullets: [...baseParts.bullets, { factId: "f3", text: "Hired and trained 5 paralegals" }] };
    const ctx = ctxFor("advertised");
    expect(problems(contentFor(baseParts, ctx), four, ctx)).toContain("The draft needs exactly three bullets.");
    const edited = problemsFor({ body: bodyFor(baseParts, ctx).replace("Would you be open to a call", "Can we talk") });
    expect(edited).toContain("The email does not match the pitch template.");
  });

  test("the subject must equal the expected subject", () => {
    expect(problemsFor({ subject: "Something else?" })).toContain("The subject does not match the role.");
  });

  test("a bullet with an unknown fact, a reused fact or text its fact does not back fails", () => {
    const unknown = { ...baseParts, bullets: [baseParts.bullets[0], baseParts.bullets[1], { factId: "zz", text: "Led the claims litigation team" }] };
    expect(problemsFor({}, {}, unknown)).toContain("A bullet points at a fact that is not usable.");
    const reused = { ...baseParts, bullets: [baseParts.bullets[0], baseParts.bullets[0], baseParts.bullets[2]] };
    expect(problemsFor({}, {}, reused)).toContain("Each fact can back only one bullet.");
    const inflated = { ...baseParts, bullets: [{ factId: "f1", text: "Won 20 coverage motions" }, baseParts.bullets[1], baseParts.bullets[2]] };
    expect(problemsFor({}, {}, inflated).some((p) => p.includes("number that is not in its fact"))).toBe(true);
  });

  test("a background with an invented number fails", () => {
    const bad = { ...baseParts, background: "insurance coverage litigation at 500 firms" };
    expect(problemsFor({}, {}, bad).some((p) => p.includes("background phrase"))).toBe(true);
  });

  test("em dash, emoji, bold and links fail in subject and body", () => {
    const dash = String.fromCharCode(0x2014);
    expect(problemsFor({ subject: `Counsel ${dash} senior?` }, { expectedSubject: `Counsel ${dash} senior?` })).toContain("Remove em dashes from the subject.");
    expect(problemsFor({ body: contentFor(baseParts, ctxFor("advertised")).body + ` ${dash}` })).toContain("Remove em dashes from the email.");
    expect(problemsFor({ body: contentFor(baseParts, ctxFor("advertised")).body + " \u{1F600}" })).toContain("Remove emojis from the email.");
    expect(problemsFor({ body: contentFor(baseParts, ctxFor("advertised")).body + " **bold**" })).toContain("Remove bold text from the email.");
    expect(problemsFor({ body: contentFor(baseParts, ctxFor("advertised")).body + " see https://example.com" })).toContain("Remove links from the email.");
    expect(problemsFor({ subject: "Counsel https://example.com?" }, { expectedSubject: "Counsel https://example.com?" })).toContain("Remove links from the subject.");
  });

  test("a posting salary in the subject fails", () => {
    expect(problemsFor({ subject: "Associate $180k?" }, { expectedSubject: "Associate $180k?" })).toContain("Leave pay out of the subject.");
  });

  test("pay and work authorization in the body fail", () => {
    const b = contentFor(baseParts, ctxFor("advertised")).body;
    expect(problemsFor({ body: b + "\nTarget salary is flexible." })).toContain("Leave pay out of the email.");
    expect(problemsFor({ body: b + "\nNo visa sponsorship needed." })).toContain("Leave visa and work authorization out of the email.");
    expect(problemsFor({ subject: "Counsel visa?" }, { expectedSubject: "Counsel visa?" })).toContain("Leave visa and work authorization out of the subject.");
  });

  test("a restricted term in the subject or body fails", () => {
    const b = contentFor(baseParts, ctxFor("advertised")).body;
    expect(problemsFor({ body: b + "\nFormerly at acme insurance." })).toContain("The email mentions a restricted term: Acme Insurance.");
    expect(problemsFor({ subject: "Acme Insurance counsel?" }, { expectedSubject: "Acme Insurance counsel?" })).toContain("The subject mentions a restricted term: Acme Insurance.");
  });

  test("whyCompany text copied into the body fails", () => {
    const why = "Expanding the litigation group this year across Arizona";
    const b = contentFor(baseParts, ctxFor("advertised")).body;
    expect(problemsFor({ body: b + `\n${why.toLowerCase()}` }, { forbiddenText: [why] })).toContain(
      "The email copies research text about the company or contact.",
    );
    // under 6 words is ignored
    expect(problemsFor({ body: b + "\nExpanding the group" }, { forbiddenText: ["Expanding the group"] })).not.toContain(
      "The email copies research text about the company or contact.",
    );
    // sentence split: any sentence of 6+ words counts
    expect(problemsFor({ body: b + "\nHas a growing group in Tempe and Mesa." }, { forbiddenText: ["Short one. Has a growing group in Tempe and Mesa."] }).length).toBeGreaterThan(0);
  });

  test("a speculative draft that says the firm is hiring fails, a bullet about hiring by the candidate passes", () => {
    const hiringBg = { ...baseParts, background: "trial attorneys your firm is hiring" };
    expect(problemsFor({}, {}, hiringBg, "speculative")).toContain("The email implies the company is hiring: hiring.");
    const hiredBullet: DraftParts = { ...baseParts, bullets: [baseParts.bullets[0], baseParts.bullets[1], { factId: "f3", text: "Hired and trained 5 paralegals" }] };
    expect(problemsFor({}, {}, hiredBullet, "speculative")).toEqual([]);
    // an advertised draft is not checked for hiring language
    expect(problemsFor({}, {}, hiringBg, "advertised")).toEqual([]);
    // the subject is always checked for speculative drafts
    expect(problemsFor({ subject: "Open role for counsel?" }, { expectedSubject: "Open role for counsel?" }, baseParts, "speculative")).toContain(
      "The subject implies the company is hiring: open role.",
    );
  });

  test("a free-mail or other-domain recipient fails, subdomains pass", () => {
    expect(problemsFor({ toEmail: "dana@gmail.com" }, { companyDomains: ["gmail.com"] })).toContain("The recipient must be a work email.");
    expect(problemsFor({ toEmail: "dana@other.org" })).toContain("The recipient is not on the company's domain.");
    expect(problemsFor({ toEmail: "dana@notexample.com" })).toContain("The recipient is not on the company's domain.");
    expect(problemsFor({ toEmail: "dana@mail.example.com" })).toEqual([]);
    expect(problemsFor({ toEmail: "dana" })).toContain("The recipient must be one work email address.");
  });

  test("a blank postal address or opt-out line fails", () => {
    expect(problemsFor({ postalAddress: "  " })).toContain("The postal address is missing.");
    expect(problemsFor({ optOut: "" })).toContain("The opt-out line is missing.");
  });

  test("all failures are collected", () => {
    const p = problemsFor({ subject: "x?", postalAddress: "", optOut: "" });
    expect(p.length).toBeGreaterThanOrEqual(3);
  });
});

describe("checkDraft fix round 1", () => {
  const spec = (parts: DraftParts, over: Partial<DraftContent> = {}, ctxOver: Partial<GuardContext> = {}) =>
    problemsFor(over, ctxOver, parts, "speculative");
  const hiringFacts = new Map([...facts, ["f5", "Led hiring and training for 5 paralegals"], ["f6", "Won 12 coverage motions"]]);

  test("bypass A: a background containing a bullet's text cannot hide hiring language", () => {
    const bad = { ...baseParts, background: "Led the claims litigation team, hiring now" };
    expect(spec(bad).some((p) => p.includes("implies the company is hiring"))).toBe(true);
  });
  test("bypass B: a bullet that is a template fragment cannot hide the background line", () => {
    const parts: DraftParts = {
      background: "trial work, your firm is hiring now",
      bullets: [{ factId: "f1", text: "Won 12 coverage motions" }, { factId: "f2", text: "Managed 40 active matters" }, { factId: "f4", text: "Led the claims litigation team" }],
    };
    expect(spec(parts).some((p) => p.includes("implies the company is hiring"))).toBe(true);
    const frag = { ...parts, bullets: [{ factId: "f1", text: "I'm working with a" }, parts.bullets[1], parts.bullets[2]] };
    expect(spec(frag).some((p) => p.includes("implies the company is hiring"))).toBe(true);
  });
  test("bypass C: a bullet saying the firm is hiring fails unless its fact says it", () => {
    const f = new Map(facts).set("f3", "Hired and trained 5 paralegals");
    const bad: DraftParts = { ...baseParts, bullets: [baseParts.bullets[0], baseParts.bullets[1], { factId: "f4", text: "Your firm is hiring now" }] };
    expect(spec(bad, {}, { facts: f }).some((p) => p.includes("A bullet implies the company is hiring"))).toBe(true);
    const ok: DraftParts = { ...baseParts, bullets: [baseParts.bullets[0], baseParts.bullets[1], { factId: "f5", text: "Led hiring and training for 5 paralegals" }] };
    expect(spec(ok, {}, { facts: hiringFacts })).toEqual([]);
  });

  test("text appended after the last bullet fails the shape check", () => {
    const b = contentFor(baseParts, ctxFor("advertised")).body;
    expect(problemsFor({ body: b + "\nP.S. call me" })).toContain("The email does not match the pitch template.");
  });
  test("the recipient must be one address; an uppercase domain passes", () => {
    for (const to of ["a@example.com, b@example.com", "a@example.com b@example.com", "a@b@example.com", "a@example.com;b@example.com"]) {
      expect(problemsFor({ toEmail: to })).toContain("The recipient must be one work email address.");
    }
    expect(problemsFor({ toEmail: "dana@EXAMPLE.COM" })).toEqual([]);
  });
  test("bare salary numbers in the subject fail", () => {
    for (const subj of ["Associate 150,000?", "Associate 180000?"]) {
      expect(problemsFor({ subject: subj }, { expectedSubject: subj })).toContain("Leave pay out of the subject.");
    }
  });
  test("a decimal point does not split a forbidden sentence", () => {
    const why = "Raised 3.5 million for the new litigation group";
    const b = contentFor(baseParts, ctxFor("advertised")).body;
    expect(problemsFor({ body: b + "\nraised 3.5 million for the new litigation group" }, { forbiddenText: [why] })).toContain(
      "The email copies research text about the company or contact.",
    );
  });
  test("zero-width characters and hyphens do not hide hiring language", () => {
    const bad = { ...baseParts, background: "trial work, we are hir\u200Bing" };
    expect(spec(bad).some((p) => p.includes("implies the company is hiring"))).toBe(true);
  });
});

describe("hiringLanguage", () => {
  test("zero-width characters and hyphens", () => {
    expect(hiringLanguage("hir\u200Bing")).toBe("hiring");
    expect(hiringLanguage("looking-for talent")).toBe("looking for");
  });
  test.each([
    ["we are hiring now", "hiring"],
    ["Your Search for counsel", "your search"],
    ["a new Requisition", "requisition"],
    ["this role is great", "this role"],
    ["growing   the team", "growing the team"],
    ["Open Position at the firm", "open position"],
    ["backfill needed", "backfill"],
    ["looking for talent", "looking for"],
  ])("%s", (text, phrase) => {
    expect(hiringLanguage(text)?.toLowerCase().replace(/\s+/g, " ")).toBe(phrase);
  });
  test("whole words only, and clean text is null", () => {
    expect(hiringLanguage("The hiring manager type, shire, openly, postage, posting")).toBe("hiring");
    expect(hiringLanguage("shire openly postage hirer")).toBeNull();
    expect(hiringLanguage("Would you be open to a call about your team?")).toBeNull();
  });
});
