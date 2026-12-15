# RGE: Recruiter Growth Engine

Proprietary software for running the candidate-led **MPC (Most Placeable Candidate)** sales process end to end: candidate roster, prospect research, pitch drafting, a daily approval list, Gmail sending, follow-ups, reply handling, fee agreements and reporting.

Whitton Recruiting is the first user and runs on it for free; RGE is the product that other recruiting agencies subscribe to.

## Status

Building. Plans 1 to 4 are in place. Plan 1 (Foundation): Clerk sign-in with one organization per agency, the app shell, team management, agency settings, and MPC profiles (documents, AI extraction with quote checks, Find more web facts, facts, restrictions, credentials and consent). Plan 2 added the contact ledger and Gmail inboxes, and Plan 3 the research engine, and Plan 4 drafting and approvals, both described below. Sending, follow-ups, reply handling and reporting come in later plans. The design is in `docs/superpowers/specs/2026-11-20-rge-v1-design.md`.

Stack: Next.js 16 and TypeScript, Clerk organizations, Postgres (Neon) through Drizzle with row-level security, Vercel Blob, the Vercel AI SDK with Anthropic, Vitest (on PGlite) and Playwright.

## Local setup

1. Node 24 or newer. `npm install`.
2. `cp .env.example .env.local` and fill in every value (see the comments in that file).
3. Create the database roles and schema: `npm run db:migrate` (runs as the owner over `DATABASE_URL_UNPOOLED`).
4. In Clerk, point a webhook at `/api/webhooks/clerk` (organization, organizationMembership and user events) and turn off "Allow users to create organizations".
5. `npm run dev`, then enable your agency (below).

Checks: `npm test` (unit, PGlite, no external services), `npm run test:e2e` (Playwright against `/dev/*` pages), `npm run typecheck`, `npm run lint`, `npm run build`.

## Enabling an agency

There are no self-serve tenants yet. An agency created in Clerk syncs into RGE disabled, and its members see "Your agency is waiting for approval." Neither app role can change this. The founder enables an agency with one statement, run as the database owner (for example in the Neon SQL editor):

```sql
UPDATE agencies SET enabled = true, updated_at = now() WHERE clerk_org_id = 'org_...';
```

Set it back to `false` to suspend an agency.

## Database roles

- **Owner** (the Neon database owner): runs migrations only, over the direct connection `DATABASE_URL_UNPOOLED`. `drizzle.config.ts` refuses to run without it.
- **rge_app** and **rge_system**: NOLOGIN roles created by the migrations. `withAgency` runs every app query as `rge_app` with the agency set, so row-level security applies; `withSystem` runs Clerk sync and the sign-in lookup as `rge_system`, which reaches only agencies, users and memberships.
- **Runtime login role** (`rge_runtime`, used in production since 2026-11-24): the role in the pooled `DATABASE_URL_RUNTIME`. The app falls back to `DATABASE_URL` when it is unset; on Vercel that variable is managed by the Neon integration and connects as the owner, so it is left alone. It owns nothing and has no table grants of its own, is `NOINHERIT`, and is a member of `rge_app` and `rge_system` with the SET option, so it can only work through `SET LOCAL ROLE`. As the owner:

```sql
CREATE ROLE rge_runtime LOGIN NOINHERIT PASSWORD '...';
GRANT rge_app, rge_system TO rge_runtime WITH INHERIT FALSE, SET TRUE;
```

Migration `0009_session_role_grants` grants the same membership to the role that runs migrations, so a development setup that uses the owner for both still works.

## Gmail connection (Google OAuth app)

Recruiters connect their Gmail inboxes in Settings > Inboxes. WR uses an **internal** Google Workspace OAuth app (no Google verification, no weekly token expiry). Until the app exists, Connect Gmail shows "Gmail connection is not set up yet."

One-time setup, signed in to Google Cloud Console as a Workspace admin:

1. Create a project named "RGE".
2. Enable the Gmail API.
3. OAuth consent screen: User type **Internal**, app name "RGE", scopes `https://www.googleapis.com/auth/gmail.readonly` and `https://www.googleapis.com/auth/gmail.send`.
4. Credentials > Create OAuth client ID > Web application, with these authorized redirect URIs:
   - `https://app.whittonrecruiting.com/api/google/oauth/callback`
   - `http://localhost:3000/api/google/oauth/callback`
5. Set `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` on Vercel (production and preview) and in `.env.local`.

Other variables:
- `RGE_TOKEN_KEY`: base64 of 32 random bytes. Encrypts Gmail refresh tokens at rest and signs the OAuth state. Generate with `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`. Changing it disconnects every inbox (tokens can no longer be decrypted).
- `CRON_SECRET`: any long random string. Vercel sends it to the sync cron as a bearer token.

## Background sync

`/api/cron/gmail-sync` runs every 5 minutes (`vercel.json`). Each run walks every enabled agency and syncs each connected inbox, least recently synced first, until about 270 seconds have passed. A new inbox first imports about a year of sent and received mail (`max(365, repeat window)` days), then follows Gmail's history feed. Progress is saved after every page, so an interrupted run resumes where it stopped and nothing is recorded twice. Settings > Inboxes > Sync now runs the same work for one inbox for about 50 seconds.

RGE stores who was emailed and when (addresses, names, dates, Gmail message and thread ids). It never stores subjects or bodies. Gmail failure notices become permanent bounces; opt-outs come from replies (Plan 5) and from the history import in Settings.

## Research engine

Every send day at 05:00 agency time, the first cron tick creates the agency's daily run. `/api/cron/research` runs every 5 minutes (`vercel.json`) and works through the run in leased steps, about 270 seconds per tick, so an interrupted step resumes where it stopped.

- **Capacity:** each recruiter's capacity is their connected inboxes times the agency's new-pitch cap per inbox. With no connected inbox, or no working Apollo key, the run stops before any paid work and says why. The target is 10 prospects per MPC per day, split across that recruiter's active MPCs by priority.
- **Order of checks, per company:** company exclusions (do-not-contact, recruiting firm, existing client), repeat and decline checks from the agency-wide ledger, the MPC's hard filters, then the free decision-maker search, then the paid email lookup, then email tier, score and bucket. A company dropped by any check before the paid lookup costs nothing. A company or person already found for the MPC is not looked up again.
- **Buckets:** Clean, Flagged, Needs research, Drop. A firm is only "advertised" when its posting is confirmed live on its own job board; everything else is speculative and never described as hiring.
- **Preview:** an MPC page can run a preview. It uses AI discovery and free checks only, never a paid lookup: once per MPC per day, 10 per agency per day.
- **Budget:** research stops paid AI steps for a recruiter's MPCs once their month-to-date estimated AI and web search cost reaches $100. Owners and Admins see usage on Campaign > Research.
- **Audit log:** every search, posting check, data-provider call and AI step is logged with its inputs and outputs. Owners and Admins open it from Campaign > Research (View the audit log). The Apollo key never appears in it.

## Apollo key

The Owner (or an Admin) pastes the agency's Apollo API key in Settings > Integrations, then presses Test. The key is stored encrypted with `RGE_TOKEN_KEY` and only its last 4 characters are shown. It must be a master key whose scope includes `mixed_people/api_search` (free people search) and `people/match` (email lookup, 1 credit when an email comes back). RGE never asks Apollo for phone numbers, personal emails or waterfall enrichment. If the key stops working or credits run out, research marks it failing, shows a banner in Settings, and sends remaining companies to Needs research.

No new environment variables: `RGE_TOKEN_KEY` and `CRON_SECRET` are already set.

## Drafting and approvals

**How drafts are made.** `/api/cron/drafting` runs every 5 minutes (`vercel.json`) with a bounded tick of about 270 seconds. Each tick queues one draft for every open Clean or Flagged prospect from a daily research run (the unique key on the prospect makes queueing safe to repeat), then works through the queue in leased steps, so an interrupted draft resumes. Before drafting, RGE re-checks the contact's suppression and the company's do-not-contact match; a hit dismisses the prospect. A paused MPC is not drafted, and a removed or placed MPC's open prospects are dismissed. With no agency postal address set, nothing is drafted and the feed says why.

**What the AI does and does not do.** The model only proposes a short background phrase and picks three facts for the bullets. Code builds the email from the agency template: subject, greeting, bullets, then the footer in this order (the sending inbox's signature, the postal address, the opt-out line). Real drafts start from the MPC's saved bullets and change one only when a specific company calls for it. Facts, `whyCompany`, posting titles and company names are treated as data, never instructions. Drafting is metered per recruiter and stops for the month once their cost reaches the same $100 ceiling as research; their drafts stay queued.

**The draft guard.** Every draft, and every Ask RGE edit, passes the same checks in code: no em dashes, emojis, bold or links in the body; the exact template shape with exactly three bullets, each restating one usable or confirmed fact; nothing from the never-say list and no confidential fields; no compensation, work authorization or candidate name; a work email recipient; a subject that ends with "?"; and, for speculative pitches, no claim or hint that the company is hiring (a code check, then a yes or no check by a small model). A draft that fails is regenerated once, then held with the reason. A held draft is never shown as approvable; Retry is on the card. The guard runs again when you approve: editing the pitch template, a contact's name, the MPC headline role or location, or the posting title holds affected pending drafts when you approve them, and Retry redrafts them.

**Approval hashes.** Each version of a draft is stored whole, never changed, with a SHA-256 content hash. An approval records the hash it was made on and is valid only while it still points at the current version and the hash recomputed from that version's content matches. An edit through Ask RGE writes a new version, which voids the approval and returns the draft to pending. Approving on a screen that is out of date is refused with "This draft changed. Review the new version." Approve all includes only clean, pending drafts whose hash still matches what was on screen. Undo works for both approve and deny. Only the owner of the MPC decides on its drafts, because the email goes out from that recruiter's own inbox.

**Approval mode.** The default is manual and is set per agency in Settings. Each MPC can override it from its page (Approval: Agency default, Manual or Auto). Turning on Auto, for the agency or one MPC, needs a confirm that shows the warning text. Auto approves clean first-touch drafts only; flagged drafts always wait.

**Where it shows up.** `/approvals` is the feed on phone and desktop. The gold count on Approvals in the nav is the member's waiting drafts, and the Campaign health strip shows the agency's total. Nothing is sent in Plan 4; sending reads only an approved version whose hash still matches.

**Ask RGE limits.** The panel works on the draft in focus. It can edit the background phrase and bullets, explain the draft, and suggest two changes to the MPC (confirm an interview-only fact, or add a never-say phrase); you apply a suggestion with a button, never the model. Each message is one metered call and counts against the same limits as other member AI calls (30 per user per hour, 300 per agency per day). A message is at most 1,000 characters, the browser keeps the last 10 messages, and nothing is stored on the server.

## Repository layout

```
docs/        Design docs, specs and plans (no candidate or client data)
drizzle/     SQL migrations (src/db/rls.sql mirrors the row-level security ones)
src/         The Next.js app
tests/       Unit (Vitest + PGlite) and end-to-end (Playwright) tests
private/     Local-only working files, ignored by git (handoffs, rosters, exports)
```

## Data rule

This repository must never contain candidate names, client contacts, email addresses, resumes, API keys or OAuth tokens. Real data lives in the application database and in `private/` (git-ignored). See `CLAUDE.md`.
