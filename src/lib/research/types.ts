import type { DecisionMakerRule } from "@/lib/settings-defaults";

export type EmailTier = "T1" | "T2" | "T3" | "T4" | "T5" | "T6";
export type Bucket = "drop" | "needs_research" | "flagged" | "clean";
export type ProspectKind = "advertised" | "speculative";
export type { DecisionMakerRule };

export type DropCode =
  | "do_not_contact"
  | "recruiting_firm"
  | "mpc_excluded_company"
  | "confidential_employer"
  | "existing_client"
  | "already_pitched_for_mpc"
  | "rejected_before"
  | "taken_by_higher_priority"
  | "location"
  | "license_region"
  | "employer_type"
  | "overqualified"
  | "pay_below_floor"
  | "suppressed"
  | "freemail_domain";

export type NeedsCode =
  | "no_decision_maker"
  | "no_verified_email"
  | "posting_unconfirmed"
  | "posting_stale"
  | "posting_gone"
  | "fit_unestablished"
  | "provider_failing"
  | "preview_no_lookup"
  | "budget_reached";

export type FlagCode =
  | "same_contact_recent"
  | "company_contact_recent"
  | "company_declined"
  | "third_pitch"
  | "no_recruiters"
  | "no_consent"
  | "weak_email_tier"
  | "mpc_open_question";

export type InfoCode = "large_firm_other_contact" | "pay_below_floor_flag_only";

export const CODE_TEXT: Record<DropCode | NeedsCode | FlagCode | InfoCode, string> = {
  do_not_contact: "The company is on the do-not-contact list",
  recruiting_firm: "The company is a recruiting firm",
  mpc_excluded_company: "The company is excluded for this candidate",
  confidential_employer: "The company matches a confidential employer restriction",
  existing_client: "The company is already a client",
  already_pitched_for_mpc: "This candidate was already pitched to this company",
  rejected_before: "The company rejected this candidate before",
  taken_by_higher_priority: "Taken by a higher-priority candidate today",
  location: "The role is outside the candidate's location",
  license_region: "The role requires a license in an excluded region",
  employer_type: "The employer type does not match the candidate's preference",
  overqualified: "The candidate has more experience than the role asks for",
  pay_below_floor: "The pay is below the candidate's floor",
  suppressed: "The contact opted out or bounced and is suppressed",
  freemail_domain: "The contact email is a free-mail address",
  no_decision_maker: "No decision maker was found",
  no_verified_email: "No verified work email was found",
  posting_unconfirmed: "The posting could not be confirmed as open",
  posting_stale: "The posting looks stale",
  posting_gone: "The posting is no longer live",
  fit_unestablished: "A specific reason this company fits was not established",
  provider_failing: "Data provider key is failing",
  preview_no_lookup: "Preview run: no paid email lookup was made",
  budget_reached: "The monthly research budget was reached",
  same_contact_recent: "This contact was emailed in the repeat window",
  company_contact_recent: "Someone else at this company was emailed in the repeat window",
  company_declined: "This company declined before",
  third_pitch: "This would be the third pitch to this company for this candidate",
  no_recruiters: "No recruiter is available to send this",
  no_consent: "No consent is on file to send this candidate",
  weak_email_tier: "The email address is not fully verified",
  mpc_open_question: "The candidate is missing years of experience or a pay target",
  large_firm_other_contact: "Another contact at a large firm was emailed; allowed",
  pay_below_floor_flag_only: "The pay is below the candidate's floor",
};

export type Score = {
  specialty: number;
  seniority: number;
  location: number;
  pay: number;
  hiringSignal: number;
  decisionMaker: number;
  emailTier: number;
  total: number;
};

// Same fields as DiscoveredCompany (Task 7) so this module does not depend on it.
export type FilterCandidate = {
  locationMatch: "in_area" | "remote" | "outside";
  employerType: "inhouse" | "firm" | "unknown";
  licenseRegion: string | null;
  salaryMax: number | null;
  yearsMax: number | null;
};
