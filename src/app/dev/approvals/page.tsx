import { notFound } from "next/navigation";
import { AppShell } from "@/components/shell/app-shell";
import { PageTitle } from "@/components/shell/page-title";
import type { FeedFilter } from "@/lib/drafting/queries";
import { FeedPreview } from "./feed-preview";
import { devEmptyView, devView } from "./fixtures";

// Renders the approval feed with made-up drafts and no-op actions, without auth, for layout checks.
// Not available in production. ?view=empty shows the empty feed with the blocked banner;
// ?filter= filters the sample cards the way the real query does.
type Props = { searchParams: Promise<{ view?: string; filter?: string }> };

const FILTERS: readonly FeedFilter[] = ["all", "flagged", "advertised", "speculative"];

export default async function DevApprovalsPage({ searchParams }: Props) {
  if (process.env.NODE_ENV === "production") notFound();
  const { view, filter: f } = await searchParams;
  const filter = FILTERS.find((x) => x === f) ?? "all";
  const base = view === "empty" ? devEmptyView : devView;
  const cards = base.cards.filter((c) => (filter === "flagged" ? c.flagged : filter === "all" ? true : c.kind === filter));
  return (
    <AppShell>
      <div className="flex min-w-0 flex-col gap-6">
        <PageTitle>Approvals</PageTitle>
        <FeedPreview view={{ ...base, cards }} filter={filter} />
      </div>
    </AppShell>
  );
}
