import type { Tx } from "@/db/client";
import { researchLog } from "@/db/schema";
import { loadApolloKey } from "@/lib/apollo/connection";

export type LogStepName =
  | "discovery"
  | "company_checks"
  | "hard_filters"
  | "posting"
  | "apollo_search"
  | "ai_pick"
  | "web_contact"
  | "apollo_match"
  | "contact_checks"
  | "result";

export const MAX_LOG_CHARS = 16_000;
const REDACTED = "[redacted]";
const SECRET_FIELD = /^x-api-key$/i;

/** Replaces every occurrence of a secret in strings, and every x-api-key field, with "[redacted]". */
export function redact(value: unknown, secrets: string[]): unknown {
  const scrub = (s: string) => secrets.reduce((out, secret) => (secret ? out.split(secret).join(REDACTED) : out), s);
  const walk = (v: unknown, depth: number): unknown => {
    if (typeof v === "string") return scrub(v);
    if (v === null || typeof v !== "object") return v;
    if (depth > 20) return REDACTED;
    if (v instanceof Date) return v.toISOString();
    if (Array.isArray(v)) return v.map((x) => walk(x, depth + 1));
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) out[scrub(k)] = SECRET_FIELD.test(k) ? REDACTED : walk(x, depth + 1);
    return out;
  };
  return walk(value, 0);
}

/** A JSON value whose text is at most 16,000 characters. Longer values are kept as a cut text preview. */
export function truncateJson(value: unknown): unknown {
  if (value === undefined) return null;
  let text: string;
  try {
    text = JSON.stringify(value) ?? "null";
  } catch {
    return { truncated: true, text: "[unserializable]" };
  }
  if (text.length <= MAX_LOG_CHARS) return JSON.parse(text);
  return { truncated: true, text: text.slice(0, MAX_LOG_CHARS) };
}

/**
 * The key is looked up per transaction so a caller can never forget to pass it. A key that cannot
 * be decrypted was never usable here, so there is nothing to redact.
 */
const keyCache = new WeakMap<object, Promise<string[]>>();
function secretsFor(tx: Tx): Promise<string[]> {
  let p = keyCache.get(tx);
  if (!p) {
    p = loadApolloKey(tx).then(
      (k) => (k?.key ? [k.key] : []),
      () => [],
    );
    keyCache.set(tx, p);
  }
  return p;
}

/**
 * Appends one audit row. Input, output and error pass through redaction (the agency's Apollo key
 * and any x-api-key field become "[redacted]") and each is cut to 16,000 characters.
 * tx must come from withAgency.
 */
export async function logStep(
  tx: Tx,
  row: {
    agencyId: string;
    runId: string;
    mpcId?: string | null;
    candidateId?: string | null;
    step: LogStepName;
    input: unknown;
    output?: unknown;
    error?: string | null;
  },
): Promise<void> {
  const secrets = await secretsFor(tx);
  const error = row.error ? String(redact(row.error, secrets)).slice(0, MAX_LOG_CHARS) : null;
  await tx.insert(researchLog).values({
    agencyId: row.agencyId,
    runId: row.runId,
    mpcId: row.mpcId ?? null,
    candidateId: row.candidateId ?? null,
    step: row.step,
    input: truncateJson(redact(row.input, secrets)),
    output: row.output === undefined ? null : truncateJson(redact(row.output, secrets)),
    error,
  });
}
