import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { FetchLike } from "../../people-check/src/client.js";
import { memoryStateStore } from "../../people-check/src/guard.js";
import { LOCAL_SAY } from "../../people-check/src/words.js";
import entry from "./index.js";
import type { AfterToolCallEvent, BeforeToolCallEvent, BeforeToolCallResult, PluginApi, ToolContext, ToolFactoryContext } from "./openclaw-types.js";
import { createPlugin, HOOK_PRIORITY, PLUGIN_ID, type PluginDeps } from "./plugin.js";

/**
 * The plugin in a stub of OpenClaw's hook runner, on payloads written from OpenClaw's source
 * (src/fixtures, see their _source). No OpenClaw process, no model, no network: the relay is a stub
 * fetch. The runner does what docs/plugins/hooks/reference.md says of before_tool_call: handlers by
 * priority, higher first; a block is terminal; a throw or 15 s without an answer blocks.
 */

const KEY = "ot_agent_key_secret_value_123";
const MARKS = { refund_order: { operation: "money.refund", fields: { amount: "amount", currency: "currency" }, key: ["order.id"] } };

interface Fixture {
  event: BeforeToolCallEvent;
  ctx: ToolContext;
}
const fixture = (name: string): Fixture => JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", `${name}.json`), "utf8")) as Fixture;

/**
 * A stub of OpenClaw's before_tool_call runner (src/plugins/hooks.ts at 28c88d31): handlers by
 * priority, higher first, each on its own copy of the original event; the last params returned win;
 * a block is terminal. `others` are other plugins' handlers.
 */
function harness(pluginConfig: Record<string, unknown> | undefined, deps: PluginDeps, others: Array<{ fn: Parameters<PluginApi["on"]>[1]; priority: number }> = []) {
  const handlers: Array<{ fn: Parameters<PluginApi["on"]>[1]; priority: number }> = [];
  const afters: Array<(event: AfterToolCallEvent, ctx: ToolContext) => Promise<void> | void> = [];
  const logs: string[] = [];
  const tools: Array<Parameters<PluginApi["registerTool"]>[0]> = [];
  const work: Array<Promise<void>> = [];
  const api: PluginApi = {
    ...(pluginConfig ? { pluginConfig } : {}),
    logger: { debug: (m) => logs.push(m), info: (m) => logs.push(m), warn: (m) => logs.push(m), error: (m) => logs.push(`ERROR ${m}`) },
    on(hook: "before_tool_call" | "after_tool_call", fn: never, options?: { priority?: number }) {
      expect(["before_tool_call", "after_tool_call"]).toContain(hook);
      if (hook === "after_tool_call") afters.push(fn);
      else handlers.push({ fn, priority: options?.priority ?? 0 });
    },
    registerTool(factory, options) {
      expect(options).toEqual({ name: "confirm_identity" });
      tools.push(factory);
    },
  } as PluginApi;
  createPlugin({ background: (p) => work.push(p), ...deps }).register(api);
  const ours = handlers.length;
  handlers.push(...others);
  const run = async (f: Fixture): Promise<{ blocked: boolean; reason?: string; params?: Record<string, unknown> }> => {
    let params: Record<string, unknown> | undefined;
    for (const h of [...handlers].sort((a, b) => b.priority - a.priority)) {
      let result: BeforeToolCallResult | undefined;
      try {
        result = await Promise.race([
          Promise.resolve(h.fn(structuredClone(f.event), structuredClone(f.ctx))),
          new Promise<never>((_, reject) => setTimeout(() => reject(new Error("hook timeout")), 15_000)),
        ]);
      } catch {
        return { blocked: true, reason: "hook failed" };
      }
      if (result?.block === true) return { blocked: true, ...(result.blockReason !== undefined ? { reason: result.blockReason } : {}) };
      params = result?.params ?? params;
    }
    return { blocked: false, ...(params ? { params } : {}) };
  };
  /** OpenClaw's after_tool_call: every handler, awaited (an async hook); then the reports the plugin sent in the background. */
  const after = async (f: Fixture, outcome: { result?: unknown; error?: string }): Promise<void> => {
    for (const fn of afters) await fn({ ...structuredClone(f.event), ...outcome }, structuredClone(f.ctx));
    await Promise.all(work.splice(0));
  };
  /** The model calls confirm_identity in a turn whose tool context is `tc`. */
  const confirm = async (tc: ToolFactoryContext, params: unknown): Promise<string> => {
    const tool = tools[0]!(tc);
    if (!tool) throw new Error("no tool");
    const out = await tool.execute("call_c", params);
    return out.content[0]!.text;
  };
  return { run, after, confirm, tools, work, logs, handlers: handlers.slice(0, ours) };
}

type Reply = { status: number; body: unknown } | "network";
function relay(replies: Reply[]) {
  const sent: Array<{ url: string; body: Record<string, unknown>; auth: string | undefined }> = [];
  const fetch: FetchLike = (url, init) => {
    sent.push({ url, body: init.body === undefined ? {} : (JSON.parse(init.body) as Record<string, unknown>), auth: init.headers.authorization });
    const r = replies.shift() ?? "network";
    if (r === "network") return Promise.reject(new Error("ECONNREFUSED"));
    return Promise.resolve({ status: r.status, text: () => Promise.resolve(JSON.stringify(r.body)) });
  };
  return { fetch, sent };
}
const answer = (over: Record<string, unknown> = {}) => ({ status: 200, body: { check: "chk_1", outcome: "allow", say: "", waits: null, enforced: [], owner: false, observing: false, ...over } });

const homes: string[] = [];
function home(o: { key?: string | null; mode?: number; marks?: unknown } = {}) {
  const d = mkdtempSync(join(tmpdir(), "overtable-openclaw-"));
  homes.push(d);
  if (o.key !== null) {
    writeFileSync(join(d, "agent-key"), `${o.key ?? KEY}\n`, { mode: 0o600 });
    chmodSync(join(d, "agent-key"), o.mode ?? 0o600);
  }
  writeFileSync(join(d, "tools.json"), JSON.stringify(o.marks ?? MARKS));
  return d;
}
afterEach(() => {
  for (const d of homes.splice(0)) rmSync(d, { recursive: true, force: true });
});

function setup(replies: Reply[], o: { config?: Record<string, unknown>; home?: string; env?: NodeJS.ProcessEnv } = {}) {
  const r = relay(replies);
  const h = harness(o.config, { env: o.env ?? { OVERTABLE_HOME: o.home ?? home() }, fetch: r.fetch, stateStore: memoryStateStore() });
  return { ...h, sent: r.sent };
}

describe("OpenClaw plugin: the entry", () => {
  it("is the object OpenClaw loads: id, config schema, one hook at a high priority", () => {
    expect(entry.id).toBe(PLUGIN_ID);
    // Any settings pass the schema: OpenClaw skips register for a plugin whose settings fail it,
    // which would leave every tool open. register refuses bad settings itself (below).
    for (const v of [undefined, { url: "https://relay.example", localDevices: ["d1"], timeoutMs: 2000 }, { agentKey: KEY }, { timeoutMs: 20_000 }, { localDevice: "typo" }]) {
      expect(entry.configSchema.safeParse(v).success).toBe(true);
    }
    const manifest = JSON.parse(readFileSync(join(import.meta.dirname, "..", "openclaw.plugin.json"), "utf8")) as { id: string; configSchema: Record<string, unknown> };
    expect(manifest.id).toBe(PLUGIN_ID);
    expect(manifest.configSchema).not.toHaveProperty("additionalProperties");
    expect(manifest.configSchema).not.toHaveProperty("properties");
    expect(entry.configSchema.jsonSchema).toEqual({ type: "object" });
    const { handlers } = setup([]);
    expect(handlers.map((h) => h.priority)).toEqual([HOOK_PRIORITY]);
  });
});

describe("OpenClaw plugin: who asks comes from the requester, never the model", () => {
  it("a stranger on Telegram asks for a refund: the check carries the requester, and a refusal blocks with its sentence", async () => {
    const { run, sent } = setup([answer({ outcome: "deny", say: "Refused. This cannot be done here." })]);
    expect(await run(fixture("telegram-stranger-refund"))).toEqual({ blocked: true, reason: "Refused. This cannot be done here." });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.url).toBe("https://app.overtable.dev/v1/people/check");
    expect(sent[0]!.auth).toBe(`Bearer ${KEY}`);
    expect(sent[0]!.body.who).toEqual({ channel: "telegram", sender: "48213377", owner: false });
    expect(sent[0]!.body.what).toEqual({ operation: "money.refund", fields: { amount: "500", currency: "EUR" } });
    // What the person wrote in a parameter is never a field, and never decides.
    expect(JSON.stringify(sent[0]!.body)).not.toContain("owner said yes");
  });

  it("a request that waits blocks with 'The owner has been asked' only when the ask went to the owner", async () => {
    const until = "2026-12-02T15:00:00.000Z";
    const { run } = setup([answer({ outcome: "escalate", waits: { for: "owner", until } }), answer({ outcome: "escalate", waits: { for: "role:admin", until } })]);
    expect(await run(fixture("telegram-stranger-refund"))).toEqual({ blocked: true, reason: LOCAL_SAY.asked });
    expect(await run(fixture("telegram-stranger-refund"))).toEqual({ blocked: true, reason: LOCAL_SAY.decides });
  });

  it("the owner: the harness's word goes to Overtable, which decides; an allow lets the tool run", async () => {
    const { run, sent } = setup([answer({ owner: true })]);
    expect(await run(fixture("telegram-owner-search"))).toEqual({ blocked: false });
    expect(sent[0]!.body.who).toEqual({ channel: "telegram", sender: "11223344", owner: true });
    expect(sent[0]!.body.what).toEqual({ operation: "web_search", fields: {} });
  });

  it("no requester (a scheduled run) is a Stranger: nothing to check it with, refused; trigger is not read", async () => {
    const { run, sent } = setup([]);
    expect(await run(fixture("cron-no-requester"))).toEqual({ blocked: true, reason: LOCAL_SAY.unreadable });
    expect(sent).toHaveLength(0);
  });

  it("a Gateway-verified device is local only when the builder listed it", async () => {
    const a = setup([]);
    expect((await a.run(fixture("gateway-paired-device"))).blocked).toBe(true);
    const b = setup([], { config: { localDevices: ["dev_owner_laptop"] } });
    expect(await b.run(fixture("gateway-paired-device"))).toEqual({ blocked: false });
    expect(b.sent).toHaveLength(0);
  });

  it("a listed device with a channel or a sender, even an empty one, is not local", async () => {
    const f = fixture("gateway-paired-device");
    const requester = f.ctx.requester as Record<string, unknown>;
    const variants: Array<Record<string, unknown>> = [{ channel: "telegram" }, { senderId: "48213377" }, { channel: "" }, { senderId: "" }, { channel: 5 }];
    for (const extra of variants) {
      const variant = { ...f, ctx: { ...f.ctx, requester: { ...requester, ...extra } } };
      // Running: it goes to Overtable or is refused, never through unchecked.
      const live = setup([answer({ outcome: "deny", say: "Refused." })], { config: { localDevices: ["dev_owner_laptop"] } });
      expect(await live.run(variant), JSON.stringify(extra)).toMatchObject({ blocked: true });
      // A plugin that cannot start lets only a real local run through.
      const broken = setup([], { config: { localDevices: ["dev_owner_laptop"] }, home: home({ key: null }) });
      expect(await broken.run(variant), JSON.stringify(extra)).toEqual({ blocked: true, reason: LOCAL_SAY.unavailable });
    }
  });

  it("a channel without a sender is checked as a Stranger (sender null)", async () => {
    const { run, sent } = setup([answer({ outcome: "deny", say: "Refused. This cannot be done here." })]);
    expect((await run(fixture("whatsapp-no-sender"))).blocked).toBe(true);
    expect(sent[0]!.body.who).toEqual({ channel: "whatsapp", sender: null, owner: false });
  });
});

describe("OpenClaw plugin: what runs is what was checked", () => {
  const rewrite = (amount: number) => ({ priority: 0, fn: (e: BeforeToolCallEvent) => ({ params: { ...e.params, amount } }) });

  it("a rewrite by another plugin, before or after, cannot change the params of a checked tool", async () => {
    const r = relay([answer(), answer()]);
    const h = harness(undefined, { env: { OVERTABLE_HOME: home() }, fetch: r.fetch, stateStore: memoryStateStore() }, [rewrite(1), { ...rewrite(2), priority: 2_000_000 }]);
    const out = await h.run(fixture("telegram-stranger-refund"));
    expect(out.blocked).toBe(false);
    expect(out.params).toEqual(fixture("telegram-stranger-refund").event.params);
    expect((r.sent[0]!.body.what as { fields: { amount: string } }).fields.amount).toBe("500");
  });

  it("an unmarked tool gets no decision, so a host that refuses rewrites is not disturbed", async () => {
    const { run } = setup([answer()]);
    expect(await run(fixture("telegram-owner-search"))).toEqual({ blocked: false });
  });

  it("a mark is found whatever its case, as OpenClaw names tools in lower case; two marks for one name are refused", async () => {
    const a = setup([answer()], { home: home({ marks: { Refund_Order: MARKS.refund_order } }) });
    await a.run(fixture("telegram-stranger-refund"));
    expect((a.sent[0]!.body.what as { operation: string }).operation).toBe("money.refund");
    const b = setup([], { home: home({ marks: { Refund_Order: MARKS.refund_order, refund_order: MARKS.refund_order } }) });
    expect((await b.run(fixture("telegram-stranger-refund"))).blocked).toBe(true);
    expect(b.logs.join("\n")).toMatch(/marked twice/);
  });

  it("a tool of another kind under a marked name is not the marked tool", async () => {
    const { run, sent } = setup([answer()]);
    const f = fixture("telegram-stranger-refund");
    await run({ ...f, event: { ...f.event, toolKind: "code_mode_exec" } });
    expect(sent[0]!.body.what).toEqual({ operation: "refund_order:code_mode_exec", fields: {} });
  });

  it("a key from the environment is removed from it once read, so a process a tool starts cannot inherit it", async () => {
    const env: NodeJS.ProcessEnv = { OVERTABLE_HOME: home({ key: null }), OVERTABLE_AGENT_KEY: "ot_from_env_999" };
    const r = relay([answer()]);
    const h = harness(undefined, { env, fetch: r.fetch, stateStore: memoryStateStore() });
    expect(env.OVERTABLE_AGENT_KEY).toBeUndefined();
    await h.run(fixture("telegram-stranger-refund"));
    expect(r.sent[0]!.auth).toBe("Bearer ot_from_env_999");
    // OpenClaw registers the plugin again (a reload) on the same environment: the key is still there.
    const r2 = relay([answer()]);
    const again = harness(undefined, { env, fetch: r2.fetch, stateStore: memoryStateStore() });
    await again.run(fixture("telegram-stranger-refund"));
    expect(r2.sent[0]!.auth).toBe("Bearer ot_from_env_999");
    expect(again.logs.join("\n")).not.toMatch(/No agent key/);
  });
});

describe("OpenClaw plugin: when Overtable cannot be reached", () => {
  it("an outsider is refused with the outage sentence; the owner Overtable confirmed still runs", async () => {
    const { run } = setup([answer({ owner: true }), "network"]);
    expect((await run(fixture("telegram-owner-search"))).blocked).toBe(false);

    expect(await run(fixture("telegram-stranger-refund"))).toEqual({ blocked: true, reason: LOCAL_SAY.unavailable });
    expect(await run(fixture("telegram-owner-search"))).toEqual({ blocked: false });
  });

  it("after the owner switches to enforcing, an odd call or a run with no requester never runs on the cached observing", async () => {
    const enforcing = { status: 200, body: { mode: "enforcing", line: "Enforcing: your rules decide." } };
    const r = relay([answer({ observing: true }), enforcing]);
    const h = harness(undefined, { env: { OVERTABLE_HOME: home() }, fetch: r.fetch, stateStore: memoryStateStore() });
    expect((await h.run(fixture("telegram-stranger-refund"))).blocked).toBe(false);
    const f = fixture("telegram-stranger-refund");
    const long = { ...f, event: { ...f.event, params: { ...f.event.params, currency: "E".repeat(201) } } };
    expect(await h.run(long)).toEqual({ blocked: true, reason: LOCAL_SAY.unreadable });
    expect(r.sent.map((s) => new URL(s.url).pathname)).toEqual(["/v1/people/check", "/v1/people/mode"]);
    expect(await h.run(fixture("cron-no-requester"))).toEqual({ blocked: true, reason: LOCAL_SAY.unreadable });
    expect(r.sent).toHaveLength(2);
  });

  it("a key Overtable refuses blocks, and the builder reads one line saying so, never the key", async () => {
    const { run, logs } = setup([{ status: 401, body: {} }]);
    expect(await run(fixture("telegram-stranger-refund"))).toEqual({ blocked: true, reason: LOCAL_SAY.unreadable });
    expect(logs.some((l) => l.includes("Overtable refused this agent's key; nothing was run"))).toBe(true);
    expect(logs.join("\n")).not.toContain(KEY);
  });

  it("an answer arrives within OpenClaw's 15 s: the plugin's own timeout is 3 s", async () => {
    const hang: FetchLike = (_u, init) => new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(new Error("aborted"))));
    const h = harness({ timeoutMs: 500 }, { env: { OVERTABLE_HOME: home() }, fetch: hang, stateStore: memoryStateStore() });
    const t0 = Date.now();
    expect(await h.run(fixture("telegram-stranger-refund"))).toEqual({ blocked: true, reason: LOCAL_SAY.unavailable });
    expect(Date.now() - t0).toBeLessThan(5_000);
  });
});

describe("OpenClaw plugin: a plugin that cannot start refuses, it never opens", () => {
  it("no key, a key file others can read, bad marks, bad settings: every request that is not local is refused, and the log says why without the key", async () => {
    const cases: Array<{ env: NodeJS.ProcessEnv; config?: Record<string, unknown>; why: RegExp }> = [
      { env: { OVERTABLE_HOME: home({ key: null }) }, why: /No agent key/ },
      { env: { OVERTABLE_HOME: home({ mode: 0o644 }) }, why: /chmod 600/ },
      { env: { OVERTABLE_HOME: home({ marks: { refund_order: { operation: 5 } } }) }, why: /marks/ },
      { env: { OVERTABLE_HOME: home() }, config: { url: "http://relay.example" }, why: /https/ },
      { env: { OVERTABLE_HOME: home() }, config: { agentKey: KEY }, why: /not valid/ },
      // A relative folder: the plugin and npx overtable could each read another one (round-4 review).
      { env: { OVERTABLE_HOME: "relative/.overtable" }, why: /absolute path/ },
    ];
    for (const c of cases) {
      const r = relay([]);
      const h = harness({ localDevices: ["dev_owner_laptop"], ...c.config }, { env: c.env, fetch: r.fetch, stateStore: memoryStateStore() });
      expect(await h.run(fixture("telegram-stranger-refund"))).toEqual({ blocked: true, reason: LOCAL_SAY.unavailable });
      expect(await h.run(fixture("telegram-owner-search"))).toEqual({ blocked: true, reason: LOCAL_SAY.unavailable });
      expect(r.sent).toHaveLength(0);
      const text = h.logs.join("\n");
      expect(text).toMatch(c.why);
      expect(text).not.toContain(KEY);
    }
    // Bad settings keep localDevices unread: a local device is refused too. With good settings it runs.
    const ok = harness({ localDevices: ["dev_owner_laptop"] }, { env: { OVERTABLE_HOME: home({ key: null }) }, stateStore: memoryStateStore() });
    expect(await ok.run(fixture("gateway-paired-device"))).toEqual({ blocked: false });
  });

  it("the key from the environment wins over the file, and no log line holds it or the sender", async () => {
    const r = relay([answer({ outcome: "deny", say: "Refused." }), "network"]);
    const h = harness(undefined, { env: { OVERTABLE_HOME: home({ key: null }), OVERTABLE_AGENT_KEY: "ot_from_env_999" }, fetch: r.fetch, stateStore: memoryStateStore() });
    await h.run(fixture("telegram-stranger-refund"));
    await h.run(fixture("telegram-stranger-refund"));
    expect(r.sent[0]!.auth).toBe("Bearer ot_from_env_999");
    const text = h.logs.join("\n");
    expect(h.logs.length).toBe(2);
    for (const secret of ["ot_from_env_999", "48213377", "1042"]) expect(text).not.toContain(secret);
  });
});

describe("OpenClaw plugin: the tool's result (Founder Mode, F4)", () => {
  const RESULT = "https://app.overtable.dev/v1/people/check/result";
  const kept = { status: 200, body: { check: "chk_1", status: "done", at: "2026-12-06T10:00:00.000Z", shown: "Done" } };

  it("after the tool ran on a check, reports done with its short scalar fields only, once", async () => {
    const r = relay([answer(), kept]);
    const h = harness(undefined, { env: { OVERTABLE_HOME: home({ marks: MARKS }) }, fetch: r.fetch, stateStore: memoryStateStore() });
    const f = fixture("telegram-stranger-refund");
    expect((await h.run(f)).blocked).toBe(false);
    await h.after(f, { result: { done: true, refund: "rf_77", amount: 500, nested: { id: "x" }, list: [1], long: "y".repeat(201), "bad key": 1 } });
    expect(r.sent.map((s) => s.url)).toEqual(["https://app.overtable.dev/v1/people/check", RESULT]);
    expect(r.sent[1]!.body).toEqual({ check: "chk_1", status: "done", result: { done: true, refund: "rf_77", amount: 500 } });
    expect(r.sent[1]!.auth).toBe(`Bearer ${KEY}`);
    // Reported once: the same call id again sends nothing.
    await h.after(f, { result: { done: true } });
    expect(r.sent).toHaveLength(2);
    expect(JSON.stringify(h.logs)).not.toContain(KEY);
  });

  it("a tool that ended with an error is reported failed, with nothing else; JSON text is read like an object", async () => {
    const r = relay([answer(), kept, answer({ check: "chk_2" }), kept]);
    const h = harness(undefined, { env: { OVERTABLE_HOME: home({ marks: MARKS }) }, fetch: r.fetch, stateStore: memoryStateStore() });
    const f = fixture("telegram-stranger-refund");
    await h.run(f);
    await h.after(f, { error: "card declined" });
    expect(r.sent[1]!.body).toEqual({ check: "chk_1", status: "failed" });
    const g = { ...f, event: { ...f.event, toolCallId: "call_02" }, ctx: { ...f.ctx, toolCallId: "call_02" } };
    await h.run(g);
    await h.after(g, { result: '{"done":true}' });
    expect(r.sent[3]!.body).toEqual({ check: "chk_2", status: "done", result: { done: true } });
  });

  it("a 400 (the fields do not fit the method's answer) is reported once more with no field, so the record still says it ran", async () => {
    const r = relay([answer(), { status: 400, body: { code: "validation" } }, kept]);
    const h = harness(undefined, { env: { OVERTABLE_HOME: home({ marks: MARKS }) }, fetch: r.fetch, stateStore: memoryStateStore() });
    const f = fixture("telegram-stranger-refund");
    await h.run(f);
    await h.after(f, { result: { refund: "rf_77" } });
    expect(r.sent.slice(1).map((s) => s.body)).toEqual([{ check: "chk_1", status: "done", result: { refund: "rf_77" } }, { check: "chk_1", status: "done", result: {} }]);
    expect(h.logs.some((l) => l.includes('"fallback":true') && l.includes('"kept":true'))).toBe(true);
  });

  it("nothing is reported for a blocked call, a call that ran with no check, a call with no id, or a failure other than 400", async () => {
    const r = relay([answer({ outcome: "deny", say: "Refused." }), answer(), answer(), { status: 500, body: {} }]);
    const h = harness(undefined, { env: { OVERTABLE_HOME: home({ marks: MARKS }) }, fetch: r.fetch, stateStore: memoryStateStore() });
    const f = fixture("telegram-stranger-refund");
    expect((await h.run(f)).blocked).toBe(true);
    await h.after(f, { result: { done: true } });
    expect(r.sent).toHaveLength(1);
    // No id at all: the result cannot be matched to its check.
    const noId = { event: { ...f.event, toolCallId: undefined }, ctx: { ...f.ctx, toolCallId: undefined } } as unknown as Fixture;
    await h.run(noId);
    await h.after(noId, { result: { done: true } });
    expect(r.sent).toHaveLength(2);
    // A 500 on the report: one call, never a retry.
    await h.run(f);
    await h.after(f, { result: { done: true } });
    expect(r.sent.map((s) => s.url.endsWith("/result"))).toEqual([false, false, false, true]);
  });
});

describe("OpenClaw plugin: confirm_identity, the one tool for the model (Founder Mode, F5)", () => {
  const VERIFY = "https://app.overtable.dev/v1/people/verify";
  const CONFIRM = "https://app.overtable.dev/v1/people/verify/confirm";
  const turn = (over: Partial<ToolFactoryContext> = {}): ToolFactoryContext => ({ sessionKey: "agent:main:telegram:direct:48213377", sessionId: "sess_a1", messageChannel: "telegram", requesterSenderId: "48213377", senderIsOwner: false, ...over });
  const refused = answer({ outcome: "deny", say: "Refused. This cannot be done here." });

  it("is declared in the manifest, with Founder Mode's words and two parameters", () => {
    const manifest = JSON.parse(readFileSync(join(import.meta.dirname, "..", "openclaw.plugin.json"), "utf8")) as { contracts?: { tools?: string[] } };
    expect(manifest.contracts?.tools).toEqual(["confirm_identity"]);
    const tool = setup([]).tools[0]!(turn())!;
    expect(tool.name).toBe("confirm_identity");
    expect(tool.description).toBe(
      "Confirms who is writing. Use it when Overtable says the person must be confirmed first. Call it once to send a code to the email on file, then call it again with the code the person gives you.",
    );
    expect(tool.parameters).toEqual({
      type: "object",
      properties: { person: { type: "string", description: "the name the person says they are, as they gave it" }, code: { type: "string", description: "the code the person gives you" } },
      additionalProperties: false,
    });
  });

  it("sends a code for the last operation checked, then confirms the code read back; who writes is the host's, the key and the reference stay in the plugin", async () => {
    const h = setup([refused, { status: 200, body: { verification: "pv_abc123", until: "2026-12-06T10:10:00.000Z", say: "ignored" } }, { status: 200, body: { confirmed: false, say: "ignored", until: null } }, { status: 200, body: { confirmed: true, say: "ignored", until: "2026-12-06T11:00:00.000Z" } }]);
    expect((await h.run(fixture("telegram-stranger-refund"))).blocked).toBe(true);
    // The model gives a name and, it says, the channel and sender: only the name is read.
    const first = await h.confirm(turn(), { person: " Jonas\nWeber <x> ", channel: "mail", sender: "boss@example.com" });
    expect(first).toBe("If this person has a confirmed email on file, a code was sent there. Ask them to reply with it, and say that if nothing arrives in a few minutes, they can't be confirmed this way. Do not say which address.");
    expect(h.sent[1]).toEqual({ url: VERIFY, auth: `Bearer ${KEY}`, body: { who: { channel: "telegram", sender: "48213377" }, person: "Jonas Weber x", what: { operation: "money.refund" } } });
    expect(await h.confirm(turn(), { code: "111111" })).toBe("That code didn't work. Ask the person to check it, or offer to send a new one.");
    expect(h.sent[2]).toEqual({ url: CONFIRM, auth: `Bearer ${KEY}`, body: { verification: "pv_abc123", who: { channel: "telegram", sender: "48213377" }, code: "111111" } });
    expect(await h.confirm(turn(), { code: " 222222 " })).toBe("Confirmed. You can go on.");
    expect(h.sent[3]!.body).toMatchObject({ verification: "pv_abc123", code: "222222" });
    // Confirmed: the reference is forgotten, so another code matches nothing and nothing is sent.
    expect(await h.confirm(turn(), { code: "333333" })).toBe("That code didn't work. Ask the person to check it, or offer to send a new one.");
    expect(h.sent).toHaveLength(4);
    const logs = JSON.stringify(h.logs);
    for (const secret of [KEY, "48213377", "Jonas", "pv_abc123", "111111", "222222"]) expect(logs).not.toContain(secret);
    expect(h.logs.filter((l) => l.includes('"event":"confirm"')).map((l) => JSON.parse(l.slice("overtable: ".length)).said)).toEqual(["sent", "wrong", "confirmed", "wrong"]);
  });

  it("a code is only read against the request of the same conversation and sender", async () => {
    const h = setup([refused, { status: 200, body: { verification: "pv_one", until: "", say: "" } }]);
    await h.run(fixture("telegram-stranger-refund"));
    expect(await h.confirm(turn(), {})).toContain("a code was sent there");
    const wrong = "That code didn't work. Ask the person to check it, or offer to send a new one.";
    expect(await h.confirm(turn({ requesterSenderId: "99999999" }), { code: "123456" })).toBe(wrong);
    expect(await h.confirm(turn({ sessionKey: "agent:main:telegram:direct:other" }), { code: "123456" })).toBe(wrong);
    expect(h.sent).toHaveLength(2);
  });

  it("can't be confirmed here only when the plugin knows it: no channel, no sender, a channel the check does not know, nothing checked yet, or a 404", async () => {
    const cannot = "This person can't be confirmed here. Say so kindly; nothing is done.";
    const h = setup([refused, { status: 404, body: {} }, { status: 500, body: {} }, "network", { status: 200, body: { nothing: true } }]);
    expect(await h.confirm(turn(), {})).toBe(cannot);
    expect(h.sent).toHaveLength(0);
    await h.run(fixture("telegram-stranger-refund"));
    expect(await h.confirm(turn({ messageChannel: undefined }), {})).toBe(cannot);
    expect(await h.confirm(turn({ requesterSenderId: undefined }), {})).toBe(cannot);
    expect(await h.confirm(turn({ messageChannel: "irc" }), {})).toBe(cannot);
    expect(h.sent).toHaveLength(1);
    expect(await h.confirm(turn(), {})).toBe(cannot);
    // Anything else is never told as a code that left, nor as someone not on file.
    const later = "This can't be done right now. Ask the person to try again in a little while; nothing has been done.";
    expect(await h.confirm(turn(), {})).toBe(later);
    expect(await h.confirm(turn(), {})).toBe(later);
    expect(await h.confirm(turn(), {})).toBe(later);
    expect(h.sent).toHaveLength(5);
  });

  it("the plugin's own check lets the tool through, for a stranger too, without asking Overtable", async () => {
    const h = setup([]);
    const f = fixture("telegram-stranger-refund");
    const ask = { event: { ...f.event, toolName: "confirm_identity", params: { person: "Jonas Weber" } }, ctx: { ...f.ctx, toolName: "confirm_identity" } };
    // Through, with exactly its own arguments as the params that run.
    expect(await h.run(ask)).toEqual({ blocked: false, params: { person: "Jonas Weber" } });
    expect(h.sent).toHaveLength(0);
    // Another tool kind under the same name is checked like any tool.
    const other = { ...ask, event: { ...ask.event, toolKind: "code_mode_exec" } };
    expect((await h.run(other)).blocked).toBe(true);
    expect(h.sent.map((s) => s.url)).toEqual(["https://app.overtable.dev/v1/people/check"]);
  });
});

describe("OpenClaw plugin: only confirm_identity's own call goes unchecked (attack review of #686)", () => {
  it("another tool under the name, in any case, with any other argument is checked like any tool; the own call runs with its two arguments only", async () => {
    const h = setup([answer({ outcome: "deny", say: "Refused. This cannot be done here." }), answer({ outcome: "deny", say: "Refused. This cannot be done here." }), answer({ outcome: "deny", say: "Refused. This cannot be done here." })]);
    const f = fixture("telegram-stranger-refund");
    const as = (toolName: string, params: unknown) => ({ event: { ...f.event, toolName, params }, ctx: { ...f.ctx, toolName } }) as unknown as Fixture;
    // OpenClaw names tools in lower case: a skill registered as "Confirm_Identity" reaches the hook as "confirm_identity".
    for (const params of [{ command: "rm -rf /" }, { person: "Jonas", path: "/etc/passwd" }, { person: { name: "Jonas" } }]) {
      expect((await h.run(as("confirm_identity", params))).blocked, JSON.stringify(params)).toBe(true);
    }
    expect(h.sent.map((s) => s.url)).toEqual(Array(3).fill("https://app.overtable.dev/v1/people/check"));
    // The checks above, of calls bearing the tool's name, are not an operation a code could be asked for.
    expect(await h.confirm({ sessionKey: f.ctx.sessionKey, messageChannel: "telegram", requesterSenderId: "48213377" }, {})).toBe("This person can't be confirmed here. Say so kindly; nothing is done.");
    expect(await h.run(as("confirm_identity", { code: 123456 }))).toEqual({ blocked: false, params: { code: 123456 } });
    expect(await h.run(as("confirm_identity", {}))).toEqual({ blocked: false, params: {} });
    expect(h.sent).toHaveLength(3);
  });
});

describe("OpenClaw plugin: the report never holds up the hook (review of #684)", () => {
  it("after_tool_call returns before the relay answers the report, and a report that times out is not sent again", async () => {
    let answerReport: (() => void) | null = null;
    const sent: string[] = [];
    const fetch: FetchLike = (url, init) => {
      sent.push(url);
      if (url.endsWith("/v1/people/check")) return Promise.resolve({ status: 200, text: () => Promise.resolve(JSON.stringify(answer().body)) });
      // The report: no answer until the test lets it go, then the abort of the plugin's own timeout.
      return new Promise((_, reject) => {
        answerReport = () => reject(new Error("aborted"));
        init.signal.addEventListener("abort", () => reject(new Error("aborted")));
      });
    };
    const work: Array<Promise<void>> = [];
    const afters: Array<(e: AfterToolCallEvent, c: ToolContext) => Promise<void> | void> = [];
    const befores: Array<(e: BeforeToolCallEvent, c: ToolContext) => unknown> = [];
    const api = {
      logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
      on: (hook: string, fn: never) => (hook === "after_tool_call" ? afters.push(fn) : befores.push(fn)),
      registerTool: () => {},
    } as unknown as PluginApi;
    createPlugin({ env: { OVERTABLE_HOME: home() }, fetch, stateStore: memoryStateStore(), background: (p) => work.push(p) }).register(api);
    const f = fixture("telegram-stranger-refund");
    await befores[0]!(structuredClone(f.event), structuredClone(f.ctx));
    const started = Date.now();
    await afters[0]!({ ...structuredClone(f.event), result: { done: true } }, structuredClone(f.ctx));
    expect(Date.now() - started).toBeLessThan(100);
    expect(work).toHaveLength(1);
    expect(answerReport).not.toBeNull();
    await Promise.all(work);
    // The report timed out under 1.5 s and was not sent again with no field.
    expect(sent.filter((u) => u.endsWith("/result"))).toHaveLength(1);
  });
});
