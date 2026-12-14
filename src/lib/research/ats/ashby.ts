import { num, obj, requestJson, str, toDate, type AtsJob, type AtsRef, type FetchImpl } from "./types";

/**
 * Ashby Job Posting API: GET /posting-api/job-board/{board}?includeCompensation=true returns {jobs: [...]}.
 * Each job has id, title, jobUrl, publishedAt (ISO 8601) and compensation.summaryComponents, a list of
 * {compensationType, interval, minValue, maxValue}. The "Salary" component with a yearly interval
 * ("1 YEAR") gives salary min and max. Bonus, equity and hourly components are ignored.
 * publishedAt is documented as the time the job was LAST published, so it maps to updatedAt and
 * firstPublishedAt stays null. The sample does not document jobs[].id, so when it is missing the id is
 * the trailing segment of jobUrl.
 */
export async function fetchBoard(ref: AtsRef, fetchImpl: FetchImpl = fetch): Promise<AtsJob[]> {
  const raw = await requestJson(
    "ashby",
    fetchImpl,
    `https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(ref.board)}?includeCompensation=true`,
  );
  const list = obj(raw)?.jobs;
  if (!Array.isArray(list)) return [];
  const out: AtsJob[] = [];
  for (const item of list) {
    const j = obj(item);
    const jobUrl = str(j?.jobUrl);
    const id = str(j?.id) ?? (jobUrl ? (jobUrl.split(/[?#]/)[0]!.split("/").filter(Boolean).pop() ?? null) : null);
    const title = str(j?.title);
    if (!j || !id || !title) continue;
    let salaryMin: number | null = null;
    let salaryMax: number | null = null;
    const comps = obj(j.compensation)?.summaryComponents;
    if (Array.isArray(comps)) {
      for (const c of comps) {
        const comp = obj(c);
        if (str(comp?.compensationType)?.toLowerCase() !== "salary") continue;
        if (!/year/i.test(str(comp?.interval) ?? "")) continue;
        const lo = num(comp?.minValue);
        const hi = num(comp?.maxValue);
        salaryMin = lo === null ? null : Math.round(lo);
        salaryMax = hi === null ? null : Math.round(hi);
        break;
      }
    }
    out.push({
      id,
      title,
      url: jobUrl ?? "",
      firstPublishedAt: null,
      updatedAt: toDate(j.publishedAt) ?? toDate(j.updatedAt),
      salaryMin,
      salaryMax,
    });
  }
  return out;
}
