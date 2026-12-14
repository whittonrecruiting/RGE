import { createHash, timingSafeEqual } from "node:crypto";

const digest = (s: string) => createHash("sha256").update(s).digest();

/**
 * True when the Authorization header carries `Bearer <CRON_SECRET>`. Compared in constant time over
 * fixed-length digests; an unset or empty CRON_SECRET never matches (not even "Bearer undefined").
 * Every /api/cron/ route uses this: the proxy lets those paths through without a Clerk session.
 */
export function cronAuthorized(header: string | null): boolean {
  const secret = process.env.CRON_SECRET;
  if (!secret || header === null) return false;
  return timingSafeEqual(digest(header), digest(`Bearer ${secret}`));
}
