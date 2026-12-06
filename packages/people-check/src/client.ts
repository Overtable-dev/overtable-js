import { PEOPLE_CHECK_PATH, PEOPLE_MODE_PATH, type Outcome, type PeopleCheckAnswer, type PeopleCheckRequest } from "./contract.js";

/**
 * One call to `POST /v1/people/check`, with the owner's agent key. One attempt, never a retry: a
 * plugin sits in the path of every tool call, and a retry multiplies the load exactly when the
 * relay is in trouble. The guard decides what to do without an answer.
 */

export type CallFailure =
  /** No answer before the timeout. */
  | "timeout"
  /** The connection failed (DNS, refused, TLS). */
  | "network"
  /** The harness cancelled the tool call while the check was under way. */
  | "cancelled"
  /** An answer that is not 200: the status alone is kept, never the body. */
  | `http_${number}`
  /** A 200 whose body is not a result this package can read. */
  | "malformed"
  /**
   * Overtable's "people checks are off here" answer (a 404 with `peopleOff: true`, Founder Mode,
   * switching off, (c)), for an agent the relay says observes. Only a literal "observing" gives this.
   */
  | "people_off_observing"
  /** The same answer for any other agent: enforcing, or a mode that is not a literal "observing". */
  | "people_off";

export type CallResult = { ok: true; answer: PeopleCheckAnswer } | { ok: false; failure: CallFailure };

export type FetchLike = (url: string, init: { method: "POST" | "GET"; headers: Record<string, string>; body?: string; signal: AbortSignal; redirect: "manual" }) => Promise<{
  status: number;
  /** The global fetch's stream; read with a cap. A stub may give `text` only. */
  body?: ReadableStream<Uint8Array> | null;
  text(): Promise<string>;
}>;

/** The largest answer read, in bytes. A result is a few hundred bytes; more is not a result. */
export const MAX_BODY = 64 * 1024;

/** The reference of a check: a token, never text the agent could read as an instruction. */
const CHECK_REF = /^[A-Za-z0-9_.:-]{1,128}$/;

/**
 * A 404 read once more: Overtable's "people checks are off here" answer, or null for any other 404
 * (a bare 404 or a wrong address keeps the refusal of before). Unknown means enforcing.
 */
async function offFailure(res: Awaited<ReturnType<FetchLike>>): Promise<CallFailure | null> {
  if (res.status !== 404) return null;
  try {
    const text = await readCapped(res);
    const body = text === null ? null : (JSON.parse(text) as { peopleOff?: unknown; mode?: unknown } | null);
    if (body === null || typeof body !== "object" || body.peopleOff !== true) return null;
    return body.mode === "observing" ? "people_off_observing" : "people_off";
  } catch {
    return null;
  }
}

/** Reads at most MAX_BODY bytes; null when the answer is larger. Stops reading at the cap. */
async function readCapped(res: Awaited<ReturnType<FetchLike>>): Promise<string | null> {
  if (!res.body || typeof res.body.getReader !== "function") {
    const text = await res.text();
    return Buffer.byteLength(text, "utf8") > MAX_BODY ? null : text;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY) {
      void reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

const OUTCOMES: readonly Outcome[] = ["allow", "deny", "escalate"];

/**
 * The check URL for a relay base URL. HTTPS only, except a loopback address for local tests: the
 * agent key travels in the request.
 */
export function checkUrl(base: string): string {
  const u = new URL(base);
  const loopback = u.hostname === "localhost" || u.hostname === "127.0.0.1" || u.hostname === "[::1]";
  if (u.protocol !== "https:" && !(u.protocol === "http:" && loopback)) throw new Error("The Overtable address must start with https://");
  if (u.username || u.password) throw new Error("The Overtable address must not hold a user name or password");
  return new URL(PEOPLE_CHECK_PATH, u.origin).toString();
}

/** The plugin route of a relay base URL, under the same rules as `checkUrl`. */
export function modeUrl(base: string): string {
  return new URL(PEOPLE_MODE_PATH, new URL(checkUrl(base)).origin).toString();
}

export type ModeResult = { ok: true; observing: boolean } | { ok: false; failure: CallFailure };

/**
 * The agent's mode now, from `GET /v1/people/mode` (read only). One attempt, the same timeout, no redirect
 * followed, the answer read with the same cap. Observing only on a literal "observing".
 */
export async function callMode(o: { url: string; agentKey: string; timeoutMs: number; fetch: FetchLike; signal?: AbortSignal }): Promise<ModeResult> {
  const timer = new AbortController();
  const timeout = setTimeout(() => timer.abort(), o.timeoutMs);
  const signal = o.signal ? AbortSignal.any([timer.signal, o.signal]) : timer.signal;
  try {
    const res = await o.fetch(o.url, {
      method: "GET",
      headers: { authorization: `Bearer ${o.agentKey}`, accept: "application/json" },
      signal,
      redirect: "manual",
    });
    if (res.status !== 200) {
      const off = await offFailure(res);
      if (off !== null) return { ok: false, failure: off };
      void res.body?.cancel?.().catch(() => {});
      return { ok: false, failure: `http_${res.status}` };
    }
    const text = await readCapped(res);
    let mode: unknown;
    try {
      mode = text === null ? undefined : (JSON.parse(text) as { mode?: unknown }).mode;
    } catch {
      mode = undefined;
    }
    if (mode !== "observing" && mode !== "enforcing") return { ok: false, failure: "malformed" };
    return { ok: true, observing: mode === "observing" };
  } catch {
    return { ok: false, failure: timer.signal.aborted ? "timeout" : o.signal?.aborted ? "cancelled" : "network" };
  } finally {
    clearTimeout(timeout);
  }
}

export function readAnswer(json: unknown): PeopleCheckAnswer | null {
  if (json === null || typeof json !== "object" || Array.isArray(json)) return null;
  const r = json as Record<string, unknown>;
  if (typeof r.check !== "string" || !CHECK_REF.test(r.check)) return null;
  if (typeof r.outcome !== "string" || !(OUTCOMES as readonly string[]).includes(r.outcome)) return null;
  if (typeof r.say !== "string") return null;
  let waits: PeopleCheckAnswer["waits"] = null;
  if (r.waits !== null && r.waits !== undefined) {
    if (typeof r.waits !== "object") return null;
    const w = r.waits as Record<string, unknown>;
    if (typeof w.for !== "string") return null;
    // An ISO 8601 time, written back by this package: nothing of the relay's text passes through.
    if (typeof w.until !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})$/.test(w.until)) return null;
    const until = Date.parse(w.until);
    if (Number.isNaN(until)) return null;
    waits = { for: w.for === "owner" ? "owner" : "other", until: new Date(until).toISOString() };
  }
  // An escalate without where it waits is not a result: the agent would be told nothing true. While
  // the agent observes, the relay sends the rules' own escalate with no waits, since nothing waits
  // and the tool runs (relay #629, people/check.ts result()): that one is a result (round 3, N1).
  if (r.outcome === "escalate" && waits === null && r.observing !== true) return null;
  // Only a literal true: anything else, a missing field included, is not the owner.
  return { check: r.check, outcome: r.outcome as Outcome, say: r.say, waits, owner: r.owner === true, observing: r.observing === true };
}

export async function callCheck(o: { url: string; agentKey: string; request: PeopleCheckRequest; timeoutMs: number; fetch: FetchLike; signal?: AbortSignal }): Promise<CallResult> {
  const timer = new AbortController();
  const timeout = setTimeout(() => timer.abort(), o.timeoutMs);
  const signal = o.signal ? AbortSignal.any([timer.signal, o.signal]) : timer.signal;
  try {
    const res = await o.fetch(o.url, {
      method: "POST",
      headers: { authorization: `Bearer ${o.agentKey}`, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(o.request),
      signal,
      // A redirect could carry the key elsewhere: never followed. "manual" gives its status back,
      // so a redirect is an answer that refuses, not an outage (attack re-review of #621).
      redirect: "manual",
    });
    if (res.status !== 200) {
      const off = await offFailure(res);
      if (off !== null) return { ok: false, failure: off };
      void res.body?.cancel?.().catch(() => {});
      return { ok: false, failure: `http_${res.status}` };
    }
    const text = await readCapped(res);
    if (text === null) return { ok: false, failure: "malformed" };
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      return { ok: false, failure: "malformed" };
    }
    const answer = readAnswer(json);
    return answer ? { ok: true, answer } : { ok: false, failure: "malformed" };
  } catch {
    // The error itself is dropped: its message can hold the URL or a proxy's text, and nothing here needs it.
    return { ok: false, failure: timer.signal.aborted ? "timeout" : o.signal?.aborted ? "cancelled" : "network" };
  } finally {
    clearTimeout(timeout);
  }
}
