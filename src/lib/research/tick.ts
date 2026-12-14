// One research cron tick: plan due daily runs, then claim and work leased items, 3 at a time,
// until the deadline. rge_system only lists agencies; all research work runs per agency in withAgency.

import { and, asc, desc, eq, gt, inArray, isNull, lt, ne, or, sql } from "drizzle-orm";
import { agencies, mpcs, researchCandidates, researchRunMpcs, researchRuns } from "@/db/schema";
import { withAgency } from "@/db/with-agency";
import { withSystem } from "@/db/with-system";
import { getGenerate, type GenerateFn } from "@/lib/ai/models";
import { apolloApi } from "@/lib/apollo/client";
import { loadApolloKey } from "@/lib/apollo/connection";
import { getSettings } from "@/lib/settings/get";
import type { Settings } from "@/lib/settings-defaults";
import { logStep } from "./log";
import { processCandidate as realProcessCandidate, releaseReservation, type PipelineDeps } from "./pipeline";
import {
  closeRunMpc,
  dailyWindow,
  recheckPostings,
  ensureDailyRun,
  finishRun,
  LEASE_MS,
  MAX_ATTEMPTS,
  runDiscovery as realRunDiscovery,
  STOP_OUT_OF_TIME,
  STOP_PREVIEW_EXPIRED,
  type DiscoveryDeps,
} from "./run";

/** Items worked in parallel per agency. */
export const PARALLEL = 3;
/** A failed attempt waits this long before it is retried, so a rate limit is not hammered. */
export const RETRY_BACKOFF_MS = 60_000;
/** How long an idle worker waits for a busy one (a discovery about to queue work) before checking again. */
const IDLE_WAIT_MS = 100;
const MAX_ERROR_CHARS = 300;
/**
 * No discovery starts with less than this left before the function is killed: a discovery that is
 * killed never records its AI usage, so it would be retried and never count against the ceiling.
 */
export const DISCOVERY_MIN_MS = 120_000;
/** No candidate starts with less than this left before the function is killed. */
export const CANDIDATE_MIN_MS = 60_000;
/** Posting re-checks run before an agency's other work, at most this long per agency per tick. */
export const RECHECK_BUDGET_MS = 60_000;

export type TickDeps = Partial<PipelineDeps> & {
  /** Test overrides for the two kinds of work. */
  processCandidate?: (agencyId: string, candidateId: string, deps: PipelineDeps) => Promise<"done" | "parked">;
  runDiscovery?: (agencyId: string, runMpcId: string, deps: DiscoveryDeps) => Promise<void>;
  /** Test override of DISCOVERY_MIN_MS and CANDIDATE_MIN_MS. */
  minRemainingMs?: { discovery: number; candidate: number };
};

type Resolved = PipelineDeps &
  Required<Pick<TickDeps, "processCandidate" | "runDiscovery">> & { minRemainingMs: { discovery: number; candidate: number } };

const leaseExpired = (col: typeof researchCandidates.leasedUntil | typeof researchRunMpcs.leasedUntil) => or(isNull(col), lt(col, sql`now()`));
const leaseFor = (ms: number) => sql`now() + ${ms} * interval '1 millisecond'`;

/**
 * A short, safe error text for last_error and the log: the first line of the message only (never a
 * stack), with the agency's Apollo key and any bearer token removed.
 */
async function sanitize(agencyId: string, e: unknown): Promise<string> {
  let text = (e instanceof Error ? e.message : "Unknown error").split("\n")[0]!.trim();
  try {
    const key = await withAgency(agencyId, (tx) => loadApolloKey(tx));
    if (key?.key) text = text.split(key.key).join("[redacted]");
  } catch {
    // A key that cannot be read cannot be in the message either.
  }
  text = text.replace(/\bbearer\s+\S+/gi, "Bearer [redacted]");
  return text.slice(0, MAX_ERROR_CHARS) || "Unknown error";
}

/** Which runs may start new work: previews always, today's daily run only while the send window is open. */
function runScope(settings: Settings, now: Date) {
  const { today, open } = dailyWindow(now, settings);
  const scope = open ? or(eq(researchRuns.kind, "preview"), eq(researchRuns.runDate, today)) : eq(researchRuns.kind, "preview");
  return and(eq(researchRuns.status, "running"), scope);
}

/** Claims one run MPC waiting for discovery (or whose discovery lease expired). */
async function claimRunMpc(agencyId: string, settings: Settings, now: Date) {
  return withAgency(agencyId, async (tx) => {
    const [picked] = await tx
      .select({ id: researchRunMpcs.id })
      .from(researchRunMpcs)
      .innerJoin(researchRuns, eq(researchRuns.id, researchRunMpcs.runId))
      .where(
        and(
          runScope(settings, now),
          or(eq(researchRunMpcs.status, "pending"), and(eq(researchRunMpcs.status, "discovering"), leaseExpired(researchRunMpcs.leasedUntil))),
        ),
      )
      .orderBy(asc(researchRuns.startedAt), asc(researchRunMpcs.createdAt))
      .limit(1)
      .for("update", { of: researchRunMpcs, skipLocked: true });
    if (!picked) return null;
    const [row] = await tx
      .update(researchRunMpcs)
      .set({ status: "discovering", leasedUntil: leaseFor(LEASE_MS), attempts: sql`${researchRunMpcs.attempts} + 1`, updatedAt: new Date() })
      .where(eq(researchRunMpcs.id, picked.id))
      .returning({ id: researchRunMpcs.id, runId: researchRunMpcs.runId, mpcId: researchRunMpcs.mpcId, attempts: researchRunMpcs.attempts });
    return row ?? null;
  });
}

/**
 * Claims one queued candidate of a running run, round-robin: the run MPC furthest from its target
 * first, then the higher overlap priority.
 */
async function claimCandidate(agencyId: string, settings: Settings, now: Date) {
  return withAgency(agencyId, async (tx) => {
    const [picked] = await tx
      .select({ id: researchCandidates.id })
      .from(researchCandidates)
      .innerJoin(researchRuns, eq(researchRuns.id, researchCandidates.runId))
      .innerJoin(researchRunMpcs, eq(researchRunMpcs.id, researchCandidates.runMpcId))
      .innerJoin(mpcs, eq(mpcs.id, researchCandidates.mpcId))
      .where(and(runScope(settings, now), eq(researchCandidates.status, "queued"), leaseExpired(researchCandidates.leasedUntil)))
      .orderBy(
        sql`${researchRunMpcs.found}::float / greatest(${researchRunMpcs.target}, 1)`,
        desc(mpcs.overlapPriority),
        asc(researchCandidates.createdAt),
        asc(researchCandidates.id),
      )
      .limit(1)
      .for("update", { of: researchCandidates, skipLocked: true });
    if (!picked) return null;
    const [row] = await tx
      .update(researchCandidates)
      .set({ leasedUntil: leaseFor(LEASE_MS), attempts: sql`${researchCandidates.attempts} + 1`, updatedAt: new Date() })
      .where(eq(researchCandidates.id, picked.id))
      .returning({ id: researchCandidates.id, runId: researchCandidates.runId, mpcId: researchCandidates.mpcId, attempts: researchCandidates.attempts });
    return row ?? null;
  });
}

type Claimed = { id: string; runId: string; mpcId: string; attempts: number };

/** Gives up on a candidate: failed with a sanitized reason, and any target slot it held is given back. */
async function failCandidate(agencyId: string, c: Claimed, error: string): Promise<void> {
  await withAgency(agencyId, async (tx) => {
    const updated = await tx
      .update(researchCandidates)
      .set({ status: "failed", outcome: "failed", lastError: error, leasedUntil: null, updatedAt: new Date() })
      .where(and(eq(researchCandidates.id, c.id), eq(researchCandidates.status, "queued")))
      .returning({ id: researchCandidates.id });
    if (updated.length > 0) {
      await logStep(tx, { agencyId, runId: c.runId, mpcId: c.mpcId, candidateId: c.id, step: "result", input: { attempts: c.attempts }, output: { status: "failed" }, error });
    }
  });
  await releaseReservation(agencyId, c.id);
}

async function workCandidate(agencyId: string, c: Claimed, deps: Resolved): Promise<void> {
  // The lease ran out MAX_ATTEMPTS times without the work finishing (the tick died each time).
  if (c.attempts > MAX_ATTEMPTS) {
    await failCandidate(agencyId, c, "Research stopped before this company was finished");
    return;
  }
  try {
    const result = await deps.processCandidate(agencyId, c.id, deps);
    // Parking is waiting for a slot, not a failed try: the attempt it was claimed with is given back,
    // so a candidate requeued later is not failed for having waited.
    await withAgency(agencyId, (tx) =>
      tx
        .update(researchCandidates)
        .set(
          result === "parked"
            ? { leasedUntil: null, attempts: sql`greatest(${researchCandidates.attempts} - 1, 0)` }
            : { leasedUntil: null },
        )
        .where(eq(researchCandidates.id, c.id)),
    );
  } catch (e) {
    const error = await sanitize(agencyId, e);
    if (c.attempts >= MAX_ATTEMPTS) {
      await failCandidate(agencyId, c, error);
      return;
    }
    await withAgency(agencyId, (tx) =>
      tx
        .update(researchCandidates)
        .set({ lastError: error, leasedUntil: leaseFor(RETRY_BACKOFF_MS), updatedAt: new Date() })
        .where(and(eq(researchCandidates.id, c.id), eq(researchCandidates.status, "queued"))),
    );
  }
}

async function workDiscovery(agencyId: string, rm: Claimed, deps: Resolved): Promise<void> {
  const giveUp = (reason: string) =>
    withAgency(agencyId, async (tx) => {
      await closeRunMpc(tx, rm.id, reason);
      await logStep(tx, { agencyId, runId: rm.runId, mpcId: rm.mpcId, step: "discovery", input: { attempts: rm.attempts }, output: { status: "failed" }, error: reason });
    });
  if (rm.attempts > MAX_ATTEMPTS) {
    await giveUp("Discovery did not finish");
    return;
  }
  try {
    await deps.runDiscovery(agencyId, rm.id, { generate: deps.generate, now: deps.now });
    // runDiscovery moves the row on; a row it left alone (its run ended meanwhile) is released.
    await withAgency(agencyId, (tx) =>
      tx.update(researchRunMpcs).set({ leasedUntil: null }).where(and(eq(researchRunMpcs.id, rm.id), ne(researchRunMpcs.status, "discovering"))),
    );
  } catch (e) {
    const error = await sanitize(agencyId, e);
    if (rm.attempts >= MAX_ATTEMPTS) {
      await giveUp(`Discovery did not finish: ${error}`);
      return;
    }
    await withAgency(agencyId, (tx) =>
      tx.update(researchRunMpcs).set({ leasedUntil: leaseFor(RETRY_BACKOFF_MS), updatedAt: new Date() }).where(eq(researchRunMpcs.id, rm.id)),
    );
  }
}

/**
 * Housekeeping for one agency's unfinished runs:
 * - A daily run whose send window closed (or an older preview) stops: queued work is parked.
 * - In a running run, parked candidates of a run MPC still under target go back to the queue (a
 *   freed slot whose wakeup was lost).
 * - A run with nothing left to do is finished.
 */
async function settleAgency(agencyId: string, settings: Settings, now: Date): Promise<void> {
  const { today, open } = dailyWindow(now, settings);
  const open_runs = await withAgency(agencyId, (tx) =>
    tx
      .select({ id: researchRuns.id, kind: researchRuns.kind, runDate: researchRuns.runDate, status: researchRuns.status })
      .from(researchRuns)
      .where(isNull(researchRuns.finishedAt)),
  );
  for (const run of open_runs) {
    let status = run.status;
    if (status === "running") {
      const closed = run.kind === "daily" ? run.runDate !== today || !open : run.runDate < today;
      if (closed) {
        await stopRun(agencyId, run.id, run.kind === "daily" ? STOP_OUT_OF_TIME : STOP_PREVIEW_EXPIRED);
        status = "stopped";
      } else {
        await withAgency(agencyId, (tx) =>
          tx
            .update(researchCandidates)
            .set({ status: "queued", outcome: null, updatedAt: new Date() })
            .where(
              and(
                eq(researchCandidates.runId, run.id),
                eq(researchCandidates.status, "parked"),
                inArray(
                  researchCandidates.runMpcId,
                  tx
                    .select({ id: researchRunMpcs.id })
                    .from(researchRunMpcs)
                    .where(and(eq(researchRunMpcs.runId, run.id), lt(researchRunMpcs.found, researchRunMpcs.target))),
                ),
              ),
            ),
        );
      }
    }
    if (await settled(agencyId, run.id, status === "running")) await finishRun(agencyId, run.id);
  }
}

/** Stops a run: no new work starts, queued work not in flight is parked, waiting discovery is closed. */
async function stopRun(agencyId: string, runId: string, reason: string): Promise<void> {
  await withAgency(agencyId, async (tx) => {
    const stopped = await tx
      .update(researchRuns)
      .set({ status: "stopped", stopReason: reason, updatedAt: new Date() })
      .where(and(eq(researchRuns.id, runId), eq(researchRuns.status, "running")))
      .returning({ id: researchRuns.id });
    if (stopped.length === 0) return;
    await tx
      .update(researchCandidates)
      .set({ status: "parked", outcome: "parked", updatedAt: new Date() })
      .where(and(eq(researchCandidates.runId, runId), eq(researchCandidates.status, "queued"), leaseExpired(researchCandidates.leasedUntil)));
    await tx
      .update(researchRunMpcs)
      .set({ status: "done", shortfallReason: reason, leasedUntil: null, updatedAt: new Date() })
      .where(
        and(
          eq(researchRunMpcs.runId, runId),
          or(eq(researchRunMpcs.status, "pending"), and(eq(researchRunMpcs.status, "discovering"), leaseExpired(researchRunMpcs.leasedUntil))),
        ),
      );
  });
}

/**
 * A running run is settled when no run MPC is pending or discovering and no candidate is queued
 * (leased or not). A stopped run only waits for work still in flight.
 */
async function settled(agencyId: string, runId: string, running: boolean): Promise<boolean> {
  return withAgency(agencyId, async (tx) => {
    const inFlight = (col: typeof researchCandidates.leasedUntil | typeof researchRunMpcs.leasedUntil) => gt(col, sql`now()`);
    const rm = await tx
      .select({ id: researchRunMpcs.id })
      .from(researchRunMpcs)
      .where(
        and(
          eq(researchRunMpcs.runId, runId),
          running
            ? inArray(researchRunMpcs.status, ["pending", "discovering"])
            : and(eq(researchRunMpcs.status, "discovering"), inFlight(researchRunMpcs.leasedUntil)),
        ),
      )
      .limit(1);
    if (rm.length > 0) return false;
    const c = await tx
      .select({ id: researchCandidates.id })
      .from(researchCandidates)
      .where(
        and(
          eq(researchCandidates.runId, runId),
          eq(researchCandidates.status, "queued"),
          running ? undefined : inFlight(researchCandidates.leasedUntil),
        ),
      )
      .limit(1);
    return c.length === 0;
  });
}

/**
 * Up to PARALLEL workers claim and work items until nothing is left or the agency's time slice ends.
 * Nothing is claimed unless enough time is left before the hard deadline (the function being killed)
 * for it to finish: DISCOVERY_MIN_MS for a discovery, CANDIDATE_MIN_MS for a candidate. Work started
 * inside the slice may run past it; only the hard deadline kills.
 */
async function workAgency(agencyId: string, settings: Settings, deps: Resolved, sliceEnd: number, deadline: number): Promise<number> {
  let steps = 0;
  let busy = 0;
  const worker = async () => {
    while (Date.now() < sliceEnd && deadline - Date.now() >= deps.minRemainingMs.candidate) {
      const now = deps.now();
      busy++;
      let did = false;
      try {
        const rm = deadline - Date.now() >= deps.minRemainingMs.discovery ? await claimRunMpc(agencyId, settings, now) : null;
        if (rm) {
          await workDiscovery(agencyId, rm, deps);
          did = true;
        } else {
          const c = await claimCandidate(agencyId, settings, now);
          if (c) {
            await workCandidate(agencyId, c, deps);
            did = true;
          }
        }
      } finally {
        busy--;
      }
      if (did) {
        steps++;
        continue;
      }
      // Nothing to claim. Another worker may be about to queue more (a discovery), so wait for it.
      if (busy === 0) break;
      await new Promise((r) => setTimeout(r, IDLE_WAIT_MS));
    }
  };
  await Promise.all(Array.from({ length: PARALLEL }, worker));
  return steps;
}

/** The cron period: the starting agency rotates once per period. */
const TICK_PERIOD_MS = 300_000;

/** Carries on re-checking the postings of today's running daily run where the last call stopped. */
async function recheckDaily(agencyId: string, settings: Settings, deps: Resolved, until: number): Promise<void> {
  const { today, open } = dailyWindow(deps.now(), settings);
  if (!open) return;
  const [run] = await withAgency(agencyId, (tx) =>
    tx
      .select({ id: researchRuns.id })
      .from(researchRuns)
      .where(and(eq(researchRuns.kind, "daily"), eq(researchRuns.runDate, today), eq(researchRuns.status, "running")))
      .limit(1),
  );
  if (run) await recheckPostings(agencyId, run.id, deps.now(), { fetchImpl: deps.fetchImpl, deadline: until });
}

/** Wraps a GenerateFn so each call is aborted at the deadline (a caller's own signal also counts). */
export function boundedGenerate(generate: GenerateFn, deadline: number): GenerateFn {
  return (async (args: Parameters<GenerateFn>[0]) => {
    const byDeadline = AbortSignal.timeout(Math.max(0, Math.floor(deadline - Date.now())));
    const abortSignal = args.abortSignal ? AbortSignal.any([args.abortSignal, byDeadline]) : byDeadline;
    return generate({ ...args, abortSignal });
  }) as GenerateFn;
}

/**
 * One tick over every enabled agency: ensure today's daily run, settle unfinished runs, work the
 * queue (discovery first, then candidates), and settle again so finished runs are closed.
 */
export async function runResearchTick(deadline: number, deps: TickDeps = {}): Promise<{ agencies: number; steps: number }> {
  const generate = deps.generate ?? getGenerate();
  const resolved: Resolved = {
    apollo: deps.apollo ?? apolloApi(),
    // Every discovery and contact AI call is cancelled at the tick deadline, which leaves the time
    // before the function is killed to record what the call used.
    generate: boundedGenerate(generate, deadline),
    fetchImpl: deps.fetchImpl ?? fetch,
    now: deps.now ?? (() => new Date()),
    processCandidate: deps.processCandidate ?? realProcessCandidate,
    runDiscovery: deps.runDiscovery ?? realRunDiscovery,
    minRemainingMs: deps.minRemainingMs ?? { discovery: DISCOVERY_MIN_MS, candidate: CANDIDATE_MIN_MS },
  };
  // Ordered by id so the rotation below always starts from the same list.
  const agencyRows = await withSystem((tx) =>
    tx.select({ id: agencies.id }).from(agencies).where(eq(agencies.enabled, true)).orderBy(asc(agencies.id)),
  );
  for (const agency of agencyRows) {
    if (Date.now() > deadline) break;
    try {
      // Posting re-checks are bounded here; what is left is picked up by the agency's work turn.
      const recheckBy = Math.min(deadline, Date.now() + RECHECK_BUDGET_MS / Math.max(agencyRows.length, 1));
      await ensureDailyRun(agency.id, resolved.now(), { fetchImpl: resolved.fetchImpl, deadline: recheckBy });
    } catch {
      // One agency failing to plan must not stop the others.
      console.warn("Research planning failed for one agency");
    }
  }
  // Fairness: the starting agency rotates every tick, and on the first pass each agency gets an
  // equal share of the time still left, so one deep queue cannot starve the agencies after it. An
  // agency that runs out of work early leaves its time to the rest; a second pass hands any time
  // still left to whoever has work.
  const n = agencyRows.length;
  const start = n > 0 ? Math.floor(Date.now() / TICK_PERIOD_MS) % n : 0;
  const order = [...agencyRows.slice(start), ...agencyRows.slice(0, start)];
  let steps = 0;
  for (const pass of ["share", "rest"] as const) {
    for (let i = 0; i < order.length; i++) {
      const agency = order[i]!;
      if (deadline - Date.now() < resolved.minRemainingMs.candidate) break;
      const sliceEnd = pass === "share" ? Date.now() + (deadline - Date.now()) / (order.length - i) : deadline;
      try {
        const settings = await getSettings(agency.id);
        await settleAgency(agency.id, settings, resolved.now());
        await recheckDaily(agency.id, settings, resolved, Math.min(sliceEnd, Date.now() + RECHECK_BUDGET_MS));
        steps += await workAgency(agency.id, settings, resolved, sliceEnd, deadline);
        await settleAgency(agency.id, settings, resolved.now());
      } catch {
        // One agency failing must not stop later agencies. No error text: it could carry data.
        console.warn("Research tick failed for one agency");
      }
    }
  }
  return { agencies: n, steps };
}
