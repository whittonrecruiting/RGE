import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { NextRequest } from "next/server";
import { GET } from "@/app/api/cron/research/route";
import { cronAuthorized } from "@/lib/cron-auth";
import { isPublicPath } from "@/lib/public-paths";
import { createTestDb, seedAgencies, type TestDb } from "../helpers/test-db";

let db: TestDb;
let close: (() => Promise<void>) | undefined;
const savedCron = process.env.CRON_SECRET;

beforeEach(async () => {
  const t = await createTestDb();
  db = t.db;
  close = t.close;
  void db;
});

afterEach(async () => {
  await close?.();
  close = undefined;
  if (savedCron === undefined) delete process.env.CRON_SECRET;
  else process.env.CRON_SECRET = savedCron;
});

const call = (auth?: string) =>
  GET(new NextRequest("http://localhost:3000/api/cron/research", auth === undefined ? undefined : { headers: { authorization: auth } }));

describe("cron route", () => {
  test("cron route returns 401 without the secret and counts with it", async () => {
    await seedAgencies(db, 2);
    process.env.CRON_SECRET = "test-cron-secret";
    expect((await call()).status).toBe(401);
    expect((await call("Bearer wrong")).status).toBe(401);
    expect((await call("test-cron-secret")).status).toBe(401);
    const res = await call("Bearer test-cron-secret");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({ agencies: 2, steps: 0 });
    delete process.env.CRON_SECRET;
    expect((await call("Bearer undefined")).status).toBe(401);
    expect((await call("Bearer ")).status).toBe(401);
  });

  test("cronAuthorized is constant-time and never matches an unset secret", () => {
    delete process.env.CRON_SECRET;
    expect(cronAuthorized(null)).toBe(false);
    expect(cronAuthorized("Bearer ")).toBe(false);
    process.env.CRON_SECRET = "s3cret";
    expect(cronAuthorized("Bearer s3cret")).toBe(true);
    expect(cronAuthorized("Bearer s3cre")).toBe(false);
  });

  test("/api/cron/research is public to the proxy (the route checks CRON_SECRET itself)", () => {
    expect(isPublicPath("/api/cron/research", "production")).toBe(true);
  });
});
