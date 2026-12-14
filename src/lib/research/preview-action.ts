"use server";

import { and, count, eq, sql } from "drizzle-orm";
import { after } from "next/server";
import { revalidatePath } from "next/cache";
import { mpcs, researchRunMpcs, researchRuns } from "@/db/schema";
import { withAgency } from "@/db/with-agency";
import { requireMember } from "@/lib/auth";
import { aiLimitError } from "@/lib/ai/usage";
import { isUuid } from "@/lib/mpc/queries";
import { can } from "@/lib/permissions";
import { getSettings } from "@/lib/settings/get";
import { PER_MPC_TARGET } from "./allocate";
import { localDate, PREVIEW_LIMITS } from "./run";
import { runResearchTick } from "./tick";

export type PreviewResult = { ok: true; runId: string } | { ok: false; error: string };

const NOT_FOUND = "MPC not found.";
const NOT_YOURS = "You can only preview research for your own MPCs.";
const NOT_READY = "Only an active or paused MPC with a role and location can be previewed.";
const MPC_LIMIT = "This MPC already had a research preview today. Try again tomorrow.";
const AGENCY_LIMIT = `Your agency has used today's ${PREVIEW_LIMITS.perAgencyPerDay} research previews. Try again tomorrow.`;

/** Leaves 30 seconds of the function's time for the step in flight, like the cron route. */
const TICK_MS = 270_000;

const fail = (error: string): { ok: false; error: string } => ({ ok: false, error });

/**
 * Starts a preview run for one MPC: discovery, free checks and the free decision maker search, with
 * no paid email lookup and no capacity limit. Its prospects are never drafted. The MPC's owner or a
 * manager may start one, once per MPC per day and up to PREVIEW_LIMITS.perAgencyPerDay per agency.
 */
export async function startPreviewRun(mpcId: string): Promise<PreviewResult> {
  const member = await requireMember();
  if (!isUuid(mpcId)) return fail(NOT_FOUND);
  const [mpc] = await withAgency(member.agencyId, (tx) =>
    tx
      .select({ ownerUserId: mpcs.ownerUserId, status: mpcs.status, headlineRole: mpcs.headlineRole, location: mpcs.location })
      .from(mpcs)
      .where(eq(mpcs.id, mpcId)),
  );
  if (!mpc) return fail(NOT_FOUND);
  if (!can(member, "research.preview", { ownerUserId: mpc.ownerUserId })) return fail(NOT_YOURS);
  if ((mpc.status !== "active" && mpc.status !== "paused") || !mpc.headlineRole || !mpc.location) return fail(NOT_READY);
  const limited = await aiLimitError(member);
  if (limited) return fail(limited);

  const settings = await getSettings(member.agencyId);
  const runDate = localDate(new Date(), settings.timeZone);
  const result = await withAgency(member.agencyId, async (tx): Promise<PreviewResult> => {
    // Serializes previews per agency so two clicks cannot both pass the limits below.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`research-preview:${member.agencyId}`}))`);
    const [agencyCount] = await tx
      .select({ n: count() })
      .from(researchRuns)
      .where(and(eq(researchRuns.kind, "preview"), eq(researchRuns.runDate, runDate)));
    if ((agencyCount?.n ?? 0) >= PREVIEW_LIMITS.perAgencyPerDay) return fail(AGENCY_LIMIT);
    const [mpcCount] = await tx
      .select({ n: count() })
      .from(researchRunMpcs)
      .innerJoin(researchRuns, eq(researchRuns.id, researchRunMpcs.runId))
      .where(and(eq(researchRuns.kind, "preview"), eq(researchRuns.runDate, runDate), eq(researchRunMpcs.mpcId, mpcId)));
    if ((mpcCount?.n ?? 0) >= PREVIEW_LIMITS.perMpcPerDay) return fail(MPC_LIMIT);

    const [run] = await tx
      .insert(researchRuns)
      .values({ agencyId: member.agencyId, kind: "preview", runDate, paidLookups: false, startedBy: member.userId })
      .returning({ id: researchRuns.id });
    await tx.insert(researchRunMpcs).values({
      agencyId: member.agencyId,
      runId: run!.id,
      mpcId,
      ownerUserId: mpc.ownerUserId,
      target: PER_MPC_TARGET,
    });
    return { ok: true, runId: run!.id };
  });
  if (!result.ok) return result;
  // Work starts right away instead of waiting up to 5 minutes for the cron tick.
  after(async () => {
    try {
      await runResearchTick(Date.now() + TICK_MS);
    } catch {
      // The cron tick picks the preview up within 5 minutes.
      console.warn("Research tick after a preview failed");
    }
  });
  revalidatePath(`/mpcs/${mpcId}`);
  return result;
}
