import { and, eq } from "drizzle-orm";
import type { Tx } from "@/db/client";
import { postings } from "@/db/schema";
import { fetchBoard as fetchAshby } from "./ats/ashby";
import { detectAts } from "./ats/detect";
import { fetchJob as fetchGreenhouseJob } from "./ats/greenhouse";
import { fetchBoard as fetchLever } from "./ats/lever";
import { ATS_TIMEOUT_MS, type AtsJob, type AtsRef } from "./ats/types";
import { fetchBoard as fetchWorkday } from "./ats/workday";

export type { AtsJob, AtsRef } from "./ats/types";
export { detectAts } from "./ats/detect";

export type PostingSource = "greenhouse" | "lever" | "ashby" | "workday" | "company_site" | "aggregator";

export type CheckedPosting = {
  url: string;
  title: string | null;
  source: PostingSource;
  live: boolean;
  job: AtsJob | null;
  confirmed: boolean;
  /** True when the check itself failed (network, 5xx, bad response). The posting's real state is unknown. */
  checkFailed?: boolean;
};

/** True when the URL's host is the company domain or a subdomain of it. */
export function onCompanyDomain(url: string, companyDomain: string): boolean {
  const domain = companyDomain.trim().toLowerCase().replace(/^www\./, "");
  if (!domain) return false;
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === domain || host.endsWith(`.${domain}`);
  } catch {
    return false;
  }
}

async function fetchAtsBoard(
  ref: AtsRef,
  fetchImpl: typeof fetch,
  title: string | null,
  now: Date,
): Promise<AtsJob[]> {
  switch (ref.ats) {
    case "lever":
      return fetchLever(ref, fetchImpl);
    case "ashby":
      return fetchAshby(ref, fetchImpl);
    case "workday":
      return fetchWorkday(ref, fetchImpl, title ?? ref.jobId ?? "", now);
    default:
      // Greenhouse is checked per job in checkPosting.
      return [];
  }
}

function sameJob(ref: AtsRef, job: AtsJob): boolean {
  return ref.jobId !== null && job.id.toLowerCase() === ref.jobId.toLowerCase();
}

/**
 * Confirms a posting is live. Never throws: a network failure or an unexpected response gives
 * live false and confirmed false. An aggregator posting is never confirmed and is never reported live,
 * because nothing here can check it.
 */
export async function checkPosting(
  input: { url: string; title: string | null; companyDomain: string },
  deps: { fetchImpl?: typeof fetch; now: Date },
): Promise<CheckedPosting> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const { url, title } = input;
  try {
    const ref = detectAts(url);
    if (ref) {
      let job: AtsJob | null;
      if (ref.ats === "greenhouse") {
        job = await fetchGreenhouseJob(ref, fetchImpl);
      } else {
        const jobs = await fetchAtsBoard(ref, fetchImpl, title, deps.now);
        job = jobs.find((j) => sameJob(ref, j)) ?? null;
      }
      return { url, title: job?.title ?? title, source: ref.ats, live: job !== null, job, confirmed: job !== null };
    }
    if (onCompanyDomain(url, input.companyDomain)) {
      const res = await fetchImpl(url, {
        method: "GET",
        // A redirect (to a careers index or a login page) means the job page is not there.
        redirect: "manual",
        headers: { accept: "text/html,*/*" },
        signal: AbortSignal.timeout(ATS_TIMEOUT_MS),
      });
      try {
        await res.body?.cancel();
      } catch {
        // The body is not needed.
      }
      const ok = res.status === 200;
      // 5xx and 429 say nothing about the posting. Only 404 and 410 mean it is gone.
      // Other statuses (redirects, other 4xx) are simply unconfirmed.
      const failed = res.status >= 500 || res.status === 429;
      return {
        url,
        title,
        source: "company_site",
        live: ok,
        job: null,
        confirmed: ok,
        ...(failed ? { checkFailed: true } : {}),
      };
    }
  } catch {
    const ref = detectAts(url);
    const source: PostingSource = ref
      ? ref.ats
      : onCompanyDomain(url, input.companyDomain)
        ? "company_site"
        : "aggregator";
    return { url, title, source, live: false, job: null, confirmed: false, checkFailed: true };
  }
  return { url, title, source: "aggregator", live: false, job: null, confirmed: false };
}

/**
 * Saves a checked posting for a company. The first published date is set once and kept on re-checks.
 * last_seen_live_at moves forward only when the posting is live.
 */
export async function upsertPosting(
  tx: Tx,
  agencyId: string,
  companyId: string,
  p: CheckedPosting,
): Promise<{ postingId: string; isNew: boolean }> {
  const now = new Date();
  const title = p.job?.title ?? p.title ?? "";
  const live: boolean | null = p.checkFailed ? null : p.live;
  const [existing] = await tx
    .select()
    .from(postings)
    .where(and(eq(postings.agencyId, agencyId), eq(postings.url, p.url)))
    .limit(1);

  if (!existing) {
    const [row] = await tx
      .insert(postings)
      .values({
        agencyId,
        companyId,
        url: p.url,
        title,
        source: p.source,
        atsJobId: p.job?.id ?? null,
        firstPublishedAt: p.job?.firstPublishedAt ?? null,
        sourceUpdatedAt: p.job?.updatedAt ?? null,
        lastSeenLiveAt: p.live ? now : null,
        live: p.live,
        salaryMin: p.job?.salaryMin ?? null,
        salaryMax: p.job?.salaryMax ?? null,
      })
      .returning({ id: postings.id });
    return { postingId: row!.id, isNew: true };
  }

  await tx
    .update(postings)
    .set({
      companyId,
      title: p.job?.title ?? existing.title,
      source: p.source,
      atsJobId: p.job?.id ?? existing.atsJobId,
      firstPublishedAt: existing.firstPublishedAt ?? p.job?.firstPublishedAt ?? null,
      sourceUpdatedAt: p.job?.updatedAt ?? existing.sourceUpdatedAt,
      lastSeenLiveAt: live ? now : existing.lastSeenLiveAt,
      // A failed check says nothing about the posting, so the stored value stays.
      live: live ?? existing.live,
      salaryMin: p.job?.salaryMin ?? existing.salaryMin,
      salaryMax: p.job?.salaryMax ?? existing.salaryMax,
      updatedAt: now,
    })
    .where(eq(postings.id, existing.id));
  return { postingId: existing.id, isNew: false };
}
