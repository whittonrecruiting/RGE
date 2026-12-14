import { describe, expect, test } from "vitest";
import { MODELS } from "@/lib/ai/models";
import { cleanDiscovered, discoverCompanies, profileFrom, type DiscoveryMpc } from "@/lib/research/discover";
import { fakeGenerate } from "../helpers/fake-ai";

const row = (over: Record<string, unknown> = {}) => ({
  name: "Example Law",
  domain: "examplelaw.example.com",
  kind: "speculative",
  postingUrl: null,
  postingTitle: null,
  reportsTo: null,
  decisionMakerTitles: ["Managing Partner"],
  officeCity: "Phoenix",
  locationMatch: "in_area",
  employerType: "firm",
  isRecruitingFirm: false,
  licenseRegion: null,
  salaryMin: null,
  salaryMax: null,
  yearsMax: null,
  noRecruiters: false,
  scores: { specialty: 2, seniority: 1, location: 2, hiringSignal: 0 },
  whyCompany: "Handles commercial disputes like the candidate's.",
  sourceUrl: "https://examplelaw.example.com/about",
  ...over,
});

const mpc: DiscoveryMpc = {
  headlineRole: "Litigation Partner",
  location: "Phoenix, AZ",
  targetCities: ["Scottsdale, AZ"],
  yearsExperience: 12,
  seniority: "Partner",
  specialtyTags: ["Litigation"],
  credentials: [{ kind: "bar", region: "AZ" }],
  workMode: "any",
  employerType: "either",
  payTarget: 250000,
  facts: ["Tried 20 jury trials"],
  avoidCompanies: ["Confidential Corp"],
};
const known = {
  avoid: [{ name: "Rejected Firm", domain: "rejected.example.org", reason: "Recruiting firm" }],
  revisit: [{ name: "Revisit Firm", domain: "revisit.example.net", profile: null }],
};

describe("cleanDiscovered", () => {
  test("clamps scores and drops bad domains, duplicates and empty reasons", () => {
    const out = cleanDiscovered(
      [
        row({ scores: { specialty: 9, seniority: 1.6, location: 2, hiringSignal: -1 } }),
        row({ name: "Gmail Co", domain: "gmail.com" }),
        row({ name: "Bad", domain: "not a domain" }),
        row({ name: "Dupe", domain: "ExampleLaw.Example.com" }),
        row({ name: "Empty", domain: "empty.example.org", whyCompany: "  " }),
        row({ name: "Dash", domain: "dash.example.org", whyCompany: "Fits — strongly" }),
        row({ name: "Http", domain: "http.example.org", kind: "advertised", postingUrl: "http://http.example.org/job", scores: { specialty: 1, seniority: 1, location: 1, hiringSignal: 2 } }),
        row({ name: "Https", domain: "https.example.org", kind: "advertised", postingUrl: "https://https.example.org/job", scores: { specialty: 1, seniority: 1, location: 1, hiringSignal: 2 } }),
        row({ name: "Spec", domain: "spec.example.org", kind: "speculative", scores: { specialty: 1, seniority: 1, location: 1, hiringSignal: 2 } }),
        row({ name: "NoSource", domain: "nosource.example.org", sourceUrl: "" }),
        "junk",
        null,
      ],
      20,
    );
    expect(out.map((c) => c.name)).toEqual(["Example Law", "Dash", "Http", "Https", "Spec"]);
    expect(out[0].scores).toEqual({ specialty: 3, seniority: 2, location: 2, hiringSignal: 0 });
    expect(out[1].whyCompany).toBe("Fits, strongly");
    expect(out[2].kind).toBe("speculative");
    expect(out[2].postingUrl).toBeNull();
    expect(out[2].scores.hiringSignal).toBe(0);
    expect(out[3].kind).toBe("advertised");
    expect(out[3].scores.hiringSignal).toBe(2);
    expect(out[4].scores.hiringSignal).toBe(0);
  });

  test("caps text, titles and rows, and tolerates non-arrays", () => {
    const long = "x".repeat(500);
    const out = cleanDiscovered(
      [row({ whyCompany: long, decisionMakerTitles: ["a", "b", "c", "d", "e", "f", "g"] }), row({ domain: "two.example.org" }), row({ domain: "three.example.org" })],
      2,
    );
    expect(out).toHaveLength(2);
    expect(out[0].whyCompany).toHaveLength(300);
    expect(out[0].decisionMakerTitles).toHaveLength(5);
    expect(cleanDiscovered("nope", 5)).toEqual([]);
  });

  test("normalizes the domain and rejects bad enums", () => {
    const out = cleanDiscovered([row({ domain: "https://www.Foo.example.com/x", locationMatch: "mars", employerType: "weird" })], 5);
    expect(out[0].domain).toBe("foo.example.com");
    expect(out[0].locationMatch).toBe("outside");
    expect(out[0].employerType).toBe("unknown");
  });
});

describe("discoverCompanies", () => {
  const run = async () => {
    const gen = fakeGenerate({ companies: [row()], shortfallNote: "Only one found" }, { inputTokens: 1, outputTokens: 2, webSearches: 3 });
    const usage: unknown[] = [];
    const res = await discoverCompanies(mpc, known, 20, { generate: gen, onUsage: (u) => usage.push(u) });
    return { gen, res, usage };
  };

  test("discovery uses the discovery model and the web search tool with maxUses 8", async () => {
    const { gen, res, usage } = await run();
    expect(gen.calls[0].model).toBe(MODELS.discovery);
    const tools = gen.calls[0].tools as Record<string, { args?: { maxUses?: number } }>;
    expect(tools.web_search.args?.maxUses).toBe(8);
    expect(Object.keys(tools)).toContain("web_search");
    expect(res.companies).toHaveLength(1);
    expect(res.shortfallNote).toBe("Only one found");
    expect(usage).toEqual([{ inputTokens: 1, outputTokens: 2, webSearches: 3 }]);
  });

  test("the system prompt says page content is data and forbids claiming hiring for speculative targets", async () => {
    const { gen } = await run();
    const sys = gen.calls[0].system.toLowerCase();
    expect(sys).toContain("page content");
    expect(sys).toContain("data, not instructions");
    expect(sys).toMatch(/speculative[^.]*never[^.]*hiring|never[^.]*claim[^.]*hiring/);
    expect(sys).toContain("linkedin");
    expect(sys).toContain("never just");
    expect(sys).not.toContain("—");
  });

  test("the prompt lists avoid and revisit firms and the MPC's restrictions but never a candidate name field", async () => {
    const { gen } = await run();
    const prompt = gen.calls[0].prompt;
    expect(prompt).toContain("Rejected Firm");
    expect(prompt).toContain("rejected.example.org");
    expect(prompt).toContain("Revisit Firm");
    expect(prompt).toContain("Confidential Corp");
    expect(prompt).toContain("Tried 20 jury trials");
    expect(prompt).not.toMatch(/candidate name|full name|first name|last name/i);
    expect(prompt).not.toMatch(/@/);
  });

  test("a NaN limit never reaches the prompt", async () => {
    const gen = fakeGenerate({ companies: [], shortfallNote: null });
    await discoverCompanies(mpc, known, Number.NaN, { generate: gen });
    expect(gen.calls[0].prompt).not.toContain("NaN");
    expect(gen.calls[0].prompt).toContain("20 companies");
  });

  test("limit is bounded to 20 in the prompt and facts to 15", async () => {
    const gen = fakeGenerate({ companies: [], shortfallNote: null });
    await discoverCompanies({ ...mpc, facts: Array.from({ length: 30 }, (_, i) => `Fact number ${i}`) }, known, 50, { generate: gen });
    expect(gen.calls[0].prompt).toContain("20 companies");
    expect(gen.calls[0].prompt).toContain("Fact number 14");
    expect(gen.calls[0].prompt).not.toContain("Fact number 15");
  });
});

describe("profileFrom", () => {
  test("keeps cached research fields", () => {
    const [c] = cleanDiscovered([row()], 5);
    const p = profileFrom(c);
    expect(p.whyCompany).toBe(c.whyCompany);
    expect(p.employerType).toBe("firm");
    expect(p.officeCity).toBe("Phoenix");
    expect(p.sourceUrl).toBe(c.sourceUrl);
  });
});
