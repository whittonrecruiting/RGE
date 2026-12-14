import { obj, requestJson, str, type AtsJob, type AtsRef, type FetchImpl } from "./types";

const DAY_MS = 86_400_000;

/**
 * Workday posts only a relative text such as "Posted Today", "Posted Yesterday" or "Posted 5 Days Ago".
 * "Posted 30+ Days Ago" has no usable date. The result is the start of the implied day.
 */
export function parsePostedOn(text: string | null, now: Date): Date | null {
  if (!text) return null;
  const t = text.toLowerCase();
  if (t.includes("30+")) return null;
  if (t.includes("today")) return now;
  if (t.includes("yesterday")) return new Date(now.getTime() - DAY_MS);
  const m = /(\d+)\s+days?\s+ago/.exec(t);
  return m ? new Date(now.getTime() - Number(m[1]) * DAY_MS) : null;
}

/**
 * Workday CXS: POST https://{host}/wday/cxs/{tenant}/{site}/jobs with {limit, offset, searchText}.
 * The response is {jobPostings: [{title, externalPath, postedOn, ...}]}. The job id is the text after the
 * last underscore of externalPath. Pay is not in the list.
 */
export async function fetchBoard(
  ref: AtsRef,
  fetchImpl: FetchImpl = fetch,
  searchText = "",
): Promise<AtsJob[]> {
  if (!ref.host || !ref.site) return [];
  const raw = await requestJson(
    "workday",
    fetchImpl,
    `https://${ref.host}/wday/cxs/${encodeURIComponent(ref.board)}/${encodeURIComponent(ref.site)}/jobs`,
    { method: "POST", body: { limit: 20, offset: 0, searchText } },
  );
  const list = obj(raw)?.jobPostings;
  if (!Array.isArray(list)) return [];
  const now = new Date();
  const out: AtsJob[] = [];
  for (const item of list) {
    const j = obj(item);
    const title = str(j?.title);
    const path = str(j?.externalPath);
    if (!j || !title || !path) continue;
    const last = path.split("/").filter(Boolean).pop() ?? "";
    const us = last.lastIndexOf("_");
    const id = us >= 0 && us < last.length - 1 ? last.slice(us + 1) : last;
    if (!id) continue;
    out.push({
      id,
      title,
      url: `https://${ref.host}/${ref.site}${path.startsWith("/") ? path : `/${path}`}`,
      firstPublishedAt: parsePostedOn(str(j.postedOn), now),
      updatedAt: null,
      salaryMin: null,
      salaryMax: null,
    });
  }
  return out;
}
