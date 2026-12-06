import { createHmac, timingSafeEqual } from "node:crypto";
import type { Decision, Guard } from "../../people-check/src/guard.js";
import { json, type RawRequest, type Reply } from "./http.js";

/**
 * The Retell recipe. Two endpoints, both behind Retell's signature:
 *
 * 1. The inbound call webhook (`call_inbound`). Retell posts `from_number` before the call is
 *    answered, and a reply of `{"call_inbound": {"reject": true}}` hangs up "before any agent or voice
 *    setup" (https://docs.retellai.com/features/inbound-call-webhook). The recipe checks the
 *    operation the builder names for answering a call (`calls.answer` by default) with the caller's
 *    number, and rejects the call only when Overtable itself refuses it. Otherwise the call is
 *    answered, and the number goes to the call as a dynamic variable, for the functions to read.
 * 2. The custom function. Retell posts `name`, `args` and `call`
 *    (https://docs.retellai.com/build/single-multi-prompt/custom-function); the documented `call`
 *    shows no `from_number`, so the caller is the number the inbound webhook set on the call. The
 *    recipe checks the function as the operation the builder marked, and only when Overtable lets it
 *    run does it forward the request, unchanged, to the builder's own function endpoint.
 *
 * Who asks, on a phone line: always the channel `phone` and never the owner. A caller's number can be
 * faked, so the relay reads `phone` as a claimed channel: the caller is a Stranger until a code
 * confirms them (plan, section 3). The number is sent so that a rule on one person on file (a
 * blocked number) can apply, never to raise anyone's level.
 */

export const RETELL_SIGNATURE_HEADER = "x-retell-signature";
/** "within 5 minutes of the current time" (https://docs.retellai.com/features/secure-webhook). */
export const RETELL_SIGNATURE_WINDOW_MS = 5 * 60 * 1000;
export const DEFAULT_ANSWER_OPERATION = "calls.answer";
/** The dynamic variable the inbound webhook sets and the functions read. Do not reuse its name for anything else. */
export const DEFAULT_CALLER_VARIABLE = "overtable_caller";

/**
 * Retell's signature, as https://docs.retellai.com/features/secure-webhook documents it: the header
 * is `v={timestamp},d={hex_digest}`, the timestamp in milliseconds, and the digest
 * `HMAC-SHA256(raw_body + timestamp, api_key)`, the timestamp within 5 minutes of now. Only the API
 * key "that has a webhook badge next to it" verifies.
 */
export function verifyRetell(rawBody: string, header: string | undefined, apiKey: string, now: number = Date.now()): boolean {
  if (typeof header !== "string" || apiKey === "") return false;
  const m = /^v=(\d+),d=([0-9a-fA-F]+)$/.exec(header.trim());
  if (!m) return false;
  const ts = Number(m[1]);
  if (!Number.isSafeInteger(ts) || Math.abs(now - ts) > RETELL_SIGNATURE_WINDOW_MS) return false;
  const expected = createHmac("sha256", apiKey).update(rawBody + m[1]).digest();
  const given = Buffer.from(m[2]!, "hex");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** The header Retell would send for this body at this time. For tests and for the docs' sample requests. */
export function signRetell(rawBody: string, apiKey: string, now: number = Date.now()): string {
  return `v=${now},d=${createHmac("sha256", apiKey).update(rawBody + String(now)).digest("hex")}`;
}

export interface RetellOptions {
  guard: Guard;
  /** The Retell API key with the webhook badge. Kept in this object only. */
  apiKey: string;
  /** The operation an incoming call is checked as. Default `calls.answer`. */
  answerOperation?: string;
  /** Default `overtable_caller`. */
  callerVariable?: string;
  now?: () => number;
}

const parse = (body: string): Record<string, unknown> | null => {
  try {
    const v = JSON.parse(body) as unknown;
    return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
};
const obj = (v: unknown): Record<string, unknown> | null => (v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);

/** What the agent hears from a function that did not run: Retell hands the whole answer to the agent. */
export function notRun(d: Exclude<Decision, { action: "run" }>): Reply {
  if (d.action === "wait") return json(200, { status: "waiting", say: d.say, until: d.until || null });
  return json(200, { status: "refused", say: d.say });
}

/** `POST` from Retell's inbound call webhook. */
export async function retellInbound(req: RawRequest, o: RetellOptions): Promise<Reply> {
  const now = (o.now ?? Date.now)();
  if (!verifyRetell(req.body, req.headers[RETELL_SIGNATURE_HEADER], o.apiKey, now)) return json(401, { error: "bad_signature" });
  const body = parse(req.body);
  const inbound = obj(body?.call_inbound);
  if (body?.event !== "call_inbound" || !inbound) return json(400, { error: "not_call_inbound" });
  const from = typeof inbound.from_number === "string" ? inbound.from_number : null;
  const d = await o.guard.decide({ who: { channel: "phone", sender: from, owner: false }, tool: o.answerOperation ?? DEFAULT_ANSWER_OPERATION, params: {} });
  // Only Overtable's own refusal hangs up. A call that waits, an outage or a call that cannot be
  // checked is answered: answering does nothing by itself, and every function is checked on its own.
  if (d.action === "refuse" && d.basis === "checked") return json(200, { call_inbound: { reject: true } });
  const variables: Record<string, string> = {};
  if (from !== null) variables[o.callerVariable ?? DEFAULT_CALLER_VARIABLE] = from;
  return json(200, { call_inbound: { dynamic_variables: variables } });
}

/**
 * `POST` from a Retell custom function. `run` is what happens when the check lets it run: the recipe's
 * server forwards the request unchanged to the builder's endpoint. The function's payload must be the
 * full one (the "args only" option off): without `call` the recipe cannot tell who is calling.
 */
export async function retellFunction(req: RawRequest, o: RetellOptions, run: (req: RawRequest) => Promise<Reply>): Promise<Reply> {
  const now = (o.now ?? Date.now)();
  if (!verifyRetell(req.body, req.headers[RETELL_SIGNATURE_HEADER], o.apiKey, now)) return json(401, { error: "bad_signature" });
  const body = parse(req.body);
  const call = obj(body?.call);
  const args = obj(body?.args) ?? (body?.args === undefined ? {} : null);
  if (!body || typeof body.name !== "string" || !call || args === null) return json(400, { error: "not_a_function_call" });
  const variables = obj(call.retell_llm_dynamic_variables);
  const raw = variables?.[o.callerVariable ?? DEFAULT_CALLER_VARIABLE];
  const caller = typeof raw === "string" ? raw : null;
  const d = await o.guard.decide({ who: { channel: "phone", sender: caller, owner: false }, tool: body.name, params: args });
  if (d.action !== "run") return notRun(d);
  return run(req);
}
