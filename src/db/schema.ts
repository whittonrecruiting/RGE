import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  date,
  foreignKey,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  smallint,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
  type AnyPgColumn,
} from "drizzle-orm/pg-core";

// Row-level security for every agency-owned table lives in src/db/rls.sql
// (applied as a custom migration). A new agency-owned table must be added there too.

const id = () => uuid("id").primaryKey().defaultRandom();
const timestamps = {
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
};
const agencyId = () =>
  uuid("agency_id")
    .notNull()
    .references(() => agencies.id, { onDelete: "cascade" });
const mpcId = () => uuid("mpc_id").notNull();

// Foreign keys are checked without RLS, so a child row must reference its parent through
// (agency_id, ...) composite keys. Otherwise one agency could link rows to another agency's
// MPC (and learn it exists) or name a non-member as owner, recorder or creator.
type AgencyRow = { agencyId: AnyPgColumn };
const sameAgencyMpc = (t: AgencyRow & { mpcId: AnyPgColumn }, name: string) =>
  foreignKey({ name, columns: [t.agencyId, t.mpcId], foreignColumns: [mpcs.agencyId, mpcs.id] }).onDelete("cascade");
const sameAgencyMember = (t: AgencyRow, col: AnyPgColumn, name: string) =>
  foreignKey({ name, columns: [t.agencyId, col], foreignColumns: [memberships.agencyId, memberships.userId] });

export const membershipRole = pgEnum("membership_role", ["owner", "admin", "recruiter"]);
export const membershipStatus = pgEnum("membership_status", ["active", "removed"]);
export const mpcStatus = pgEnum("mpc_status", ["draft", "active", "paused", "removed", "placed"]);
export const workMode = pgEnum("work_mode", ["onsite", "hybrid", "remote", "any"]);
export const employerType = pgEnum("employer_type", ["inhouse", "firm", "either"]);
export const factSourceKind = pgEnum("fact_source_kind", ["resume", "notes", "transcript", "web", "manual"]);
export const factStatus = pgEnum("fact_status", ["usable", "interview_only", "confirmed"]);
export const restrictionKind = pgEnum("restriction_kind", [
  "never_say",
  "confidential",
  "excluded_company",
  "region_exclusion",
]);
export const consentMethod = pgEnum("consent_method", ["verbal", "email", "signed_form"]);
export const documentKind = pgEnum("document_kind", ["resume", "notes", "transcript"]);
export const aiPurpose = pgEnum("ai_purpose", [
  "extraction",
  "find_more",
  "sample_pitch",
  "research_discovery",
  "research_contact",
  "drafting",
  "draft_check",
  "ask_rge",
]);
export const draftStatus = pgEnum("draft_status", ["queued", "pending", "approved", "denied", "held"]);
export const ledgerEventType = pgEnum("ledger_event_type", [
  "proposed",
  "drafted",
  "approved",
  "denied",
  "sent",
  "follow_up_sent",
  "received",
  "replied_interested",
  "replied_declined",
  "opted_out",
  "bounced",
  "out_of_office",
  "lead_stage_change",
  "agreement_signed",
]);
export const ledgerSource = pgEnum("ledger_source", ["rge", "gmail", "import", "manual"]);
export const suppressionReason = pgEnum("suppression_reason", ["opted_out", "bounced", "manual"]);
export const inboxStatus = pgEnum("inbox_status", ["connected", "needs_reconnect", "disconnected"]);
export const dncSource = pgEnum("dnc_source", ["manual", "csv"]);
export const prospectBucket = pgEnum("prospect_bucket", ["drop", "needs_research", "flagged", "clean"]);
export const prospectKind = pgEnum("prospect_kind", ["advertised", "speculative"]);
export const emailTier = pgEnum("email_tier", ["T1", "T2", "T3", "T4", "T5", "T6"]);
export const researchRunKind = pgEnum("research_run_kind", ["daily", "preview"]);
export const researchRunStatus = pgEnum("research_run_status", ["running", "done", "stopped", "failed"]);
export const runMpcStatus = pgEnum("run_mpc_status", ["pending", "discovering", "qualifying", "done"]);
export const candidateStatus = pgEnum("candidate_status", ["queued", "done", "parked", "failed"]);
export const universeStatus = pgEnum("universe_status", ["considered", "pitched", "rejected"]);
export const integrationStatus = pgEnum("integration_status", ["ok", "failing"]);

export type LedgerEventType = (typeof ledgerEventType.enumValues)[number];
export type LedgerSource = (typeof ledgerSource.enumValues)[number];
export type SuppressionReason = (typeof suppressionReason.enumValues)[number];
export type InboxStatus = (typeof inboxStatus.enumValues)[number];
export type DncSource = (typeof dncSource.enumValues)[number];
export type ProspectBucket = (typeof prospectBucket.enumValues)[number];
export type ProspectKind = (typeof prospectKind.enumValues)[number];
export type EmailTier = (typeof emailTier.enumValues)[number];
export type ResearchRunKind = (typeof researchRunKind.enumValues)[number];
export type ResearchRunStatus = (typeof researchRunStatus.enumValues)[number];
export type RunMpcStatus = (typeof runMpcStatus.enumValues)[number];
export type CandidateStatus = (typeof candidateStatus.enumValues)[number];
export type UniverseStatus = (typeof universeStatus.enumValues)[number];
export type IntegrationStatus = (typeof integrationStatus.enumValues)[number];

// The updated_at of the last Clerk event applied to a row. Older (out of order) events are skipped.
const clerkUpdatedAt = () => timestamp("clerk_updated_at", { withTimezone: true });

export const agencies = pgTable("agencies", {
  id: id(),
  clerkOrgId: text("clerk_org_id").notNull().unique(),
  name: text("name").notNull(),
  timeZone: text("time_zone").notNull().default("America/Phoenix"),
  // No self-serve tenants: a new agency stays disabled until the founder enables it by hand.
  // Neither rge_app nor rge_system may change it (column-limited grants in src/db/rls.sql).
  enabled: boolean("enabled").notNull().default(false),
  clerkUpdatedAt: clerkUpdatedAt(),
  ...timestamps,
});

// Global (no agency_id): identity only. RLS limits rge_app to members of the current agency.
export const users = pgTable("users", {
  id: id(),
  clerkUserId: text("clerk_user_id").notNull().unique(),
  email: text("email").notNull(),
  name: text("name").notNull(),
  clerkUpdatedAt: clerkUpdatedAt(),
  ...timestamps,
});

export const memberships = pgTable(
  "memberships",
  {
    id: id(),
    agencyId: agencyId(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    role: membershipRole("role").notNull(),
    // Removal is soft: the row stays so MPCs, consents and facts keep their member references.
    status: membershipStatus("status").notNull().default("active"),
    clerkUpdatedAt: clerkUpdatedAt(),
    ...timestamps,
  },
  (t) => [unique("memberships_agency_user_unique").on(t.agencyId, t.userId)],
);

export const mpcs = pgTable(
  "mpcs",
  {
    id: id(),
    agencyId: agencyId(),
    ownerUserId: uuid("owner_user_id").notNull(),
    status: mpcStatus("status").notNull().default("active"),
    pauseReason: text("pause_reason"),
    // Null only while the MPC is a draft (mpcs_required_unless_draft).
    headlineRole: text("headline_role"),
    location: text("location"),
    yearsExperience: integer("years_experience"),
    seniority: text("seniority"),
    specialtyTags: text("specialty_tags").array().notNull().default([]),
    workMode: workMode("work_mode").notNull().default("any"),
    employerType: employerType("employer_type").notNull().default("either"),
    targetCities: text("target_cities").array().notNull().default([]),
    payFloor: integer("pay_floor"),
    payFloorStrict: boolean("pay_floor_strict").notNull().default(false),
    payTarget: integer("pay_target"),
    overlapPriority: integer("overlap_priority").notNull().default(0),
    // Research: consecutive daily runs that found no new qualified company, and when the MPC was
    // marked exhausted (cleared when its location, cities, specialties, work mode or employer type change).
    researchEmptyStreak: smallint("research_empty_streak").notNull().default(0),
    exhaustedAt: timestamp("exhausted_at", { withTimezone: true }),
    // Per-MPC approval mode: null follows the agency setting.
    approvalMode: text("approval_mode"),
    ...timestamps,
  },
  (t) => [
    unique("mpcs_agency_id_unique").on(t.agencyId, t.id),
    sameAgencyMember(t, t.ownerUserId, "mpcs_owner_member_fk"),
    // Compared as text: the enum value 'draft' is added in the same migration transaction, and a
    // new enum value cannot be used as an enum literal until that transaction commits.
    check(
      "mpcs_required_unless_draft",
      sql`${t.status}::text IN ('draft', 'removed') OR (${t.headlineRole} IS NOT NULL AND ${t.location} IS NOT NULL)`,
    ),
    check("mpcs_approval_mode_valid", sql`${t.approvalMode} IS NULL OR ${t.approvalMode} IN ('manual', 'auto')`),
  ],
);

export const mpcCredentials = pgTable(
  "mpc_credentials",
  {
    id: id(),
    agencyId: agencyId(),
    mpcId: mpcId(),
    kind: text("kind").notNull(),
    region: text("region"),
    verified: boolean("verified").notNull().default(false),
    ...timestamps,
  },
  (t) => [sameAgencyMpc(t, "mpc_credentials_mpc_fk")],
);

export const mpcFacts = pgTable(
  "mpc_facts",
  {
    id: id(),
    agencyId: agencyId(),
    mpcId: mpcId(),
    text: text("text").notNull(),
    sourceKind: factSourceKind("source_kind").notNull(),
    sourceRef: text("source_ref"),
    sourceQuote: text("source_quote"),
    status: factStatus("status").notNull().default("usable"),
    confirmedBy: uuid("confirmed_by"),
    confirmedAt: timestamp("confirmed_at", { withTimezone: true }),
    // The stored document an extracted fact came from. source_ref keeps the display name.
    sourceDocumentId: uuid("source_document_id"),
    // Who last changed the wording by hand, and when.
    editedBy: uuid("edited_by"),
    editedAt: timestamp("edited_at", { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    // Target of same-agency foreign keys from saved bullets.
    unique("mpc_facts_agency_id_unique").on(t.agencyId, t.id),
    sameAgencyMpc(t, "mpc_facts_mpc_fk"),
    sameAgencyMember(t, t.confirmedBy, "mpc_facts_confirmed_by_member_fk"),
    sameAgencyMember(t, t.editedBy, "mpc_facts_edited_by_member_fk"),
    // The migration narrows this to ON DELETE SET NULL (source_document_id): agency_id stays.
    foreignKey({
      name: "mpc_facts_source_document_fk",
      columns: [t.agencyId, t.sourceDocumentId],
      foreignColumns: [mpcDocuments.agencyId, mpcDocuments.id],
    }).onDelete("set null"),
  ],
);

// The recruiter's preferred three pitch bullets ("Use these bullets"), one per position. A bullet
// goes with its fact: deleting the fact cascades, and editing it clears the bullet (fact-actions).
export const mpcSavedBullets = pgTable(
  "mpc_saved_bullets",
  {
    id: id(),
    agencyId: agencyId(),
    mpcId: mpcId(),
    factId: uuid("fact_id").notNull(),
    position: smallint("position").notNull(),
    text: text("text").notNull(),
    createdBy: uuid("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    sameAgencyMpc(t, "mpc_saved_bullets_mpc_fk"),
    foreignKey({
      name: "mpc_saved_bullets_fact_fk",
      columns: [t.agencyId, t.factId],
      foreignColumns: [mpcFacts.agencyId, mpcFacts.id],
    }).onDelete("cascade"),
    sameAgencyMember(t, t.createdBy, "mpc_saved_bullets_created_by_member_fk"),
    unique("mpc_saved_bullets_mpc_position_unique").on(t.mpcId, t.position),
    check("mpc_saved_bullets_position_range", sql`${t.position} BETWEEN 1 AND 3`),
  ],
);

export const mpcRestrictions = pgTable(
  "mpc_restrictions",
  {
    id: id(),
    agencyId: agencyId(),
    mpcId: mpcId(),
    kind: restrictionKind("kind").notNull(),
    value: text("value").notNull(),
    ...timestamps,
  },
  (t) => [sameAgencyMpc(t, "mpc_restrictions_mpc_fk")],
);

export const mpcConsents = pgTable(
  "mpc_consents",
  {
    id: id(),
    agencyId: agencyId(),
    mpcId: mpcId(),
    givenOn: date("given_on").notNull(),
    method: consentMethod("method").notNull(),
    proofBlobUrl: text("proof_blob_url"),
    recordedBy: uuid("recorded_by").notNull(),
    ...timestamps,
  },
  (t) => [
    sameAgencyMpc(t, "mpc_consents_mpc_fk"),
    sameAgencyMember(t, t.recordedBy, "mpc_consents_recorded_by_member_fk"),
  ],
);

export const mpcDocuments = pgTable(
  "mpc_documents",
  {
    id: id(),
    agencyId: agencyId(),
    mpcId: mpcId(),
    kind: documentKind("kind").notNull(),
    blobUrl: text("blob_url"),
    filename: text("filename").notNull(),
    text: text("text"),
    createdBy: uuid("created_by").notNull(),
    ...timestamps,
  },
  (t) => [
    unique("mpc_documents_agency_id_unique").on(t.agencyId, t.id),
    sameAgencyMpc(t, "mpc_documents_mpc_fk"),
    sameAgencyMember(t, t.createdBy, "mpc_documents_created_by_member_fk"),
  ],
);

export const agencySettings = pgTable("agency_settings", {
  agencyId: uuid("agency_id")
    .primaryKey()
    .references(() => agencies.id, { onDelete: "cascade" }),
  values: jsonb("values").notNull().default({}),
  ...timestamps,
});

// One row per paid AI call (success or failure), for metering and rate limits.
export const aiUsage = pgTable(
  "ai_usage",
  {
    id: id(),
    agencyId: agencyId(),
    userId: uuid("user_id").notNull(),
    purpose: aiPurpose("purpose").notNull(),
    model: text("model").notNull(),
    inputTokens: integer("input_tokens").notNull().default(0),
    outputTokens: integer("output_tokens").notNull().default(0),
    webSearches: integer("web_searches").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    sameAgencyMember(t, t.userId, "ai_usage_user_member_fk"),
    index("ai_usage_agency_created_idx").on(t.agencyId, t.createdAt),
    index("ai_usage_agency_user_created_idx").on(t.agencyId, t.userId, t.createdAt),
  ],
);

// Prospect companies the agency has seen. A company blocked or contacted is found by its domains.
export const companies = pgTable(
  "companies",
  {
    id: id(),
    agencyId: agencyId(),
    name: text("name").notNull(),
    isClient: boolean("is_client").notNull().default(false),
    // Cached company research and when it was last refreshed.
    profile: jsonb("profile"),
    profiledAt: timestamp("profiled_at", { withTimezone: true }),
    ...timestamps,
  },
  (t) => [unique("companies_agency_id_unique").on(t.agencyId, t.id)],
);

export const companyDomains = pgTable(
  "company_domains",
  {
    id: id(),
    agencyId: agencyId(),
    companyId: uuid("company_id").notNull(),
    domain: text("domain").notNull(),
    ...timestamps,
  },
  (t) => [
    foreignKey({
      name: "company_domains_company_fk",
      columns: [t.agencyId, t.companyId],
      foreignColumns: [companies.agencyId, companies.id],
    }).onDelete("cascade"),
    unique("company_domains_agency_domain_unique").on(t.agencyId, t.domain),
  ],
);

export const contacts = pgTable(
  "contacts",
  {
    id: id(),
    agencyId: agencyId(),
    // Normalized (lower case, trimmed).
    email: text("email").notNull(),
    companyId: uuid("company_id"),
    name: text("name"),
    title: text("title"),
    apolloPersonId: text("apollo_person_id"),
    ...timestamps,
  },
  (t) => [
    unique("contacts_agency_email_unique").on(t.agencyId, t.email),
    unique("contacts_agency_id_unique").on(t.agencyId, t.id),
    // The migration narrows this to ON DELETE SET NULL (company_id): agency_id stays.
    foreignKey({
      name: "contacts_company_fk",
      columns: [t.agencyId, t.companyId],
      foreignColumns: [companies.agencyId, companies.id],
    }).onDelete("set null"),
  ],
);

export const inboxes = pgTable(
  "inboxes",
  {
    id: id(),
    agencyId: agencyId(),
    userId: uuid("user_id").notNull(),
    email: text("email").notNull(),
    provider: text("provider").notNull().default("gmail"),
    status: inboxStatus("status").notNull().default("connected"),
    isPrimary: boolean("is_primary").notNull().default(false),
    signatureHtml: text("signature_html"),
    domainCheck: jsonb("domain_check"),
    domainCheckedAt: timestamp("domain_checked_at", { withTimezone: true }),
    backfillFrom: timestamp("backfill_from", { withTimezone: true }).notNull(),
    backfillCursor: jsonb("backfill_cursor"),
    backfillDoneAt: timestamp("backfill_done_at", { withTimezone: true }),
    historyId: text("history_id"),
    lastSyncedAt: timestamp("last_synced_at", { withTimezone: true }),
    lastSyncError: text("last_sync_error"),
    ...timestamps,
  },
  (t) => [
    sameAgencyMember(t, t.userId, "inboxes_user_member_fk"),
    unique("inboxes_agency_email_unique").on(t.agencyId, t.email),
    unique("inboxes_agency_id_unique").on(t.agencyId, t.id),
    // At most one primary inbox per member. Code clears the old primary before setting a new one.
    uniqueIndex("inboxes_one_primary_per_user").on(t.agencyId, t.userId).where(sql`${t.isPrimary}`),
  ],
);

// The encrypted Gmail refresh token for an inbox. Never selected into UI data or logged.
export const inboxCredentials = pgTable(
  "inbox_credentials",
  {
    id: id(),
    agencyId: agencyId(),
    inboxId: uuid("inbox_id").notNull(),
    refreshTokenEnc: text("refresh_token_enc").notNull(),
    scopes: text("scopes").array().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      name: "inbox_credentials_inbox_fk",
      columns: [t.agencyId, t.inboxId],
      foreignColumns: [inboxes.agencyId, inboxes.id],
    }).onDelete("cascade"),
    unique("inbox_credentials_inbox_unique").on(t.inboxId),
  ],
);

// Append-only record of every outreach event, kept for repeat checks and KPIs. It stores
// addresses, names, dates and Gmail ids only, never subjects or bodies.
export const ledgerEvents = pgTable(
  "ledger_events",
  {
    id: id(),
    agencyId: agencyId(),
    type: ledgerEventType("type").notNull(),
    email: text("email"),
    domain: text("domain"),
    contactId: uuid("contact_id"),
    companyId: uuid("company_id"),
    mpcId: uuid("mpc_id"),
    userId: uuid("user_id"),
    inboxId: uuid("inbox_id"),
    gmailMessageId: text("gmail_message_id"),
    gmailThreadId: text("gmail_thread_id"),
    occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull(),
    source: ledgerSource("source").notNull(),
    dedupeKey: text("dedupe_key").notNull(),
    note: text("note"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      name: "ledger_events_contact_fk",
      columns: [t.agencyId, t.contactId],
      foreignColumns: [contacts.agencyId, contacts.id],
    }),
    foreignKey({
      name: "ledger_events_company_fk",
      columns: [t.agencyId, t.companyId],
      foreignColumns: [companies.agencyId, companies.id],
    }),
    // The migration narrows this to ON DELETE SET NULL (mpc_id): agency_id stays.
    foreignKey({
      name: "ledger_events_mpc_fk",
      columns: [t.agencyId, t.mpcId],
      foreignColumns: [mpcs.agencyId, mpcs.id],
    }).onDelete("set null"),
    sameAgencyMember(t, t.userId, "ledger_events_user_member_fk"),
    foreignKey({
      name: "ledger_events_inbox_fk",
      columns: [t.agencyId, t.inboxId],
      foreignColumns: [inboxes.agencyId, inboxes.id],
    }),
    unique("ledger_events_agency_dedupe_unique").on(t.agencyId, t.dedupeKey),
    index("ledger_events_agency_email_idx").on(t.agencyId, t.email, t.occurredAt),
    index("ledger_events_agency_company_idx").on(t.agencyId, t.companyId, t.occurredAt),
    index("ledger_events_agency_type_idx").on(t.agencyId, t.type, t.occurredAt),
  ],
);

// Opt-outs and bounces. Permanent: the app role can insert and never update or delete.
export const suppressions = pgTable(
  "suppressions",
  {
    id: id(),
    agencyId: agencyId(),
    email: text("email").notNull(),
    reason: suppressionReason("reason").notNull(),
    source: ledgerSource("source").notNull(),
    note: text("note"),
    createdBy: uuid("created_by"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    sameAgencyMember(t, t.createdBy, "suppressions_created_by_member_fk"),
    unique("suppressions_agency_email_unique").on(t.agencyId, t.email),
  ],
);

// Companies the agency never contacts. Matched by domain and by parent or subsidiary aliases.
export const doNotContact = pgTable(
  "do_not_contact",
  {
    id: id(),
    agencyId: agencyId(),
    name: text("name").notNull(),
    domains: text("domains").array().notNull().default(sql`'{}'::text[]`),
    aliases: text("aliases").array().notNull().default(sql`'{}'::text[]`),
    source: dncSource("source").notNull(),
    note: text("note"),
    createdBy: uuid("created_by"),
    ...timestamps,
  },
  (t) => [sameAgencyMember(t, t.createdBy, "do_not_contact_created_by_member_fk")],
);

// ---- Plan 3: research engine -------------------------------------------------------------------

// A same-agency reference to another table's (agency_id, id) key.
const sameAgency = (
  t: AgencyRow,
  col: AnyPgColumn,
  parent: { agencyId: AnyPgColumn; id: AnyPgColumn },
  name: string,
  onDelete: "cascade" | "set null" | "no action" = "no action",
) =>
  foreignKey({ name, columns: [t.agencyId, col], foreignColumns: [parent.agencyId, parent.id] }).onDelete(onDelete);

// A third-party provider key for the agency (Apollo). The key is encrypted; only a hint is shown.
export const integrationConnections = pgTable(
  "integration_connections",
  {
    id: id(),
    agencyId: agencyId(),
    provider: text("provider").notNull(),
    secretEnc: text("secret_enc").notNull(),
    secretHint: text("secret_hint").notNull(),
    status: integrationStatus("status").notNull().default("ok"),
    lastError: text("last_error"),
    lastCheckedAt: timestamp("last_checked_at", { withTimezone: true }),
    connectedBy: uuid("connected_by").notNull(),
    ...timestamps,
  },
  (t) => [
    unique("integration_connections_agency_provider_unique").on(t.agencyId, t.provider),
    sameAgencyMember(t, t.connectedBy, "integration_connections_connected_by_member_fk"),
  ],
);

export const researchRuns = pgTable(
  "research_runs",
  {
    id: id(),
    agencyId: agencyId(),
    kind: researchRunKind("kind").notNull(),
    // The agency's local date the run belongs to.
    runDate: date("run_date").notNull(),
    status: researchRunStatus("status").notNull().default("running"),
    capacityTotal: integer("capacity_total").notNull().default(0),
    paidLookups: boolean("paid_lookups").notNull().default(true),
    // Set for previews only.
    startedBy: uuid("started_by"),
    stopReason: text("stop_reason"),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    summary: jsonb("summary"),
    ...timestamps,
  },
  (t) => [
    unique("research_runs_agency_id_unique").on(t.agencyId, t.id),
    sameAgencyMember(t, t.startedBy, "research_runs_started_by_member_fk"),
    // One daily run per agency per local date. Previews are not limited here.
    uniqueIndex("research_runs_one_daily_per_date")
      .on(t.agencyId, t.runDate)
      .where(sql`${t.kind} = 'daily'`),
    index("research_runs_agency_date_idx").on(t.agencyId, t.runDate),
    // Backstop: a preview never pays for a lookup, whatever the code does.
    check("research_runs_preview_no_paid_lookups", sql`${t.kind} <> 'preview' OR NOT ${t.paidLookups}`),
  ],
);

export const researchRunMpcs = pgTable(
  "research_run_mpcs",
  {
    id: id(),
    agencyId: agencyId(),
    runId: uuid("run_id").notNull(),
    mpcId: mpcId(),
    ownerUserId: uuid("owner_user_id").notNull(),
    target: integer("target").notNull().default(0),
    found: integer("found").notNull().default(0),
    status: runMpcStatus("status").notNull().default("pending"),
    shortfallReason: text("shortfall_reason"),
    discoveryNote: text("discovery_note"),
    leasedUntil: timestamp("leased_until", { withTimezone: true }),
    attempts: smallint("attempts").notNull().default(0),
    ...timestamps,
  },
  (t) => [
    unique("research_run_mpcs_agency_id_unique").on(t.agencyId, t.id),
    unique("research_run_mpcs_run_mpc_unique").on(t.runId, t.mpcId),
    sameAgency(t, t.runId, researchRuns, "research_run_mpcs_run_fk", "cascade"),
    sameAgencyMpc(t, "research_run_mpcs_mpc_fk"),
    sameAgencyMember(t, t.ownerUserId, "research_run_mpcs_owner_member_fk"),
  ],
);

export const researchCandidates = pgTable(
  "research_candidates",
  {
    id: id(),
    agencyId: agencyId(),
    runId: uuid("run_id").notNull(),
    runMpcId: uuid("run_mpc_id").notNull(),
    mpcId: mpcId(),
    companyName: text("company_name").notNull(),
    domain: text("domain").notNull(),
    companyId: uuid("company_id"),
    kind: prospectKind("kind").notNull(),
    // The cleaned discovery row.
    discovered: jsonb("discovered").notNull(),
    // Checkpoints: every external result is saved here before the next step runs.
    state: jsonb("state").notNull().default({}),
    status: candidateStatus("status").notNull().default("queued"),
    outcome: text("outcome"),
    leasedUntil: timestamp("leased_until", { withTimezone: true }),
    attempts: smallint("attempts").notNull().default(0),
    lastError: text("last_error"),
    ...timestamps,
  },
  (t) => [
    unique("research_candidates_agency_id_unique").on(t.agencyId, t.id),
    unique("research_candidates_run_mpc_domain_unique").on(t.runId, t.mpcId, t.domain),
    sameAgency(t, t.runId, researchRuns, "research_candidates_run_fk", "cascade"),
    sameAgency(t, t.runMpcId, researchRunMpcs, "research_candidates_run_mpc_fk", "cascade"),
    sameAgencyMpc(t, "research_candidates_mpc_fk"),
    // The migration narrows this to ON DELETE SET NULL (company_id): agency_id stays.
    sameAgency(t, t.companyId, companies, "research_candidates_company_fk", "set null"),
    index("research_candidates_claim_idx").on(t.status, t.leasedUntil),
  ],
);

export const postings = pgTable(
  "postings",
  {
    id: id(),
    agencyId: agencyId(),
    companyId: uuid("company_id").notNull(),
    url: text("url").notNull(),
    title: text("title").notNull(),
    // greenhouse | lever | ashby | workday | company_site | aggregator
    source: text("source").notNull(),
    atsJobId: text("ats_job_id"),
    firstPublishedAt: timestamp("first_published_at", { withTimezone: true }),
    sourceUpdatedAt: timestamp("source_updated_at", { withTimezone: true }),
    lastSeenLiveAt: timestamp("last_seen_live_at", { withTimezone: true }),
    live: boolean("live").notNull().default(true),
    salaryMin: integer("salary_min"),
    salaryMax: integer("salary_max"),
    ...timestamps,
  },
  (t) => [
    unique("postings_agency_id_unique").on(t.agencyId, t.id),
    unique("postings_agency_url_unique").on(t.agencyId, t.url),
    sameAgency(t, t.companyId, companies, "postings_company_fk", "cascade"),
    check(
      "postings_source_valid",
      sql`${t.source} IN ('greenhouse', 'lever', 'ashby', 'workday', 'company_site', 'aggregator')`,
    ),
  ],
);

export const prospects = pgTable(
  "prospects",
  {
    id: id(),
    agencyId: agencyId(),
    runId: uuid("run_id").notNull(),
    mpcId: mpcId(),
    companyId: uuid("company_id").notNull(),
    contactId: uuid("contact_id"),
    postingId: uuid("posting_id"),
    kind: prospectKind("kind").notNull(),
    bucket: prospectBucket("bucket").notNull(),
    score: jsonb("score"),
    scoreTotal: smallint("score_total"),
    emailTier: emailTier("email_tier"),
    // Drop, needs-research and flag codes.
    codes: text("codes").array().notNull().default(sql`'{}'::text[]`),
    infos: text("infos").array().notNull().default(sql`'{}'::text[]`),
    whyCompany: text("why_company").notNull(),
    whyPerson: text("why_person"),
    // Plan 4 sets drafted or dismissed.
    status: text("status").notNull().default("open"),
    ...timestamps,
  },
  (t) => [
    unique("prospects_agency_id_unique").on(t.agencyId, t.id),
    unique("prospects_run_mpc_company_unique").on(t.runId, t.mpcId, t.companyId),
    sameAgency(t, t.runId, researchRuns, "prospects_run_fk", "cascade"),
    sameAgencyMpc(t, "prospects_mpc_fk"),
    sameAgency(t, t.companyId, companies, "prospects_company_fk", "cascade"),
    // The migrations narrow these two to ON DELETE SET NULL on the single column: agency_id stays.
    sameAgency(t, t.contactId, contacts, "prospects_contact_fk", "set null"),
    sameAgency(t, t.postingId, postings, "prospects_posting_fk", "set null"),
    check("prospects_why_company_not_blank", sql`length(btrim(${t.whyCompany})) > 0`),
    index("prospects_agency_run_idx").on(t.agencyId, t.runId),
  ],
);

// What the agency has already considered, keyed by segment (one specialty and one region).
export const firmUniverse = pgTable(
  "firm_universe",
  {
    id: id(),
    agencyId: agencyId(),
    segment: text("segment").notNull(),
    companyId: uuid("company_id").notNull(),
    status: universeStatus("status").notNull().default("considered"),
    reason: text("reason"),
    lastMpcId: uuid("last_mpc_id"),
    ...timestamps,
  },
  (t) => [
    unique("firm_universe_agency_segment_company_unique").on(t.agencyId, t.segment, t.companyId),
    sameAgency(t, t.companyId, companies, "firm_universe_company_fk", "cascade"),
    // The migration narrows this to ON DELETE SET NULL (last_mpc_id): agency_id stays.
    foreignKey({
      name: "firm_universe_last_mpc_fk",
      columns: [t.agencyId, t.lastMpcId],
      foreignColumns: [mpcs.agencyId, mpcs.id],
    }).onDelete("set null"),
  ],
);

// Append-only audit log of every research step. Inputs and outputs are redacted before insert.
export const researchLog = pgTable(
  "research_log",
  {
    id: id(),
    agencyId: agencyId(),
    runId: uuid("run_id").notNull(),
    mpcId: uuid("mpc_id"),
    candidateId: uuid("candidate_id"),
    step: text("step").notNull(),
    input: jsonb("input"),
    output: jsonb("output"),
    error: text("error"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    sameAgency(t, t.runId, researchRuns, "research_log_run_fk", "cascade"),
    // The migration narrows these two to ON DELETE SET NULL on the single column: agency_id stays.
    foreignKey({
      name: "research_log_mpc_fk",
      columns: [t.agencyId, t.mpcId],
      foreignColumns: [mpcs.agencyId, mpcs.id],
    }).onDelete("set null"),
    sameAgency(t, t.candidateId, researchCandidates, "research_log_candidate_fk", "set null"),
    index("research_log_agency_run_idx").on(t.agencyId, t.runId, t.createdAt),
  ],
);

// One row per paid data provider call, per recruiter, for metering. Append-only.
export const providerUsage = pgTable(
  "provider_usage",
  {
    id: id(),
    agencyId: agencyId(),
    userId: uuid("user_id").notNull(),
    runId: uuid("run_id"),
    provider: text("provider").notNull(),
    // search | match
    operation: text("operation").notNull(),
    credits: integer("credits").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    sameAgencyMember(t, t.userId, "provider_usage_user_member_fk"),
    // The migration narrows this to ON DELETE SET NULL (run_id): agency_id stays.
    sameAgency(t, t.runId, researchRuns, "provider_usage_run_fk", "set null"),
    check("provider_usage_operation_valid", sql`${t.operation} IN ('search', 'match')`),
    index("provider_usage_agency_user_created_idx").on(t.agencyId, t.userId, t.createdAt),
  ],
);

// ---- Plan 4: drafting and approvals -------------------------------------------------------------

// One draft per prospect. The state lives here; every version of the email is an immutable row in
// draft_versions. An approval is valid only while approved_version_id = current_version_id.
export const drafts = pgTable(
  "drafts",
  {
    id: id(),
    agencyId: agencyId(),
    prospectId: uuid("prospect_id").notNull(),
    mpcId: mpcId(),
    ownerUserId: uuid("owner_user_id").notNull(),
    companyId: uuid("company_id").notNull(),
    contactId: uuid("contact_id"),
    kind: prospectKind("kind").notNull(),
    flagged: boolean("flagged").notNull().default(false),
    flagCodes: text("flag_codes").array().notNull().default(sql`'{}'::text[]`),
    infoCodes: text("info_codes").array().notNull().default(sql`'{}'::text[]`),
    runDate: date("run_date").notNull(),
    status: draftStatus("status").notNull().default("queued"),
    heldReason: text("held_reason"),
    currentVersionId: uuid("current_version_id"),
    approvedVersionId: uuid("approved_version_id"),
    autoApproved: boolean("auto_approved").notNull().default(false),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    decidedBy: uuid("decided_by"),
    attempts: smallint("attempts").notNull().default(0),
    leasedUntil: timestamp("leased_until", { withTimezone: true }),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    unique("drafts_agency_id_unique").on(t.agencyId, t.id),
    unique("drafts_prospect_unique").on(t.prospectId),
    sameAgency(t, t.prospectId, prospects, "drafts_prospect_fk", "cascade"),
    sameAgencyMpc(t, "drafts_mpc_fk"),
    sameAgencyMember(t, t.ownerUserId, "drafts_owner_member_fk"),
    sameAgency(t, t.companyId, companies, "drafts_company_fk", "cascade"),
    // The migration narrows this to ON DELETE SET NULL (contact_id): agency_id stays.
    sameAgency(t, t.contactId, contacts, "drafts_contact_fk", "set null"),
    sameAgencyMember(t, t.decidedBy, "drafts_decided_by_member_fk"),
    index("drafts_agency_owner_status_idx").on(t.agencyId, t.ownerUserId, t.status),
  ],
);

// Immutable email content. Insert-only for rge_app. content_hash is the SHA-256 of the content.
export const draftVersions = pgTable(
  "draft_versions",
  {
    id: id(),
    agencyId: agencyId(),
    draftId: uuid("draft_id").notNull(),
    number: smallint("number").notNull(),
    inboxId: uuid("inbox_id").notNull(),
    toEmail: text("to_email").notNull(),
    subject: text("subject").notNull(),
    body: text("body").notNull(),
    signatureHtml: text("signature_html"),
    postalAddress: text("postal_address").notNull(),
    optOut: text("opt_out").notNull(),
    background: text("background").notNull(),
    // [{ factId, text }]
    bullets: jsonb("bullets").notNull(),
    contentHash: text("content_hash").notNull(),
    // drafting | ask_rge
    source: text("source").notNull(),
    createdBy: uuid("created_by"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("draft_versions_agency_id_unique").on(t.agencyId, t.id),
    unique("draft_versions_draft_number_unique").on(t.draftId, t.number),
    sameAgency(t, t.draftId, drafts, "draft_versions_draft_fk", "cascade"),
    sameAgency(t, t.inboxId, inboxes, "draft_versions_inbox_fk"),
    sameAgencyMember(t, t.createdBy, "draft_versions_created_by_member_fk"),
    check("draft_versions_source_valid", sql`${t.source} IN ('drafting', 'ask_rge')`),
  ],
);

// Append-only record of every approve, deny and undo, with the hash it was made on.
export const approvalDecisions = pgTable(
  "approval_decisions",
  {
    id: id(),
    agencyId: agencyId(),
    draftId: uuid("draft_id").notNull(),
    versionId: uuid("version_id").notNull(),
    contentHash: text("content_hash").notNull(),
    decision: text("decision").notNull(),
    auto: boolean("auto").notNull().default(false),
    userId: uuid("user_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    sameAgency(t, t.draftId, drafts, "approval_decisions_draft_fk", "cascade"),
    sameAgency(t, t.versionId, draftVersions, "approval_decisions_version_fk", "cascade"),
    sameAgencyMember(t, t.userId, "approval_decisions_user_member_fk"),
    check("approval_decisions_decision_valid", sql`${t.decision} IN ('approve', 'deny', 'undo')`),
    index("approval_decisions_agency_draft_idx").on(t.agencyId, t.draftId, t.createdAt),
  ],
);
