"use server";

import { eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { integrationConnections } from "@/db/schema";
import { withAgency } from "@/db/with-agency";
import { requireMember } from "@/lib/auth";
import { encryptToken, tokenKeyConfigured } from "@/lib/google/crypto";
import { can } from "@/lib/permissions";
import { apolloApi } from "./client";
import { APOLLO_PROVIDER, loadApolloKey, markApolloFailing, markApolloOk } from "./connection";

type Result = { ok: true } | { ok: false; error: string };

const NO_PERMISSION = "You do not have permission to manage integrations.";
const REJECTED = "Apollo rejected this key. Check it and try again.";
const UNREACHABLE = "Apollo could not be reached. Try again.";
const NOT_SET_UP = "Key storage is not set up on this server.";
const FAILING_REASON = "Apollo rejected the saved key";
const fail = (error: string): Result => ({ ok: false, error });

/** Checks the key with Apollo first, then stores it encrypted. The key is never returned or logged. */
export async function saveApolloKey(key: string): Promise<Result> {
  const member = await requireMember();
  if (!can(member, "integration.manage")) return fail(NO_PERMISSION);
  const trimmed = typeof key === "string" ? key.trim() : "";
  if (!trimmed) return fail("Enter your Apollo API key.");
  if (trimmed.length > 200) return fail(REJECTED);
  if (!tokenKeyConfigured()) return fail(NOT_SET_UP);

  let healthy: boolean;
  try {
    healthy = await apolloApi().authHealth(trimmed);
  } catch {
    return fail(UNREACHABLE);
  }
  if (!healthy) return fail(REJECTED);

  const values = {
    secretEnc: encryptToken(trimmed),
    secretHint: trimmed.slice(-4),
    status: "ok" as const,
    lastError: null,
    lastCheckedAt: new Date(),
    connectedBy: member.userId,
    updatedAt: new Date(),
  };
  await withAgency(member.agencyId, (tx) =>
    tx
      .insert(integrationConnections)
      .values({ agencyId: member.agencyId, provider: APOLLO_PROVIDER, ...values })
      .onConflictDoUpdate({ target: [integrationConnections.agencyId, integrationConnections.provider], set: values }),
  );
  revalidatePath("/settings");
  return { ok: true };
}

/** Re-checks the stored key and records the result. */
export async function testApolloKey(): Promise<Result> {
  const member = await requireMember();
  if (!can(member, "integration.manage")) return fail(NO_PERMISSION);
  let stored: { key: string } | null;
  try {
    stored = await withAgency(member.agencyId, (tx) => loadApolloKey(tx));
  } catch {
    return fail(NOT_SET_UP);
  }
  if (!stored) return fail("No Apollo key is connected.");

  let healthy: boolean;
  try {
    healthy = await apolloApi().authHealth(stored.key);
  } catch {
    return fail(UNREACHABLE);
  }
  await withAgency(member.agencyId, (tx) => (healthy ? markApolloOk(tx) : markApolloFailing(tx, FAILING_REASON)));
  revalidatePath("/settings");
  return healthy ? { ok: true } : fail(REJECTED);
}

/** Deletes the stored key. Research falls back to free checks only. */
export async function removeApolloKey(): Promise<Result> {
  const member = await requireMember();
  if (!can(member, "integration.manage")) return fail(NO_PERMISSION);
  await withAgency(member.agencyId, (tx) =>
    tx.delete(integrationConnections).where(eq(integrationConnections.provider, APOLLO_PROVIDER)),
  );
  revalidatePath("/settings");
  return { ok: true };
}
