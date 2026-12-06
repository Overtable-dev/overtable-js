import { createHash, timingSafeEqual } from "node:crypto";
import type { Decision, Guard } from "../../people-check/src/guard.js";
import { LOCAL_SAY } from "../../people-check/src/words.js";
import { json, type RawRequest, type Reply } from "./http.js";

/**
 * The Vapi recipe. Two endpoints, both behind the server credential Vapi sends:
 *
 * 1. Tool calls. Vapi posts `message.type: "tool-calls"` with `toolCallList` (each `id`,
 *    `function.name`, `function.arguments`) and `call` (https://docs.vapi.ai/tools/custom-tools).
 *    Each call is checked as the operation the builder marked; the ones that may run are forwarded
 *    to the builder's own endpoint, the others get their sentence as their `result`. The answer is
 *    always `{"results": [{"toolCallId", "result"}]}` with HTTP 200: "Any other status code is
 *    ignored completely" (same page).
 * 2. The assistant request. Vapi posts `message.type: "assistant-request"` when a call comes in; an
 *    `{"error": ...}` answer is spoken to the caller and the call ends
 *    (https://docs.vapi.ai/server-url/events). The recipe checks `calls.answer` and ends the call
 *    only when Overtable itself refuses; otherwise it answers with the builder's assistant.
 *
 * Who asks: the documented tool-calls and assistant-request payloads show the call, not the caller's
 * number (plan, section 13), so nothing relies on one. Every caller is the channel `phone`, no
 * sender, never the owner: a Stranger, until a code confirms them (lane P3). Whether a real call
 * carries `customer.number` is an owner step; even then it would be a claimed number.
 */

export const DEFAULT_ANSWER_OPERATION = "calls.answer";
/**
 * Vapi waits "20 seconds by default" for a tool's server URL (https://docs.vapi.ai/server-url/events).
 * The checks and the forward together stay under 17 s, so Vapi never drops an answer for a tool that ran.
 */
export const VAPI_BUDGET_MS = 17_000;
/** What the caller hears when Overtable refuses the call. Vapi speaks it, then the call ends. */
export const VAPI_REFUSED_CALL = "Sorry, this line cannot take your call.";

/**
 * Vapi's default server credential: "Vapi will send your token as `Authorization: Bearer
 * your-token`" (https://docs.vapi.ai/server-url/server-authentication). Compared in constant time,
 * through digests so the lengths never leak.
 */
export function verifyVapiBearer(header: string | undefined, secret: string): boolean {
  if (typeof header !== "string" || secret === "") return false;
  const m = /^Bearer (\S+)$/.exec(header.trim());
  if (!m) return false;
  const a = createHash("sha256").update(m[1]!).digest();
  const b = createHash("sha256").update(secret).digest();
  return timingSafeEqual(a, b);
}

export interface VapiOptions {
  guard: Guard;
  /** The Bearer token set on the Vapi credential. Kept in this object only. */
  secret: string;
  /** The assistant to answer a call with. Without it the assistant-request endpoint is not served. */
  assistantId?: string;
  /** Default `calls.answer`. */
  answerOperation?: string;
  now?: () => number;
}

const obj = (v: unknown): Record<string, unknown> | null => (v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const parse = (body: string): Record<string, unknown> | null => {
  try {
    return obj(JSON.parse(body) as unknown);
  } catch {
    return null;
  }
};

interface ToolCall {
  id: string;
  name: string;
  args: Record<string, unknown> | null;
}

/** The tool calls of a message: `toolCallList`, each `{id, function: {name, arguments}}`. Arguments may come as JSON text. */
function toolCalls(message: Record<string, unknown>): ToolCall[] | null {
  if (!Array.isArray(message.toolCallList)) return null;
  const out: ToolCall[] = [];
  for (const raw of message.toolCallList) {
    const c = obj(raw);
    const fn = obj(c?.function);
    if (!c || typeof c.id !== "string" || !fn || typeof fn.name !== "string") return null;
    let args: Record<string, unknown> | null;
    if (typeof fn.arguments === "string") {
      try {
        args = obj(JSON.parse(fn.arguments) as unknown);
      } catch {
        args = null;
      }
    } else args = fn.arguments === undefined ? {} : obj(fn.arguments);
    out.push({ id: c.id, name: fn.name, args });
  }
  // A repeated id: the answer and the forward are matched by id, so a refused call could ride with an
  // allowed one of the same id. Nothing from such a request is checked or forwarded (review of #645).
  if (new Set(out.map((c) => c.id)).size !== out.length) return null;
  return out;
}

/** The sentence a tool call that did not run gives the agent, as its `result` (a flat string). */
function sentence(d: Exclude<Decision, { action: "run" }>): string {
  return d.action === "wait" && d.until ? `${d.say} (until ${d.until})` : d.say;
}

/** What the builder's endpoint answered for the calls it ran, by tool call id. Anything unreadable: none. */
function resultsOf(reply: Reply): Map<string, Record<string, unknown>> {
  const out = new Map<string, Record<string, unknown>>();
  if (reply.status < 200 || reply.status > 299) return out;
  const body = typeof reply.body === "string" ? parse(reply.body) : obj(reply.body);
  if (!body || !Array.isArray(body.results)) return out;
  for (const r of body.results) {
    const o = obj(r);
    if (o && typeof o.toolCallId === "string" && (typeof o.result === "string" || typeof o.error === "string")) {
      out.set(o.toolCallId, typeof o.error === "string" ? { toolCallId: o.toolCallId, error: o.error } : { toolCallId: o.toolCallId, result: o.result });
    }
  }
  return out;
}

/**
 * `POST` from a Vapi tool call. `run` forwards a request to the builder's endpoint: the original one
 * when every call may run, else the same message with only the calls that may run.
 */
export async function vapiToolCalls(req: RawRequest, o: VapiOptions, run: (req: RawRequest, timeoutMs: number) => Promise<Reply>): Promise<Reply> {
  if (!verifyVapiBearer(req.headers.authorization, o.secret)) return json(401, { error: "bad_credential" });
  const body = parse(req.body);
  const message = obj(body?.message);
  const calls = message && message.type === "tool-calls" ? toolCalls(message) : null;
  if (!body || !message || !calls) return json(400, { error: "not_tool_calls" });

  const started = (o.now ?? Date.now)();
  const results = new Map<string, Record<string, unknown>>();
  const allowed = new Set<string>();
  // The checks run side by side, so several tool calls take one check's time, not their sum.
  const decisions = await Promise.all(
    calls.map((c) => (c.args === null ? Promise.resolve(null) : o.guard.decide({ who: { channel: "phone", sender: null, owner: false }, tool: c.name, params: c.args }))),
  );
  calls.forEach((c, i) => {
    const d = decisions[i];
    // Arguments that are not an object cannot be checked: refused, as the guard refuses a call it cannot read.
    // A call that did not run goes back as Vapi's `error`, never as a `result` the model could read as done.
    if (!d) results.set(c.id, { toolCallId: c.id, error: LOCAL_SAY.unreadable });
    else if (d.action === "run") allowed.add(c.id);
    else results.set(c.id, { toolCallId: c.id, error: sentence(d) });
  });

  if (allowed.size > 0) {
    let forwarded = req;
    if (allowed.size < calls.length) {
      const keep = (list: unknown, idOf: (x: Record<string, unknown>) => unknown) => (Array.isArray(list) ? list.filter((x) => allowed.has(idOf(obj(x) ?? {}) as string)) : list);
      const only = {
        ...body,
        message: {
          ...message,
          toolCallList: keep(message.toolCallList, (x) => x.id),
          ...(message.toolWithToolCallList !== undefined ? { toolWithToolCallList: keep(message.toolWithToolCallList, (x) => obj(x.toolCall)?.id) } : {}),
        },
      };
      forwarded = { ...req, body: JSON.stringify(only) };
    }
    // Vapi waits 20 s for the whole answer: the forward gets what is left of VAPI_BUDGET_MS.
    const left = Math.max(1_000, VAPI_BUDGET_MS - ((o.now ?? Date.now)() - started));
    const done = resultsOf(await run(forwarded, left));
    for (const id of allowed) results.set(id, done.get(id) ?? { toolCallId: id, error: "The tool did not answer. Nothing is confirmed." });
  }
  // In Vapi's order, one result per tool call, always HTTP 200.
  return json(200, { results: calls.map((c) => results.get(c.id) ?? { toolCallId: c.id, error: LOCAL_SAY.unreadable }) });
}

/** `POST` from Vapi's assistant request, when a call comes in. */
export async function vapiAssistantRequest(req: RawRequest, o: VapiOptions): Promise<Reply> {
  if (!verifyVapiBearer(req.headers.authorization, o.secret)) return json(401, { error: "bad_credential" });
  const message = obj(parse(req.body)?.message);
  if (!message || message.type !== "assistant-request") return json(400, { error: "not_assistant_request" });
  if (!o.assistantId) return json(404, { error: "no_assistant" });
  const d = await o.guard.decide({ who: { channel: "phone", sender: null, owner: false }, tool: o.answerOperation ?? DEFAULT_ANSWER_OPERATION, params: {} });
  // Only Overtable's own refusal ends the call. A call that waits, an outage or an agent that observes
  // is answered: answering does nothing by itself, and every tool call is checked on its own.
  if (d.action === "refuse" && d.basis === "checked") return json(200, { error: VAPI_REFUSED_CALL });
  return json(200, { assistantId: o.assistantId });
}
