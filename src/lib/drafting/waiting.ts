import type { Member } from "@/lib/auth";
import { pendingCount } from "./queries";

/**
 * The nav badge count, failing soft: if the query fails the badge is simply missing (0), so it can never
 * break a page. Only the error class name is logged, never the message (it could carry query text).
 */
export async function waitingCount(member: Member, load: (m: Member) => Promise<number> = pendingCount): Promise<number> {
  try {
    return await load(member);
  } catch (e) {
    console.error("waiting count failed:", e instanceof Error ? e.name : "UnknownError");
    return 0;
  }
}
