import { AtsError, obj, requestJson, str, toDate, type AtsJob, type AtsRef, type FetchImpl } from "./types";

function toJob(j: Record<string, unknown> | null): AtsJob | null {
  const id = j?.id;
  const key = typeof id === "number" ? String(id) : str(id);
  const title = str(j?.title);
  if (!j || !key || !title) return null;
  return {
    id: key,
    title,
    url: str(j.absolute_url) ?? "",
    firstPublishedAt: toDate(j.first_published),
    updatedAt: toDate(j.updated_at),
    salaryMin: null,
    salaryMax: null,
  };
}

/**
 * Greenhouse Job Board API, single job: GET /v1/boards/{board}/jobs/{id}.
 * Only this endpoint returns first_published (the list endpoint does not). It also has updated_at,
 * title and absolute_url. Returns null on HTTP 404 (the job is gone). Any other failure throws AtsError.
 * Pay is not read.
 */
export async function fetchJob(ref: AtsRef, fetchImpl: FetchImpl = fetch): Promise<AtsJob | null> {
  if (!ref.jobId) return null;
  try {
    const raw = await requestJson(
      "greenhouse",
      fetchImpl,
      `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(ref.board)}/jobs/${encodeURIComponent(ref.jobId)}`,
    );
    const job = toJob(obj(raw));
    if (!job) throw new AtsError("greenhouse board request failed: unexpected response");
    return job.id === ref.jobId ? job : null;
  } catch (e) {
    if (e instanceof AtsError && e.status === 404) return null;
    throw e;
  }
}

/** Greenhouse list: GET /v1/boards/{board}/jobs. No first_published here, so dates are only updated_at. */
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
    const job = toJob(obj(item));
    if (job) out.push({ ...job, firstPublishedAt: null });
  }
  return out;
}
