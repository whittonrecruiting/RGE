import { contentHash, emailHtml } from "@/lib/drafting/content";
import type { DraftContent } from "@/lib/drafting/types";
import type { FeedCard, FeedView } from "@/lib/drafting/queries";
import { NO_POSTAL_ADDRESS } from "@/lib/drafting/blocked";

// Made-up drafts for /dev/approvals: example.com firms and made-up people only.

export const DEV_TODAY = "2026-12-14";

// Same names as CHECKS_PASSED in src/lib/drafting/queries.ts (that module reads the database).
const CHECKS_PASSED_LIST = ["Company exclusions", "Repeat contact", "Decline history", "Hard filters", "Decision maker", "Work email", "Draft guard"];

const SIGNATURE = "<b>Jordan Sample</b><br>Principal, Sample Search Partners<br>(555) 010-0100";
const POSTAL = "100 Example Street, Suite 200, Phoenix, AZ 85004";
const OPT_OUT = "Prefer not to receive these candidate introductions? Reply 'stop' and I'll remove you.";

function body(first: string, location: string, role: string, background: string, bullets: [string, string, string]): string {
  return [
    `Hi ${first},`,
    "",
    `I'm working with a ${location} ${role} whose ${background} could be relevant to your team:`,
    "",
    ...bullets.map((b) => `- ${b}`),
    "",
    "Would you be open to a call to discuss?",
    "",
    "Best,",
  ].join("\n");
}

function content(toEmail: string, subject: string, text: string): DraftContent {
  return { inboxId: "inbox-1", toEmail, subject, body: text, signatureHtml: SIGNATURE, postalAddress: POSTAL, optOut: OPT_OUT };
}

function card(n: number, p: Partial<FeedCard> & Pick<FeedCard, "kind" | "companyName" | "content">): FeedCard {
  return {
    draftId: `00000000-0000-4000-8000-00000000000${n}`,
    versionId: `00000000-0000-4000-9000-00000000000${n}`,
    hash: contentHash(p.content),
    status: "pending",
    flagged: false,
    flags: [],
    infos: [],
    runDate: DEV_TODAY,
    mpcId: "00000000-0000-4000-a000-000000000001",
    mpcHeadline: "Commercial Litigation Associate, Phoenix",
    contactName: null,
    contactTitle: null,
    html: emailHtml(p.content),
    whyCompany: "",
    whyPerson: null,
    postingUrl: null,
    emailTier: "T1",
    score: 10,
    checksPassed: CHECKS_PASSED_LIST,
    decidedAt: null,
    autoApproved: false,
    noConsent: false,
    ...p,
  };
}

const litigation = (): [string, string, string] => [
  "First chaired two jury trials to verdict",
  "Took or defended 40 depositions in complex disputes",
  "Led discovery on a large breach of contract matter",
];

export const devCards: FeedCard[] = [
  card(1, {
    kind: "speculative",
    companyName: "Northwind Example Logistics",
    contactName: "Morgan Lee",
    contactTitle: "General Counsel",
    flagged: true,
    flags: ["The email address is not fully verified", "No consent is on file to send this candidate"],
    noConsent: true,
    emailTier: "T2",
    score: 9,
    whyCompany: "Regional carrier with a small in-house legal team and growing contract volume.",
    whyPerson: "Leads the legal team and signs off on outside counsel.",
    content: content(
      "morgan.lee@northwind.example.com",
      "In-House Counsel?",
      body("Morgan", "Dallas", "in-house counsel", "commercial contracts background", [
        "Negotiated over 300 vendor and carrier agreements",
        "Built the contract playbook for a national carrier",
        "Cut outside counsel spend by a third in two years",
      ]),
    ),
  }),
  card(2, {
    kind: "advertised",
    companyName: "Harlow Example LLP",
    contactName: "Dana Reyes",
    contactTitle: "Managing Partner",
    score: 15,
    whyCompany: "Posted a commercial litigation associate role in Phoenix that matches the candidate's practice and years.",
    whyPerson: "Managing partner of the Phoenix office.",
    postingUrl: "https://harlow.example.com/careers/commercial-litigation-associate",
    infos: ["Sample note shown in More"],
    content: content(
      "dana.reyes@harlow.example.com",
      "Commercial Litigation Associate?",
      body("Dana", "Phoenix", "commercial litigation associate", "trial and arbitration background", litigation()),
    ),
  }),
  card(3, {
    kind: "speculative",
    companyName: "Juniper Example Health",
    contactName: "Priya Natarajan",
    contactTitle: "Deputy General Counsel",
    score: 12,
    whyCompany: "Healthcare system with a regulatory practice close to the candidate's.",
    whyPerson: "Runs the regulatory group.",
    content: content(
      "priya.natarajan@juniper.example.org",
      "Healthcare Regulatory Counsel?",
      body("Priya", "Phoenix", "healthcare attorney", "regulatory and compliance background", [
        "Led Stark and Anti-Kickback reviews for 60 deals",
        "Managed two self-disclosures to resolution",
        "Built compliance training for a large hospital system",
      ]),
    ),
  }),
  card(4, {
    kind: "speculative",
    companyName: "Copperline Example Group",
    contactName: "Sam Ortiz",
    contactTitle: "Chief Legal Officer",
    runDate: "2026-12-11",
    score: 8,
    whyCompany: "Construction group with frequent contract disputes.",
    content: content(
      "sam.ortiz@copperline.example.net",
      "Commercial Litigation Associate?",
      body("Sam", "Phoenix", "commercial litigation associate", "construction dispute background", litigation()),
    ),
  }),
  card(5, {
    kind: "advertised",
    companyName: "Bayview Example Partners",
    contactName: "Alex Chen",
    contactTitle: "Hiring Partner",
    status: "approved",
    decidedAt: new Date("2026-12-14T16:00:00Z"),
    score: 13,
    whyCompany: "Posted an associate role in the candidate's practice area.",
    postingUrl: "https://bayview.example.com/jobs/associate",
    content: content(
      "alex.chen@bayview.example.com",
      "Litigation Associate?",
      body("Alex", "Phoenix", "litigation associate", "trial background", litigation()),
    ),
  }),
];

export const devView: FeedView = {
  today: DEV_TODAY,
  cards: devCards,
  held: [
    { draftId: "00000000-0000-4000-8000-000000000011", companyName: "Lakeshore Example Bank", reason: "No first name for this contact." },
    {
      draftId: "00000000-0000-4000-8000-000000000012",
      companyName: "Summit Example Manufacturing With A Very Long Company Name For Wrapping Checks",
      reason: "A bullet did not match a usable fact, twice.",
    },
  ],
  counts: { pending: 4, clean: 3, flagged: 1, deniedToday: 1, approvedToday: 1 },
  blocked: null,
};

export const devEmptyView: FeedView = {
  today: DEV_TODAY,
  cards: [],
  held: [],
  counts: { pending: 0, clean: 0, flagged: 0, deniedToday: 0, approvedToday: 0 },
  blocked: NO_POSTAL_ADDRESS,
};
