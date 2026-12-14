import { afterEach, describe, expect, test } from "vitest";
import { sql } from "drizzle-orm";
import { inboxes, memberships } from "@/db/schema";
import { withAgency } from "@/db/with-agency";
import { DEFAULT_SETTINGS } from "@/lib/settings-defaults";
import { PER_MPC_TARGET, allocate, assignOverlaps, capacityByOwner, type AllocMpc } from "@/lib/research/allocate";
import { asOwner, createTestDb, seedAgencies } from "../helpers/test-db";

let close: (() => Promise<void>) | undefined;
afterEach(async () => {
  await close?.();
  close = undefined;
});

const mpc = (mpcId: string, ownerUserId: string, overlapPriority = 0, day = 1): AllocMpc => ({
  mpcId,
  ownerUserId,
  overlapPriority,
  createdAt: new Date(Date.UTC(2026, 0, day)),
});

describe("allocate", () => {
  test("PER_MPC_TARGET is 10", () => {
    expect(PER_MPC_TARGET).toBe(10);
  });

  test("round-robin gives one each before any second", () => {
    const mpcs = [mpc("a", "u", 1), mpc("b", "u", 5), mpc("c", "u", 3), mpc("d", "u", 2), mpc("e", "u", 4)];
    const out = allocate(mpcs, new Map([["u", 3]]));
    expect(out.get("b")).toBe(1);
    expect(out.get("e")).toBe(1);
    expect(out.get("c")).toBe(1);
    expect(out.get("d")).toBe(0);
    expect(out.get("a")).toBe(0);
  });

  test("capacity 40 with 3 MPCs gives 10, 10, 10", () => {
    const out = allocate([mpc("a", "u"), mpc("b", "u"), mpc("c", "u")], new Map([["u", 40]]));
    expect([out.get("a"), out.get("b"), out.get("c")]).toEqual([10, 10, 10]);
  });

  test("capacity 25 with 3 MPCs gives 9, 8, 8 by priority", () => {
    const out = allocate([mpc("a", "u", 1), mpc("b", "u", 3), mpc("c", "u", 2)], new Map([["u", 25]]));
    expect(out.get("b")).toBe(9);
    expect(out.get("c")).toBe(8);
    expect(out.get("a")).toBe(8);
  });

  test("ties in priority go to the older MPC first", () => {
    const out = allocate([mpc("new", "u", 0, 5), mpc("old", "u", 0, 1)], new Map([["u", 1]]));
    expect(out.get("old")).toBe(1);
    expect(out.get("new")).toBe(0);
  });

  test("a custom per-MPC target caps each MPC", () => {
    const out = allocate([mpc("a", "u")], new Map([["u", 40]]), 4);
    expect(out.get("a")).toBe(4);
  });

  test("one recruiter's capacity never fills another recruiter's MPCs", () => {
    const out = allocate([mpc("a", "u1"), mpc("b", "u2")], new Map([["u1", 40]]));
    expect(out.get("a")).toBe(10);
    expect(out.get("b")).toBe(0);
  });

  test("zero capacity allocates nothing", () => {
    const out = allocate([mpc("a", "u"), mpc("b", "u")], new Map([["u", 0]]));
    expect([out.get("a"), out.get("b")]).toEqual([0, 0]);
    expect(allocate([mpc("a", "u")], new Map()).get("a")).toBe(0);
  });
});

describe("assignOverlaps", () => {
  test("the higher overlapPriority MPC wins a shared company, ties go to the older MPC", () => {
    const mpcs = [mpc("low", "u", 1, 1), mpc("high", "u", 5, 9), mpc("tieOld", "u", 2, 1), mpc("tieNew", "u", 2, 8)];
    const out = assignOverlaps(
      [
        { mpcId: "low", domain: "a.example.com" },
        { mpcId: "high", domain: "a.example.com" },
        { mpcId: "tieNew", domain: "b.example.com" },
        { mpcId: "tieOld", domain: "b.example.com" },
        { mpcId: "low", domain: "c.example.com" },
      ],
      mpcs,
    );
    expect(out.get("a.example.com")).toBe("high");
    expect(out.get("b.example.com")).toBe("tieOld");
    expect(out.get("c.example.com")).toBe("low");
  });

  test("domains compare case-insensitively", () => {
    const out = assignOverlaps(
      [
        { mpcId: "a", domain: "Acme.example.com" },
        { mpcId: "b", domain: "acme.example.com" },
      ],
      [mpc("a", "u", 0, 1), mpc("b", "u", 9, 2)],
    );
    expect(out.get("acme.example.com")).toBe("b");
  });
});

describe("capacityByOwner", () => {
  test("counts only connected inboxes of active members", async () => {
    const t = await createTestDb();
    close = t.close;
    const [a] = await seedAgencies(t.db, 1);
    await asOwner(t.db, async (tx) => {
      await tx
        .update(memberships)
        .set({ status: "removed" })
        .where(sql`${memberships.userId} = ${a!.recruiter2Id}`);
      const base = { agencyId: a!.id, backfillFrom: new Date("2026-01-01T00:00:00Z") };
      await tx.insert(inboxes).values([
        { ...base, userId: a!.recruiterId, email: "r1@example.com", status: "connected" },
        { ...base, userId: a!.recruiterId, email: "r2@example.com", status: "connected" },
        { ...base, userId: a!.recruiterId, email: "r3@example.com", status: "needs_reconnect" },
        { ...base, userId: a!.recruiterId, email: "r4@example.com", status: "disconnected" },
        { ...base, userId: a!.recruiter2Id, email: "gone@example.com", status: "connected" },
        { ...base, userId: a!.adminId, email: "admin@example.com", status: "connected" },
      ]);
    });
    const cap = await withAgency(a!.id, (tx) => capacityByOwner(tx, DEFAULT_SETTINGS));
    const per = DEFAULT_SETTINGS.newPitchCapPerInbox;
    expect(cap.get(a!.recruiterId)).toBe(2 * per);
    expect(cap.get(a!.adminId)).toBe(per);
    expect(cap.has(a!.recruiter2Id)).toBe(false);
    expect(cap.has(a!.ownerId)).toBe(false);
  });
});
