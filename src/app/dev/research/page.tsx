import { notFound } from "next/navigation";
import { Section } from "@/components/mpc/section";
import { AuditLog } from "@/components/research/audit-log";
import { ResearchView } from "@/components/research/research-view";
import { AppShell } from "@/components/shell/app-shell";
import { PageTitle } from "@/components/shell/page-title";
import { devAudit, devFailures, devNeedsResearch, devProspects, devRunMpcs, devRuns, devUsage } from "./fixtures";

// Renders the research screens with made-up data and no auth, for layout checks. Not available in
// production. ?view=log shows the audit log; ?view=empty shows the screen before the first run;
// ?view=recruiter hides the usage card and the audit log link.
type Props = { searchParams: Promise<{ view?: string; owner?: string }> };

export default async function DevResearchPage({ searchParams }: Props) {
  if (process.env.NODE_ENV === "production") notFound();
  const { view, owner } = await searchParams;
  if (view === "log") {
    return (
      <AppShell>
        <div className="flex min-w-0 flex-col gap-6">
          <PageTitle>Research log</PageTitle>
          <Section title="Run of Dec 14, 2026">
            <AuditLog rows={devAudit} page={1} pages={3} total={250} runId={devRuns[0]!.id} timeZone="America/Phoenix" />
          </Section>
        </div>
      </AppShell>
    );
  }
  const empty = view === "empty";
  const manager = view !== "recruiter";
  const scope = owner === "mine" ? "mine" : "team";
  return (
    <AppShell>
      <div className="flex min-w-0 flex-col gap-6">
        <PageTitle>Research</PageTitle>
        <ResearchView
          basePath="/dev/research"
          runs={empty ? [] : devRuns}
          detail={
            empty
              ? null
              : {
                  run: devRuns[0]!,
                  mpcs: scope === "mine" ? devRunMpcs.filter((m) => m.isMine) : devRunMpcs,
                  prospects: devProspects,
                  needsResearch: devNeedsResearch,
                  failures: devFailures,
                }
          }
          scope={scope}
          usage={manager ? devUsage : null}
          canAudit={manager}
          timeZone="America/Phoenix"
        />
      </div>
    </AppShell>
  );
}
