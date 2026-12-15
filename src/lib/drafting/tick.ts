// One drafting cron tick: queue a draft for every open clean or flagged daily prospect, then claim
// and work leased drafts, 3 at a time, until the deadline. rge_system only lists agencies; all
// drafting work runs per agency in withAgency.

import { and, asc, eq, isNull, lt, or, sql } from "drizzle-orm";
import { agencies, drafts } from "@/db/schema";
import { withAgency } from "@/db/with-agency";
import { withSystem } from "@/db/with-system";
import { getGenerate, type GenerateFn } from "@/lib/ai/models";
import { boundedGenerate } from "@/lib/research/tick";
import { getSettings } from "@/lib/settings/get";
import { draftingBlocked } from "./blocked";
import { draftProspect as realDraftProspect } from "./draft-prospect";

export { draftingBlocked } from "./blocked";

/** Matches the drafting route's maxDuration (300 s), so a draft is never claimed twice while a tick still works it. */
export const DRAFT_LEASE_MS = 300_000;
export const DRAFT_MAX_ATTEMPTS = 3;
/** No draft starts with less than this left before the function is killed. */
export const DRAFT_MIN_MS = 45_000;
export const DRAFT_PARALLEL = 3;
/** A failed attempt waits this long before it is retried. */
export const DRAFT_RETRY_MS = 60_000;
/** A draft waiting on a setting, a pause or the cost ceiling is looked at again after this long. */
export const DRAFT_WAIT_MS = 300_000;
export const DRAFT_FAILED = "Drafting did not finish. Retry from the card.";

const TICK_PERIOD_MS = 300_000;
const IDLE_WAIT_MS = 100;

export type DraftingDeps = {
  generate?: GenerateFn;
  now?: () => Date;
  draftProspect?: typeof realDraftProspect;
};

/** Queues a draft row for each open clean or flagged prospect of a daily run. Idempotent. */
async function enqueue(agencyId: string): Promise<void> {
  await withAgency(agencyId, async (tx) => {
    await tx.execute(sql`
      insert into drafts (agency_id, prospect_id, mpc_id, owner_user_id, company_id, contact_id, kind, run_date, flagged, flag_codes, info_codes)
      select p.agency_id, p.id, p.mpc_id, m.owner_user_id, p.company_id, p.contact_id, p.kind, r.run_date,
             p.bucket = 'flagged', p.codes, p.infos
      from prospects p
      join mpcs m on m.agency_id = p.agency_id and m.id = p.mpc_id
      join research_runs r on r.agency_id = p.agency_id and r.id = p.run_id
      where p.status = 'open' and p.bucket in ('clean', 'flagged') and r.kind = 'daily'
      on conflict (prospect_id) do nothing
    `);
  });
}

/** Claims one queued draft whose lease has expired and whose next attempt is due. */
async function claim(agencyId: string, now: Date) {
  return withAgency(agencyId, async (tx) => {
    const [picked] = await tx
      .select({ id: drafts.id })
      .from(drafts)
      .where(
        and(
          eq(drafts.status, "queued"),
          or(isNull(drafts.leasedUntil), lt(drafts.leasedUntil, sql`now()`)),
          or(isNull(drafts.nextAttemptAt), lt(drafts.nextAttemptAt, now)),
        ),
      )
      .orderBy(asc(drafts.createdAt), asc(drafts.id))
      .limit(1)
      .for("update", { skipLocked: true });
    if (!picked) return null;
    const [row] = await tx
      .update(drafts)
      .set({
        leasedUntil: sql`now() + ${DRAFT_LEASE_MS} * interval '1 millisecond'`,
        attempts: sql`${drafts.attempts} + 1`,
        updatedAt: new Date(),
      })
      .where(eq(drafts.id, picked.id))
      .returning({ id: drafts.id, attempts: drafts.attempts });
    return row ?? null;
  });
}

async function holdFailed(agencyId: string, draftId: string): Promise<void> {
  await withAgency(agencyId, (tx) =>
    tx
      .update(drafts)
      .set({ status: "held", heldReason: DRAFT_FAILED, nextAttemptAt: null, leasedUntil: null, updatedAt: new Date() })
      .where(and(eq(drafts.id, draftId), eq(drafts.status, "queued"))),
  );
}

/** A retry: the attempt was counted at claim; hold when they are used up, else back off. Only while queued. */
async function retryLater(agencyId: string, draftId: string, attempts: number, now: Date): Promise<void> {
  if (attempts >= DRAFT_MAX_ATTEMPTS) return holdFailed(agencyId, draftId);
  await withAgency(agencyId, (tx) =>
    tx
      .update(drafts)
      .set({ leasedUntil: null, nextAttemptAt: new Date(now.getTime() + DRAFT_RETRY_MS), updatedAt: new Date() })
      .where(and(eq(drafts.id, draftId), eq(drafts.status, "queued"))),
  );
}

/** No progress (a setting, a pause, the cost ceiling): the attempt is given back and the draft looked at later. */
async function waitLater(agencyId: string, draftId: string, now: Date): Promise<void> {
  await withAgency(agencyId, (tx) =>
    tx
      .update(drafts)
      .set({
        leasedUntil: null,
        attempts: sql`greatest(${drafts.attempts} - 1, 0)`,
        nextAttemptAt: new Date(now.getTime() + DRAFT_WAIT_MS),
        updatedAt: new Date(),
      })
      .where(and(eq(drafts.id, draftId), eq(drafts.status, "queued"))),
  );
}

type Resolved = { generate: GenerateFn; now: () => Date; draftProspect: typeof realDraftProspect };

/** Works one claimed draft. Returns true when it produced a draft (pending, approved or held). */
async function work(agencyId: string, draftId: string, attempts: number, deps: Resolved): Promise<boolean> {
  const now = deps.now();
  // The lease ran out more times than allowed without the work finishing (the tick died each time).
  if (attempts > DRAFT_MAX_ATTEMPTS) {
    await holdFailed(agencyId, draftId);
    return false;
  }
  try {
    const outcome = await deps.draftProspect(agencyId, draftId, { generate: deps.generate, now: deps.now });
    if (outcome === "waiting") await waitLater(agencyId, draftId, now);
    else if (outcome === "retry") await retryLater(agencyId, draftId, attempts, now);
    return outcome === "pending" || outcome === "approved" || outcome === "held";
  } catch (e) {
    // The class name only: an error message could carry data.
    console.warn("Drafting failed:", e instanceof Error ? e.constructor.name : "unknown");
    try {
      await retryLater(agencyId, draftId, attempts, now);
    } catch {
      // The lease expires and the draft is picked up again.
    }
    return false;
  }
}

async function workAgency(agencyId: string, deps: Resolved, sliceEnd: number, deadline: number): Promise<number> {
  let drafted = 0;
  let busy = 0;
  const worker = async () => {
    while (Date.now() < sliceEnd && deadline - Date.now() >= DRAFT_MIN_MS) {
      busy++;
      let did = false;
      try {
        const c = await claim(agencyId, deps.now());
        if (c) {
          did = true;
          if (await work(agencyId, c.id, c.attempts, deps)) drafted++;
        }
      } finally {
        busy--;
      }
      if (did) continue;
      if (busy === 0) break;
      await new Promise((r) => setTimeout(r, IDLE_WAIT_MS));
    }
  };
  await Promise.all(Array.from({ length: DRAFT_PARALLEL }, worker));
  return drafted;
}

/** One tick over every enabled agency, with the same rotating start and fair time share as research. */
export async function runDraftingTick(deadline: number, deps: DraftingDeps = {}): Promise<{ agencies: number; drafted: number }> {
  const resolved: Resolved = {
    generate: boundedGenerate(deps.generate ?? getGenerate(), deadline),
    now: deps.now ?? (() => new Date()),
    draftProspect: deps.draftProspect ?? realDraftProspect,
  };
  const rows = await withSystem((tx) =>
    tx.select({ id: agencies.id }).from(agencies).where(eq(agencies.enabled, true)).orderBy(asc(agencies.id)),
  );
  const n = rows.length;
  const start = n > 0 ? Math.floor(Date.now() / TICK_PERIOD_MS) % n : 0;
  const order = [...rows.slice(start), ...rows.slice(0, start)];
  let drafted = 0;
  for (let i = 0; i < order.length; i++) {
    const agency = order[i]!;
    if (deadline - Date.now() < DRAFT_MIN_MS) break;
    const sliceEnd = Date.now() + (deadline - Date.now()) / (order.length - i);
    try {
      const settings = await getSettings(agency.id);
      if (draftingBlocked(settings) !== null) continue;
      await enqueue(agency.id);
      drafted += await workAgency(agency.id, resolved, sliceEnd, deadline);
    } catch (e) {
      console.warn("Drafting tick failed for one agency:", e instanceof Error ? e.constructor.name : "unknown");
    }
  }
  return { agencies: n, drafted };
}
