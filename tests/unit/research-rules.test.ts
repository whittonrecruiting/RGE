import { describe, expect, test } from "vitest";
import {
  classify,
  decisionMakerScore,
  emailTier,
  hardFilter,
  isPostingStale,
  orderProspects,
  payScore,
  repeatFlags,
  tierScore,
  type FilterMpc,
  type RepeatInput,
} from "@/lib/research/rules";
import { CODE_TEXT, type FilterCandidate } from "@/lib/research/types";

const base = {
  apolloStatus: null as string | null,
  catchAll: null as boolean | null,
  onCompanyDomain: true,
  independentlyValid: false,
  publishedOnSite: false,
  inAgencyMail: false,
};

describe("emailTier", () => {
  test.each([
    ["verified, catchAll null", { apolloStatus: "verified" }, "T1"],
    ["verified, catchAll false", { apolloStatus: "verified", catchAll: false }, "T1"],
    ["verified, catchAll true", { apolloStatus: "verified", catchAll: true }, "T2"],
    ["verified, catchAll, independent", { apolloStatus: "verified", catchAll: true, independentlyValid: true }, "T3"],
    ["extrapolated", { apolloStatus: "extrapolated" }, "T6"],
    ["off-domain verified", { apolloStatus: "verified", onCompanyDomain: false }, "T6"],
    ["off-domain published", { publishedOnSite: true, onCompanyDomain: false }, "T6"],
    ["published on site", { apolloStatus: "unavailable", publishedOnSite: true }, "T4"],
    ["agency mail", { inAgencyMail: true }, "T5"],
    ["published beats agency mail", { publishedOnSite: true, inAgencyMail: true }, "T4"],
    ["nothing", {}, "T6"],
  ])("%s", (_n, over, want) => {
    expect(emailTier({ ...base, ...over })).toBe(want);
  });

  test.each([["T1", 2], ["T2", 1], ["T3", 2], ["T4", 1], ["T5", 1], ["T6", 0]] as const)(
    "tierScore %s",
    (t, s) => expect(tierScore(t)).toBe(s),
  );
});

describe("isPostingStale", () => {
  const now = new Date("2026-06-01T00:00:00Z");
  const ago = (d: number) => new Date(now.getTime() - d * 86_400_000);
  test.each([
    ["not live", { live: false, firstPublishedAt: ago(1), sourceUpdatedAt: null }, true],
    ["90 days", { live: true, firstPublishedAt: ago(90), sourceUpdatedAt: null }, false],
    ["91 days", { live: true, firstPublishedAt: ago(91), sourceUpdatedAt: null }, true],
    ["91 days, updated 10 days ago", { live: true, firstPublishedAt: ago(91), sourceUpdatedAt: ago(10) }, false],
    ["91 days, updated 91 days ago", { live: true, firstPublishedAt: ago(91), sourceUpdatedAt: ago(91) }, true],
    ["no dates, live", { live: true, firstPublishedAt: null, sourceUpdatedAt: null }, false],
  ])("%s", (_n, p, want) => expect(isPostingStale(p, now, 90)).toBe(want));
});

const mpc: FilterMpc = {
  workMode: "hybrid",
  employerType: "either",
  yearsExperience: 10,
  payFloor: 150000,
  payFloorStrict: true,
  regionExclusions: [],
};
const cand: FilterCandidate = {
  locationMatch: "in_area",
  employerType: "unknown",
  licenseRegion: null,
  salaryMax: null,
  yearsMax: null,
};

describe("hardFilter", () => {
  test.each([
    ["outside", {}, { locationMatch: "outside" }, null, "location", []],
    ["remote with onsite", { workMode: "onsite" }, { locationMatch: "remote" }, null, "location", []],
    ["remote with hybrid", {}, { locationMatch: "remote" }, null, null, []],
    ["remote with any", { workMode: "any" }, { locationMatch: "remote" }, null, null, []],
    ["license region match", { regionExclusions: ["arizona"] }, { licenseRegion: "Arizona (AZ)" }, null, "license_region", []],
    ["license contained in exclusion", { regionExclusions: ["Arizona (AZ)"] }, { licenseRegion: "arizona" }, null, "license_region", []],
    ["license no match", { regionExclusions: ["texas"] }, { licenseRegion: "Arizona (AZ)" }, null, null, []],
    ["inhouse mpc, firm co", { employerType: "inhouse" }, { employerType: "firm" }, null, "employer_type", []],
    ["firm mpc, inhouse co", { employerType: "firm" }, { employerType: "inhouse" }, null, "employer_type", []],
    ["inhouse mpc, unknown co", { employerType: "inhouse" }, { employerType: "unknown" }, null, null, []],
    ["either mpc, firm co", {}, { employerType: "firm" }, null, null, []],
    ["16 vs max 10", { yearsExperience: 16 }, { yearsMax: 10 }, null, "overqualified", []],
    ["15 vs max 10", { yearsExperience: 15 }, { yearsMax: 10 }, null, null, []],
    ["strict pay below", {}, { salaryMax: 100000 }, null, "pay_below_floor", []],
    ["flag-only pay below", { payFloorStrict: false }, { salaryMax: 100000 }, null, null, ["pay_below_floor_flag_only"]],
    ["pay at floor", {}, { salaryMax: 150000 }, null, null, []],
    ["pay unknown", {}, {}, null, null, []],
  ] as const)("%s", (_n, m, c, _x, drop, infos) => {
    const r = hardFilter({ ...mpc, ...m } as FilterMpc, { ...cand, ...c } as FilterCandidate);
    expect(r.drop).toBe(drop);
    expect(r.infos).toEqual(infos);
  });
});

describe("payScore", () => {
  test.each([
    ["unknown salary", { payFloor: 100, payTarget: 200 }, null, 1],
    ["no floor or target", { payFloor: null, payTarget: null }, 500, 1],
    ["at target", { payFloor: 100, payTarget: 200 }, 200, 2],
    ["above target", { payFloor: 100, payTarget: 200 }, 250, 2],
    ["between", { payFloor: 100, payTarget: 200 }, 150, 1],
    ["at floor", { payFloor: 100, payTarget: 200 }, 100, 1],
    ["below floor", { payFloor: 100, payTarget: 200 }, 99, 0],
    ["floor only, at", { payFloor: 100, payTarget: null }, 100, 2],
    ["floor only, below", { payFloor: 100, payTarget: null }, 90, 0],
    ["target only, below", { payFloor: null, payTarget: 200 }, 150, 1],
    ["target only, at", { payFloor: null, payTarget: 200 }, 200, 2],
  ])("%s", (_n, m, s, want) => expect(payScore(m, s)).toBe(want));
});

describe("decisionMakerScore", () => {
  test.each([
    ["reports_to", 2], ["local_team_leader", 2], ["function_head", 1], ["most_senior", 1], ["hr_fallback", 0],
  ] as const)("%s", (r, s) => expect(decisionMakerScore(r)).toBe(s));
});

describe("classify", () => {
  test.each([
    ["all", { drops: ["location"], needs: ["no_decision_maker"], flags: ["third_pitch"] }, "drop"],
    ["needs and flags", { drops: [], needs: ["no_decision_maker"], flags: ["third_pitch"] }, "needs_research"],
    ["flags only", { drops: [], needs: [], flags: ["third_pitch"] }, "flagged"],
    ["none", { drops: [], needs: [], flags: [] }, "clean"],
  ] as const)("%s", (_n, i, want) => {
    expect(classify({ drops: [...i.drops], needs: [...i.needs], flags: [...i.flags] } as never)).toBe(want);
  });
});

describe("repeatFlags", () => {
  const none: RepeatInput = {
    sameContactInWindow: false,
    otherContactsInWindow: 0,
    companyOnLargeFirmList: false,
    declinedEver: false,
    priorPitchesSameMpc: 0,
    newPostingOrNewDecisionMaker: false,
  };
  test.each([
    ["nothing", {}, null, [], []],
    ["same contact", { sameContactInWindow: true }, null, ["same_contact_recent"], []],
    ["other contact, small firm", { otherContactsInWindow: 1 }, null, ["company_contact_recent"], []],
    ["other contact, large firm", { otherContactsInWindow: 2, companyOnLargeFirmList: true }, null, [], ["large_firm_other_contact"]],
    ["declined", { declinedEver: true }, null, ["company_declined"], []],
    ["one prior, nothing new", { priorPitchesSameMpc: 1 }, "already_pitched_for_mpc", [], []],
    ["one prior, something new", { priorPitchesSameMpc: 1, newPostingOrNewDecisionMaker: true }, null, [], []],
    ["two prior, something new", { priorPitchesSameMpc: 2, newPostingOrNewDecisionMaker: true }, null, ["third_pitch"], []],
    ["two prior, nothing new", { priorPitchesSameMpc: 2 }, "already_pitched_for_mpc", [], []],
    ["drop keeps other flags", { priorPitchesSameMpc: 1, declinedEver: true }, "already_pitched_for_mpc", ["company_declined"], []],
  ] as const)("%s", (_n, over, drop, flags, infos) => {
    const r = repeatFlags({ ...none, ...over });
    expect(r.drop).toBe(drop);
    expect(r.flags).toEqual(flags);
    expect(r.infos).toEqual(infos);
  });
});

describe("orderProspects", () => {
  test("advertised first, then score descending, stable on ties", () => {
    const rows = [
      { id: "a", kind: "speculative", scoreTotal: 14 },
      { id: "b", kind: "advertised", scoreTotal: 8 },
      { id: "c", kind: "advertised", scoreTotal: 12 },
      { id: "d", kind: "advertised", scoreTotal: 12 },
      { id: "e", kind: "speculative", scoreTotal: 14 },
    ] as const;
    expect(orderProspects([...rows]).map((r) => r.id)).toEqual(["c", "d", "b", "a", "e"]);
  });
  test("does not mutate its input", () => {
    const rows = [{ kind: "speculative" as const, scoreTotal: 1 }, { kind: "advertised" as const, scoreTotal: 0 }];
    orderProspects(rows);
    expect(rows[0]!.kind).toBe("speculative");
  });
});

describe("CODE_TEXT", () => {
  test("has copy for every code and none contains an em dash", () => {
    const entries = Object.entries(CODE_TEXT);
    expect(entries).toHaveLength(15 + 9 + 8 + 2);
    for (const [, text] of entries) {
      expect(text.trim().length).toBeGreaterThan(0);
      expect(text).not.toMatch(/—/);
    }
  });
});
