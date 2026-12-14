-- Plan 3: agency isolation for the research engine tables.
-- research_log and provider_usage are append-only for rge_app (no UPDATE, no DELETE): the audit trail and metering stay intact.
-- integration_connections also allows DELETE so an Owner can remove the data provider key.
ALTER TABLE "integration_connections" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "integration_connections" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY agency_isolation ON "integration_connections" USING (agency_id = app_agency_id()) WITH CHECK (agency_id = app_agency_id());--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "integration_connections" TO rge_app;--> statement-breakpoint
ALTER TABLE "research_runs" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "research_runs" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY agency_isolation ON "research_runs" USING (agency_id = app_agency_id()) WITH CHECK (agency_id = app_agency_id());--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON "research_runs" TO rge_app;--> statement-breakpoint
ALTER TABLE "research_run_mpcs" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "research_run_mpcs" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY agency_isolation ON "research_run_mpcs" USING (agency_id = app_agency_id()) WITH CHECK (agency_id = app_agency_id());--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON "research_run_mpcs" TO rge_app;--> statement-breakpoint
ALTER TABLE "research_candidates" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "research_candidates" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY agency_isolation ON "research_candidates" USING (agency_id = app_agency_id()) WITH CHECK (agency_id = app_agency_id());--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON "research_candidates" TO rge_app;--> statement-breakpoint
ALTER TABLE "postings" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "postings" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY agency_isolation ON "postings" USING (agency_id = app_agency_id()) WITH CHECK (agency_id = app_agency_id());--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON "postings" TO rge_app;--> statement-breakpoint
ALTER TABLE "prospects" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "prospects" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY agency_isolation ON "prospects" USING (agency_id = app_agency_id()) WITH CHECK (agency_id = app_agency_id());--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON "prospects" TO rge_app;--> statement-breakpoint
ALTER TABLE "firm_universe" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "firm_universe" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY agency_isolation ON "firm_universe" USING (agency_id = app_agency_id()) WITH CHECK (agency_id = app_agency_id());--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON "firm_universe" TO rge_app;--> statement-breakpoint
ALTER TABLE "research_log" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "research_log" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY agency_isolation ON "research_log" USING (agency_id = app_agency_id()) WITH CHECK (agency_id = app_agency_id());--> statement-breakpoint
GRANT SELECT, INSERT ON "research_log" TO rge_app;--> statement-breakpoint
ALTER TABLE "provider_usage" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "provider_usage" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY agency_isolation ON "provider_usage" USING (agency_id = app_agency_id()) WITH CHECK (agency_id = app_agency_id());--> statement-breakpoint
GRANT SELECT, INSERT ON "provider_usage" TO rge_app;
