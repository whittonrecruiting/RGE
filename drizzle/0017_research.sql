CREATE TYPE "public"."candidate_status" AS ENUM('queued', 'done', 'parked', 'failed');--> statement-breakpoint
CREATE TYPE "public"."email_tier" AS ENUM('T1', 'T2', 'T3', 'T4', 'T5', 'T6');--> statement-breakpoint
CREATE TYPE "public"."integration_status" AS ENUM('ok', 'failing');--> statement-breakpoint
CREATE TYPE "public"."prospect_bucket" AS ENUM('drop', 'needs_research', 'flagged', 'clean');--> statement-breakpoint
CREATE TYPE "public"."prospect_kind" AS ENUM('advertised', 'speculative');--> statement-breakpoint
CREATE TYPE "public"."research_run_kind" AS ENUM('daily', 'preview');--> statement-breakpoint
CREATE TYPE "public"."research_run_status" AS ENUM('running', 'done', 'stopped', 'failed');--> statement-breakpoint
CREATE TYPE "public"."run_mpc_status" AS ENUM('pending', 'discovering', 'qualifying', 'done');--> statement-breakpoint
CREATE TYPE "public"."universe_status" AS ENUM('considered', 'pitched', 'rejected');--> statement-breakpoint
ALTER TYPE "public"."ai_purpose" ADD VALUE 'research_discovery';--> statement-breakpoint
ALTER TYPE "public"."ai_purpose" ADD VALUE 'research_contact';--> statement-breakpoint
CREATE TABLE "firm_universe" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"agency_id" uuid NOT NULL,
	"segment" text NOT NULL,
	"company_id" uuid NOT NULL,
	"status" "universe_status" DEFAULT 'considered' NOT NULL,
	"reason" text,
	"last_mpc_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "firm_universe_agency_segment_company_unique" UNIQUE("agency_id","segment","company_id")
);
--> statement-breakpoint
CREATE TABLE "integration_connections" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"agency_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"secret_enc" text NOT NULL,
	"secret_hint" text NOT NULL,
	"status" "integration_status" DEFAULT 'ok' NOT NULL,
	"last_error" text,
	"last_checked_at" timestamp with time zone,
	"connected_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "integration_connections_agency_provider_unique" UNIQUE("agency_id","provider")
);
--> statement-breakpoint
CREATE TABLE "postings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"agency_id" uuid NOT NULL,
	"company_id" uuid NOT NULL,
	"url" text NOT NULL,
	"title" text NOT NULL,
	"source" text NOT NULL,
	"ats_job_id" text,
	"first_published_at" timestamp with time zone,
	"source_updated_at" timestamp with time zone,
	"last_seen_live_at" timestamp with time zone,
	"live" boolean DEFAULT true NOT NULL,
	"salary_min" integer,
	"salary_max" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "postings_agency_id_unique" UNIQUE("agency_id","id"),
	CONSTRAINT "postings_agency_url_unique" UNIQUE("agency_id","url"),
	CONSTRAINT "postings_source_valid" CHECK ("postings"."source" IN ('greenhouse', 'lever', 'ashby', 'workday', 'company_site', 'aggregator'))
);
--> statement-breakpoint
CREATE TABLE "prospects" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"agency_id" uuid NOT NULL,
	"run_id" uuid NOT NULL,
	"mpc_id" uuid NOT NULL,
	"company_id" uuid NOT NULL,
	"contact_id" uuid,
	"posting_id" uuid,
	"kind" "prospect_kind" NOT NULL,
	"bucket" "prospect_bucket" NOT NULL,
	"score" jsonb,
	"score_total" smallint,
	"email_tier" "email_tier",
	"codes" text[] DEFAULT '{}'::text[] NOT NULL,
	"infos" text[] DEFAULT '{}'::text[] NOT NULL,
	"why_company" text NOT NULL,
	"why_person" text,
	"status" text DEFAULT 'open' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "prospects_agency_id_unique" UNIQUE("agency_id","id"),
	CONSTRAINT "prospects_run_mpc_company_unique" UNIQUE("run_id","mpc_id","company_id"),
	CONSTRAINT "prospects_why_company_not_blank" CHECK (length(btrim("prospects"."why_company")) > 0)
);
--> statement-breakpoint
CREATE TABLE "provider_usage" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"agency_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"run_id" uuid,
	"provider" text NOT NULL,
	"operation" text NOT NULL,
	"credits" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "provider_usage_operation_valid" CHECK ("provider_usage"."operation" IN ('search', 'match'))
);
--> statement-breakpoint
CREATE TABLE "research_candidates" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"agency_id" uuid NOT NULL,
	"run_id" uuid NOT NULL,
	"run_mpc_id" uuid NOT NULL,
	"mpc_id" uuid NOT NULL,
	"company_name" text NOT NULL,
	"domain" text NOT NULL,
	"company_id" uuid,
	"kind" "prospect_kind" NOT NULL,
	"discovered" jsonb NOT NULL,
	"state" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"status" "candidate_status" DEFAULT 'queued' NOT NULL,
	"outcome" text,
	"leased_until" timestamp with time zone,
	"attempts" smallint DEFAULT 0 NOT NULL,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "research_candidates_agency_id_unique" UNIQUE("agency_id","id"),
	CONSTRAINT "research_candidates_run_mpc_domain_unique" UNIQUE("run_id","mpc_id","domain")
);
--> statement-breakpoint
CREATE TABLE "research_log" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"agency_id" uuid NOT NULL,
	"run_id" uuid NOT NULL,
	"mpc_id" uuid,
	"candidate_id" uuid,
	"step" text NOT NULL,
	"input" jsonb,
	"output" jsonb,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "research_run_mpcs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"agency_id" uuid NOT NULL,
	"run_id" uuid NOT NULL,
	"mpc_id" uuid NOT NULL,
	"owner_user_id" uuid NOT NULL,
	"target" integer DEFAULT 0 NOT NULL,
	"found" integer DEFAULT 0 NOT NULL,
	"status" "run_mpc_status" DEFAULT 'pending' NOT NULL,
	"shortfall_reason" text,
	"discovery_note" text,
	"leased_until" timestamp with time zone,
	"attempts" smallint DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "research_run_mpcs_agency_id_unique" UNIQUE("agency_id","id"),
	CONSTRAINT "research_run_mpcs_run_mpc_unique" UNIQUE("run_id","mpc_id")
);
--> statement-breakpoint
CREATE TABLE "research_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"agency_id" uuid NOT NULL,
	"kind" "research_run_kind" NOT NULL,
	"run_date" date NOT NULL,
	"status" "research_run_status" DEFAULT 'running' NOT NULL,
	"capacity_total" integer DEFAULT 0 NOT NULL,
	"paid_lookups" boolean DEFAULT true NOT NULL,
	"started_by" uuid,
	"stop_reason" text,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	"summary" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "research_runs_agency_id_unique" UNIQUE("agency_id","id")
);
--> statement-breakpoint
ALTER TABLE "companies" ADD COLUMN "profile" jsonb;--> statement-breakpoint
ALTER TABLE "companies" ADD COLUMN "profiled_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "contacts" ADD COLUMN "apollo_person_id" text;--> statement-breakpoint
ALTER TABLE "mpcs" ADD COLUMN "research_empty_streak" smallint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "mpcs" ADD COLUMN "exhausted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "firm_universe" ADD CONSTRAINT "firm_universe_agency_id_agencies_id_fk" FOREIGN KEY ("agency_id") REFERENCES "public"."agencies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "firm_universe" ADD CONSTRAINT "firm_universe_company_fk" FOREIGN KEY ("agency_id","company_id") REFERENCES "public"."companies"("agency_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "firm_universe" ADD CONSTRAINT "firm_universe_last_mpc_fk" FOREIGN KEY ("agency_id","last_mpc_id") REFERENCES "public"."mpcs"("agency_id","id") ON DELETE SET NULL ("last_mpc_id") ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "integration_connections" ADD CONSTRAINT "integration_connections_agency_id_agencies_id_fk" FOREIGN KEY ("agency_id") REFERENCES "public"."agencies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "integration_connections" ADD CONSTRAINT "integration_connections_connected_by_member_fk" FOREIGN KEY ("agency_id","connected_by") REFERENCES "public"."memberships"("agency_id","user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "postings" ADD CONSTRAINT "postings_agency_id_agencies_id_fk" FOREIGN KEY ("agency_id") REFERENCES "public"."agencies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "postings" ADD CONSTRAINT "postings_company_fk" FOREIGN KEY ("agency_id","company_id") REFERENCES "public"."companies"("agency_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prospects" ADD CONSTRAINT "prospects_agency_id_agencies_id_fk" FOREIGN KEY ("agency_id") REFERENCES "public"."agencies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prospects" ADD CONSTRAINT "prospects_run_fk" FOREIGN KEY ("agency_id","run_id") REFERENCES "public"."research_runs"("agency_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prospects" ADD CONSTRAINT "prospects_mpc_fk" FOREIGN KEY ("agency_id","mpc_id") REFERENCES "public"."mpcs"("agency_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prospects" ADD CONSTRAINT "prospects_company_fk" FOREIGN KEY ("agency_id","company_id") REFERENCES "public"."companies"("agency_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prospects" ADD CONSTRAINT "prospects_contact_fk" FOREIGN KEY ("agency_id","contact_id") REFERENCES "public"."contacts"("agency_id","id") ON DELETE SET NULL ("contact_id") ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prospects" ADD CONSTRAINT "prospects_posting_fk" FOREIGN KEY ("agency_id","posting_id") REFERENCES "public"."postings"("agency_id","id") ON DELETE SET NULL ("posting_id") ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "provider_usage" ADD CONSTRAINT "provider_usage_agency_id_agencies_id_fk" FOREIGN KEY ("agency_id") REFERENCES "public"."agencies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "provider_usage" ADD CONSTRAINT "provider_usage_user_member_fk" FOREIGN KEY ("agency_id","user_id") REFERENCES "public"."memberships"("agency_id","user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "provider_usage" ADD CONSTRAINT "provider_usage_run_fk" FOREIGN KEY ("agency_id","run_id") REFERENCES "public"."research_runs"("agency_id","id") ON DELETE SET NULL ("run_id") ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "research_candidates" ADD CONSTRAINT "research_candidates_agency_id_agencies_id_fk" FOREIGN KEY ("agency_id") REFERENCES "public"."agencies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "research_candidates" ADD CONSTRAINT "research_candidates_run_fk" FOREIGN KEY ("agency_id","run_id") REFERENCES "public"."research_runs"("agency_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "research_candidates" ADD CONSTRAINT "research_candidates_run_mpc_fk" FOREIGN KEY ("agency_id","run_mpc_id") REFERENCES "public"."research_run_mpcs"("agency_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "research_candidates" ADD CONSTRAINT "research_candidates_mpc_fk" FOREIGN KEY ("agency_id","mpc_id") REFERENCES "public"."mpcs"("agency_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "research_candidates" ADD CONSTRAINT "research_candidates_company_fk" FOREIGN KEY ("agency_id","company_id") REFERENCES "public"."companies"("agency_id","id") ON DELETE SET NULL ("company_id") ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "research_log" ADD CONSTRAINT "research_log_agency_id_agencies_id_fk" FOREIGN KEY ("agency_id") REFERENCES "public"."agencies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "research_log" ADD CONSTRAINT "research_log_run_fk" FOREIGN KEY ("agency_id","run_id") REFERENCES "public"."research_runs"("agency_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "research_log" ADD CONSTRAINT "research_log_mpc_fk" FOREIGN KEY ("agency_id","mpc_id") REFERENCES "public"."mpcs"("agency_id","id") ON DELETE SET NULL ("mpc_id") ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "research_log" ADD CONSTRAINT "research_log_candidate_fk" FOREIGN KEY ("agency_id","candidate_id") REFERENCES "public"."research_candidates"("agency_id","id") ON DELETE SET NULL ("candidate_id") ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "research_run_mpcs" ADD CONSTRAINT "research_run_mpcs_agency_id_agencies_id_fk" FOREIGN KEY ("agency_id") REFERENCES "public"."agencies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "research_run_mpcs" ADD CONSTRAINT "research_run_mpcs_run_fk" FOREIGN KEY ("agency_id","run_id") REFERENCES "public"."research_runs"("agency_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "research_run_mpcs" ADD CONSTRAINT "research_run_mpcs_mpc_fk" FOREIGN KEY ("agency_id","mpc_id") REFERENCES "public"."mpcs"("agency_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "research_run_mpcs" ADD CONSTRAINT "research_run_mpcs_owner_member_fk" FOREIGN KEY ("agency_id","owner_user_id") REFERENCES "public"."memberships"("agency_id","user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "research_runs" ADD CONSTRAINT "research_runs_agency_id_agencies_id_fk" FOREIGN KEY ("agency_id") REFERENCES "public"."agencies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "research_runs" ADD CONSTRAINT "research_runs_started_by_member_fk" FOREIGN KEY ("agency_id","started_by") REFERENCES "public"."memberships"("agency_id","user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "prospects_agency_run_idx" ON "prospects" USING btree ("agency_id","run_id");--> statement-breakpoint
CREATE INDEX "provider_usage_agency_user_created_idx" ON "provider_usage" USING btree ("agency_id","user_id","created_at");--> statement-breakpoint
CREATE INDEX "research_candidates_claim_idx" ON "research_candidates" USING btree ("status","leased_until");--> statement-breakpoint
CREATE INDEX "research_log_agency_run_idx" ON "research_log" USING btree ("agency_id","run_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "research_runs_one_daily_per_date" ON "research_runs" USING btree ("agency_id","run_date") WHERE "research_runs"."kind" = 'daily';--> statement-breakpoint
CREATE INDEX "research_runs_agency_date_idx" ON "research_runs" USING btree ("agency_id","run_date");