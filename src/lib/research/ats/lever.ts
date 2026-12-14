import { num, obj, requestJson, str, toDate, type AtsJob, type AtsRef, type FetchImpl } from "./types";

/**
 * Lever Postings API: GET /v0/postings/{board}?mode=json returns an array.
 * Each posting has id, text (the title), hostedUrl, createdAt (epoch ms) and, when published,
 * salaryRange {min, max, currency, interval}. Only yearly ranges ("per-year-salary") are kept.
 * Lever has no updated date.
 */
export async function fetchBoard(ref: AtsRef, fetchImpl: FetchImpl = fetch): Promise<AtsJob[]> {
  const raw = await requestJson(
    "lever",
    fetchImpl,
    `https://api.lever.co/v0/postings/${encodeURIComponent(ref.board)}?mode=json`,
  );
  if (!Array.isArray(raw)) return [];
  const out: AtsJob[] = [];
  for (const item of raw) {
    const j = obj(item);
    const id = str(j?.id);
    const title = str(j?.text);
    if (!j || !id || !title) continue;
    const range = obj(j.salaryRange);
    const yearly = str(range?.interval) === "per-year-salary";
    out.push({
      id,
      title,
      url: str(j.hostedUrl) ?? "",
      firstPublishedAt: toDate(j.createdAt),
      updatedAt: null,
      salaryMin: yearly ? num(range?.min) : null,
      salaryMax: yearly ? num(range?.max) : null,
    });
  }
  return out;
}
