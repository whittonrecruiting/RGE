-- Plan 4: agency isolation for drafting and approvals.
-- draft_versions and approval_decisions are insert-only for rge_app (no UPDATE, no DELETE): an email version
-- and every approve, deny or undo stay exactly as written, so an approval is always tied to its content hash.
-- drafts can be deleted only while queued (never decided): a restrictive policy blocks DELETE of any other status.
ALTER TABLE "drafts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "drafts" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY agency_isolation ON "drafts" USING (agency_id = app_agency_id()) WITH CHECK (agency_id = app_agency_id());--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "drafts" TO rge_app;--> statement-breakpoint
CREATE POLICY drafts_delete_queued_only ON "drafts" AS RESTRICTIVE FOR DELETE TO rge_app USING (status::text = 'queued');--> statement-breakpoint
ALTER TABLE "draft_versions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "draft_versions" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY agency_isolation ON "draft_versions" USING (agency_id = app_agency_id()) WITH CHECK (agency_id = app_agency_id());--> statement-breakpoint
GRANT SELECT, INSERT ON "draft_versions" TO rge_app;--> statement-breakpoint
ALTER TABLE "approval_decisions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "approval_decisions" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY agency_isolation ON "approval_decisions" USING (agency_id = app_agency_id()) WITH CHECK (agency_id = app_agency_id());--> statement-breakpoint
GRANT SELECT, INSERT ON "approval_decisions" TO rge_app;
