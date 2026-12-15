import type { Metadata } from "next";
import { ApprovalFeed } from "@/components/approvals/approval-feed";
import { PageTitle } from "@/components/shell/page-title";
import { requireMember } from "@/lib/auth";
import { approveAll, approveDraft, denyAll, denyDraft, retryHeld, undoDecision } from "@/lib/drafting/actions";
import { applyAskSuggestion, askRge } from "@/lib/drafting/ask";
import { approvalFeed, type FeedFilter } from "@/lib/drafting/queries";

export const metadata: Metadata = { title: "Approvals" };

const FILTERS: readonly FeedFilter[] = ["all", "flagged", "advertised", "speculative"];

type Props = { searchParams: Promise<{ filter?: string | string[] }> };

export default async function ApprovalsPage({ searchParams }: Props) {
  const sp = await searchParams;
  const member = await requireMember();
  const filter = FILTERS.find((f) => f === sp.filter) ?? "all";
  const view = await approvalFeed(member, filter);
  return (
    <div className="flex min-w-0 flex-col gap-6">
      <PageTitle>Approvals</PageTitle>
      <ApprovalFeed
        basePath="/approvals"
        view={view}
        filter={filter}
        actions={{
          approve: approveDraft,
          deny: denyDraft,
          undo: undoDecision,
          approveAll,
          denyAll,
          retryHeld,
          ask: askRge,
          applySuggestion: applyAskSuggestion,
        }}
      />
    </div>
  );
}
