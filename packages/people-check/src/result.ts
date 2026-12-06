import { checkUrl, type CallFailure, type FetchLike } from "./client.js";
import { PEOPLE_RESULT_PATH } from "./contract.js";

/**
 * The tool's result, reported after it ran (Founder Mode, F4): so the owner's record says "Done" (or
 * "Answered", "Failed") and the next same call is told the truth: a tool that did run is never left
 * as allowed and not done.
 *
 * What is sent is short scalar fields only (`resultFields`): from the tool's answer, an object (or
 * JSON text of one), each top-level field whose name is a plain word and whose value is a boolean,
 * a finite number or a text of at most 200 characters, at most 16 of them. Nothing nested, no list,
 * nothing long: a result is what the tool did, never a document. The relay checks it against the
 * method's response schema and refuses anything that holds who asked.
 *
 * One call, never a retry on a failure. One exception, the relay's own advice: when it answers 400
 * (the fields do not fit the method's response schema, or hold an id or an address), the plugin
 * reports once more with no field at all, so the record still says the tool ran ("report less").
 */

export const RESULT_LIMITS = { fields: 16, text: 200, name: /^[A-Za-z][A-Za-z0-9_]{0,63}$/ } as const;

/**
 * The longest a report waits for the relay, whatever the check's timeout: a report comes after the tool
 * ran and must never hold up the agent (review of #684). The plugins also send it without waiting.
 */
export const RESULT_TIMEOUT_MS = 1_500;

export type ResultFields = Record<string, string | number | boolean>;

/** The short scalar fields of a tool's answer; an empty object when there are none. Never throws. */
export function resultFields(value: unknown): ResultFields {
  let v = value;
  if (typeof v === "string") {
    if (v.length > 64 * 1024) return {};
    try {
      v = JSON.parse(v) as unknown;
    } catch {
      return {};
    }
  }
  if (v === null || typeof v !== "object" || Array.isArray(v)) return {};
  const out: ResultFields = {};
  let n = 0;
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
    if (n >= RESULT_LIMITS.fields) break;
    if (!RESULT_LIMITS.name.test(k)) continue;
    if (typeof x === "boolean" || (typeof x === "number" && Number.isFinite(x)) || (typeof x === "string" && x.length <= RESULT_LIMITS.text && !/[\u0000-\u001f\u007f]/.test(x))) {
      out[k] = x;
      n += 1;
    }
  }
  return out;
}

export function resultUrl(base: string): string {
  return new URL(PEOPLE_RESULT_PATH, new URL(checkUrl(base)).origin).toString();
}

/** What a report came to, for the builder's log: names and statuses only, never a value. */
export interface ResultLogLine {
  event: "result";
  check: string;
  status: "done" | "failed";
  /** The number of fields sent in the report that was kept (0 after the fallback). */
  fields: number;
  /** True when the relay kept the report. */
  kept: boolean;
  /** Why it was not kept (or why the first report was refused, when the fallback was kept). */
  failure: CallFailure | null;
  /** True when the first report was refused with a 400 and the one with no field was sent. */
  fallback: boolean;
}

async function post(o: { url: string; agentKey: string; body: unknown; timeoutMs: number; fetch: FetchLike }): Promise<CallFailure | null> {
  const timer = new AbortController();
  const timeout = setTimeout(() => timer.abort(), o.timeoutMs);
  try {
    const res = await o.fetch(o.url, {
      method: "POST",
      headers: { authorization: `Bearer ${o.agentKey}`, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(o.body),
      signal: timer.signal,
      redirect: "manual",
    });
    void res.body?.cancel?.().catch(() => {});
    return res.status === 200 ? null : `http_${res.status}`;
  } catch {
    return timer.signal.aborted ? "timeout" : "network";
  } finally {
    clearTimeout(timeout);
  }
}

/** Reports one tool's result. Never throws: a report that fails changes nothing the tool did. */
export async function reportResult(o: { url: string; agentKey: string; check: string; failed: boolean; result: unknown; timeoutMs: number; fetch: FetchLike }): Promise<ResultLogLine> {
  const url = resultUrl(o.url);
  const timeoutMs = Math.min(o.timeoutMs, RESULT_TIMEOUT_MS);
  if (o.failed) {
    const failure = await post({ ...o, url, timeoutMs, body: { check: o.check, status: "failed" } });
    return { event: "result", check: o.check, status: "failed", fields: 0, kept: failure === null, failure, fallback: false };
  }
  const fields = resultFields(o.result);
  const first = await post({ ...o, url, timeoutMs, body: { check: o.check, status: "done", result: fields } });
  // Only the relay's 400 sends the report again with no field: never a timeout or any other failure, which is not retried.
  if (first !== "http_400" || Object.keys(fields).length === 0) {
    return { event: "result", check: o.check, status: "done", fields: Object.keys(fields).length, kept: first === null, failure: first, fallback: false };
  }
  const second = await post({ ...o, url, timeoutMs, body: { check: o.check, status: "done", result: {} } });
  return { event: "result", check: o.check, status: "done", fields: 0, kept: second === null, failure: second ?? first, fallback: true };
}
