import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Section } from "@/components/mpc/section";
import { AuditLog } from "@/components/research/audit-log";
import { formatRunDate } from "@/components/research/format";
import { PageTitle } from "@/components/shell/page-title";
import { requireMember } from "@/lib/auth";
import { can } from "@/lib/permissions";
import { auditLog, listRuns } from "@/lib/research/queries";
import { getSettings } from "@/lib/settings/get";

export const metadata: Metadata = { title: "Research log" };

type Props = { searchParams: Promise<{ run?: string | string[]; page?: string | string[] }> };

/** A run's audit log. Owners and Admins only; everyone else gets a 404. */
export default async function ResearchLogPage({ searchParams }: Props) {
  const member = await requireMember();
  if (!can(member, "research.audit")) notFound();
  const sp = await searchParams;
  const page = Number(typeof sp.page === "string" ? sp.page : "1");
  let runId = typeof sp.run === "string" ? sp.run : undefined;
  if (!runId) runId = (await listRuns(member, 1))[0]?.id;
  if (!runId) notFound();
  const [settings, log, runs] = await Promise.all([getSettings(member.agencyId), auditLog(member, runId, page), listRuns(member, 60)]);
  if (!log) notFound();
  const run = runs.find((r) => r.id === runId);
  return (
    <div className="flex min-w-0 flex-col gap-6">
      <PageTitle>Research log</PageTitle>
      <Link
        href={`/campaign/research?run=${runId}`}
        className="text-xs font-semibold uppercase tracking-[0.14em] text-text-soft hover:text-gold"
      >
        Back to research
      </Link>
      <Section title={run ? `Run of ${formatRunDate(run.runDate)}` : "Run"}>
        <AuditLog rows={log.rows} page={log.page} pages={log.pages} total={log.total} runId={runId} timeZone={settings.timeZone} />
      </Section>
    </div>
  );
}
