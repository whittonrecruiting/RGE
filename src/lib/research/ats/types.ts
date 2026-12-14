export type AtsName = "greenhouse" | "lever" | "ashby" | "workday";

export type AtsRef = {
  ats: AtsName;
  board: string;
  jobId: string | null;
  /** Workday only: the full host, for example `acme.wd5.myworkdayjobs.com`. */
  host?: string;
  /** Workday only: the career site name in the URL path. */
  site?: string;
};

export type AtsJob = {
  id: string;
  title: string;
  url: string;
  firstPublishedAt: Date | null;
  updatedAt: Date | null;
  salaryMin: number | null;
  salaryMax: number | null;
};

export type FetchImpl = typeof fetch;

export const ATS_TIMEOUT_MS = 15_000;

/** A failed board request. The message carries the ATS and HTTP status only. */
export class AtsError extends Error {
  /** HTTP status, or 0 for network and parse failures. */
  readonly status: number;
  constructor(message: string, status = 0) {
    super(message);
    this.name = "AtsError";
    this.status = status;
  }
}

export type Json = Record<string, unknown>;

export const obj = (v: unknown): Json | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : null);
export const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);
export const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** An ISO string or epoch milliseconds to a Date, or null when it is neither or not a real date. */
export function toDate(v: unknown): Date | null {
  let d: Date | null = null;
  if (typeof v === "string" && v.trim()) d = new Date(v);
  else if (typeof v === "number" && Number.isFinite(v)) d = new Date(v);
  return d && !Number.isNaN(d.getTime()) ? d : null;
}

/** One request with the shared timeout. Network errors, timeouts, non-2xx and bad JSON all become AtsError. */
export async function requestJson(
  ats: AtsName,
  fetchImpl: FetchImpl,
  url: string,
  init?: { method: "POST"; body: unknown },
): Promise<unknown> {
  let res: Response;
  try {
    res = await fetchImpl(url, {
      method: init?.method ?? "GET",
      headers: { accept: "application/json", ...(init ? { "content-type": "application/json" } : {}) },
      body: init ? JSON.stringify(init.body) : undefined,
      signal: AbortSignal.timeout(ATS_TIMEOUT_MS),
    });
  } catch {
    throw new AtsError(`${ats} board request failed: network error`);
  }
  if (!res.ok) {
    try {
      await res.body?.cancel();
    } catch {
      // The body is discarded either way.
    }
    throw new AtsError(`${ats} board request failed: HTTP ${res.status}`, res.status);
  }
  try {
    return await res.json();
  } catch {
    throw new AtsError(`${ats} board request failed: unreadable response`);
  }
}
