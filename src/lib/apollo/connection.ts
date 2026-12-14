import { eq } from "drizzle-orm";
import type { Tx } from "@/db/client";
import { integrationConnections } from "@/db/schema";
import { withAgency } from "@/db/with-agency";
import type { Member } from "@/lib/auth";
import { decryptToken } from "@/lib/google/crypto";
import { can } from "@/lib/permissions";

/** Server only. Takes a transaction from withAgency, which limits every query to one agency. */
export const APOLLO_PROVIDER = "apollo";

/** The decrypted Apollo key and its status, or null when the agency has not connected one. The key must never be logged or returned to a client. */
export async function loadApolloKey(tx: Tx): Promise<{ key: string; status: "ok" | "failing" } | null> {
  const [row] = await tx
    .select({ enc: integrationConnections.secretEnc, status: integrationConnections.status })
    .from(integrationConnections)
    .where(eq(integrationConnections.provider, APOLLO_PROVIDER));
  if (!row) return null;
  return { key: decryptToken(row.enc), status: row.status };
}

/** Marks the connection failing. The reason is stored and shown, so callers pass fixed text, never an upstream message that could carry the key. */
export async function markApolloFailing(tx: Tx, reason: string): Promise<void> {
  await tx
    .update(integrationConnections)
    .set({ status: "failing", lastError: reason.slice(0, 300), lastCheckedAt: new Date(), updatedAt: new Date() })
    .where(eq(integrationConnections.provider, APOLLO_PROVIDER));
}

export async function markApolloOk(tx: Tx): Promise<void> {
  await tx
    .update(integrationConnections)
    .set({ status: "ok", lastError: null, lastCheckedAt: new Date(), updatedAt: new Date() })
    .where(eq(integrationConnections.provider, APOLLO_PROVIDER));
}

export type ApolloConnectionView = {
  connected: boolean;
  /** Last 4 characters of the key. The key itself is never selected. */
  hint: string | null;
  status: "ok" | "failing" | null;
  lastError: string | null;
};

/** What Settings shows. Only the hint, status and last error; never the stored secret. */
export async function getApolloConnectionView(member: Member): Promise<ApolloConnectionView> {
  if (!can(member, "integration.manage")) return { connected: false, hint: null, status: null, lastError: null };
  const [row] = await withAgency(member.agencyId, (tx) =>
    tx
      .select({
        hint: integrationConnections.secretHint,
        status: integrationConnections.status,
        lastError: integrationConnections.lastError,
      })
      .from(integrationConnections)
      .where(eq(integrationConnections.provider, APOLLO_PROVIDER)),
  );
  if (!row) return { connected: false, hint: null, status: null, lastError: null };
  return { connected: true, hint: row.hint, status: row.status, lastError: row.lastError };
}
