import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { aiUsage } from "@/db/schema";
import { withAgency } from "@/db/with-agency";
import { costUsd, defaultGenerate, MODELS, PRICES } from "@/lib/ai/models";
import { recordAiUsage, recordSystemAiUsage, recruiterMonthCostUsd, startOfLocalMonth } from "@/lib/ai/usage";
import { z } from "zod";
import { asOwner, createTestDb, type TestDb } from "../helpers/test-db";
import { seedMembers, type MemberFixtures } from "../helpers/as-member";

const provider = vi.hoisted(() => ({ ids: [] as string[], fail: true, text: vi.fn() }));
vi.mock("@ai-sdk/anthropic", () => ({
  anthropic: (id: string) => {
    provider.ids.push(id);
    if (provider.fail) throw new Error("stubbed provider");
    return { id };
  },
}));
vi.mock("ai", async (importOriginal) => ({ ...(await importOriginal<typeof import("ai")>()), generateText: provider.text }));

let db: TestDb;
let close: (() => Promise<void>) | undefined;
let f: MemberFixtures;

beforeEach(async () => {
  const t = await createTestDb();
  db = t.db;
  close = t.close;
  f = await seedMembers(db);
  provider.ids.length = 0;
  provider.fail = true;
  provider.text.mockReset();
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await close?.();
  close = undefined;
});

describe("costUsd", () => {
  test("prices input, output and web searches", () => {
    const prices = { ...PRICES, "claude-sonnet-5-5": { inputPerMTok: 3, outputPerMTok: 15 } };
    const usage = { inputTokens: 1_000_000, outputTokens: 100_000, webSearches: 5 };
    expect(costUsd("claude-sonnet-5-5", usage, prices)).toBeCloseTo(4.55, 10);
  });
});

describe("defaultGenerate", () => {
  test("uses the model it is given", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "test-key");
    await expect(defaultGenerate({ schema: z.object({}), system: "s", prompt: "p", model: MODELS.bulk })).rejects.toThrow();
    await expect(defaultGenerate({ schema: z.object({}), system: "s", prompt: "p" })).rejects.toThrow();
    expect(provider.ids).toEqual(["claude-haiku-5-5", MODELS.extract]);
  });
});

describe("defaultGenerate tool path", () => {
  test("reports usage and web searches summed over every step", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "test-key");
    provider.fail = false;
    const search = { toolName: "web_search" };
    provider.text.mockResolvedValue({
      output: { ok: true },
      // Last step only: what the old code read.
      usage: { inputTokens: 100, outputTokens: 10 },
      toolCalls: [search],
      totalUsage: { inputTokens: 1000, outputTokens: 250 },
      steps: [
        { toolCalls: [search, search] },
        { toolCalls: [search, { toolName: "other_tool" }] },
        { toolCalls: [] },
      ],
    });
    const onUsage = vi.fn();
    const out = await defaultGenerate({ schema: z.object({ ok: z.boolean() }), system: "s", prompt: "p", tools: { web_search: {} }, model: MODELS.discovery, onUsage });
    expect(out).toEqual({ ok: true });
    expect(onUsage).toHaveBeenCalledWith({ inputTokens: 1000, outputTokens: 250, webSearches: 3 });
  });
});

describe("defaultGenerate abort", () => {
  test("passes the abort signal to the model call and reports the finished steps' usage when it is aborted", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "test-key");
    provider.fail = false;
    provider.text.mockReset();
    provider.text.mockImplementation(async (opts: { abortSignal?: AbortSignal; onStepEnd?: (s: unknown) => void }) => {
      opts.onStepEnd?.({ usage: { inputTokens: 300, outputTokens: 40 }, toolCalls: [{ toolName: "web_search" }] });
      opts.onStepEnd?.({ usage: { inputTokens: 200, outputTokens: 10 }, toolCalls: [] });
      throw new DOMException("The operation was aborted", "AbortError");
    });
    const controller = new AbortController();
    const onUsage = vi.fn();
    await expect(
      defaultGenerate({ schema: z.object({}), system: "s", prompt: "p", tools: { web_search: {} }, model: MODELS.discovery, onUsage, abortSignal: controller.signal }),
    ).rejects.toThrow(/aborted/);
    expect(provider.text.mock.calls[0]![0].abortSignal).toBe(controller.signal);
    expect(onUsage).toHaveBeenCalledWith({ inputTokens: 500, outputTokens: 50, webSearches: 1 });
  });
});

describe("startOfLocalMonth", () => {
  test("is local midnight on the first, as a UTC instant", () => {
    expect(startOfLocalMonth(new Date("2026-12-14T12:00:00Z"), "America/Phoenix").toISOString()).toBe("2026-12-01T07:00:00.000Z");
    // New York in daylight time on 15 Oct, the 1st was also EDT (UTC-4).
    expect(startOfLocalMonth(new Date("2026-10-15T12:00:00Z"), "America/New_York").toISOString()).toBe("2026-10-01T04:00:00.000Z");
    // 15 Nov is EST (UTC-5) while the 1st (before the 1 Nov change) was EDT.
    expect(startOfLocalMonth(new Date("2026-11-15T12:00:00Z"), "America/New_York").toISOString()).toBe("2026-11-01T04:00:00.000Z");
    // Just after midnight UTC on 1 Jan is still December in Phoenix.
    expect(startOfLocalMonth(new Date("2027-01-01T03:00:00Z"), "America/Phoenix").toISOString()).toBe("2026-12-01T07:00:00.000Z");
  });
});

describe("recruiterMonthCostUsd", () => {
  test("counts only this user's rows in the local month", async () => {
    const now = new Date("2026-12-14T20:00:00Z");
    const row = (userId: string, createdAt: string) => ({
      agencyId: f.agency.id,
      userId,
      purpose: "extraction" as const,
      model: "claude-sonnet-5-5",
      inputTokens: 1_000_000,
      outputTokens: 0,
      webSearches: 0,
      createdAt: new Date(createdAt),
    });
    await asOwner(db, (tx) =>
      tx.insert(aiUsage).values([
        // 23:30 on 30 Nov in Phoenix (UTC-7) is 06:30 UTC on 1 Dec, which is in the previous local month.
        row(f.recA.userId, "2026-12-01T06:30:00Z"),
        // 00:30 on 1 Dec in Phoenix.
        row(f.recA.userId, "2026-12-01T07:30:00Z"),
        row(f.recB.userId, "2026-12-05T00:00:00Z"),
      ]),
    );
    const cost = await withAgency(f.agency.id, (tx) => recruiterMonthCostUsd(tx, f.recA.userId, now, "America/Phoenix"));
    expect(cost).toBeCloseTo(2, 10);
  });
});

describe("recording the model", () => {
  test("recordSystemAiUsage records the model and the billed user", async () => {
    await withAgency(f.agency.id, (tx) =>
      recordSystemAiUsage(tx, {
        agencyId: f.agency.id,
        userId: f.recA.userId,
        purpose: "research_contact",
        model: MODELS.bulk,
        usage: { inputTokens: 10, outputTokens: 5, webSearches: 1 },
      }),
    );
    const rows = await asOwner(db, (tx) => tx.select().from(aiUsage));
    expect(rows).toEqual([
      expect.objectContaining({ userId: f.recA.userId, purpose: "research_contact", model: "claude-haiku-5-5", inputTokens: 10, outputTokens: 5, webSearches: 1 }),
    ]);
  });

  test("recordAiUsage defaults to the extract model and records one it is given", async () => {
    await recordAiUsage(f.recA, "extraction");
    await recordAiUsage(f.recA, "research_discovery", undefined, MODELS.bulk);
    const rows = await asOwner(db, (tx) => tx.select().from(aiUsage));
    expect(rows.map((r) => r.model).sort()).toEqual(["claude-haiku-5-5", MODELS.extract].sort());
  });
});
