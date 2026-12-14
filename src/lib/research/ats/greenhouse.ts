import { obj, requestJson, str, toDate, type AtsJob, type AtsRef, type FetchImpl } from "./types";

/**
 * Greenhouse Job Board API: GET /v1/boards/{board}/jobs.
 * Each job has id (number), title, absolute_url, updated_at and first_published (ISO 8601).
 * The list carries no pay, so salary stays null.
 */
export async function fetchBoard(ref: AtsRef, fetchImpl: FetchImpl = fetch): Promise<AtsJob[]> {
  const raw = await requestJson(
    "greenhouse",
    fetchImpl,
    `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(ref.board)}/jobs`,
  );
  const list = obj(raw)?.jobs;
  if (!Array.isArray(list)) return [];
  const out: AtsJob[] = [];
  for (const item of list) {
    const j = obj(item);
    const id = j?.id;
    const key = typeof id === "number" ? String(id) : str(id);
    const title = str(j?.title);
    if (!j || !key || !title) continue;
    out.push({
      id: key,
      title,
      url: str(j.absolute_url) ?? "",
      firstPublishedAt: toDate(j.first_published),
      updatedAt: toDate(j.updated_at),
      salaryMin: null,
      salaryMax: null,
    });
  }
  return out;
}
