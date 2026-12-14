import { num, obj, requestJson, str, toDate, type AtsJob, type AtsRef, type FetchImpl } from "./types";

/**
 * Ashby Job Posting API: GET /posting-api/job-board/{board}?includeCompensation=true returns {jobs: [...]}.
 * Each job has id, title, jobUrl, publishedAt (ISO 8601) and compensation.summaryComponents, a list of
 * {compensationType, interval, minValue, maxValue}. The "Salary" component with a yearly interval
 * ("1 YEAR") gives salary min and max. Bonus, equity and hourly components are ignored.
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
    const id = str(j?.id);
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
        salaryMin = num(comp?.minValue);
        salaryMax = num(comp?.maxValue);
        break;
      }
    }
    out.push({
      id,
      title,
      url: str(j.jobUrl) ?? "",
      firstPublishedAt: toDate(j.publishedAt),
      updatedAt: toDate(j.updatedAt),
      salaryMin,
      salaryMax,
    });
  }
  return out;
}
