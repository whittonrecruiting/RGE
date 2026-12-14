import type {
  Bucket,
  DecisionMakerRule,
  DropCode,
  EmailTier,
  FilterCandidate,
  FlagCode,
  InfoCode,
  NeedsCode,
  ProspectKind,
} from "./types";

export const OVERQUALIFIED_MARGIN_YEARS = 5;

export function emailTier(i: {
  apolloStatus: string | null;
  catchAll: boolean | null;
  onCompanyDomain: boolean;
  independentlyValid: boolean;
  publishedOnSite: boolean;
  inAgencyMail: boolean;
}): EmailTier {
  if (!i.onCompanyDomain) return "T6";
  if (i.apolloStatus === "verified") {
    if (i.catchAll !== true) return "T1";
    return i.independentlyValid ? "T3" : "T2";
  }
  if (i.publishedOnSite) return "T4";
  if (i.inAgencyMail) return "T5";
  return "T6";
}

export function tierScore(t: EmailTier): number {
  if (t === "T1" || t === "T3") return 2;
  if (t === "T6") return 0;
  return 1;
}

const DAY_MS = 86_400_000;

export function isPostingStale(
  p: { live: boolean; firstPublishedAt: Date | null; sourceUpdatedAt: Date | null },
  now: Date,
  staleDays: number,
): boolean {
  if (!p.live) return true;
  if (!p.firstPublishedAt) return false;
  const ageDays = (now.getTime() - p.firstPublishedAt.getTime()) / DAY_MS;
  if (ageDays <= staleDays) return false;
  if (p.sourceUpdatedAt) {
    const updatedDays = (now.getTime() - p.sourceUpdatedAt.getTime()) / DAY_MS;
    if (updatedDays <= staleDays) return false;
  }
  return true;
}

export type FilterMpc = {
  workMode: "onsite" | "hybrid" | "remote" | "any";
  employerType: "inhouse" | "firm" | "either";
  yearsExperience: number | null;
  payFloor: number | null;
  payFloorStrict: boolean;
  regionExclusions: string[];
};

export function hardFilter(
  mpc: FilterMpc,
  c: FilterCandidate,
): { drop: DropCode | null; infos: InfoCode[] } {
  const infos: InfoCode[] = [];
  if (c.locationMatch === "outside") return { drop: "location", infos };
  if (c.locationMatch === "remote" && mpc.workMode === "onsite") return { drop: "location", infos };

  if (c.licenseRegion) {
    const lic = c.licenseRegion.trim().toLowerCase();
    const hit = mpc.regionExclusions.some((r) => {
      const x = r.trim().toLowerCase();
      return x !== "" && (lic.includes(x) || x.includes(lic));
    });
    if (hit) return { drop: "license_region", infos };
  }

  if (
    (mpc.employerType === "inhouse" || mpc.employerType === "firm") &&
    c.employerType !== "unknown" &&
    c.employerType !== mpc.employerType
  ) {
    return { drop: "employer_type", infos };
  }

  if (
    mpc.yearsExperience !== null &&
    c.yearsMax !== null &&
    mpc.yearsExperience > c.yearsMax + OVERQUALIFIED_MARGIN_YEARS
  ) {
    return { drop: "overqualified", infos };
  }

  if (mpc.payFloor !== null && c.salaryMax !== null && c.salaryMax < mpc.payFloor) {
    if (mpc.payFloorStrict) return { drop: "pay_below_floor", infos };
    infos.push("pay_below_floor_flag_only");
  }
  return { drop: null, infos };
}

export function payScore(
  mpc: { payFloor: number | null; payTarget: number | null },
  salaryMax: number | null,
): number {
  if (salaryMax === null) return 1;
  const top = mpc.payTarget ?? mpc.payFloor;
  if (top === null) return 1;
  if (salaryMax >= top) return 2;
  if (mpc.payFloor !== null && salaryMax < mpc.payFloor) return 0;
  return 1;
}

export function decisionMakerScore(rule: DecisionMakerRule | "hr_fallback"): number {
  if (rule === "reports_to" || rule === "local_team_leader") return 2;
  if (rule === "hr_fallback") return 0;
  return 1;
}

export function classify(i: { drops: DropCode[]; needs: NeedsCode[]; flags: FlagCode[] }): Bucket {
  if (i.drops.length > 0) return "drop";
  if (i.needs.length > 0) return "needs_research";
  if (i.flags.length > 0) return "flagged";
  return "clean";
}

export type RepeatInput = {
  sameContactInWindow: boolean;
  otherContactsInWindow: number;
  companyOnLargeFirmList: boolean;
  declinedEver: boolean;
  priorPitchesSameMpc: number;
  newPostingOrNewDecisionMaker: boolean;
};

export function repeatFlags(i: RepeatInput): {
  drop: DropCode | null;
  flags: FlagCode[];
  infos: InfoCode[];
} {
  const flags: FlagCode[] = [];
  const infos: InfoCode[] = [];
  let drop: DropCode | null = null;

  if (i.sameContactInWindow) flags.push("same_contact_recent");
  if (i.otherContactsInWindow > 0) {
    if (i.companyOnLargeFirmList) infos.push("large_firm_other_contact");
    else flags.push("company_contact_recent");
  }
  if (i.declinedEver) flags.push("company_declined");
  if (i.priorPitchesSameMpc >= 1 && !i.newPostingOrNewDecisionMaker) {
    drop = "already_pitched_for_mpc";
  } else if (i.priorPitchesSameMpc >= 2 && i.newPostingOrNewDecisionMaker) {
    flags.push("third_pitch");
  }
  return { drop, flags, infos };
}

export function orderProspects<T extends { kind: ProspectKind; scoreTotal: number }>(rows: T[]): T[] {
  const rank = (k: ProspectKind) => (k === "advertised" ? 0 : 1);
  return rows
    .map((r, idx) => ({ r, idx }))
    .sort((a, b) => rank(a.r.kind) - rank(b.r.kind) || b.r.scoreTotal - a.r.scoreTotal || a.idx - b.idx)
    .map((x) => x.r);
}
