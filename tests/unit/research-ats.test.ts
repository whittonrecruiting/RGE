import { afterEach, describe, expect, test } from "vitest";
import { eq } from "drizzle-orm";
import ghFixture from "../fixtures/research/ats-greenhouse.json";
import leverFixture from "../fixtures/research/ats-lever.json";
import ashbyFixture from "../fixtures/research/ats-ashby.json";
import workdayFixture from "../fixtures/research/ats-workday.json";
import { companies, postings } from "@/db/schema";
import { withAgency } from "@/db/with-agency";
import { detectAts } from "@/lib/research/ats/detect";
import { checkPosting, PAGE_MAX_BYTES, upsertPosting, type CheckedPosting } from "@/lib/research/postings";
import { createTestDb, seedAgencies } from "../helpers/test-db";

const NOW = new Date("2026-12-01T12:00:00Z");

type Call = { url: string; method: string; body: string | undefined };

function fakeFetch(routes: Record<string, () => Response>, calls: Call[] = []): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, method: init?.method ?? "GET", body: init?.body as string | undefined });
    const route = routes[url];
    return route ? route() : new Response("not found", { status: 404 });
  }) as typeof fetch;
}

const json = (v: unknown, status = 200) => () =>
  new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });

describe("detectAts", () => {
  test("recognizes each board URL and rejects look-alikes", () => {
    expect(detectAts("https://boards.greenhouse.io/examplelaw/jobs/4001001")).toEqual({
      ats: "greenhouse",
      board: "examplelaw",
      jobId: "4001001",
    });
    expect(detectAts("https://job-boards.greenhouse.io/examplelaw/jobs/4001001?gh_src=x")).toMatchObject({
      ats: "greenhouse",
      jobId: "4001001",
    });
    expect(detectAts("https://jobs.lever.co/examplecorp/abc-123")).toEqual({
      ats: "lever",
      board: "examplecorp",
      jobId: "abc-123",
    });
    expect(detectAts("https://jobs.ashbyhq.com/examplefin/b2a1")).toEqual({
      ats: "ashby",
      board: "examplefin",
      jobId: "b2a1",
    });
    expect(
      detectAts("https://acme.wd5.myworkdayjobs.com/en-US/Careers/job/Phoenix-AZ/Tax-Manager_R-10045"),
    ).toEqual({
      ats: "workday",
      board: "acme",
      jobId: "R-10045",
      host: "acme.wd5.myworkdayjobs.com",
      site: "Careers",
    });
    expect(detectAts("https://acme.wd1.myworkdayjobs.com/Careers/job/Remote/Analyst_R-9")).toMatchObject({
      site: "Careers",
      jobId: "R-9",
    });

    for (const bad of [
      "https://greenhouse.io.example.com/examplelaw/jobs/1",
      "https://boards.greenhouse.io.example.com/examplelaw/jobs/1",
      "https://evil-jobs.lever.co.example.net/x/1",
      "https://example.com/jobs.lever.co/x/1",
      "https://acme.wd5.myworkdayjobs.com.example.com/Careers/job/x/y_1",
      "https://myworkdayjobs.com/Careers/job/x/y_1",
      "https://www.example.com/careers/1",
      "not a url",
      "ftp://boards.greenhouse.io/x/jobs/1",
    ]) {
      expect(detectAts(bad), bad).toBeNull();
    }
  });
});

describe("checkPosting", () => {
  const ghUrl = "https://boards.greenhouse.io/examplelaw/jobs/4001001";
  const ghApi = "https://boards-api.greenhouse.io/v1/boards/examplelaw/jobs/4001001";

  test("greenhouse job present on the board is live with dates", async () => {
    const r = await checkPosting(
      { url: ghUrl, title: null, companyDomain: "examplelaw.example.com" },
      { fetchImpl: fakeFetch({ [ghApi]: json(ghFixture) }), now: NOW },
    );
    expect(r).toMatchObject({ source: "greenhouse", live: true, confirmed: true, title: "Senior Litigation Associate" });
    expect(r.job?.id).toBe("4001001");
    expect(r.job?.firstPublishedAt?.toISOString()).toBe("2026-10-20T19:00:00.000Z");
    expect(r.job?.updatedAt?.toISOString()).toBe("2026-11-30T13:30:00.000Z");
  });

  test("greenhouse 404 is confirmed not live and is not a failed check", async () => {
    const r = await checkPosting(
      { url: ghUrl, title: "T", companyDomain: "examplelaw.example.com" },
      { fetchImpl: fakeFetch({}), now: NOW },
    );
    expect(r).toMatchObject({ source: "greenhouse", live: false, confirmed: false, job: null });
    expect(r.checkFailed).toBeUndefined();
  });

  test("a 503 sets checkFailed", async () => {
    const r = await checkPosting(
      { url: ghUrl, title: "T", companyDomain: "examplelaw.example.com" },
      { fetchImpl: fakeFetch({ [ghApi]: () => new Response("x", { status: 503 }) }), now: NOW },
    );
    expect(r).toMatchObject({ live: false, confirmed: false, checkFailed: true });
  });

  test("lever job missing from the board is not live", async () => {
    const r = await checkPosting(
      { url: "https://jobs.lever.co/examplecorp/7c1f0a3e-1111-4a2b-9c3d-999999999999", title: "Counsel", companyDomain: "examplecorp.example.com" },
      { fetchImpl: fakeFetch({ "https://api.lever.co/v0/postings/examplecorp?mode=json": json(leverFixture) }), now: NOW },
    );
    expect(r).toMatchObject({ source: "lever", live: false, confirmed: false, job: null });
  });

  test("lever job present reads created date and yearly salary", async () => {
    const r = await checkPosting(
      { url: "https://jobs.lever.co/examplecorp/7c1f0a3e-1111-4a2b-9c3d-000000000001", title: null, companyDomain: "examplecorp.example.com" },
      { fetchImpl: fakeFetch({ "https://api.lever.co/v0/postings/examplecorp?mode=json": json(leverFixture) }), now: NOW },
    );
    expect(r.live).toBe(true);
    expect(r.job).toMatchObject({ salaryMin: 150000, salaryMax: 190000 });
    expect(r.job?.firstPublishedAt?.getTime()).toBe(1761000000000);
  });

  test("ashby compensation becomes salary min and max", async () => {
    const r = await checkPosting(
      { url: "https://jobs.ashbyhq.com/examplefin/b2a1c3d4-0000-4000-8000-0000000000aa", title: null, companyDomain: "examplefin.example.com" },
      {
        fetchImpl: fakeFetch({
          "https://api.ashbyhq.com/posting-api/job-board/examplefin?includeCompensation=true": json(ashbyFixture),
        }),
        now: NOW,
      },
    );
    expect(r).toMatchObject({ source: "ashby", live: true, confirmed: true });
    expect(r.job).toMatchObject({ salaryMin: 180000, salaryMax: 220000 });
    expect(r.job?.firstPublishedAt).toBeNull();
    expect(r.job?.updatedAt?.toISOString()).toBe("2026-11-02T14:00:00.000Z");
  });

  test("ashby without a job id matches on the jobUrl tail and rounds salary", async () => {
    const board = {
      jobs: [
        {
          title: "Controller",
          jobUrl: "https://jobs.ashbyhq.com/examplefin/abc-123?src=x",
          publishedAt: "2026-11-02T14:00:00.000+00:00",
          compensation: { summaryComponents: [{ compensationType: "Salary", interval: "1 YEAR", minValue: 150000.4, maxValue: 180000.6 }] },
        },
      ],
    };
    const r = await checkPosting(
      { url: "https://jobs.ashbyhq.com/examplefin/abc-123", title: null, companyDomain: "examplefin.example.com" },
      {
        fetchImpl: fakeFetch({
          "https://api.ashbyhq.com/posting-api/job-board/examplefin?includeCompensation=true": json(board),
        }),
        now: NOW,
      },
    );
    expect(r.live).toBe(true);
    expect(r.job).toMatchObject({ id: "abc-123", salaryMin: 150000, salaryMax: 180001 });
  });

  test("workday posts the title search and matches the job by id", async () => {
    const calls: Call[] = [];
    const url = "https://acme.wd5.myworkdayjobs.com/en-US/Careers/job/Phoenix-AZ/Tax-Manager_R-10045";
    const r = await checkPosting(
      { url, title: "Tax Manager", companyDomain: "acme.example.com" },
      {
        fetchImpl: fakeFetch({ "https://acme.wd5.myworkdayjobs.com/wday/cxs/acme/Careers/jobs": json(workdayFixture) }, calls),
        now: NOW,
      },
    );
    expect(r).toMatchObject({ source: "workday", live: true, confirmed: true });
    expect(r.job?.id).toBe("R-10045");
    expect(r.job?.firstPublishedAt).toBeInstanceOf(Date);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.method).toBe("POST");
    expect(JSON.parse(calls[0]!.body!)).toEqual({ limit: 20, offset: 0, searchText: "Tax Manager" });
  });

  test("a job on the company's own site is confirmed when a 200 page names the posting", async () => {
    const url = "https://www.examplefirm.example.com/careers/associate";
    const ok = await checkPosting(
      { url, title: "Senior  Litigation Associate", companyDomain: "examplefirm.example.com" },
      { fetchImpl: fakeFetch({ [url]: () => new Response("<html><h1>SENIOR litigation\n<span>Associate</span></h1></html>", { status: 200 }) }), now: NOW },
    );
    expect(ok).toMatchObject({ source: "company_site", live: true, confirmed: true });
    const gone = await checkPosting(
      { url, title: "Associate", companyDomain: "examplefirm.example.com" },
      { fetchImpl: fakeFetch({}), now: NOW },
    );
    expect(gone).toMatchObject({ source: "company_site", live: false, confirmed: false });
  });

  test("a company-site redirect to another path is unconfirmed", async () => {
    const url = "https://www.examplefirm.example.com/careers/associate";
    for (const status of [301, 302]) {
      const r = await checkPosting(
        { url, title: "Associate", companyDomain: "examplefirm.example.com" },
        {
          fetchImpl: fakeFetch({
            [url]: () => new Response(null, { status, headers: { location: "https://www.examplefirm.example.com/careers" } }),
          }),
          now: NOW,
        },
      );
      expect(r).toMatchObject({ source: "company_site", live: false, confirmed: false });
    }
  });

  test("a company-site 503 or 429 sets checkFailed, a 404 or 410 does not", async () => {
    const url = "https://www.examplefirm.example.com/careers/associate";
    const run = (status: number) =>
      checkPosting(
        { url, title: "Associate", companyDomain: "examplefirm.example.com" },
        { fetchImpl: fakeFetch({ [url]: () => new Response("x", { status }) }), now: NOW },
      );
    for (const s of [503, 429]) expect(await run(s)).toMatchObject({ live: false, confirmed: false, checkFailed: true });
    for (const s of [404, 410, 403]) expect((await run(s)).checkFailed).toBeUndefined();
  });

  test("aggregator urls are never confirmed", async () => {
    const calls: Call[] = [];
    const r = await checkPosting(
      { url: "https://www.jobs-example.net/listing/123", title: "Associate", companyDomain: "examplefirm.example.com" },
      { fetchImpl: fakeFetch({}, calls), now: NOW },
    );
    expect(r).toMatchObject({ source: "aggregator", confirmed: false, job: null });
    expect(calls).toHaveLength(0);
  });

  test("a board fetch failure returns live false, confirmed false, and does not throw", async () => {
    const throwing = (async () => {
      throw new Error("socket hang up");
    }) as typeof fetch;
    const r1 = await checkPosting({ url: ghUrl, title: "T", companyDomain: "examplelaw.example.com" }, { fetchImpl: throwing, now: NOW });
    expect(r1).toMatchObject({ source: "greenhouse", live: false, confirmed: false, job: null });
    const r2 = await checkPosting(
      { url: ghUrl, title: "T", companyDomain: "examplelaw.example.com" },
      { fetchImpl: fakeFetch({ [ghApi]: () => new Response("oops", { status: 503 }) }), now: NOW },
    );
    expect(r2).toMatchObject({ live: false, confirmed: false });
    const r3 = await checkPosting(
      { url: ghUrl, title: "T", companyDomain: "examplelaw.example.com" },
      { fetchImpl: fakeFetch({ [ghApi]: () => new Response("<html>", { status: 200 }) }), now: NOW },
    );
    expect(r3).toMatchObject({ live: false, confirmed: false });
    const r4 = await checkPosting(
      { url: ghUrl, title: "T", companyDomain: "examplelaw.example.com" },
      { fetchImpl: fakeFetch({ [ghApi]: json({ unexpected: true }) }), now: NOW },
    );
    expect(r4).toMatchObject({ live: false, confirmed: false });
  });
});

let close: (() => Promise<void>) | undefined;
afterEach(async () => {
  await close?.();
  close = undefined;
});

describe("upsertPosting", () => {
  const checked = (over: Partial<CheckedPosting> & { published?: Date | null; updated?: Date | null } = {}): CheckedPosting => ({
    url: "https://boards.greenhouse.io/examplelaw/jobs/4001001",
    title: "Senior Litigation Associate",
    source: "greenhouse",
    live: true,
    confirmed: true,
    job: {
      id: "4001001",
      title: "Senior Litigation Associate",
      url: "https://boards.greenhouse.io/examplelaw/jobs/4001001",
      firstPublishedAt: over.published === undefined ? new Date("2026-10-20T19:00:00Z") : over.published,
      updatedAt: over.updated === undefined ? new Date("2026-11-30T13:30:00Z") : over.updated,
      salaryMin: null,
      salaryMax: null,
    },
    ...over,
  });

  async function setup() {
    const t = await createTestDb();
    close = t.close;
    const [a] = await seedAgencies(t.db, 1);
    const companyId = await withAgency(a!.id, async (tx) => {
      const [c] = await tx.insert(companies).values({ agencyId: a!.id, name: "Example Law" }).returning({ id: companies.id });
      return c!.id;
    });
    return { agencyId: a!.id, companyId };
  }

  test("keeps the first published date on re-check", async () => {
    const { agencyId, companyId } = await setup();
    const first = await withAgency(agencyId, (tx) => upsertPosting(tx, agencyId, companyId, checked()));
    expect(first.isNew).toBe(true);
    const second = await withAgency(agencyId, (tx) =>
      upsertPosting(tx, agencyId, companyId, checked({ published: new Date("2026-11-25T00:00:00Z") })),
    );
    expect(second).toEqual({ postingId: first.postingId, isNew: false });
    await withAgency(agencyId, async (tx) => {
      const rows = await tx.select().from(postings).where(eq(postings.id, first.postingId));
      expect(rows).toHaveLength(1);
      expect(rows[0]!.firstPublishedAt?.toISOString()).toBe("2026-10-20T19:00:00.000Z");
      expect(rows[0]!.live).toBe(true);
      expect(rows[0]!.lastSeenLiveAt).not.toBeNull();
    });
  });

  test("a failed check keeps the stored live value and title", async () => {
    const { agencyId, companyId } = await setup();
    const first = await withAgency(agencyId, (tx) => upsertPosting(tx, agencyId, companyId, checked()));
    await withAgency(agencyId, (tx) =>
      upsertPosting(tx, agencyId, companyId, {
        ...checked(),
        title: "Caller Title",
        live: false,
        confirmed: false,
        job: null,
        checkFailed: true,
      }),
    );
    await withAgency(agencyId, async (tx) => {
      const [row] = await tx.select().from(postings).where(eq(postings.id, first.postingId));
      expect(row!.live).toBe(true);
      expect(row!.title).toBe("Senior Litigation Associate");
    });
  });

  test("a company-site 200 that does not name the posting (an SPA shell or soft 404) is unconfirmed, not failed", async () => {
    const url = "https://www.examplefirm.example.com/careers/associate";
    const shell = () => new Response('<html><div id="root"></div><script src="/app.js"></script></html>', { status: 200 });
    const spa = await checkPosting({ url, title: "Associate", companyDomain: "examplefirm.example.com" }, { fetchImpl: fakeFetch({ [url]: shell }), now: NOW });
    expect(spa).toMatchObject({ source: "company_site", live: false, confirmed: false });
    expect(spa.checkFailed).toBeUndefined();
    const noTitle = await checkPosting(
      { url, title: null, companyDomain: "examplefirm.example.com" },
      { fetchImpl: fakeFetch({ [url]: () => new Response("<h1>Associate</h1>", { status: 200 }) }), now: NOW },
    );
    expect(noTitle).toMatchObject({ source: "company_site", live: false, confirmed: false });
    expect(noTitle.checkFailed).toBeUndefined();
  });

  test("a company-site title matches whole words only, and a title that normalizes to nothing is unconfirmed", async () => {
    const url = "https://www.examplefirm.example.com/careers/counsel";
    const page = (body: string) => fakeFetch({ [url]: () => new Response(body, { status: 200 }) });
    const check = (title: string, body: string) => checkPosting({ url, title, companyDomain: "examplefirm.example.com" }, { fetchImpl: page(body), now: NOW });
    const partial = await check("Counsel", "<p>Our counseling services</p>");
    expect(partial).toMatchObject({ live: false, confirmed: false });
    expect(partial.checkFailed).toBeUndefined();
    expect(await check("Counsel", "<h1>Counsel</h1><p>Our counseling services</p>")).toMatchObject({ live: true, confirmed: true });
    expect(await check("Counsel (Litigation)", "<h1>Senior Counsel (Litigation), Phoenix</h1>")).toMatchObject({ live: true, confirmed: true });
    const empty = await check("<b> </b>", "<b> </b><h1>Counsel</h1>");
    expect(empty).toMatchObject({ live: false, confirmed: false });
    expect(empty.checkFailed).toBeUndefined();
  });

  test("a company-site page is read only up to PAGE_MAX_BYTES when looking for the title", async () => {
    const url = "https://www.examplefirm.example.com/careers/associate";
    const late = () => new Response(`<html>${"x".repeat(PAGE_MAX_BYTES)}<h1>Associate</h1></html>`, { status: 200 });
    const r = await checkPosting({ url, title: "Associate", companyDomain: "examplefirm.example.com" }, { fetchImpl: fakeFetch({ [url]: late }), now: NOW });
    expect(r).toMatchObject({ live: false, confirmed: false });
  });

  test("a company-site 503 keeps the stored live value", async () => {
    const { agencyId, companyId } = await setup();
    const url = "https://www.examplefirm.example.com/careers/associate";
    const live = await checkPosting(
      { url, title: "Associate", companyDomain: "examplefirm.example.com" },
      { fetchImpl: fakeFetch({ [url]: () => new Response("<h1>Associate</h1>", { status: 200 }) }), now: NOW },
    );
    const first = await withAgency(agencyId, (tx) => upsertPosting(tx, agencyId, companyId, live));
    const down = await checkPosting(
      { url, title: "Associate", companyDomain: "examplefirm.example.com" },
      { fetchImpl: fakeFetch({ [url]: () => new Response("x", { status: 503 }) }), now: NOW },
    );
    await withAgency(agencyId, (tx) => upsertPosting(tx, agencyId, companyId, down));
    await withAgency(agencyId, async (tx) => {
      const [row] = await tx.select().from(postings).where(eq(postings.id, first.postingId));
      expect(row!.live).toBe(true);
    });
  });

  test("a posting that goes missing is marked not live and keeps its last seen date", async () => {
    const { agencyId, companyId } = await setup();
    const first = await withAgency(agencyId, (tx) => upsertPosting(tx, agencyId, companyId, checked()));
    const seen = await withAgency(agencyId, async (tx) => (await tx.select().from(postings))[0]!.lastSeenLiveAt);
    await withAgency(agencyId, (tx) =>
      upsertPosting(tx, agencyId, companyId, { ...checked(), live: false, confirmed: false, job: null }),
    );
    await withAgency(agencyId, async (tx) => {
      const [row] = await tx.select().from(postings).where(eq(postings.id, first.postingId));
      expect(row!.live).toBe(false);
      expect(row!.lastSeenLiveAt?.getTime()).toBe(seen!.getTime());
      expect(row!.firstPublishedAt?.toISOString()).toBe("2026-10-20T19:00:00.000Z");
      expect(row!.title).toBe("Senior Litigation Associate");
    });
  });
});
