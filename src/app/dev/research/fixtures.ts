import type {
  AuditRow,
  CampaignResearch,
  FailureView,
  MpcResearchView,
  ProspectView,
  RunMpcView,
  RunView,
  UsageRow,
} from "@/lib/research/queries";
import { orderProspects } from "@/lib/research/rules";

// Made-up research data for the dev pages: fictional firms on example.com and fictional people.

const LONG_NAME = "Sample Extraordinarily Long Named Insurance Defense and Coverage Litigation Partners LLP of Greater Phoenix";
const LONG_URL =
  "https://careers.example.com/jobs/2026/12/senior-litigation-associate-insurance-defense-phoenix-arizona-office-requisition-0000123456789";

export const devRun: RunView = {
  id: "00000000-0000-4000-8000-000000000001",
  kind: "daily",
  runDate: "2026-12-14",
  status: "done",
  stopReason: null,
  startedAt: new Date("2026-12-14T12:02:00Z"),
  finishedAt: new Date("2026-12-14T12:48:00Z"),
  paidLookups: true,
  target: 20,
  found: 11,
  clean: 7,
  flagged: 4,
  needsResearch: 3,
  dropped: 9,
  shortfallMpcs: 2,
  apolloMatches: 14,
  aiCostUsd: 1.84,
};

/** A run ensureDailyRun closed at once: status done, with the no-capacity stop reason. */
export const devStoppedRun: RunView = {
  ...devRun,
  id: "00000000-0000-4000-8000-000000000004",
  status: "done",
  stopReason: "No connected inbox, nothing researched",
  target: 0,
  found: 0,
  clean: 0,
  flagged: 0,
  needsResearch: 0,
  dropped: 0,
  shortfallMpcs: 0,
  apolloMatches: 0,
};

export const devRuns: RunView[] = [
  devRun,
  { ...devRun, id: "00000000-0000-4000-8000-000000000002", runDate: "2026-12-11", found: 16, startedAt: new Date("2026-12-11T12:01:00Z") },
  {
    ...devRun,
    id: "00000000-0000-4000-8000-000000000003",
    runDate: "2026-12-10",
    status: "stopped",
    stopReason: "No connected inbox, nothing researched",
    found: 0,
    target: 0,
  },
];

export const devRunMpcs: RunMpcView[] = [
  {
    mpcId: "00000000-0000-4000-8000-0000000000a1",
    headline: "Senior Insurance Defense Litigation Associate",
    ownerName: "Sample Recruiter",
    isMine: true,
    target: 10,
    found: 7,
    clean: 5,
    flagged: 2,
    needsResearch: 2,
    dropped: 6,
    shortfallReason: "Found 7 of 10: 4 outside the area, 2 without a verified email",
    exhausted: false,
    done: true,
  },
  {
    mpcId: "00000000-0000-4000-8000-0000000000a2",
    headline: "Employment and Labor Litigation Associate with Class Action and Appellate Experience in Several Jurisdictions",
    ownerName: "Another Sample Recruiter With A Long Name",
    isMine: false,
    target: 10,
    found: 4,
    clean: 2,
    flagged: 2,
    needsResearch: 1,
    dropped: 3,
    shortfallReason: "Found 4 of 10: 3 already pitched for this candidate, 1 with a stale posting",
    exhausted: true,
    done: true,
  },
];

const base: ProspectView = {
  id: "p0",
  mpcId: devRunMpcs[0]!.mpcId,
  mpcHeadline: devRunMpcs[0]!.headline,
  kind: "speculative",
  bucket: "clean",
  companyName: "Sample Coverage Firm",
  domain: "coverage.example.com",
  contactName: "Pat Example",
  contactTitle: "Managing Partner",
  contactEmail: "pat@coverage.example.com",
  emailTier: "T1",
  codes: [],
  infos: [],
  score: { specialty: 3, seniority: 2, location: 2, pay: 1, hiringSignal: 0, decisionMaker: 2, emailTier: 2, total: 12 },
  scoreTotal: 12,
  whyCompany: "Defends national carriers in bad faith matters, the same work the candidate led for six years.",
  whyPerson: "Runs the Phoenix litigation group and hires its associates.",
  postingUrl: null,
  postingTitle: null,
};

export const devProspects: ProspectView[] = orderProspects([
  base,
  {
    ...base,
    id: "p1",
    kind: "advertised",
    companyName: LONG_NAME,
    domain: "longnamed-insurance-defense-and-coverage-partners.example.com",
    contactName: "Jordan Sample",
    contactTitle: "Hiring Partner, Insurance Defense and Coverage Practice Group",
    score: { specialty: 3, seniority: 2, location: 2, pay: 2, hiringSignal: 2, decisionMaker: 2, emailTier: 2, total: 15 },
    scoreTotal: 15,
    postingUrl: LONG_URL,
    postingTitle: "Senior Litigation Associate, Insurance Defense",
  },
  {
    ...base,
    id: "p2",
    kind: "advertised",
    bucket: "flagged",
    companyName: "Sample Trial Group",
    domain: "trialgroup.example.com",
    emailTier: "T2",
    codes: ["weak_email_tier", "company_contact_recent"],
    infos: ["large_firm_other_contact"],
    scoreTotal: 10,
    score: { specialty: 2, seniority: 2, location: 2, pay: 1, hiringSignal: 1, decisionMaker: 1, emailTier: 1, total: 10 },
    postingUrl: "https://jobs.example.com/trial-associate",
    postingTitle: "Trial Associate",
  },
  {
    ...base,
    id: "p3",
    bucket: "flagged",
    companyName: "Sample Regional Counsel",
    domain: "regional.example.com",
    codes: ["mpc_open_question"],
    scoreTotal: 8,
    score: { specialty: 2, seniority: 1, location: 2, pay: 1, hiringSignal: 0, decisionMaker: 1, emailTier: 1, total: 8 },
  },
]);

export const devNeedsResearch: ProspectView[] = [
  { ...base, id: "n1", bucket: "needs_research", companyName: "Sample Startup Legal", domain: "startup.example.com", contactName: null, contactTitle: null, contactEmail: null, emailTier: null, codes: ["no_decision_maker"], score: null, scoreTotal: 0 },
  { ...base, id: "n2", bucket: "needs_research", kind: "advertised", companyName: "Sample Stale Posting LLP", domain: "stale.example.com", emailTier: "T6", codes: ["posting_stale", "no_verified_email"], scoreTotal: 6 },
];

export const devFailures: FailureView[] = [
  {
    candidateId: "c1",
    runId: devRun.id,
    mpcId: devRunMpcs[0]!.mpcId,
    mpcHeadline: devRunMpcs[0]!.headline,
    companyName: "Sample Unreachable Firm",
    domain: "unreachable.example.com",
    reason: "Research stopped before this company was finished",
    at: new Date("2026-12-14T12:30:00Z"),
  },
];

const usageRow = (userId: string, name: string, aiCostUsd: number, prospectsMonth: number): UsageRow => ({
  userId,
  name,
  aiCostUsd,
  webSearches: Math.round(aiCostUsd * 20),
  apolloMatchesToday: 6,
  apolloMatchesMonth: 88,
  prospectsMonth,
  costPerProspectUsd: prospectsMonth > 0 ? Math.round((aiCostUsd / prospectsMonth) * 100) / 100 : null,
});

export const devUsage = {
  rows: [
    usageRow("u1", "Sample Recruiter", 84.2, 140),
    usageRow("u2", "Another Sample Recruiter With A Long Name", 31.5, 96),
    usageRow("u3", "Sample Owner", 0, 0),
  ],
  total: usageRow("", "Team", 115.7, 236),
};

export const devCampaignResearch: CampaignResearch = {
  run: devRun,
  exhausted: [{ id: devRunMpcs[1]!.mpcId, headline: devRunMpcs[1]!.headline }],
  apolloLookupsToday: 14,
};

export const devAudit: AuditRow[] = [
  {
    id: "l1",
    at: new Date("2026-12-14T12:02:05Z"),
    step: "discovery",
    mpcHeadline: devRunMpcs[0]!.headline,
    companyName: null,
    error: null,
    input: { segments: ["insurance defense|phoenix az"] },
    output: { companies: 18, note: "Fewer firms in this segment than usual" },
  },
  {
    id: "l2",
    at: new Date("2026-12-14T12:04:10Z"),
    step: "posting",
    mpcHeadline: devRunMpcs[0]!.headline,
    companyName: LONG_NAME,
    error: null,
    input: { url: LONG_URL },
    output: { live: true, source: "greenhouse", text: "x".repeat(400) },
  },
  {
    id: "l3",
    at: new Date("2026-12-14T12:05:30Z"),
    step: "apollo_match",
    mpcHeadline: devRunMpcs[0]!.headline,
    companyName: "Sample Coverage Firm",
    error: null,
    input: { domain: "coverage.example.com", "x-api-key": "[redacted]" },
    output: { email_status: "verified" },
  },
  {
    id: "l4",
    at: new Date("2026-12-14T12:30:00Z"),
    step: "result",
    mpcHeadline: devRunMpcs[0]!.headline,
    companyName: "Sample Unreachable Firm",
    error: "Research stopped before this company was finished",
    input: { attempts: 3 },
    output: { status: "failed" },
  },
];

/** The MPC Research card: ?research= normal (default), exhausted, preview (a preview still running) or none. */
export function devMpcResearch(state: string | undefined): MpcResearchView {
  const lastDaily = {
    runId: devRun.id,
    runDate: devRun.runDate,
    status: "done" as const,
    shortfallReason: devRunMpcs[0]!.shortfallReason,
    isToday: true,
    target: 10,
    found: 7,
    clean: 5,
    flagged: 2,
    needsResearch: 2,
    dropped: 6,
  };
  const previewProspects: ProspectView[] = [
    { ...devNeedsResearch[0]!, id: "v1", codes: ["preview_no_lookup"], contactName: "Sam Example", contactTitle: "Partner" },
    { ...devNeedsResearch[1]!, id: "v2", codes: ["preview_no_lookup", "posting_stale"] },
  ];
  if (state === "none") return { lastDaily: null, exhausted: false, preview: null, previewedToday: false, canPreview: true, canEdit: true };
  return {
    lastDaily: state === "exhausted" ? { ...lastDaily, found: 0, shortfallReason: "Found 0 of 10: 12 already pitched for this candidate" } : lastDaily,
    exhausted: state === "exhausted",
    preview: {
      runId: "00000000-0000-4000-8000-000000000009",
      runDate: "2026-12-14",
      status: state === "preview" ? "running" : "done",
      finished: state !== "preview",
      prospects: state === "preview" ? [] : previewProspects,
    },
    previewedToday: state === "preview",
    canPreview: true,
    canEdit: true,
  };
}
