export type ApolloPerson = { id: string; firstName: string; lastNameObfuscated: string | null; title: string | null };

export type ApolloMatch = {
  id: string;
  firstName: string | null;
  lastName: string | null;
  title: string | null;
  email: string | null;
  emailStatus: string | null;
  /** True or false when the response says so, null when it carries no catch-all field. */
  catchAll: boolean | null;
  orgDomain: string | null;
  city: string | null;
  state: string | null;
};

/** credits_exhausted: HTTP 402, or a 4xx whose response says the account is out of credits. */
export type ApolloErrorKind = "unauthorized" | "credits_exhausted" | "rate_limited" | "server" | "bad_request";

/** Any failure from Apollo. The message carries the operation and HTTP status only, never the key or a response body. */
export class ApolloError extends Error {
  readonly kind: ApolloErrorKind;
  readonly status: number;
  constructor(message: string, kind: ApolloErrorKind, status: number) {
    super(message);
    this.name = "ApolloError";
    this.kind = kind;
    this.status = status;
  }
}

export interface ApolloApi {
  /** True only when Apollo reports the key healthy and logged in. */
  authHealth(key: string): Promise<boolean>;
  /** People API Search. Costs no credits and returns no emails. */
  searchPeople(
    key: string,
    q: { domain: string; titles: string[]; seniorities: string[]; locations: string[]; perPage: number },
  ): Promise<ApolloPerson[]>;
  /** People Enrichment. Uses Apollo credits. Never asks for personal emails or phones. */
  matchPerson(key: string, by: { id: string } | { name: string; domain: string }): Promise<ApolloMatch | null>;
}

const BASE = "https://api.apollo.io/api/v1";
const REQUEST_TIMEOUT_MS = 30_000;
const CATCH_ALL_KEY = /catchall|catch_all|accept_all/i;

type Json = Record<string, unknown>;

const obj = (v: unknown): Json | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : null);
const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);

/**
 * People Enrichment response to ApolloMatch. Every field name Apollo uses is read here and nowhere else.
 * Apollo documents no catch-all field, so any key of the person containing catchall, catch_all or accept_all
 * counts: true makes catchAll true, false makes it false, none leaves it null.
 */
export function parseMatch(raw: unknown): ApolloMatch | null {
  const person = obj(obj(raw)?.person);
  if (!person) return null;
  const id = str(person.id);
  if (!id) return null;
  let catchAll: boolean | null = null;
  for (const [k, v] of Object.entries(person)) {
    if (!CATCH_ALL_KEY.test(k) || typeof v !== "boolean") continue;
    if (v) {
      catchAll = true;
      break;
    }
    catchAll = false;
  }
  const org = obj(person.organization);
  return {
    id,
    firstName: str(person.first_name),
    lastName: str(person.last_name),
    title: str(person.title),
    email: str(person.email),
    emailStatus: str(person.email_status),
    catchAll,
    orgDomain: str(org?.primary_domain),
    city: str(person.city),
    state: str(person.state),
  };
}

function parseSearch(raw: unknown): ApolloPerson[] {
  const list = obj(raw)?.people;
  if (!Array.isArray(list)) return [];
  const out: ApolloPerson[] = [];
  for (const item of list) {
    const p = obj(item);
    const id = str(p?.id);
    const firstName = str(p?.first_name);
    if (!p || !id || !firstName) continue;
    out.push({ id, firstName, lastNameObfuscated: str(p.last_name_obfuscated), title: str(p.title) });
  }
  return out;
}

const CREDITS = /credit/i;
/** At most this much of an error response is read, only to look for a credits message. */
const ERROR_BODY_MAX_CHARS = 4_000;

function kindFor(status: number, body = ""): ApolloErrorKind {
  if (status === 402) return "credits_exhausted";
  if (status >= 400 && status < 500 && status !== 429 && CREDITS.test(body)) return "credits_exhausted";
  if (status === 401 || status === 403) return "unauthorized";
  if (status === 429) return "rate_limited";
  if (status >= 500) return "server";
  return "bad_request";
}

async function drain(res: Response): Promise<void> {
  try {
    await res.body?.cancel();
  } catch {
    // The body is discarded either way.
  }
}

/** One POST or GET. Retries once on 5xx with the first body drained; 4xx is never retried. */
async function send(op: string, key: string, path: string, body?: unknown): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    let res: Response;
    try {
      res = await fetch(`${BASE}${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: { "x-api-key": key, "content-type": "application/json", accept: "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch {
      // Covers timeouts. The underlying error is not passed on.
      throw new ApolloError(`Apollo ${op} failed: network error`, "server", 0);
    }
    if (res.status >= 500 && attempt === 0) {
      await drain(res);
      continue;
    }
    if (!res.ok) {
      // A 4xx body is read only to tell a credits problem apart. It never goes into the error.
      let body = "";
      if (res.status >= 400 && res.status < 500) {
        try {
          body = (await res.text()).slice(0, ERROR_BODY_MAX_CHARS);
        } catch {
          body = "";
        }
      } else {
        await drain(res);
      }
      throw new ApolloError(`Apollo ${op} failed: HTTP ${res.status}`, kindFor(res.status, body), res.status);
    }
    return res;
  }
}

async function readJson(res: Response): Promise<unknown> {
  try {
    return await res.json();
  } catch {
    return null;
  }
}

export function createApolloApi(): ApolloApi {
  return {
    async authHealth(key) {
      try {
        const res = await send("key check", key, "/auth/health");
        const b = obj(await readJson(res));
        return b?.healthy === true && b?.is_logged_in === true;
      } catch (e) {
        // A rejected key is simply not healthy. Other failures (network, 5xx, rate limit) surface to the caller.
        if (e instanceof ApolloError && e.kind === "unauthorized") return false;
        throw e;
      }
    },

    async searchPeople(key, q) {
      const res = await send("people search", key, "/mixed_people/api_search", {
        q_organization_domains_list: [q.domain],
        person_titles: q.titles,
        person_seniorities: q.seniorities,
        person_locations: q.locations,
        page: 1,
        per_page: q.perPage,
      });
      return parseSearch(await readJson(res));
    },

    async matchPerson(key, by) {
      const identity =
        "id" in by
          ? { id: by.id }
          : { name: by.name, domain: by.domain };
      const res = await send("people match", key, "/people/match", {
        ...identity,
        reveal_personal_emails: false,
        reveal_phone_number: false,
        run_waterfall_email: false,
        run_waterfall_phone: false,
      });
      return parseMatch(await readJson(res));
    },
  };
}

let testApi: ApolloApi | undefined;

/** Test only: replace the Apollo client with a fake. */
export function setTestApolloApi(api: ApolloApi | undefined): void {
  if (process.env.NODE_ENV !== "test") throw new Error("setTestApolloApi is only available when NODE_ENV is 'test'");
  testApi = api;
}

let real: ApolloApi | undefined;

/** The test override if set, else the fetch implementation. */
export function apolloApi(): ApolloApi {
  return testApi ?? (real ??= createApolloApi());
}
