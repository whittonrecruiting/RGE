import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { NextRequest } from "next/server";
import { GET } from "@/app/api/cron/drafting/route";
import { isPublicPath } from "@/lib/public-paths";
import { createTestDb, seedAgencies, type TestDb } from "../helpers/test-db";

let db: TestDb;
let close: (() => Promise<void>) | undefined;
const savedCron = process.env.CRON_SECRET;

beforeEach(async () => {
  const t = await createTestDb();
  db = t.db;
  close = t.close;
});

afterEach(async () => {
  await close?.();
  close = undefined;
  if (savedCron === undefined) delete process.env.CRON_SECRET;
  else process.env.CRON_SECRET = savedCron;
});

const call = (auth?: string) =>
  GET(new NextRequest("http://localhost:3000/api/cron/drafting", auth === undefined ? undefined : { headers: { authorization: auth } }));

describe("drafting cron route", () => {
  test("returns 401 without the secret and counts with it", async () => {
    await seedAgencies(db, 2);
    process.env.CRON_SECRET = "test-cron-secret";
    expect((await call()).status).toBe(401);
    expect((await call("Bearer wrong")).status).toBe(401);
    expect((await call("test-cron-secret")).status).toBe(401);
    const res = await call("Bearer test-cron-secret");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ agencies: 2, drafted: 0 });
    delete process.env.CRON_SECRET;
    expect((await call("Bearer undefined")).status).toBe(401);
  });

  test("/api/cron/drafting is public to the proxy", () => {
    expect(isPublicPath("/api/cron/drafting", "production")).toBe(true);
  });
});
