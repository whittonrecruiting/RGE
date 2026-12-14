import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApolloError, apolloApi, createApolloApi, parseMatch, setTestApolloApi } from "@/lib/apollo/client";

const KEY = "apollo-secret-key-1234";
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const fixture = (name: string): unknown => JSON.parse(readFileSync(`tests/fixtures/research/${name}`, "utf8"));

let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  setTestApolloApi(undefined);
});

const query = { domain: "example.com", titles: ["Managing Partner"], seniorities: ["partner"], locations: ["Phoenix, Arizona, United States"], perPage: 10 };

describe("apollo client", () => {
  it("searchPeople sends x-api-key and the documented body", async () => {
    fetchMock.mockResolvedValue(json(200, fixture("apollo-search.json")));
    const people = await createApolloApi().searchPeople(KEY, query);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://api.apollo.io/api/v1/mixed_people/api_search");
    expect(init.method).toBe("POST");
    const headers = Object.fromEntries(Object.entries(init.headers as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]));
    expect(headers["x-api-key"]).toBe(KEY);
    expect(headers.authorization).toBeUndefined();
    expect(JSON.parse(init.body)).toEqual({
      q_organization_domains_list: ["example.com"],
      person_titles: ["Managing Partner"],
      person_seniorities: ["partner"],
      person_locations: ["Phoenix, Arizona, United States"],
      page: 1,
      per_page: 10,
    });
    expect(people).toEqual([
      { id: "p-example-1", firstName: "Pat", lastNameObfuscated: "Sa***e", title: "Managing Partner" },
      { id: "p-example-2", firstName: "Alex", lastNameObfuscated: "Sa***e", title: null },
    ]);
  });

  it("matchPerson never reveals personal email or phone", async () => {
    fetchMock.mockResolvedValue(json(200, fixture("apollo-match-no-flag.json")));
    await createApolloApi().matchPerson(KEY, { id: "p-example-3" });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://api.apollo.io/api/v1/people/match");
    const body = JSON.parse(init.body);
    expect(body).toMatchObject({
      id: "p-example-3",
      reveal_personal_emails: false,
      reveal_phone_number: false,
      run_waterfall_email: false,
      run_waterfall_phone: false,
    });
    await createApolloApi().matchPerson(KEY, { name: "Sam Sample", domain: "example.net" });
    const second = JSON.parse(fetchMock.mock.calls[1][1].body);
    expect(second).toMatchObject({ name: "Sam Sample", domain: "example.net", reveal_personal_emails: false, run_waterfall_email: false });
  });

  it("authHealth needs healthy and logged in, and calls the health URL with GET", async () => {
    fetchMock.mockResolvedValue(json(200, { healthy: true, is_logged_in: true }));
    expect(await createApolloApi().authHealth(KEY)).toBe(true);
    expect(fetchMock.mock.calls[0][0]).toBe("https://api.apollo.io/api/v1/auth/health");
    expect(fetchMock.mock.calls[0][1].method).toBe("GET");
    fetchMock.mockResolvedValue(json(200, { healthy: true, is_logged_in: false }));
    expect(await createApolloApi().authHealth(KEY)).toBe(false);
    fetchMock.mockResolvedValue(json(401, { error: "bad" }));
    expect(await createApolloApi().authHealth(KEY)).toBe(false);
  });

  it("401 becomes ApolloError unauthorized without the key in the message", async () => {
    fetchMock.mockResolvedValue(json(401, { error: `invalid key ${KEY}` }));
    const err = await createApolloApi().searchPeople(KEY, query).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(ApolloError);
    expect((err as ApolloError).kind).toBe("unauthorized");
    expect((err as ApolloError).status).toBe(401);
    expect((err as ApolloError).message).not.toContain(KEY);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("429 becomes rate_limited and 4xx is never retried", async () => {
    fetchMock.mockResolvedValue(json(429, {}));
    const err = await createApolloApi().matchPerson(KEY, { id: "x" }).then(() => null, (e: unknown) => e);
    expect((err as ApolloError).kind).toBe("rate_limited");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    fetchMock.mockReset();
    fetchMock.mockResolvedValue(json(422, {}));
    const bad = await createApolloApi().matchPerson(KEY, { id: "x" }).then(() => null, (e: unknown) => e);
    expect((bad as ApolloError).kind).toBe("bad_request");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("402, or a 4xx that says credits, becomes credits_exhausted without the body in the message", async () => {
    fetchMock.mockResolvedValue(json(402, {}));
    const paid = await createApolloApi().matchPerson(KEY, { id: "x" }).then(() => null, (e: unknown) => e);
    expect((paid as ApolloError).kind).toBe("credits_exhausted");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    fetchMock.mockReset();
    fetchMock.mockResolvedValue(json(422, { error: "You have insufficient credits to perform this action" }));
    const words = await createApolloApi().matchPerson(KEY, { id: "x" }).then(() => null, (e: unknown) => e);
    expect((words as ApolloError).kind).toBe("credits_exhausted");
    expect((words as ApolloError).message).toBe("Apollo people match failed: HTTP 422");
    fetchMock.mockReset();
    fetchMock.mockResolvedValue(json(403, { error: "Credits exhausted for this plan" }));
    const forbidden = await createApolloApi().searchPeople(KEY, query).then(() => null, (e: unknown) => e);
    expect((forbidden as ApolloError).kind).toBe("credits_exhausted");
  });

  it("retries once on 5xx, then reports server", async () => {
    fetchMock.mockResolvedValueOnce(json(503, {})).mockResolvedValueOnce(json(200, fixture("apollo-search.json")));
    expect(await createApolloApi().searchPeople(KEY, query)).toHaveLength(2);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    fetchMock.mockReset();
    fetchMock.mockImplementation(async () => json(500, {}));
    const err = await createApolloApi().searchPeople(KEY, query).then(() => null, (e: unknown) => e);
    expect((err as ApolloError).kind).toBe("server");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("network errors do not leak the key", async () => {
    fetchMock.mockRejectedValue(new Error(`connect failed ${KEY}`));
    const err = await createApolloApi().authHealth(KEY).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(ApolloError);
    expect((err as ApolloError).message).not.toContain(KEY);
  });

  it("requests time out after 30 seconds", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    fetchMock.mockResolvedValue(json(200, { healthy: true, is_logged_in: true }));
    await createApolloApi().authHealth(KEY);
    expect(timeout).toHaveBeenCalledWith(30_000);
    expect(fetchMock.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);
  });

  it("parseMatch reads catch-all flags and leaves null when absent", () => {
    const yes = parseMatch(fixture("apollo-match-catchall-true.json"));
    expect(yes).toEqual({
      id: "p-example-1",
      firstName: "Pat",
      lastName: "Sample",
      title: "Managing Partner",
      email: "pat.sample@example.com",
      emailStatus: "verified",
      catchAll: true,
      orgDomain: "example.com",
      city: "Phoenix",
      state: "Arizona",
    });
    expect(parseMatch(fixture("apollo-match-catchall-false.json"))?.catchAll).toBe(false);
    const none = parseMatch(fixture("apollo-match-no-flag.json"));
    expect(none?.catchAll).toBeNull();
    expect(none?.emailStatus).toBe("verified");
  });

  it("parseMatch returns null for no person or garbage", () => {
    expect(parseMatch({ person: null })).toBeNull();
    expect(parseMatch(null)).toBeNull();
    expect(parseMatch("x")).toBeNull();
    expect(parseMatch({ person: { first_name: "No Id" } })).toBeNull();
  });

  it("test override is used and only allowed under test", () => {
    const fake = { authHealth: async () => true, searchPeople: async () => [], matchPerson: async () => null };
    setTestApolloApi(fake);
    expect(apolloApi()).toBe(fake);
    vi.stubEnv("NODE_ENV", "production");
    expect(() => setTestApolloApi(undefined)).toThrow(/only available/);
    vi.unstubAllEnvs();
  });
});
