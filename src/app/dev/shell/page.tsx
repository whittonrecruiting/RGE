import { notFound } from "next/navigation";
import { AppShell } from "@/components/shell/app-shell";
import { ComingSoon } from "@/components/shell/coming-soon";

// Renders AppShell without auth for tests. Not available in production. ?waiting= sets the Approvals
// count (default 12, a fixture; 0 hides it).
const FIXTURE_WAITING = 12;

type Props = { searchParams: Promise<{ waiting?: string }> };

export default async function DevShellPage({ searchParams }: Props) {
  if (process.env.NODE_ENV === "production") notFound();
  const { waiting } = await searchParams;
  const n = Number.parseInt(waiting ?? "", 10);
  return (
    <AppShell waiting={Number.isFinite(n) ? n : FIXTURE_WAITING}>
      <ComingSoon title="Shell preview" />
    </AppShell>
  );
}
