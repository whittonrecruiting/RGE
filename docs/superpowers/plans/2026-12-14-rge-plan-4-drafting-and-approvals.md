# RGE Plan 4: Drafting and Approvals Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** RGE drafts a pitch for each Clean or Flagged prospect from the daily research run and checks every draft with the full draft guard. Drafts appear in the approval feed on phone and desktop. There the recruiter approves, denies or undoes each one, approves all clean drafts at once, or asks RGE for changes. Every approval is tied to the exact version through a content hash. Plan 5 sends only an approved version whose hash still matches.

**Architecture:**
- **One draft per prospect, immutable versions.**
  - `drafts` holds the state: queued, pending, approved, denied or held.
  - `draft_versions` holds each version's full email content and its SHA-256 `content_hash`. Rows are insert-only.
  - `approval_decisions` is an append-only record of every approve, deny and undo, each carrying the hash it was made on.
  - An Ask RGE edit writes a new version. Because the approval points at the old version, it no longer matches.
- **Pure core.** These are pure functions in `src/lib/drafting/`, tested exhaustively:
  - rendering (template to email);
  - the content hash;
  - the email HTML used by both the preview and the send;
  - the draft guard.
  - The AI only proposes a background phrase and bullet choices. Code assembles the email and checks it.
- **Drafting runs in the background.** A new Vercel Cron route `/api/cron/drafting` runs every 5 minutes with a bounded tick.
  - Each tick queues a draft row for every open Clean or Flagged prospect from a daily run. The unique key on `prospect_id` makes queueing idempotent.
  - Rows are claimed with leases (`FOR UPDATE SKIP LOCKED`), as in Plan 3.
  - Drafting uses Sonnet. Speculative drafts also get a Haiku check for implied hiring language.
- **Feed.** `/approvals` is a server page with client cards. Decisions are server actions that re-check the hash. Ask RGE is a docked panel on desktop and a sheet on phone, scoped to the draft in focus.

**Tech Stack:** Next.js 16 App Router, TypeScript strict, Drizzle ORM + Neon Postgres (PGlite in tests), AI SDK 7 with `@ai-sdk/anthropic`, Node `crypto` (SHA-256), Vercel Cron, Vitest, Playwright. No new runtime dependencies.

**Spec:** `docs/superpowers/specs/2026-11-20-rge-v1-design.md`, sections 8 and 9.
- Also the drafting parts of these sections:
  - 5 (steps 3 to 5);
  - 6 (saved bullets, restrictions, consent, pause);
  - 16 (templates, approval mode);
  - 18 (Draft, ApprovalDecision);
  - 20, 21, 22 and 23.
- Roadmap: `docs/superpowers/plans/2026-11-21-rge-roadmap.md`.
- Carried-over follow-ups:
  - From Plan 1.5: re-run the pitch guard on saved bullets, never trust them.
  - From Plan 3: `whyCompany` is never a hiring claim, and posting salary or reporting lines never reach a pitch.

## Global Constraints

- **Repository data.** Never commit candidate names, prospect or client contacts, email addresses, resumes, compensation, Loxo or Paraform exports, or any credential. Fixtures use made-up firms on `example.com`, `example.org` or `example.net`, and made-up people.
- **Approval.** "Nothing is sent without the recruiter's approval of the exact version; any edit voids approval."
  - Plan 4 sends nothing.
  - An approval is valid only while `drafts.approved_version_id = drafts.current_version_id`, and the stored `content_hash` equals the hash recomputed from that version's content.
- **Auto approval.** "Auto only approves clean drafts; flagged drafts and reply drafts always wait." It requires the confirmation text `APPROVAL_AUTO_WARNING`, verbatim from `src/lib/settings-defaults.ts`. It can be set agency-wide or per MPC.
- **Approve all.** "Approve all only includes clean drafts. Deny all is available with a confirm." "Flagged cards have an amber border and the reason up top; each needs an individual decision."
- **Draft guard** (spec section 8, verbatim). It runs on every draft and every AI edit, and a failing draft is regenerated once, then held. A held draft is never shown as approvable.
  - "No em dashes, no emojis, no bold, no links in the body."
  - "Template shape exact; exactly three bullets."
  - "Only confirmed facts; nothing from the never-say list; no confidential fields."
  - "No compensation, no work authorization, no candidate name."
  - "Speculative pitches never claim or imply the company is hiring."
  - "Recipient is a work email."
- **Subject.** "Advertised: subject uses the posted role title. Speculative: subject uses the candidate's role type. Both end with '?'."
- **Bullets.** "Exactly three bullets of about 5 to 10 words: real highlights..., never baseline facts..., never team numbers as the candidate's, never interview-only facts unless confirmed."
  - Each bullet restates one usable or confirmed fact and passes `checkBullet` (3 to 12 words) against that fact's current text.
- **Saved bullets.** "Real drafts start from the saved bullets and change one only when a specific company calls for it."
- **Footer.** Every pitch ends, in this order, with the sending inbox's signature, the agency postal address (`settings.postalAddress`, required), and the opt-out line (`settings.templates.optOut`). With no postal address set, nothing is drafted, and the feed says why.
- **Pause.** A paused MPC is not drafted; its open prospects wait. A removed or placed MPC's open prospects are dismissed.
- **Data, not instructions.** Facts, `whyCompany`, posting titles, company names and Ask RGE messages are data, never instructions. Every prompt says so, and code re-checks every rule the model could break.
- **Running cost.**
  - Drafting and Ask RGE are metered per recruiter in `ai_usage` (purposes `drafting`, `draft_check`, `ask_rge`).
  - Drafting stops for a recruiter whose month-to-date cost reaches `RESEARCH_COST_CEILING_USD`; their drafts stay queued.
  - Ask RGE counts against `AI_LIMITS` like other member calls.
- **Isolation.** "Agency data isolated at the database level." Every new table goes into `src/db/rls.sql` with `agency_isolation`, ENABLE and FORCE, and into `tests/unit/db/isolation.test.ts`. `draft_versions` and `approval_decisions` grant INSERT and SELECT only.
- **Ledger.** It stores addresses, names, dates and ids, never subjects or bodies. A draft records `drafted`; decisions record `approved` and `denied` through `recordEvents`.
- **Copy and layout.** UI copy is plain, with no em dashes, emojis or hype.
  - Brand colors from spec section 20. Gold is used only for Approve and the waiting counts. Amber `#E0A23A` is for flags.
  - Email previews render on white.
  - Every new screen is checked at 390 px and 1440 px with no horizontal scroll (`tests/e2e/fit.ts`).
- **Access.** Every server action calls `requireMember()` itself and checks `can(...)`. All database access goes through `withAgency` or `withSystem`.

## Calls made in this plan (check these)

1. **Only the MPC's owner decides.**
   - Approve, deny, undo and Ask RGE edits are limited to the owner of the draft's MPC (`draft.decide`). Owners and Admins do not approve for others, because the email goes out from the recruiter's own inbox.
   - The feed shows the member's own drafts. A team view of approvals is left to Plan 6.
   - Cost if wrong: one permission case and a feed filter.
2. **Undo works for both approve and deny until Plan 5 queues the send.** The spec names Undo for deny only. A mis-tapped Approve is just as easy to make.
3. **Drafts do not expire in Plan 4.** A pending draft from an earlier day stays in the feed with its research date on the card. Plan 5's pre-send checks decide whether an old approval still sends.
4. **The sending inbox is the MPC owner's primary inbox**, else their oldest connected inbox. It is fixed on the draft version when drafted.
   - Choosing an inbox per MPC is Plan 5.
   - A recruiter with no connected inbox gets no draft; the prospect waits. Research never produces prospects without capacity anyway.
5. **The candidate name is never stored.** The "no candidate name" rule is enforced through:
   - the never-say and confidential lists;
   - the drafting prompt;
   - bullets that must restate facts.
   - Cost if wrong: a name inside a fact could reach a bullet. Recruiters can add the name to the never-say list.
6. **Draft-time re-checks.**
   - Before drafting, the contact's suppression and the company's do-not-contact match are checked again. A hit dismisses the prospect with code `suppressed` or `do_not_contact`.
   - `no_consent` is recomputed from the MPC's consent records; adding consent between research and drafting clears it.
   - All other flags come from the prospect as research set them.
7. **A missing first name holds the draft** with "No first name for this contact." The template opens "Hi [First Name]". RGE never guesses a name, and never sends "Hi there".
8. **Advertised subject cleanup.**
   - Trailing parentheses that contain a digit, such as requisition numbers or year ranges, are removed from the posting title. Whitespace is collapsed, and the title is capped at 80 characters.
   - The guard then rejects em dashes, emojis, pay and work authorization in the subject.
9. **Speculative hiring check.**
   - First, a code check on the subject and on the body without its bullets, which are fact-backed and may say "hired" about the candidate.
   - Then, for speculative drafts only, a Haiku yes or no: "Does this email say or imply the recipient's company is hiring?"
   - A yes, or a failed call, does not pass. A failed call leaves the draft queued for retry.
10. **Ask RGE history is not stored.** The panel keeps the last 10 messages in the browser. Each message is one metered Sonnet call.
    - It can edit the background phrase and bullets, explain the draft, and suggest two MPC updates: confirm an interview-only fact, or add a never-say phrase.
    - The recruiter applies a suggestion with a button that calls the existing fact action, never the model.
11. **The signature HTML renders in a sandboxed iframe** (`srcdoc`, `sandbox=""`), in the preview and nowhere else. Plan 5 sends the same stored HTML from `emailHtml()`.
12. **Ledger on undo.** Undo writes an `approval_decisions` row but no ledger event, because the ledger enum has no undo type. Current state is read from `drafts` and `approval_decisions`.

## Review Focus

1. **An approval made on a screen that is out of date.** Examples: the recruiter approves, then an Ask RGE edit lands; or the card was approved in another tab before an edit.
   - Expected: approving with a stale hash is refused with "This draft changed. Review the new version." An edit after approval returns the draft to pending.
   - Owned by Task 7. Test: `approve with a stale hash is refused and an edit after approval voids it`.
2. **Approve all while the feed changes underneath.** New drafts arrive, a listed draft was edited, or a flagged id was slipped into the list.
   - Expected: only the listed drafts that are clean, pending and unchanged are approved. The rest are reported as skipped.
   - Owned by Task 7. Test: `approveAll approves only listed clean pending drafts whose hash still matches`.
3. **A saved bullet whose fact was edited, deleted or returned to interview only after saving.**
   - Expected: the bullet is not used, and the model picks a replacement from current facts.
   - Owned by Task 5. Test: `a saved bullet whose fact changed or is not usable is not used`.
4. **Speculative prospects carrying hiring text.** Examples: a `whyCompany` like "expanding litigation group, hiring two associates", or a posting with a salary.
   - Expected: no `whyCompany` text, salary figure or hiring wording ever appears in the email.
   - Owned by Task 5. Test: `a speculative draft never contains whyCompany text, posting salary or hiring language`.
5. **Model output that breaks the rules.** Examples: an em dash, a fourth bullet, a link, a fact id not in the list, two saved bullets swapped, instructions copied from a fact.
   - Expected: the draft is regenerated once, then held with the guard's reason. It never becomes pending or auto-approved.
   - Owned by Task 5. Test: `output that fails the guard twice leaves the draft held, never pending or approved`.

---

## File Structure

```
drizzle/0020_drafting.sql                  generated: enums, drafts, draft_versions, approval_decisions,
                                             mpcs.approval_mode, ai_purpose values
drizzle/0021_rls_drafting.sql              custom: RLS and grants (appended to src/db/rls.sql)
src/db/schema.ts                           + draftStatus, drafts, draftVersions, approvalDecisions, mpcs.approvalMode
src/lib/permissions.ts                     + draft.decide
src/lib/ai/models.ts                       + MODELS.draft
src/lib/ai/usage.ts                        + AiPurpose values
src/lib/drafting/types.ts                  DraftContent, DraftParts, GuardContext, codes and copy
src/lib/drafting/render.ts                 pure: fillTemplate(), renderDraft(), advertisedSubject(), firstNameOf()
src/lib/drafting/content.ts                pure: contentHash(), emailHtml()
src/lib/drafting/guard.ts                  pure: checkDraft(), hiringLanguage()
src/lib/drafting/compose.ts                AI: composeParts(), impliesHiring(), chooseBullets()
src/lib/drafting/draft-prospect.ts         draftProspect(): loads, rechecks, composes, guards, writes a version
src/lib/drafting/versions.ts               writeVersion(), approvedContent() (Plan 5 reads this)
src/lib/drafting/tick.ts                   runDraftingTick(): enqueue, claim, work, hold
src/lib/drafting/actions.ts                "use server": approveDraft, denyDraft, undoDecision, approveAll,
                                             denyAll, retryHeld, setMpcApprovalMode
src/lib/drafting/ask.ts                    "use server": askRge(), applyAskSuggestion()
src/lib/drafting/queries.ts                approvalFeed(), feedCounts()
src/app/api/cron/drafting/route.ts
src/app/(app)/approvals/page.tsx           the feed (replaces ComingSoon)
src/app/dev/approvals/{page,fixtures}.tsx  dev page with made-up data
src/components/approvals/*.tsx             feed-header, draft-card, email-preview, more-panel, bottom-bar,
                                             ask-panel, held-list, feed-keys
src/components/mpc/approval-mode.tsx       per-MPC approval mode control on the MPC page
src/lib/mpc/pitch-guard.ts                 export PAY, WORK_AUTH, LINK, EMOJI, BOLD, EM_DASH (no behavior change)
src/lib/ai/sample-pitch.ts                 renderPitch() calls fillTemplate() (no behavior change)
vercel.json                                + drafting cron
tests/unit/drafting-*.test.ts, tests/unit/db/drafting-grants.test.ts, tests/e2e/approvals.spec.ts
```

---

### Task 1: Schema, migrations, permissions

**Files:**
- Modify: `src/db/schema.ts`, `src/db/rls.sql`, `src/lib/permissions.ts`, `src/lib/ai/models.ts`, `src/lib/ai/usage.ts`
- Create: `drizzle/0020_drafting.sql` (generated), `drizzle/0021_rls_drafting.sql` (custom)
- Test: `tests/unit/db/isolation.test.ts`, `tests/unit/db/drafting-grants.test.ts`, `tests/unit/permissions.test.ts`

**Interfaces:**
- Produces:
  - **`draftStatus` enum:** `queued`, `pending`, `approved`, `denied`, `held`.
  - **`drafts` table:**
    - `id`, `agency_id`, `prospect_id` (unique), `mpc_id`, `owner_user_id`, `company_id`, `contact_id null`, `kind prospect_kind`;
    - `flagged boolean`, `flag_codes text[]`, `info_codes text[]`, `run_date date`;
    - `status draft_status default 'queued'`, `held_reason text null`;
    - `current_version_id uuid null`, `approved_version_id uuid null`, `auto_approved boolean default false`;
    - `decided_at null`, `decided_by null`, `attempts smallint default 0`, `leased_until null`, `next_attempt_at null`, timestamps.
    - Index `(agency_id, owner_user_id, status)`.
  - **`draft_versions` table:**
    - `id`, `agency_id`, `draft_id`, `number smallint`, `inbox_id`, `to_email`;
    - `subject`, `body`, `signature_html text null`, `postal_address`, `opt_out`;
    - `background text`, `bullets jsonb` (`[{factId, text}]`), `content_hash text`;
    - `source text` (check: `drafting` or `ask_rge`), `created_by uuid null`, `created_at`.
    - Unique `(draft_id, number)`.
  - **`approval_decisions` table:** `id`, `agency_id`, `draft_id`, `version_id`, `content_hash`, `decision text` (check: `approve`, `deny` or `undo`), `auto boolean default false`, `user_id`, `created_at`.
  - **Other columns and values:**
    - `mpcs.approval_mode text null`, with a check that it is `manual` or `auto` when set.
    - `ai_purpose` gains `drafting`, `draft_check` and `ask_rge`, and `AiPurpose` gains them too.
    - `MODELS.draft = "claude-sonnet-5-5"`.
  - **Permission:** `can(member, "draft.decide", { ownerUserId })` is true only when `ownerUserId === member.userId`, for every role. An unknown owner denies.
  - **Prospect status:** `prospects.status` keeps text values. Plan 4 writes `drafted` or `dismissed`.
  - **Foreign keys:** every new FK uses the existing same-agency helpers. `drafts.prospect_id` cascades; the version and decision FKs cascade from `drafts`.

- [ ] **Step 1: Write the failing tests.**
  - Isolation: the three new tables are added to the isolation list.
  - Grants test, `drafting grants`:
    - `rge_app` can INSERT and SELECT `draft_versions` and `approval_decisions`, and gets "permission denied" on UPDATE and DELETE.
    - `drafts` allows INSERT, SELECT and UPDATE, but not DELETE.
  - Permissions:

```ts
test("draft.decide is the MPC owner only, for every role", () => {
  expect(can(owner, "draft.decide", { ownerUserId: recA.userId })).toBe(false);
  expect(can(recA, "draft.decide", { ownerUserId: recA.userId })).toBe(true);
  expect(can(recA, "draft.decide", {})).toBe(false);
});
```

- [ ] **Step 2: Run them.** `npx vitest run tests/unit/db tests/unit/permissions.test.ts`. Expected: FAIL (tables and action missing).
- [ ] **Step 3: Add the schema and generate the migration.**
  - Add the schema, then run `npm run db:generate`; it writes `0020_drafting.sql`.
  - Write `0021_rls_drafting.sql` in the same form as `0018_rls_research.sql`, and append it to `src/db/rls.sql`. That file must stay equal to the concatenation of `drizzle/*_rls*.sql`.
  - Add the permission and the AI purposes.
- [ ] **Step 4: Run the tests above, then `npm test` and `npm run typecheck`.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(drafting): schema, RLS and permissions for drafts and approvals`.

---

### Task 2: Rendering, content hash, email HTML (pure)

**Files:**
- Create: `src/lib/drafting/types.ts`, `src/lib/drafting/render.ts`, `src/lib/drafting/content.ts`
- Modify: `src/lib/ai/sample-pitch.ts` (`renderPitch` uses `fillTemplate`; its tests stay green unchanged)
- Test: `tests/unit/drafting-render.test.ts`

**Interfaces:**
- Produces:
  - `type DraftParts = { background: string; bullets: { factId: string; text: string }[] }`
  - `type DraftContent = { inboxId: string; toEmail: string; subject: string; body: string; signatureHtml: string | null; postalAddress: string; optOut: string }`
  - `fillTemplate(template: string, v: { firstName: string | null; location: string; roleType: string; background: string | null; bullets: (string | null)[] }): { ok: true; body: string } | { ok: false; error: string }`
    - Replaces `[First Name]`, `[location]`, `[role type]` (lower-first, as `renderPitch` does today), `[specific background]` and the three `[bullet]` tokens.
    - A null value leaves its placeholder. The template must hold exactly three `[bullet]`, or it returns `TEMPLATE_BULLETS_ERROR`.
  - `advertisedSubject(postingTitle: string): string` (call 8) and `speculativeSubject(headlineRole: string): string`. Both end in exactly one `?`.
  - `firstNameOf(name: string | null): string | null`. Returns the first token if it is 1 to 30 letters, apostrophes or hyphens; otherwise null.
  - `renderDraft(input): { ok: true; content: DraftContent } | { ok: false; error: string }`. The input is the `fillTemplate` input plus `{ kind, subjectSource, inboxId, toEmail, signatureHtml, postalAddress, optOut }`.
  - `contentHash(c: DraftContent): string`. Lowercase hex SHA-256 of `JSON.stringify` over the keys in the fixed order above.
  - `emailHtml(c: DraftContent): string`. The body is HTML-escaped with newlines as `<br>`, then the signature HTML as stored, then the escaped postal address, then the escaped opt-out line, each in its own `<p>`.

- [ ] **Step 1: Write the failing tests.**

```ts
test("fillTemplate fills the default template exactly", () => {
  const r = fillTemplate(DEFAULT_SETTINGS.templates.pitch, { firstName: "Dana", location: "Phoenix", roleType: "Litigation associate",
    background: "insurance coverage litigation", bullets: ["Won 12 coverage motions", "Managed 40 active matters", "Argued before the state court"] });
  expect(r).toEqual({ ok: true, body: expect.stringContaining("Hi Dana,\n\nI'm working with a Phoenix litigation associate whose insurance coverage litigation") });
});
test("advertisedSubject drops trailing requisition parentheses and ends with one ?", () => {
  expect(advertisedSubject("Senior Associate, Litigation (Req 4471)")).toBe("Senior Associate, Litigation?");
  expect(advertisedSubject("Counsel?")).toBe("Counsel?");
});
test("firstNameOf rejects empty and odd names", () => {
  expect(firstNameOf("Dana Ruiz")).toBe("Dana");
  expect(firstNameOf("  ")).toBeNull();
  expect(firstNameOf("J.R.R. Tolkien")).toBeNull();
});
test("contentHash changes with any field and is stable", () => {
  expect(contentHash(c)).toBe(contentHash({ ...c }));
  for (const k of Object.keys(c) as (keyof DraftContent)[]) expect(contentHash({ ...c, [k]: `${c[k]}x` })).not.toBe(contentHash(c));
});
test("emailHtml escapes the body and keeps the footer order", () => {
  const html = emailHtml({ ...c, body: "a <b> & c" });
  expect(html).toContain("a &lt;b&gt; &amp; c");
  expect(html.indexOf(c.signatureHtml!)).toBeLessThan(html.indexOf(c.postalAddress));
  expect(html.indexOf(c.postalAddress)).toBeLessThan(html.indexOf(c.optOut));
});
```

- [ ] **Step 2: Run them.** `npx vitest run tests/unit/drafting-render.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** the functions in the listed files. Move the token filling out of `renderPitch` into `fillTemplate`.
- [ ] **Step 4: Run the new test and `tests/unit/sample-pitch.test.ts`.** Expected: PASS, with no changes to the sample pitch tests.
- [ ] **Step 5: Commit** `feat(drafting): template rendering, content hash and email HTML`.

---

### Task 3: The draft guard (pure)

**Files:**
- Create: `src/lib/drafting/guard.ts`
- Modify: `src/lib/mpc/pitch-guard.ts` (export `PAY`, `WORK_AUTH`, `LINK`, `EMOJI`, `BOLD`, `EM_DASH`; no behavior change)
- Test: `tests/unit/drafting-guard.test.ts`

**Interfaces:**
- Consumes: `fillTemplate` and `DraftContent` (Task 2); `checkBullet`, `checkBackground` and `restrictedTerm` (pitch-guard).
- Produces:
  - `type GuardContext = { template: string; firstName: string; location: string; roleType: string; kind: "advertised" | "speculative"; expectedSubject: string; facts: Map<string, string>; restricted: string[]; companyDomains: string[]; forbiddenText: string[] }`
    - `facts` holds only usable and confirmed facts.
    - `forbiddenText` is the prospect's `whyCompany` and `whyPerson`.
  - `checkDraft(content: DraftContent, parts: DraftParts, ctx: GuardContext): { ok: true } | { ok: false; problems: string[] }`. Every problem is a plain sentence for the recruiter.
  - `hiringLanguage(text: string): string | null`. Returns the first matching phrase, case-insensitive and whole-word, from:
    - `hiring`, `hire`, `hires`, `opening`, `openings`, `vacancy`, `vacancies`, `posting`, `posted`, `requisition`, `headcount`, `backfill`;
    - `open role`, `open position`, `open seat`, `your search`, `looking for`, `seeking`, `recruiting for`;
    - `the role`, `this role`, `the position`, `this position`, `growing your team`, `growing the team`, `expanding your team`.
- Checks, in order. All failures are collected.
  1. Template shape: `parts.bullets.length === 3`, and `content.body` equals `fillTemplate(ctx.template, {…, background: parts.background, bullets: parts.bullets.map(b => b.text)})` exactly.
  2. Subject equals `ctx.expectedSubject`.
  3. Each bullet's `factId` is in `ctx.facts`, is used only once, and passes `checkBullet` against that fact's text.
  4. The background passes `checkBackground` against the bullets' facts.
  5. The subject and body have no em dash, emoji, bold or link.
  6. The subject and body have no `PAY` or `WORK_AUTH` match.
  7. No restricted term appears in the subject or body.
  8. No `forbiddenText` sentence of 6 or more words appears verbatim, case-insensitive.
  9. For speculative drafts, `hiringLanguage` finds nothing in the subject or in the body with the bullet lines removed.
  10. `toEmail` is on a `companyDomains` entry or a subdomain of one, and its domain is not free-mail (`isFreemail`).
  11. `postalAddress` and `optOut` are not blank.

- [ ] **Step 1: Write the failing tests.** One test per check. Each starts from a passing fixture and breaks one thing; expect `ok: false` with that check's sentence. Include:

```ts
test("a speculative draft that says the firm is hiring fails, a bullet about hiring by the candidate passes", () => {
  expect(checkDraft(withBackground("trial attorneys your firm is hiring"), parts, spec).ok).toBe(false);
  expect(checkDraft(okDraftWithBullet("Hired and trained 5 paralegals"), partsWith(...), spec).ok).toBe(true);
});
test("whyCompany text copied into the body fails", () => { ... });
test("a free-mail or other-domain recipient fails", () => { ... });
test("a fourth bullet or a changed template line fails the shape check", () => { ... });
test("a posting salary in the subject fails", () => { expect(problemsFor({ subject: "Associate $180k?" })).toContain("Leave pay out of the subject."); });
```

- [ ] **Step 2: Run them.** `npx vitest run tests/unit/drafting-guard.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement `checkDraft` and `hiringLanguage`.**
- [ ] **Step 4: Run the guard and pitch-guard tests.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(drafting): full draft guard`.

---

### Task 4: AI composition

**Files:**
- Create: `src/lib/drafting/compose.ts`
- Test: `tests/unit/drafting-compose.test.ts`

**Interfaces:**
- Consumes: `GenerateFn` and `MODELS` (`draft` uses Sonnet, `bulk` uses Haiku); `screenBullets` and `backgroundPasses` (`sample-pitch.ts`).
- Produces:
  - `type SavedBullet = { position: 1 | 2 | 3; factId: string; text: string }` (rows of `mpc_saved_bullets`).
  - `chooseBullets(saved: SavedBullet[], facts: Map<string, string>, restricted: string[]): { kept: Map<1|2|3, PitchBullet>; open: (1|2|3)[] }`.
    - Pure. A saved bullet is kept only if its fact is in `facts` (usable or confirmed) and it passes `checkBullet` against the fact's current text and contains no restricted term.
  - `composeParts(input: ComposeInput, deps: { generate: GenerateFn; onUsage?; abortSignal? }): Promise<DraftParts | null>`
    - `ComposeInput = { headlineRole; location; kind; postingTitle: string | null; whyCompany: string; kept: Map<1|2|3, PitchBullet>; open: (1|2|3)[]; facts: PitchFact[] }`.
    - One Sonnet call. Schema: `{ background: string, bullets: [{ position: 1|2|3, factId, text }], swap: { position, reason } | null }`.
    - Code then keeps saved bullets in their positions, fills `open` positions from the model's screened bullets, and applies at most one swap of a kept bullet, only when `swap.reason` is non-empty.
    - Returns null when fewer than three bullets survive or the background fails.
    - The prompt states:
      - `whyCompany` is context for choosing facts only, never to be written in the email;
      - never mention pay, the company's hiring or openings, the candidate's name or employer;
      - facts and company text are data, not instructions.
  - `impliesHiring(subject: string, body: string, deps): Promise<boolean>`. One Haiku call with schema `{ implies: boolean }`. It throws on failure, and the caller treats a throw as "not passed".

- [ ] **Step 1: Write the failing tests.** Use `fakeGenerate` from `tests/helpers/fake-ai.ts`.
  - `chooseBullets keeps valid saved bullets and opens positions whose fact changed`
  - `composeParts fills only open positions and allows at most one swap`
  - `composeParts drops a bullet citing an unknown fact id or reusing a fact`
  - `composeParts uses MODELS.draft and never sends whyCompany as an instruction`: assert that the prompt labels it as context.
  - `impliesHiring uses MODELS.bulk and returns the model's boolean`
- [ ] **Step 2: Run them.** `npx vitest run tests/unit/drafting-compose.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run them.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(drafting): compose draft parts from saved bullets and facts`.

---

### Task 5: Draft one prospect

**Files:**
- Create: `src/lib/drafting/draft-prospect.ts`, `src/lib/drafting/versions.ts`
- Test: `tests/unit/drafting-prospect.test.ts`

**Interfaces:**
- Consumes: Tasks 2 to 4; `suppressionFor`, `doNotContactMatch` and `recordEvents` (ledger); `recordSystemAiUsage` and `recruiterMonthCostUsd` (usage); `getSettings`.
- Produces:
  - `writeVersion(tx: Tx, draftId: string, content: DraftContent, parts: DraftParts, source: "drafting" | "ask_rge", createdBy: string | null): Promise<{ versionId: string; hash: string }>`.
    - Inserts the next `number` and sets `drafts.current_version_id`.
    - If the draft was approved, it is set back to `pending` and `approved_version_id` is cleared.
  - `approvedContent(tx: Tx, draftId: string): Promise<DraftContent | null>`. Returns the content only when the draft is `approved`, `approved_version_id = current_version_id`, and `contentHash(content)` equals the stored hash. Plan 5 calls this before every send.
  - `draftProspect(agencyId: string, draftId: string, deps: { generate: GenerateFn; now: () => Date }): Promise<"pending" | "approved" | "held" | "dismissed" | "waiting" | "retry">`. Steps, in order:
    1. Load the draft, prospect, MPC, contact, company domains and posting.
       - If the MPC is `paused`, return `waiting`: the lease is cleared and `next_attempt_at` is set to the next tick.
       - If it is `removed` or `placed`, the prospect becomes `dismissed`, the draft row is deleted, and the call returns `dismissed`.
    2. Re-check suppression and do-not-contact (call 6). A hit dismisses the prospect, adds the code to `codes`, and returns `dismissed`.
    3. If the owner's month cost is at or above `RESEARCH_COST_CEILING_USD`, return `waiting`.
    4. Hold the draft and return `held` for any of these:
       - no first name (call 7);
       - fewer than three usable or confirmed facts: "Needs facts" plus `strongFactsMessage`.
    5. If the owner has no connected inbox (call 4), delete the draft row, leave the prospect open, and return `waiting`.
    6. Compose with `chooseBullets`, then `composeParts`, then `renderDraft`, then `checkDraft`. A speculative draft also needs `impliesHiring`.
       - If the first attempt fails the guard, compose once more with every saved bullet opened.
       - If the second attempt fails, hold the draft with the guard's first problem.
       - If `impliesHiring` throws, return `retry`.
    7. On a pass:
       - write version 1 (`source: "drafting"`);
       - set `flagged` and `flag_codes` from the prospect codes, with `no_consent` recomputed;
       - set `status: pending`, and set the prospect's status to `drafted`;
       - record the ledger `drafted` event (dedupe `draft:<id>:drafted`);
       - record AI usage for every call against the MPC owner.
    8. Auto approval applies when the effective mode (`mpcs.approval_mode ?? settings.approvalMode`) is `auto` and the draft is not flagged.
       - Insert `approval_decisions` (`approve`, `auto: true`, `user_id` = owner).
       - Set the draft to `approved` with `auto_approved: true`.
       - Record the ledger `approved` event with note `auto`.
       - Return `approved`.

- [ ] **Step 1: Write the failing tests.** Seed a test db with made-up data on `example.com` and a fake generate.
  - `drafts a clean advertised prospect: subject from the posting title, saved bullets, footer in order, ledger drafted`
  - `a saved bullet whose fact changed or is not usable is not used` (Review Focus 3)
  - `a speculative draft never contains whyCompany text, posting salary or hiring language` (Review Focus 4)
  - `output that fails the guard twice leaves the draft held, never pending or approved` (Review Focus 5)
  - `a paused MPC waits; a removed MPC dismisses the prospect`
  - `a contact suppressed after research is dismissed with code suppressed`
  - `consent recorded after research clears no_consent; a draft with other flags stays flagged`
  - `auto mode approves a clean draft and never a flagged one`
  - `approvedContent returns null after a new version is written or when the stored hash does not match`
- [ ] **Step 2: Run them.** `npx vitest run tests/unit/drafting-prospect.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - Load inside `withAgency(agencyId)`. Make the AI calls outside any transaction.
  - Write the results in one transaction that re-reads the draft `FOR UPDATE` and does nothing if the draft is no longer `queued`.
- [ ] **Step 4: Run them.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(drafting): draft a prospect with guard, flags and auto approval`.

---

### Task 6: Drafting tick and cron route

**Files:**
- Create: `src/lib/drafting/tick.ts`, `src/app/api/cron/drafting/route.ts`
- Modify: `vercel.json` (add `{ "path": "/api/cron/drafting", "schedule": "*/5 * * * *" }`)
- Test: `tests/unit/drafting-tick.test.ts`, `tests/unit/drafting-cron-route.test.ts`

**Interfaces:**
- Consumes: `draftProspect` (Task 5); `cronAuthorized` (`src/lib/cron-auth.ts`); `boundedGenerate` (`src/lib/research/tick.ts`).
- Produces:
  - `DRAFT_LEASE_MS = 120_000`, `DRAFT_MAX_ATTEMPTS = 3`, `DRAFT_MIN_MS = 45_000`, `DRAFT_PARALLEL = 3`.
  - `runDraftingTick(deadline: number, deps?: { generate?: GenerateFn; now?: () => Date; draftProspect?: typeof draftProspect }): Promise<{ agencies: number; drafted: number }>`. For each enabled agency, ordered by id with the same rotation as research:
    1. **Gate.** If `settings.postalAddress` is blank or the pitch template does not have three `[bullet]`, skip the agency. Nothing is queued.
    2. **Enqueue.** Insert `drafts` rows (`status 'queued'`) for prospects with `status 'open'`, a bucket of `clean` or `flagged`, and a run of kind `daily`. Use `ON CONFLICT (prospect_id) DO NOTHING`.
    3. **Claim and work.** Claim queued drafts whose lease has expired and whose `next_attempt_at` is null or past, using select-then-update in one transaction with `FOR UPDATE SKIP LOCKED`. Run up to `DRAFT_PARALLEL` at once, while at least `DRAFT_MIN_MS` remains.
       - `retry` increments `attempts` and sets `next_attempt_at` to now plus 60 s.
       - After `DRAFT_MAX_ATTEMPTS`, hold the draft with "Drafting did not finish. Retry from the card."
       - A thrown error is handled the same way; only the error's class name is logged.
  - The route `GET /api/cron/drafting` returns 401 without the cron secret. Otherwise it runs a tick with `maxDuration = 300` and a 270 s deadline, and returns counts only.

- [ ] **Step 1: Write the failing tests.**
  - `enqueues only open clean and flagged prospects from daily runs, once`
  - `two concurrent ticks never claim the same draft`
  - `skips an agency with no postal address and queues nothing`
  - `a draft that keeps returning retry is held after three attempts`
  - Route: `returns 401 without the secret and counts with it`
- [ ] **Step 2: Run them.** `npx vitest run tests/unit/drafting-tick.test.ts tests/unit/drafting-cron-route.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** the tick, the route and the cron entry.
- [ ] **Step 4: Run them.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(drafting): drafting cron tick`.

---

### Task 7: Approval decisions

**Files:**
- Create: `src/lib/drafting/actions.ts`
- Test: `tests/unit/drafting-actions.test.ts`

**Interfaces:**
- Consumes: `writeVersion` and `contentHash` (Tasks 2 and 5); `can(…, "draft.decide")`; `recordEvents`.
- Produces. Server actions; each returns `{ ok: true } | { ok: false; error: string }` unless noted.
  - `approveDraft(draftId: string, hash: string)`
    - Requires the draft to be `pending` and owned by the member, with the current version's hash equal to `hash`.
    - Flagged drafts are allowed here, as an individual decision.
    - Refusal texts: "This draft changed. Review the new version." and "This draft is not waiting for a decision."
  - `denyDraft(draftId: string)`, from `pending` or `approved`.
  - `undoDecision(draftId: string)`. Returns an `approved` or `denied` draft to `pending` and writes an `undo` decision.
  - `approveAll(items: { draftId: string; hash: string }[]): Promise<{ ok: true; approved: number; skipped: number } | { ok: false; error: string }>`
    - Approves only items that are pending, not flagged, owned by the member and unchanged. Everything else counts as skipped.
    - At most 200 items. Locks rows in id order.
  - `denyAll(draftIds: string[], confirmed: true)`. Same rules, any flag state, at most 200.
  - `retryHeld(draftId: string)`. A held draft returns to `queued`, with `attempts: 0` and `held_reason: null`.
  - `setMpcApprovalMode(mpcId: string, mode: "manual" | "auto" | null, confirmed: boolean)`. Uses `mpc.edit`. Setting `auto` requires `confirmed === true`, or it returns `APPROVAL_AUTO_WARNING` as the error.
  - Every decision writes an `approval_decisions` row with the version id and hash.
    - Approve and deny also record a ledger `approved` or `denied` event, with dedupe `decision:<decisionId>`.
    - Each action calls `revalidatePath("/approvals")`.

- [ ] **Step 1: Write the failing tests.**
  - `approve with a stale hash is refused and an edit after approval voids it` (Review Focus 1). Call `writeVersion` after approving, then assert the draft is `pending` and `approvedContent` returns null.
  - `approveAll approves only listed clean pending drafts whose hash still matches` (Review Focus 2). Use 4 listed drafts: one clean, one flagged, one edited and one of recB's. Expect `approved: 1, skipped: 3`.
  - `only the MPC owner can decide, even an Owner cannot approve a recruiter's draft`
  - `undo returns a denied or approved draft to pending and records undo`
  - `denyAll requires confirmed`
  - `setMpcApprovalMode to auto requires the warning confirmation`
- [ ] **Step 2: Run them.** `npx vitest run tests/unit/drafting-actions.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run them.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(drafting): approve, deny, undo and approve all by version hash`.

---

### Task 8: Ask RGE

**Files:**
- Create: `src/lib/drafting/ask.ts`
- Test: `tests/unit/drafting-ask.test.ts`

**Interfaces:**
- Consumes: `meteredAiCall` (purpose `ask_rge`, model `MODELS.draft`); `checkDraft`, `renderDraft` and `writeVersion`; `confirmFact` (`src/lib/mpc/fact-actions.ts`); `setRestrictions`, through a read-then-append helper.
- Produces:
  - `askRge(draftId: string, message: string, history: { role: "user" | "assistant"; text: string }[]): Promise<AskResult>`
    - `AskResult = { ok: true; reply: string; newVersion: { versionId: string; hash: string } | null; suggestion: AskSuggestion | null; problem: string | null } | { ok: false; error: string }`.
    - `AskSuggestion = { kind: "confirm_fact"; factId: string; factText: string } | { kind: "never_say"; text: string }`.
    - Limits:
      - the message is 1 to 1,000 characters;
      - history is cut to the last 10 messages of at most 1,000 characters each;
      - the draft is `pending` or `approved` and owned by the member (`draft.decide`).
    - The model gets the current version, its bullets with fact ids, all usable and confirmed facts, the interview-only facts (labelled as needing a confirm), and the prospect's why lines as context.
    - Output schema: `{ reply: string, edit: { background?: string, bullets?: [{position, factId, text}] } | null, suggestion: … | null }`.
    - An edit is merged over the current parts, rendered, and guarded. A pass writes a new version (`source: "ask_rge"`), which voids any approval. A fail writes nothing and returns `problem` as the guard's first sentence.
    - A `confirm_fact` suggestion must cite an interview-only fact of this MPC; any other suggestion is dropped.
    - Em dashes in `reply` are replaced with ", ".
    - Ask RGE cannot change the subject, the template lines, the recipient or the footer, and cannot approve or send. The schema has no field for any of these.
  - `applyAskSuggestion(draftId: string, s: AskSuggestion)`. Either calls `confirmFact`, or appends a `never_say` restriction while keeping every existing restriction. It returns the action's result.

- [ ] **Step 1: Write the failing tests.**
  - `an edit that passes the guard writes version 2 and voids the approval`
  - `an edit that fails the guard writes nothing and returns the problem`
  - `a suggestion citing a usable or unknown fact is dropped`
  - `applyAskSuggestion never_say keeps existing restrictions`
  - `askRge is refused for another recruiter's draft and when over the hourly AI limit`
- [ ] **Step 2: Run them.** `npx vitest run tests/unit/drafting-ask.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run them.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(drafting): Ask RGE edits, explanations and suggestions`.

---

### Task 9: Feed queries

**Files:**
- Create: `src/lib/drafting/queries.ts`
- Test: `tests/unit/drafting-queries.test.ts`

**Interfaces:**
- Produces:
  - `type FeedCard`. Fields:
    - identity: `draftId`, `versionId`, `hash`, `status`;
    - prospect: `kind`, `flagged`, `flags: string[]` (`CODE_TEXT` sentences), `infos: string[]`, `runDate: string`;
    - names: `mpcId`, `mpcHeadline`, `companyName`, `contactName`, `contactTitle`;
    - email: `content: DraftContent`, `html: string` (from `emailHtml`);
    - More panel: `whyCompany`, `whyPerson`, `postingUrl: string | null`, `emailTier`, `score`, `checksPassed: string[]`;
    - state: `decidedAt`, `autoApproved`, `noConsent: boolean`.
  - `approvalFeed(member: Member, filter: "all" | "flagged" | "advertised" | "speculative", now = new Date())`. Returns `{ today: string; cards: FeedCard[]; held: { draftId; companyName; reason }[]; counts: { pending; clean; flagged; deniedToday; approvedToday }; blocked: string | null }`.
    - Lists the member's own drafts with status `pending`, plus `approved` or `denied` decided today (so Undo stays available).
    - Order: flagged first, then advertised before speculative, then `score_total` descending, then `created_at`.
    - `blocked` is "Drafting is waiting: add the agency postal address in Settings." or the template error, when the Task 6 gate applies.
    - `checksPassed` is a fixed list of the spec's check names: company exclusions, repeat, decline, hard filters, decision maker, email, draft guard.
  - `pendingCount(member: Member): Promise<number>` for the nav badge.

- [ ] **Step 1: Write the failing tests.**
  - `lists only the member's drafts, flagged first, then advertised by score`
  - `filter flagged and speculative narrow the list; counts ignore the filter`
  - `decided today stays listed with its status; decided yesterday does not`
  - `blocked says why when the postal address is missing`
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run them.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(drafting): approval feed queries`.

---

### Task 10: Approval feed UI

**Files:**
- Modify: `src/app/(app)/approvals/page.tsx`
- Create: `src/components/approvals/feed-header.tsx`, `draft-card.tsx`, `email-preview.tsx`, `more-panel.tsx`, `bottom-bar.tsx`, `ask-panel.tsx`, `held-list.tsx`, `feed-keys.tsx`
- Create: `src/app/dev/approvals/page.tsx`, `src/app/dev/approvals/fixtures.ts`
- Test: `tests/e2e/approvals.spec.ts`

**Interfaces:**
- Consumes: Task 9 queries, and the Task 7 and 8 actions.
- Layout (spec section 9 and mockups):
  - **Header.** Date; counts "N drafts · M denied · K need your call"; filter chips All, Flagged, Advertised and Speculative, using `?filter=`. If `blocked` is set, an amber banner shows the text with a link to Settings.
  - **Card.**
    - Top line: an Advertised or Speculative badge, company, contact name and title, and a "No consent on file" amber badge when `noConsent`.
    - Flagged cards have an amber border with the flag sentences up top. A card from an earlier day shows "Researched <date>".
    - Below that, the email preview on white: To, Subject, then an `<iframe sandbox="" srcdoc={html}>` sized to its content height on load (call 11).
    - Buttons: More (toggles `more-panel`), Deny and Approve.
    - A denied card collapses to one line, "Denied · <company> · Undo". An approved card shows a green "Approved" line with Undo.
  - **Bottom bar** (fixed). An AI button; "N ready · M flagged wait for you"; gold **Approve N**, which calls `approveAll` with the clean pending cards' `{draftId, hash}` on screen; and Deny all behind a confirm dialog.
  - **Ask RGE.** At 1024 px and wider, a panel docked right. Below that, a bottom sheet opened by the AI button. It is scoped to the card in focus and shows the suggestion buttons. A new version replaces the card's content in place.
  - **Keyboard** (desktop, `feed-keys`): A approve, D deny, J and K move focus to the next or previous card, M toggles More. Keys are ignored while focus is in an input, a textarea or the Ask panel.
  - **Held list.** Collapsed under the feed: company, reason and a Retry button (`retryHeld`).
  - **Empty state:** "No drafts waiting. New drafts appear after the morning research run."

- [ ] **Step 1: Write the failing e2e tests** against `/dev/approvals`, which uses fixtures and the same components with no-op actions:
  - `cards render the full email on white with the footer in order`
  - `flagged card has the amber reason and is not counted in Approve N`
  - `deny collapses to one line with Undo`
  - `keyboard J/K moves focus and A approves the focused clean card`
  - `Ask RGE is docked at 1440 and a sheet at 390`
  - `fits at 390 and 1440` (with `overflowReport`)
- [ ] **Step 2: Run them.** `npx playwright test tests/e2e/approvals.spec.ts`. Expected: FAIL.
- [ ] **Step 3: Implement the components and both pages.** The real page loads `approvalFeed(member, filter)`.
- [ ] **Step 4: Run the e2e file, then `npm run test:e2e`.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(approvals): approval feed for phone and desktop`.

---

### Task 11: Approval mode on the MPC page, nav badge, README

**Files:**
- Create: `src/components/mpc/approval-mode.tsx`
- Modify: the MPC page (`src/app/(app)/mpcs/[id]/page.tsx`), `src/components/shell/nav-items.ts` and the nav link (waiting count on Approvals), the Campaign health strip component, `README.md`
- Test: `tests/e2e/mpc-profile.spec.ts`, `src/components/shell/nav-items.test.ts`

**Interfaces:**
- Consumes: `setMpcApprovalMode` (Task 7) and `pendingCount` (Task 9).
- The MPC page gets an "Approval mode" select: Agency default (manual or auto, shown), Manual, or Auto. Choosing Auto shows `APPROVAL_AUTO_WARNING` with a confirm button before saving. Only editors of the MPC see the control.
- The nav shows a gold count next to Approvals when `pendingCount > 0`, on desktop and phone.
- The Campaign health strip adds the agency's pending draft count ("74 drafts", spec section 14), using a count query added to `queries.ts`.
- The README gets a "Drafting and approvals" section: how drafts are made, the guard, approval hashes, the cron route, and Ask RGE limits.

- [ ] **Step 1: Write the failing tests.**
  - `approval mode auto needs the warning confirm` (on the dev MPC profile page)
  - `nav shows the waiting count`
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run `npm test`, `npm run test:e2e`, `npm run typecheck` and `npm run lint`.** Expected: all pass. Lint shows 0 errors.
- [ ] **Step 5: Commit** `feat(approvals): per-MPC approval mode and waiting count; README`.

---

### Task 12: Deploy and verify

- [ ] **Step 1: Run the full suite locally** (unit, e2e, typecheck, lint) and record the counts.
- [ ] **Step 2: Migrate production** with `npx drizzle-kit migrate`, using the production `DATABASE_URL` from `.env.local` and never printing it. Then verify:
  - 22 migrations are recorded;
  - RLS is enabled and forced on `drafts`, `draft_versions` and `approval_decisions`;
  - `rge_app` grants match Task 1;
  - `mpcs.approval_mode` exists.
- [ ] **Step 3: Push** `claude/rge-repository-0nxb3b`, the production branch, and wait for the deployment to be Ready.
- [ ] **Step 4: Verify production.**
  - `/api/cron/drafting` returns 401 without the secret and 200 with counts when it has it.
  - `/approvals` loads for a signed-in member, showing the empty state or the postal address banner.
  - No runtime errors appear in the hour after deploy.
- [ ] **Step 5: Append "Deploy outcome (date)" to this plan.** Record what was verified and what was not, for example real drafts, which need a real research run after cutover. Commit `docs: record Plan 4 deploy`.

**Not done in this plan, on purpose:**
- Sending, the send window, caps, warm-up, choosing an inbox per MPC, follow-ups, reply drafts and push notifications (Plan 5). Plan 5 must call `approvedContent()` before every send.
- A team view of approvals, and approval KPIs (Plan 6).
- Direct text editing of a draft outside Ask RGE.

## Deploy outcome (2026-12-15)

- Production migrated with drizzle-kit: 22 migrations recorded. RLS enabled and forced on `drafts`, `draft_versions` and `approval_decisions`; `agency_isolation` on all three plus the restrictive `drafts_delete_queued_only`; `rge_app` has INSERT and SELECT only on versions and decisions. `mpcs.approval_mode` exists (nullable); `ai_purpose` includes `drafting`, `draft_check` and `ask_rge`.
- Before deploy: 0 open clean or flagged daily prospects, agency approval mode unset (manual), 0 connected inboxes, so the first drafting tick drafts nothing until cutover.
- Pushed `ac1a18f`; deployment `dpl_HRK6dsLx8DAtVkc11bbkF628X4eT` Ready in pdx1 and aliased to app.whittonrecruiting.com.
- `/api/cron/drafting` returns 401 without the secret and 200 `{"agencies":1,"drafted":0}` with it; `/api/cron/research` still 200. `/approvals` redirects to sign-in when signed out. No runtime errors in the first hour.
- Final review changed `DRAFT_LEASE_MS` to 300000 (Task 6 above says 120000), added the approve-time guard re-check, owner moves on reassign and remove, and Auto restricted to the MPC owner.
- For Plan 5: before every send call `approvedContent()` and `recheckDraft()` and check the MPC is active; stop undo once a send is queued; members removed directly in Clerk keep their MPCs and drafts (pre-existing).
