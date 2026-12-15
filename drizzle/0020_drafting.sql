CREATE TYPE "public"."draft_status" AS ENUM('queued', 'pending', 'approved', 'denied', 'held');--> statement-breakpoint
ALTER TYPE "public"."ai_purpose" ADD VALUE 'drafting';--> statement-breakpoint
ALTER TYPE "public"."ai_purpose" ADD VALUE 'draft_check';--> statement-breakpoint
ALTER TYPE "public"."ai_purpose" ADD VALUE 'ask_rge';--> statement-breakpoint
CREATE TABLE "approval_decisions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"agency_id" uuid NOT NULL,
	"draft_id" uuid NOT NULL,
	"version_id" uuid NOT NULL,
	"content_hash" text NOT NULL,
	"decision" text NOT NULL,
	"auto" boolean DEFAULT false NOT NULL,
	"user_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "approval_decisions_decision_valid" CHECK ("approval_decisions"."decision" IN ('approve', 'deny', 'undo'))
);
--> statement-breakpoint
CREATE TABLE "draft_versions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"agency_id" uuid NOT NULL,
	"draft_id" uuid NOT NULL,
	"number" smallint NOT NULL,
	"inbox_id" uuid NOT NULL,
	"to_email" text NOT NULL,
	"subject" text NOT NULL,
	"body" text NOT NULL,
	"signature_html" text,
	"postal_address" text NOT NULL,
	"opt_out" text NOT NULL,
	"background" text NOT NULL,
	"bullets" jsonb NOT NULL,
	"content_hash" text NOT NULL,
	"source" text NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "draft_versions_agency_id_unique" UNIQUE("agency_id","id"),
	CONSTRAINT "draft_versions_draft_number_unique" UNIQUE("draft_id","number"),
	CONSTRAINT "draft_versions_source_valid" CHECK ("draft_versions"."source" IN ('drafting', 'ask_rge'))
);
--> statement-breakpoint
CREATE TABLE "drafts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"agency_id" uuid NOT NULL,
	"prospect_id" uuid NOT NULL,
	"mpc_id" uuid NOT NULL,
	"owner_user_id" uuid NOT NULL,
	"company_id" uuid NOT NULL,
	"contact_id" uuid,
	"kind" "prospect_kind" NOT NULL,
	"flagged" boolean DEFAULT false NOT NULL,
	"flag_codes" text[] DEFAULT '{}'::text[] NOT NULL,
	"info_codes" text[] DEFAULT '{}'::text[] NOT NULL,
	"run_date" date NOT NULL,
	"status" "draft_status" DEFAULT 'queued' NOT NULL,
	"held_reason" text,
	"current_version_id" uuid,
	"approved_version_id" uuid,
	"auto_approved" boolean DEFAULT false NOT NULL,
	"decided_at" timestamp with time zone,
	"decided_by" uuid,
	"attempts" smallint DEFAULT 0 NOT NULL,
	"leased_until" timestamp with time zone,
	"next_attempt_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "drafts_agency_id_unique" UNIQUE("agency_id","id"),
	CONSTRAINT "drafts_prospect_unique" UNIQUE("prospect_id")
);
--> statement-breakpoint
ALTER TABLE "mpcs" ADD COLUMN "approval_mode" text;--> statement-breakpoint
ALTER TABLE "approval_decisions" ADD CONSTRAINT "approval_decisions_agency_id_agencies_id_fk" FOREIGN KEY ("agency_id") REFERENCES "public"."agencies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "approval_decisions" ADD CONSTRAINT "approval_decisions_draft_fk" FOREIGN KEY ("agency_id","draft_id") REFERENCES "public"."drafts"("agency_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "approval_decisions" ADD CONSTRAINT "approval_decisions_version_fk" FOREIGN KEY ("agency_id","version_id") REFERENCES "public"."draft_versions"("agency_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "approval_decisions" ADD CONSTRAINT "approval_decisions_user_member_fk" FOREIGN KEY ("agency_id","user_id") REFERENCES "public"."memberships"("agency_id","user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "draft_versions" ADD CONSTRAINT "draft_versions_agency_id_agencies_id_fk" FOREIGN KEY ("agency_id") REFERENCES "public"."agencies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "draft_versions" ADD CONSTRAINT "draft_versions_draft_fk" FOREIGN KEY ("agency_id","draft_id") REFERENCES "public"."drafts"("agency_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "draft_versions" ADD CONSTRAINT "draft_versions_inbox_fk" FOREIGN KEY ("agency_id","inbox_id") REFERENCES "public"."inboxes"("agency_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "draft_versions" ADD CONSTRAINT "draft_versions_created_by_member_fk" FOREIGN KEY ("agency_id","created_by") REFERENCES "public"."memberships"("agency_id","user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "drafts" ADD CONSTRAINT "drafts_agency_id_agencies_id_fk" FOREIGN KEY ("agency_id") REFERENCES "public"."agencies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "drafts" ADD CONSTRAINT "drafts_prospect_fk" FOREIGN KEY ("agency_id","prospect_id") REFERENCES "public"."prospects"("agency_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "drafts" ADD CONSTRAINT "drafts_mpc_fk" FOREIGN KEY ("agency_id","mpc_id") REFERENCES "public"."mpcs"("agency_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "drafts" ADD CONSTRAINT "drafts_owner_member_fk" FOREIGN KEY ("agency_id","owner_user_id") REFERENCES "public"."memberships"("agency_id","user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "drafts" ADD CONSTRAINT "drafts_company_fk" FOREIGN KEY ("agency_id","company_id") REFERENCES "public"."companies"("agency_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "drafts" ADD CONSTRAINT "drafts_contact_fk" FOREIGN KEY ("agency_id","contact_id") REFERENCES "public"."contacts"("agency_id","id") ON DELETE SET NULL ("contact_id") ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "drafts" ADD CONSTRAINT "drafts_decided_by_member_fk" FOREIGN KEY ("agency_id","decided_by") REFERENCES "public"."memberships"("agency_id","user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "approval_decisions_agency_draft_idx" ON "approval_decisions" USING btree ("agency_id","draft_id","created_at");--> statement-breakpoint
CREATE INDEX "drafts_agency_owner_status_idx" ON "drafts" USING btree ("agency_id","owner_user_id","status");--> statement-breakpoint
ALTER TABLE "mpcs" ADD CONSTRAINT "mpcs_approval_mode_valid" CHECK ("mpcs"."approval_mode" IS NULL OR "mpcs"."approval_mode" IN ('manual', 'auto'));