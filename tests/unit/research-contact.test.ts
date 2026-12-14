import { describe, expect, test } from "vitest";
import { MODELS } from "@/lib/ai/models";
import { ApolloError, type ApolloApi, type ApolloMatch, type ApolloPerson } from "@/lib/apollo/client";
import { findDecisionMaker, lookupEmail, HR_TITLE } from "@/lib/research/contact";
import type { GenerateFn } from "@/lib/ai/models";
import webPick from "../fixtures/research/dm-web-pick.json";
import { fakeGenerate } from "../helpers/fake-ai";

const person = (id: string, title: string): ApolloPerson => ({ id, firstName: "Pat", lastNameObfuscated: "Ex***", title });

type Searches = Parameters<ApolloApi["searchPeople"]>[1][];

function fakeApollo(opts: {
  titleResults?: ApolloPerson[];
  seniorResults?: ApolloPerson[];
  match?: ApolloMatch | null;
  matchThrows?: Error;
}): ApolloApi & { searches: Searches; matches: unknown[] } {
  const searches: Searches = [];
  const matches: unknown[] = [];
  return {
    searches,
    matches,
    async authHealth() {
      return true;
    },
    async searchPeople(_k, q) {
      searches.push(q);
      return q.titles.length > 0 ? (opts.titleResults ?? []) : (opts.seniorResults ?? []);
    },
    async matchPerson(_k, by) {
      matches.push(by);
      if (opts.matchThrows) throw opts.matchThrows;
      return opts.match ?? null;
    },
  };
}

const match = (over: Partial<ApolloMatch> = {}): ApolloMatch => ({
  id: "p1",
  firstName: "Pat",
  lastName: "Example",
  title: "Managing Partner",
  email: "pat@examplelaw.example.com",
  emailStatus: "verified",
  catchAll: false,
  orgDomain: "examplelaw.example.com",
  city: null,
  state: null,
  ...over,
});

const input = (over: Record<string, unknown> = {}) => ({
  domain: "examplelaw.example.com",
  companyName: "Example Law",
  titles: ["Managing Partner"],
  reportsTo: null as string | null,
  locations: ["Phoenix, AZ"],
  priority: ["reports_to", "local_team_leader", "function_head", "most_senior"] as ("reports_to" | "local_team_leader" | "function_head" | "most_senior")[],
  hrFallback: false,
  mpcRole: "Litigation Partner",
  ...over,
});

function deps(apollo: ApolloApi, generate: GenerateFn) {
  const calls = { search: 0, usage: 0 };
  return {
    calls,
    d: { apollo, key: "k", generate, onSearch: () => void calls.search++, onUsage: () => void calls.usage++ },
  };
}

describe("findDecisionMaker", () => {
  test("picks from the title search and records the pick", async () => {
    const apollo = fakeApollo({ titleResults: [person("a1", "Managing Partner")] });
    const gen = fakeGenerate({ personId: "a1", rule: "most_senior", whyPerson: "Leads the firm." });
    const { d, calls } = deps(apollo, gen);
    const r = await findDecisionMaker(input({ reportsTo: "Practice Chair" }), d);
    expect(r).toEqual({ found: true, source: "apollo", personId: "a1", title: "Managing Partner", rule: "most_senior", whyPerson: "Leads the firm." });
    expect(apollo.searches).toHaveLength(1);
    expect(apollo.searches[0]!.titles).toEqual(["Managing Partner", "Practice Chair"]);
    expect(apollo.searches[0]!.perPage).toBe(25);
    expect(calls.search).toBe(1);
    expect(gen.calls[0]!.model).toBe(MODELS.bulk);
  });

  test("falls back to senior titles when the title search is empty", async () => {
    const apollo = fakeApollo({ titleResults: [], seniorResults: [person("s1", "Founder")] });
    const gen = fakeGenerate({ personId: "s1", rule: "most_senior", whyPerson: "Founder." });
    const { d, calls } = deps(apollo, gen);
    const r = await findDecisionMaker(input(), d);
    expect(r).toMatchObject({ found: true, source: "apollo", personId: "s1" });
    expect(apollo.searches).toHaveLength(2);
    expect(apollo.searches[1]!.titles).toEqual([]);
    expect(apollo.searches[1]!.seniorities).toEqual(["owner", "founder", "c_suite", "partner", "vp", "head", "director"]);
    expect(calls.search).toBe(2);
  });

  test("never picks an HR title unless hrFallback is on", async () => {
    const apollo = fakeApollo({ titleResults: [person("h1", "Head of Talent Acquisition")] });
    const pick = { personId: "h1", rule: "most_senior", whyPerson: "Hires." };
    const off = await findDecisionMaker(input({ hrFallback: false }), deps(apollo, fakeGenerate(pick)).d);
    expect(off).toEqual({ found: false, reason: "no_decision_maker" });
    const on = await findDecisionMaker(input({ hrFallback: true }), deps(apollo, fakeGenerate(pick)).d);
    expect(on).toMatchObject({ found: true, source: "apollo", personId: "h1", rule: "hr_fallback" });
    expect(HR_TITLE.test("People Operations Lead")).toBe(true);
    expect(HR_TITLE.test("Managing Partner")).toBe(false);
  });

  test("a pick outside the returned list is rejected", async () => {
    const apollo = fakeApollo({ titleResults: [person("a1", "Managing Partner")] });
    const gen = fakeGenerate({ personId: "zzz", rule: "most_senior", whyPerson: "Made up." });
    const r = await findDecisionMaker(input(), deps(apollo, gen).d);
    expect(r).toEqual({ found: false, reason: "no_decision_maker" });
  });

  test("a rule outside the agency priority list is rejected", async () => {
    const apollo = fakeApollo({ titleResults: [person("a1", "Managing Partner")] });
    const gen = fakeGenerate({ personId: "a1", rule: "function_head", whyPerson: "x" });
    const r = await findDecisionMaker(input({ priority: ["reports_to"] }), deps(apollo, gen).d);
    expect(r).toEqual({ found: false, reason: "no_decision_maker" });
  });

  test("a malformed pick is rejected", async () => {
    const apollo = fakeApollo({ titleResults: [person("a1", "Managing Partner")] });
    const r = await findDecisionMaker(input(), deps(apollo, fakeGenerate({ nope: 1 })).d);
    expect(r).toEqual({ found: false, reason: "no_decision_maker" });
  });

  test("web fallback runs only when Apollo returned nobody", async () => {
    const withPeople = fakeApollo({ titleResults: [person("a1", "Managing Partner")] });
    const gen1 = fakeGenerate({ personId: "a1", rule: "most_senior", whyPerson: "x" });
    await findDecisionMaker(input(), deps(withPeople, gen1).d);
    expect(gen1.calls).toHaveLength(1);
    expect(gen1.calls[0]!.tools).toBeUndefined();

    const empty = fakeApollo({});
    const gen2 = fakeGenerate(webPick);
    const r = await findDecisionMaker(input(), deps(empty, gen2).d);
    expect(gen2.calls).toHaveLength(1);
    expect(gen2.calls[0]!.model).toBe(MODELS.bulk);
    expect(Object.keys(gen2.calls[0]!.tools ?? {})).toEqual(["web_search"]);
    expect(r).toMatchObject({ found: true, source: "web", name: "Dana Example", email: "dana@examplelaw.example.com", url: "https://examplelaw.example.com/team" });
  });

  test("web search is capped at 3 uses and its usage reaches onUsage", async () => {
    const usage: unknown[] = [];
    const gen = fakeGenerate(webPick, { inputTokens: 5, outputTokens: 6, webSearches: 2 });
    await findDecisionMaker(input(), { apollo: fakeApollo({}), key: "k", generate: gen, onSearch: () => {}, onUsage: (u) => void usage.push(u) });
    const tools = gen.calls[0]!.tools as Record<string, { args?: { maxUses?: number } }>;
    expect(tools.web_search!.args?.maxUses).toBe(3);
    expect(usage).toEqual([{ inputTokens: 5, outputTokens: 6, webSearches: 2 }]);
  });

  test("a web result with a missing or null rule is rejected", async () => {
    const empty = fakeApollo({});
    const { rule: _omit, ...noRule } = webPick;
    expect(await findDecisionMaker(input(), deps(empty, fakeGenerate(noRule)).d)).toEqual({ found: false, reason: "no_decision_maker" });
    expect(await findDecisionMaker(input(), deps(empty, fakeGenerate({ ...webPick, rule: null })).d)).toEqual({ found: false, reason: "no_decision_maker" });
  });

  test("Apollo fields are collapsed and capped in the prompt", async () => {
    const apollo = fakeApollo({ titleResults: [{ id: "a1", firstName: "Pat", lastNameObfuscated: "Ex***", title: "Managing\n\nPartner\n" + "x".repeat(500) }] });
    const gen = fakeGenerate({ personId: "a1", rule: "most_senior", whyPerson: "x" });
    await findDecisionMaker(input(), deps(apollo, gen).d);
    const line = gen.calls[0]!.prompt.split("\n").find((l) => l.startsWith("- id a1"))!;
    expect(line).toContain("Managing Partner");
    expect(line.length).toBeLessThan(300);
  });

  test("a web result without a quote containing the name is rejected", async () => {
    const empty = fakeApollo({});
    const bad = { ...webPick, quote: "Our team leads with care." };
    expect(await findDecisionMaker(input(), deps(empty, fakeGenerate(bad)).d)).toEqual({ found: false, reason: "no_decision_maker" });
    const noUrl = { ...webPick, url: "not a url" };
    expect(await findDecisionMaker(input(), deps(empty, fakeGenerate(noUrl)).d)).toEqual({ found: false, reason: "no_decision_maker" });
    expect(await findDecisionMaker(input(), deps(empty, fakeGenerate({ found: false })).d)).toEqual({ found: false, reason: "no_decision_maker" });
  });

  test("a web email is kept only when it is on the company domain and the page is the company site", async () => {
    const empty = fakeApollo({});
    const offDomain = await findDecisionMaker(input(), deps(empty, fakeGenerate({ ...webPick, email: "dana@mail.example.net", quote: "Dana Example, dana@mail.example.net" })).d);
    expect(offDomain).toMatchObject({ found: true, source: "web", email: null });
    const otherSite = await findDecisionMaker(input(), deps(empty, fakeGenerate({ ...webPick, url: "https://directory.example.org/x" })).d);
    expect(otherSite).toMatchObject({ found: true, source: "web", email: null });
  });

  test("web result with an HR title is rejected when hrFallback is off", async () => {
    const empty = fakeApollo({});
    const hr = { ...webPick, title: "Recruiting Manager" };
    expect(await findDecisionMaker(input(), deps(empty, fakeGenerate(hr)).d)).toEqual({ found: false, reason: "no_decision_maker" });
  });

  test("ApolloError propagates unchanged", async () => {
    const err = new ApolloError("Apollo people search failed: HTTP 401", "unauthorized", 401);
    const apollo: ApolloApi = {
      async authHealth() {
        return true;
      },
      async searchPeople() {
        throw err;
      },
      async matchPerson() {
        return null;
      },
    };
    await expect(findDecisionMaker(input(), deps(apollo, fakeGenerate({})).d)).rejects.toBe(err);
  });
});

describe("lookupEmail", () => {
  const apolloDm = { found: true as const, source: "apollo" as const, personId: "p1", title: "Managing Partner", rule: "most_senior" as const, whyPerson: "x" };
  const webDm = (email: string | null) => ({ found: true as const, source: "web" as const, name: "Dana Example", title: "Managing Partner", email, url: "https://examplelaw.example.com/team", rule: "most_senior" as const, whyPerson: "x" });
  const lookup = (dm: Parameters<typeof lookupEmail>[0], apollo: ApolloApi, inAgencyMail: (email: string) => Promise<boolean> = async () => false) => {
    const credits: number[] = [];
    const p = lookupEmail(dm, "examplelaw.example.com", { apollo, key: "k", inAgencyMail, onMatch: (c) => void credits.push(c) });
    return { p, credits };
  };

  test("a verified on-domain Apollo email is T1 and matched by id", async () => {
    const apollo = fakeApollo({ match: match() });
    const { p, credits } = lookup(apolloDm, apollo);
    expect(await p).toEqual({ email: "pat@examplelaw.example.com", tier: "T1", name: "Pat Example", apolloPersonId: "p1", rawStatus: "verified" });
    expect(apollo.matches).toEqual([{ id: "p1" }]);
    expect(credits).toEqual([1]);
  });

  test("a verified catch-all email is T2", async () => {
    const { p } = lookup(apolloDm, fakeApollo({ match: match({ catchAll: true }) }));
    expect((await p).tier).toBe("T2");
  });

  test("a subdomain of the company domain counts as on-domain", async () => {
    const { p } = lookup(apolloDm, fakeApollo({ match: match({ email: "pat@us.examplelaw.example.com" }) }));
    expect((await p).tier).toBe("T1");
  });

  test("a personal or off-domain email from Apollo is T6 and not returned", async () => {
    for (const email of ["pat@gmail.com", "pat@other.example.net"]) {
      const { p, credits } = lookup(apolloDm, fakeApollo({ match: match({ email }) }));
      const r = await p;
      expect(r.tier).toBe("T6");
      expect(r.email).toBeNull();
      expect(r.rawStatus).toBe("verified");
      expect(credits).toEqual([1]);
    }
  });

  test("an email already in the agency's sent mail with no Apollo verification is T5", async () => {
    const seen: string[] = [];
    const { p } = lookup(apolloDm, fakeApollo({ match: match({ emailStatus: "extrapolated" }) }), async (e) => {
      seen.push(e);
      return true;
    });
    expect((await p).tier).toBe("T5");
    expect(seen).toEqual(["pat@examplelaw.example.com"]);
  });

  test("an unverified email not in sent mail is T6", async () => {
    const { p } = lookup(apolloDm, fakeApollo({ match: match({ emailStatus: "guessed" }) }));
    expect(await p).toMatchObject({ email: "pat@examplelaw.example.com", tier: "T6", rawStatus: "guessed" });
  });

  test("onMatch counts a credit only when an email came back", async () => {
    const none = lookup(apolloDm, fakeApollo({ match: match({ email: null, emailStatus: null }) }));
    expect(await none.p).toMatchObject({ email: null, tier: "T6", apolloPersonId: "p1" });
    expect(none.credits).toEqual([]);
    const nobody = lookup(apolloDm, fakeApollo({ match: null }));
    expect(await nobody.p).toEqual({ email: null, tier: "T6", name: null, apolloPersonId: null, rawStatus: null });
    expect(nobody.credits).toEqual([]);
  });

  test("a web email on the company domain is T4 without a paid match", async () => {
    const apollo = fakeApollo({ match: match() });
    const { p, credits } = lookup(webDm("dana@examplelaw.example.com"), apollo);
    expect(await p).toEqual({ email: "dana@examplelaw.example.com", tier: "T4", name: "Dana Example", apolloPersonId: null, rawStatus: null });
    expect(apollo.matches).toEqual([]);
    expect(credits).toEqual([]);
  });

  test("a web result without an email is matched by name and domain", async () => {
    const apollo = fakeApollo({ match: match({ id: "w9" }) });
    const { p, credits } = lookup(webDm(null), apollo);
    expect(await p).toMatchObject({ email: "pat@examplelaw.example.com", tier: "T1", apolloPersonId: "w9" });
    expect(apollo.matches).toEqual([{ name: "Dana Example", domain: "examplelaw.example.com" }]);
    expect(credits).toEqual([1]);
  });

  test("a web email off the company domain is ignored and the person is matched instead", async () => {
    const apollo = fakeApollo({ match: match() });
    const { p } = lookup(webDm("dana@gmail.com"), apollo);
    expect((await p).email).toBe("pat@examplelaw.example.com");
    expect(apollo.matches).toHaveLength(1);
  });

  test("ApolloError propagates unchanged", async () => {
    const err = new ApolloError("Apollo people match failed: HTTP 429", "rate_limited", 429);
    const { p } = lookup(apolloDm, fakeApollo({ matchThrows: err }));
    await expect(p).rejects.toBe(err);
  });
});
