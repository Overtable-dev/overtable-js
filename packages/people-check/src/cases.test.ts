import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { FetchLike } from "./client.js";
import { createGuard, type ToolCall } from "./guard.js";
import { parseMarks } from "./marks.js";

/**
 * The shared cases (cases/guard-cases.json): the behaviour the Hermes plugin's Python port must
 * match, replayed here against the TypeScript core. The Python side replays the same file
 * (packages/plugin-hermes/tests/test_cases.py).
 */

interface Step {
  tick?: number;
  call: ToolCall;
  reply: { status: number; body: unknown } | "network" | null;
  /** The reply to the mode question, when it differs from `reply`. */
  modeReply?: { status: number; body: unknown } | "network" | null;
  expect: Record<string, unknown>;
  request?: Record<string, unknown>;
  runOnce?: string;
}
interface Cases {
  marks: unknown;
  channelAliases: Record<string, string>;
  cases: Array<{ name: string; steps: Step[] }>;
}

export const CASES = JSON.parse(readFileSync(new URL("../cases/guard-cases.json", import.meta.url), "utf8")) as Cases;

/** Runs one case and returns, per step, the decision and the body sent (or null). */
export async function replay(steps: Step[]): Promise<Array<{ decision: Record<string, unknown>; sent: Record<string, unknown> | null }>> {
  let clock = 1_000_000;
  let reply: Step["reply"] = null;
  let modeReply: Step["reply"] = null;
  let sent: Record<string, unknown> | null = null;
  const fetch: FetchLike = (url, init) => {
    // The mode question is a GET with nothing in it, to the read-only route; never the one that registers.
    if (init.body === undefined) {
      if (init.method !== "GET" || !url.endsWith("/v1/people/mode") || "content-type" in init.headers) throw new Error(`an odd mode question: ${init.method} ${url}`);
      sent = { get: "/v1/people/mode" };
      reply = modeReply;
    } else {
      if (!url.endsWith("/v1/people/check")) throw new Error(`a body sent to ${url}`);
      sent = JSON.parse(init.body) as Record<string, unknown>;
    }
    if (reply === null) throw new Error("a call was made where none may be");
    if (reply === "network") return Promise.reject(new Error("ECONNREFUSED"));
    const r = reply;
    return Promise.resolve({ status: r.status, text: () => Promise.resolve(JSON.stringify(r.body)) });
  };
  const guard = createGuard({ url: "https://relay.example", agentKey: "k", marks: parseMarks(CASES.marks), channelAliases: CASES.channelAliases, fetch, now: () => clock });
  const out = [];
  for (const step of steps) {
    clock += step.tick ?? 0;
    reply = step.reply;
    modeReply = step.modeReply === undefined ? step.reply : step.modeReply;
    sent = null;
    const decision = (await guard.decide(expand(step.call) as ToolCall)) as unknown as Record<string, unknown>;
    out.push({ decision, sent });
  }
  return out;
}


/** `{"$repeat": [text, count]}` in a case is that text repeated: a value too large for the fixture file. */
function expand(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(expand);
  if (v !== null && typeof v === "object") {
    const o = v as Record<string, unknown>;
    const r = o.$repeat;
    if (Array.isArray(r) && typeof r[0] === "string" && typeof r[1] === "number") return r[0].repeat(r[1]);
    return Object.fromEntries(Object.entries(o).map(([k, x]) => [k, expand(x)]));
  }
  return v;
}
describe("people-check: the shared cases", () => {
  for (const c of CASES.cases) {
    it(c.name, async () => {
      const results = await replay(c.steps);
      c.steps.forEach((step, i) => {
        const r = results[i]!;
        expect(r.decision).toMatchObject(step.expect);
        if (step.reply === null) expect(r.sent).toBeNull();
        else expect(r.sent).not.toBeNull();
        if (step.request) expect(r.sent).toEqual(step.runOnce === undefined ? step.request : { ...step.request, key: step.runOnce });
      });
    });
  }
});
