import type { AtsRef } from "./types";

const WORKDAY_HOST = /^([a-z0-9][a-z0-9-]*)\.wd\d+\.myworkdayjobs\.com$/;
const LOCALE = /^[a-z]{2}(-[A-Za-z]{2})?$/;

function segments(pathname: string): string[] {
  return pathname
    .split("/")
    .filter(Boolean)
    .map((s) => {
      try {
        return decodeURIComponent(s);
      } catch {
        return s;
      }
    });
}

/**
 * Recognizes a job URL on Greenhouse, Lever, Ashby or Workday. The host must match exactly,
 * so look-alikes such as `greenhouse.io.example.com` are rejected.
 */
export function detectAts(url: string): AtsRef | null {
  let u: URL;
  try {
    u = new URL(url.trim());
  } catch {
    return null;
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return null;
  const host = u.hostname.toLowerCase();
  const seg = segments(u.pathname);

  if (host === "boards.greenhouse.io" || host === "job-boards.greenhouse.io") {
    const board = seg[0];
    if (!board || board === "embed") return null;
    if (seg.length === 1) return { ats: "greenhouse", board, jobId: null };
    if (seg[1] === "jobs" && seg[2]) return { ats: "greenhouse", board, jobId: seg[2] };
    return null;
  }

  if (host === "jobs.lever.co" || host === "jobs.ashbyhq.com") {
    const board = seg[0];
    if (!board) return null;
    const ats = host === "jobs.lever.co" ? "lever" : "ashby";
    return { ats, board, jobId: seg[1] ?? null };
  }

  const wd = WORKDAY_HOST.exec(host);
  if (wd) {
    const parts = seg[0] && LOCALE.test(seg[0]) ? seg.slice(1) : seg;
    const site = parts[0];
    const jobAt = parts.indexOf("job");
    if (!site || site === "job" || jobAt < 1) return null;
    const last = parts[parts.length - 1]!;
    const us = last.lastIndexOf("_");
    const jobId = us >= 0 && us < last.length - 1 ? last.slice(us + 1) : null;
    // The tenant is the first label of the host.
    return { ats: "workday", board: wd[1]!, jobId, host, site };
  }

  return null;
}
