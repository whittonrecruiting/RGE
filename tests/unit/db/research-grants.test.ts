import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { integrationConnections, providerUsage, researchLog, researchRuns } from "@/db/schema";
import { withAgency } from "@/db/with-agency";
import { createTestDb, seedAgencies } from "../../helpers/test-db";

let close: (() => Promise<void>) | undefined;
afterEach(async () => {
  await close?.();
  close = undefined;
});

// Drizzle wraps driver errors ("Failed query: ..."); the Postgres message is on the cause.
const rejectsWith = (p: Promise<unknown>, re: RegExp) =>
  expect(p).rejects.toSatisfy((e: unknown) => re.test(String((e as { cause?: { message?: string } }).cause?.message ?? e)));

async function setup() {
  const t = await createTestDb();
  close = t.close;
  const [a] = await seedAgencies(t.db, 1);
  return { a };
}

describe("research grants", () => {
  test("research_log and provider_usage reject UPDATE and DELETE for rge_app", async () => {
    const { a } = await setup();
    await withAgency(a.id, async (tx) => {
      const [run] = await tx.insert(researchRuns).values({ agencyId: a.id, kind: "daily", runDate: "2026-12-01" }).returning();
      await tx.insert(researchLog).values({ agencyId: a.id, runId: run.id, step: "discover" });
      await tx.insert(providerUsage).values({ agencyId: a.id, userId: a.recruiterId, runId: run.id, provider: "apollo", operation: "match", credits: 1 });
    });
    // Each attempt runs in its own transaction: a permission error aborts the transaction.
    await rejectsWith(withAgency(a.id, (tx) => tx.update(researchLog).set({ step: "x" })), /permission denied/);
    await rejectsWith(withAgency(a.id, (tx) => tx.delete(researchLog)), /permission denied/);
    await rejectsWith(withAgency(a.id, (tx) => tx.update(providerUsage).set({ credits: 0 })), /permission denied/);
    await rejectsWith(withAgency(a.id, (tx) => tx.delete(providerUsage)), /permission denied/);
    expect(await withAgency(a.id, (tx) => tx.select().from(researchLog))).toHaveLength(1);
    expect(await withAgency(a.id, (tx) => tx.select().from(providerUsage))).toHaveLength(1);
  });

  test("only integration_connections allows DELETE among the research tables", async () => {
    const { a } = await setup();
    await withAgency(a.id, (tx) =>
      tx.insert(integrationConnections).values({ agencyId: a.id, provider: "apollo", secretEnc: "enc", secretHint: "...abcd", connectedBy: a.ownerId }),
    );
    await withAgency(a.id, (tx) => tx.update(integrationConnections).set({ status: "failing", lastError: "x" }));
    await withAgency(a.id, async (tx) => {
      await tx.insert(researchRuns).values({ agencyId: a.id, kind: "daily", runDate: "2026-12-01" });
      await tx.update(researchRuns).set({ status: "done" });
    });
    await rejectsWith(withAgency(a.id, (tx) => tx.delete(researchRuns)), /permission denied/);
    expect(await withAgency(a.id, (tx) => tx.delete(integrationConnections).returning())).toHaveLength(1);
  });

  test("daily runs are unique per agency and local date, previews are not", async () => {
    const { a } = await setup();
    const run = (kind: "daily" | "preview", runDate: string) =>
      withAgency(a.id, (tx) => tx.insert(researchRuns).values({ agencyId: a.id, kind, runDate, paidLookups: kind === "daily" }));
    await run("daily", "2026-12-01");
    await rejectsWith(run("daily", "2026-12-01"), /duplicate key|unique/);
    await run("daily", "2026-12-02");
    await run("preview", "2026-12-01");
    await run("preview", "2026-12-01");
    expect(await withAgency(a.id, (tx) => tx.select().from(researchRuns))).toHaveLength(4);
  });

  test("a preview run can never pay for lookups", async () => {
    const { a } = await setup();
    await rejectsWith(
      withAgency(a.id, (tx) => tx.insert(researchRuns).values({ agencyId: a.id, kind: "preview", runDate: "2026-12-01", paidLookups: true })),
      /research_runs_preview_no_paid_lookups|check constraint/,
    );
    await withAgency(a.id, (tx) => tx.insert(researchRuns).values({ agencyId: a.id, kind: "preview", runDate: "2026-12-01", paidLookups: false }));
  });

  test("a preview run must be started by a member of the agency", async () => {
    const { a } = await setup();
    await rejectsWith(
      withAgency(a.id, (tx) =>
        tx.insert(researchRuns).values({
          agencyId: a.id,
          kind: "preview",
          runDate: "2026-12-01",
          paidLookups: false,
          startedBy: "00000000-0000-4000-8000-000000000000",
        }),
      ),
      /foreign key/,
    );
  });

  test("rls.sql equals the concatenation of the rls migrations", () => {
    const dir = join(process.cwd(), "drizzle");
    const normalize = (s: string) => s.replace(/\r\n/g, "\n").trim();
    const combined = readdirSync(dir)
      .filter((f) => /^\d{4}_rls.*\.sql$/.test(f))
      .sort()
      .map((f) => normalize(readFileSync(join(dir, f), "utf8")))
      .join("\n\n");
    expect(combined).toBe(normalize(readFileSync(join(process.cwd(), "src/db/rls.sql"), "utf8")));
  });
});
