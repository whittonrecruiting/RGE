import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { eq } from "drizzle-orm";
import { integrationConnections } from "@/db/schema";
import { withAgency } from "@/db/with-agency";
import { removeApolloKey, saveApolloKey, testApolloKey } from "@/lib/apollo/actions";
import { setTestApolloApi, type ApolloApi } from "@/lib/apollo/client";
import { getApolloConnectionView, loadApolloKey, markApolloFailing, markApolloOk } from "@/lib/apollo/connection";
import { asOwner, createTestDb, type TestDb } from "../helpers/test-db";
import { asMember, seedMembers, type MemberFixtures } from "../helpers/as-member";

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

const KEY = "apollo-live-key-abcd1234";
let db: TestDb;
let close: (() => Promise<void>) | undefined;
let f: MemberFixtures;
let healthy: boolean | "throw";
let seen: string[];
const savedKey = process.env.RGE_TOKEN_KEY;

const fake = (): ApolloApi => ({
  authHealth: async (k) => {
    seen.push(k);
    if (healthy === "throw") throw new Error("down");
    return healthy;
  },
  searchPeople: async () => [],
  matchPerson: async () => null,
});

beforeEach(async () => {
  process.env.RGE_TOKEN_KEY = randomBytes(32).toString("base64");
  const t = await createTestDb();
  db = t.db;
  close = t.close;
  f = await seedMembers(db);
  healthy = true;
  seen = [];
  setTestApolloApi(fake());
});
afterEach(async () => {
  setTestApolloApi(undefined);
  if (savedKey === undefined) delete process.env.RGE_TOKEN_KEY;
  else process.env.RGE_TOKEN_KEY = savedKey;
  await close?.();
  close = undefined;
});

const rows = () => asOwner(db, (tx) => tx.select().from(integrationConnections));

describe("apollo key actions", () => {
  test("a saved key is encrypted and never returned", async () => {
    expect(await asMember(f.owner, () => saveApolloKey(`  ${KEY}  `))).toEqual({ ok: true });
    expect(seen).toEqual([KEY]);
    const [row] = await rows();
    expect(row.secretEnc).not.toBe(KEY);
    expect(row.secretEnc).not.toContain(KEY);
    expect(row.secretHint).toBe("1234");
    expect(row.status).toBe("ok");
    expect(row.connectedBy).toBe(f.owner.userId);

    const view = await getApolloConnectionView(f.owner);
    expect(view).toEqual({ connected: true, hint: "1234", status: "ok", lastError: null });
    expect(JSON.stringify(view)).not.toContain(KEY);
    expect(await withAgency(f.owner.agencyId, (tx) => loadApolloKey(tx))).toEqual({ key: KEY, status: "ok" });
  });

  test("saveApolloKey rejects a key that fails auth health and stores nothing", async () => {
    healthy = false;
    const r = await asMember(f.owner, () => saveApolloKey(KEY));
    expect(r.ok).toBe(false);
    expect(JSON.stringify(r)).not.toContain(KEY);
    expect(await rows()).toHaveLength(0);
    healthy = "throw";
    const r2 = await asMember(f.owner, () => saveApolloKey(KEY));
    expect(r2.ok).toBe(false);
    expect(await rows()).toHaveLength(0);
  });

  test("saving again replaces the key and clears a failing status", async () => {
    await asMember(f.owner, () => saveApolloKey(KEY));
    await withAgency(f.owner.agencyId, (tx) => markApolloFailing(tx, "Apollo rejected the saved key"));
    expect((await getApolloConnectionView(f.owner)).status).toBe("failing");
    await asMember(f.admin, () => saveApolloKey("another-key-9999"));
    const all = await rows();
    expect(all).toHaveLength(1);
    expect(all[0].secretHint).toBe("9999");
    expect(all[0].status).toBe("ok");
    expect(all[0].lastError).toBeNull();
  });

  test("recruiters cannot save, test or remove keys", async () => {
    expect((await asMember(f.recA, () => saveApolloKey(KEY))).ok).toBe(false);
    expect(seen).toEqual([]);
    expect(await rows()).toHaveLength(0);
    await asMember(f.owner, () => saveApolloKey(KEY));
    expect((await asMember(f.recA, () => testApolloKey())).ok).toBe(false);
    expect((await asMember(f.recA, () => removeApolloKey())).ok).toBe(false);
    expect(await rows()).toHaveLength(1);
    expect(await getApolloConnectionView(f.recA)).toEqual({ connected: false, hint: null, status: null, lastError: null });
  });

  test("testApolloKey records ok or failing and removeApolloKey deletes the row", async () => {
    await asMember(f.owner, () => saveApolloKey(KEY));
    healthy = false;
    expect((await asMember(f.owner, () => testApolloKey())).ok).toBe(false);
    const failing = await getApolloConnectionView(f.owner);
    expect(failing.status).toBe("failing");
    expect(failing.lastError).toBeTruthy();
    expect(failing.lastError).not.toContain(KEY);
    healthy = true;
    expect(await asMember(f.owner, () => testApolloKey())).toEqual({ ok: true });
    expect((await getApolloConnectionView(f.owner)).status).toBe("ok");
    healthy = "throw";
    expect((await asMember(f.owner, () => testApolloKey())).ok).toBe(false);
    expect((await getApolloConnectionView(f.owner)).status).toBe("ok");

    expect(await asMember(f.owner, () => removeApolloKey())).toEqual({ ok: true });
    expect(await rows()).toHaveLength(0);
    expect(await withAgency(f.owner.agencyId, (tx) => loadApolloKey(tx))).toBeNull();
    expect((await asMember(f.owner, () => testApolloKey())).ok).toBe(false);
  });

  test("markApolloOk and markApolloFailing update the row", async () => {
    await asMember(f.owner, () => saveApolloKey(KEY));
    await withAgency(f.owner.agencyId, (tx) => markApolloFailing(tx, "Data provider key is failing"));
    const [a] = await asOwner(db, (tx) => tx.select().from(integrationConnections).where(eq(integrationConnections.provider, "apollo")));
    expect(a.status).toBe("failing");
    expect(a.lastError).toBe("Data provider key is failing");
    expect(a.lastCheckedAt).toBeInstanceOf(Date);
    await withAgency(f.owner.agencyId, (tx) => markApolloOk(tx));
    expect((await getApolloConnectionView(f.owner)).status).toBe("ok");
  });
});
