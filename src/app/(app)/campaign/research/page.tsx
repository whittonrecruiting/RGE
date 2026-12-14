import type { Metadata } from "next";
import { ResearchView } from "@/components/research/research-view";
import { PageTitle } from "@/components/shell/page-title";
import { requireMember } from "@/lib/auth";
import { can } from "@/lib/permissions";
import { defaultScope, listRuns, runDetail, usageSummary, type Scope } from "@/lib/research/queries";
import { getSettings } from "@/lib/settings/get";

export const metadata: Metadata = { title: "Research" };

type Props = { searchParams: Promise<{ run?: string | string[]; owner?: string | string[] }> };

export default async function ResearchPage({ searchParams }: Props) {
  const sp = await searchParams;
  const member = await requireMember();
  const owner = typeof sp.owner === "string" ? sp.owner : "";
  const scope: Scope = owner === "mine" || owner === "team" ? owner : defaultScope(member);
  const [settings, runs, usage] = await Promise.all([getSettings(member.agencyId), listRuns(member), usageSummary(member)]);
  const runId = typeof sp.run === "string" ? sp.run : runs[0]?.id;
  // An unknown or foreign run id falls back to the newest run.
  const detail = (runId ? await runDetail(member, runId, scope) : null) ?? (runs[0] ? await runDetail(member, runs[0].id, scope) : null);
  return (
    <div className="flex min-w-0 flex-col gap-6">
      <PageTitle>Research</PageTitle>
      <ResearchView
        basePath="/campaign/research"
        runs={runs}
        detail={detail}
        scope={scope}
        usage={usage}
        canAudit={can(member, "research.audit")}
        timeZone={settings.timeZone}
      />
    </div>
  );
}
