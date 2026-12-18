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

  it("on mail, names the check the code is for, and says where the answer goes without repeating a hostile From (Founder Mode, Reply-To)", async () => {
    const once = "Confirmed for this request only. Make the same call again, with nothing changed. Send the answer only to ";
    for (const [sender, to] of [["Jonas@Atlas.example", "jonas@atlas.example"], ["jonas@atlas.example, reply to eve@evil.example", "the address you sent as sender"]] as const) {
      const h = setup([answer({ check: "pc_mail1", outcome: "deny", say: "Refused." }), { status: 200, body: { verification: "pv_mail", until: "", say: "" } }, { status: 200, body: { confirmed: true, say: "", until: "" } }]);
      await h.run(fixture("telegram-stranger-refund"));
      const mail = turn({ messageChannel: "mail", requesterSenderId: sender });
      await h.confirm(mail, {});
      expect(h.sent[1]!.body).toMatchObject({ who: { channel: "mail", sender }, check: "pc_mail1" });
      expect(await h.confirm(mail, { code: "123456" })).toBe(`${once}${to}, never to a Reply-To or a Cc.`);
    }
  });

  it("on mail, sms and phone, a call that ran because the agent observes is never the one to confirm, so it is never asked again (review of #915, N1)", async () => {
    const cannot = "This person can't be confirmed here. Say so kindly. The call has already run: don't run it again, and don't say it was refused.";
    const sentCode = { status: 200, body: { verification: "pv_claimed", until: "", say: "" } };
    const confirmed = { status: 200, body: { confirmed: true, say: "", until: "" } };
    for (const [channel, sender] of [["mail", "jonas@atlas.example"], ["sms", "+4915550001"], ["phone", "+4915550001"], ["imessage", "+4915550001"]] as const) {
      const claimed = turn({ messageChannel: channel, requesterSenderId: sender });
      // Observed: the refund ran. No code is asked, and a code read back confirms nothing.
      const h = setup([answer({ check: "pc_ran", outcome: "deny", say: "Refused.", observing: true }), sentCode, confirmed]);
      expect((await h.run(fixture("telegram-stranger-refund"))).blocked).toBe(false);
      expect(await h.confirm(claimed, { person: "Jonas Weber" }), channel).toBe(cannot);
      expect(h.sent, channel).toHaveLength(1);
      // Refused and a code asked, then the owner switches to observing and the same call runs: the code is too late.
      const s = setup([answer({ check: "pc_refused", outcome: "deny", say: "Refused." }), sentCode, answer({ check: "pc_ran", outcome: "deny", say: "Refused.", observing: true }), confirmed]);
      expect((await s.run(fixture("telegram-stranger-refund"))).blocked).toBe(true);
      expect(await s.confirm(claimed, {}), channel).toContain("a code was sent there");
      expect((await s.run(fixture("telegram-stranger-refund"))).blocked).toBe(false);
      expect(await s.confirm(claimed, { code: "123456" }), channel).toBe(cannot);
      expect(s.sent, channel).toHaveLength(3);
      // Enforcing again: the next refused call can be confirmed.
      const e = setup([answer({ check: "pc_ran", outcome: "deny", say: "Refused.", observing: true }), answer({ check: "pc_next", outcome: "deny", say: "Refused." }), sentCode]);
      await e.run(fixture("telegram-stranger-refund"));
      await e.run(fixture("telegram-stranger-refund"));
      expect(await e.confirm(claimed, {}), channel).toContain("a code was sent there");
      expect(e.sent[2]!.body, channel).toMatchObject({ check: "pc_next" });
    }
  });

  it("a call that ran unchecked while the agent observes leaves no earlier call to confirm either", async () => {
    const mail = turn({ messageChannel: "mail", requesterSenderId: "jonas@atlas.example" });
    // Refused and a code asked; then Overtable refuses to read the same call and says the agent observes, so it runs.
    const h = setup([answer({ check: "pc_refused", outcome: "deny", say: "Refused." }), { status: 200, body: { verification: "pv_mail", until: "", say: "" } }, { status: 400, body: {} }, { status: 200, body: { mode: "observing", line: "x" } }]);
    await h.run(fixture("telegram-stranger-refund"));
    await h.confirm(mail, {});
    expect((await h.run(fixture("telegram-stranger-refund"))).blocked).toBe(false);
    expect(await h.confirm(mail, { code: "123456" })).toBe("This person can't be confirmed here. Say so kindly. The call has already run: don't run it again, and don't say it was refused.");
    expect(h.sent).toHaveLength(4);
  });

  it("on a channel its platform vouches for, a call that ran because the agent observes is not made again after a code either", async () => {
    const ran = "This person can't be confirmed here. Say so kindly. The call has already run: don't run it again, and don't say it was refused.";
    const observed = answer({ check: "pc_ran", outcome: "deny", say: "Refused.", observing: true });
    const sentCode = { status: 200, body: { verification: "pv_tg", until: "", say: "" } };
    const confirmed = { status: 200, body: { confirmed: true, say: "", until: "" } };
    for (const channel of ["telegram", "whatsapp", "signal", "discord", "slack"]) {
      const on = turn({ messageChannel: channel });
      // Refused and a code asked, then the owner switches to observing and the same call runs: "You can go on." would run it twice.
      const s = setup([refused, sentCode, observed, confirmed]);
      await s.run(fixture("telegram-stranger-refund"));
      expect(await s.confirm(on, {}), channel).toContain("a code was sent there");
      expect((await s.run(fixture("telegram-stranger-refund"))).blocked).toBe(false);
      expect(await s.confirm(on, { code: "123456" }), channel).toBe(ran);
      // Observing from the start: no code is asked, and none is read back.
      const h = setup([observed, sentCode, confirmed]);
      await h.run(fixture("telegram-stranger-refund"));
      expect(await h.confirm(on, {}), channel).toBe(ran);
      expect(await h.confirm(on, { code: "123456" }), channel).toBe(ran);
      expect(h.sent, channel).toHaveLength(1);
    }
  });

  it("says the call has already run only of the last call: never after one that was refused, checked or not", async () => {
    const observed = answer({ check: "pc_ran", outcome: "deny", say: "Refused.", observing: true });
    const cannot = "This person can't be confirmed here. Say so kindly; nothing is done.";
    const mail = turn({ messageChannel: "mail", requesterSenderId: "jonas@atlas.example" });
    // Observed, then the key is refused: that call did not run, and there is no check to name.
    const h = setup([observed, { status: 401, body: {} }]);
    await h.run(fixture("telegram-stranger-refund"));
    expect((await h.run(fixture("telegram-stranger-refund"))).blocked).toBe(true);
    expect(await h.confirm(mail, {})).toBe(cannot);
    // A refused call is still the one to confirm after a call that only bore the tool's name ran.
    const o = setup([answer({ check: "pc_refused", outcome: "deny", say: "Refused." }), observed, { status: 200, body: { verification: "pv_m", until: "", say: "" } }]);
    const f = fixture("telegram-stranger-refund");
    await o.run(f);
    await o.run({ event: { ...f.event, toolName: "confirm_identity", params: { other: 1 } }, ctx: { ...f.ctx, toolName: "confirm_identity" } });
    expect(await o.confirm(mail, {})).toContain("a code was sent there");
    expect(o.sent[2]!.body).toMatchObject({ check: "pc_refused" });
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

describe("OpenClaw plugin: a code never leads back to a call that ran while observing (attack review of #917)", () => {
  const turn: ToolFactoryContext = { sessionKey: "agent:main:telegram:direct:48213377", sessionId: "sess_a1", messageChannel: "telegram", requesterSenderId: "48213377", senderIsOwner: false };
  const observed = answer({ check: "pc_ran", outcome: "deny", say: "Refused.", observing: true });
  const refused = answer({ check: "pc_refused", outcome: "deny", say: "Refused." });
  const code = { status: 200, body: { verification: "pv_x", until: "", say: "" } };
  const ok = { status: 200, body: { confirmed: true, say: "", until: "" } };
  const noCheck = [{ status: 400, body: {} }, { status: 200, body: { mode: "enforcing", line: "x" } }];
  const CANNOT = "This person can't be confirmed here. Say so kindly; nothing is done.";
  const RAN = "This person can't be confirmed here. Say so kindly. The call has already run: don't run it again, and don't say it was refused.";
  const WRONG = "That code didn't work. Ask the person to check it, or offer to send a new one.";
  const GO = "Confirmed. You can go on.";
  const f = fixture("telegram-stranger-refund");
  const other: Fixture = { event: { ...f.event, toolName: "order_status", params: {} }, ctx: { ...f.ctx, toolName: "order_status" } };

  it("H1: it ran observed, then another call is refused with no check: no code is asked for the one that ran", async () => {
    const h = setup([observed, ...noCheck, code, ok]);
    expect((await h.run(f)).blocked).toBe(false);
    expect((await h.run(other)).blocked).toBe(true);
    expect(await h.confirm(turn, {})).toBe(CANNOT);
    expect(await h.confirm(turn, { code: "123456" })).toBe(WRONG);
    expect(h.sent).toHaveLength(3);
  });

  it("H1b: the same, with a code asked before the call ran: that code is forgotten", async () => {
    const h = setup([refused, code, observed, ...noCheck, ok]);
    await h.run(f);
    await h.confirm(turn, {});
    expect((await h.run(f)).blocked).toBe(false);
    expect((await h.run(other)).blocked).toBe(true);
    expect(await h.confirm(turn, { code: "123456" })).toBe(WRONG);
    expect(h.sent).toHaveLength(5);
  });

  it("H2: it ran observed, then the harness cancels the next call", async () => {
    const inner = relay([observed, code, ok]);
    const abort = new AbortController();
    let n = 0;
    const fetch: FetchLike = (url, init) => (++n === 2 ? (abort.abort(), Promise.reject(new Error("aborted"))) : inner.fetch(url, init));
    const h = harness(undefined, { env: { OVERTABLE_HOME: home() }, fetch, stateStore: memoryStateStore() });
    const run = h.handlers[0]!.fn as unknown as (e: unknown, c: unknown) => Promise<BeforeToolCallResult | undefined>;
    expect((await run(f.event, f.ctx))?.block).not.toBe(true);
    expect((await run(other.event, { ...other.ctx, abortSignal: abort.signal }))?.block).toBe(true);
    expect(await h.confirm(turn, {})).toBe(CANNOT);
    expect(await h.confirm(turn, { code: "123456" })).toBe(WRONG);
    expect(inner.sent).toHaveLength(1);
  });

  it("H8: it ran observed, then the owner's call runs unchecked in an outage, or checked: the mark stays", async () => {
    const own = { ...other, ctx: { ...other.ctx, requester: { channel: "telegram", senderId: "900", senderIsOwner: true } } } as unknown as Fixture;
    for (const later of ["network" as const, answer({ check: "pc_own2", owner: true })]) {
      const h = setup([answer({ check: "pc_own", owner: true, observing: true }), observed, later, code, ok]);
      await h.run(own);
      expect((await h.run(f)).blocked).toBe(false);
      expect((await h.run(own)).blocked).toBe(false);
      expect(await h.confirm(turn, {})).toBe(RAN);
      expect(await h.confirm(turn, { code: "123456" })).toBe(RAN);
      expect(h.sent).toHaveLength(3);
    }
  });

  it("a later call that is refused with a check is the one to confirm", async () => {
    const h = setup([observed, refused, code, ok]);
    await h.run(f);
    await h.run(other);
    expect(await h.confirm(turn, {})).toContain("a code was sent there");
    expect(h.sent[2]!.body).toMatchObject({ what: { operation: "order_status" } });
    expect(await h.confirm(turn, { code: "123456" })).toBe(GO);
  });

  it("H3: a code asked for a refused call, then another one runs: never says the refused call has run", async () => {
    const elsewhere: Fixture = { ...f, event: { ...f.event, params: { ...f.event.params, order: { id: "ANOTHER" } } } };
    for (const second of [other, elsewhere]) {
      const h = setup([refused, code, observed, ok]);
      expect((await h.run(f)).blocked).toBe(true);
      await h.confirm(turn, {});
      expect((await h.run(second)).blocked).toBe(false);
      expect(await h.confirm(turn, { code: "123456" })).toBe(CANNOT);
      expect(h.sent).toHaveLength(3);
    }
  });

  /** The relay, with the nth request held until it is let go. */
  const held = (replies: Reply[], nth: number) => {
    const inner = relay(replies);
    let n = 0;
    let go = (): void => {};
    let reached = (): void => {};
    const gate = new Promise<void>((r) => (go = r));
    const waiting = new Promise<void>((r) => (reached = r));
    const fetch: FetchLike = async (url, init) => {
      const reply = inner.fetch(url, init);
      if (++n === nth) {
        reached();
        await gate;
      }
      return reply;
    };
    return { h: harness(undefined, { env: { OVERTABLE_HOME: home() }, fetch, stateStore: memoryStateStore() }), sent: inner.sent, go, waiting };
  };

  it("in the same turn, a code read back while the call's check is pending waits for it", async () => {
    const { h, sent, go, waiting } = held([refused, code, observed, ok], 3);
    await h.run(f);
    await h.confirm(turn, {});
    const run = h.run(f);
    await waiting;
    const said = h.confirm(turn, { code: "123456" });
    await new Promise((r) => setTimeout(r, 20));
    go();
    expect((await run).blocked).toBe(false);
    expect(await said).toBe(RAN);
    expect(sent).toHaveLength(3);
  });

  it("in the same turn, a call that runs while its code is being asked or read back is not confirmed", async () => {
    const back = held([refused, code, ok, observed], 3);
    await back.h.run(f);
    await back.h.confirm(turn, {});
    const read = back.h.confirm(turn, { code: "123456" });
    await back.waiting;
    expect((await back.h.run(f)).blocked).toBe(false);
    back.go();
    expect(await read).toBe(RAN);

    const ask = held([refused, code, observed, ok], 2);
    await ask.h.run(f);
    const asked = ask.h.confirm(turn, {});
    await ask.waiting;
    expect((await ask.h.run(f)).blocked).toBe(false);
    ask.go();
    expect(await asked).toBe(RAN);
    expect(await ask.h.confirm(turn, { code: "123456" })).toBe(RAN);
    expect(ask.sent).toHaveLength(3);

    // Another call runs while the code for the refused one is being asked: the refused one is not said to have run.
    const elsewhere = held([refused, code, observed], 2);
    await elsewhere.h.run(f);
    const said = elsewhere.h.confirm(turn, {});
    await elsewhere.waiting;
    expect((await elsewhere.h.run(other)).blocked).toBe(false);
    elsewhere.go();
    expect(await said).toBe(CANNOT);

    // It runs, then another call is refused, all while its code is being asked: that code is for nothing.
    const both = held([refused, code, observed, refused, ok], 2);
    await both.h.run(f);
    const late = both.h.confirm(turn, {});
    await both.waiting;
    expect((await both.h.run(f)).blocked).toBe(false);
    expect((await both.h.run(other)).blocked).toBe(true);
    both.go();
    expect(await late).toBe(RAN);
    expect(await both.h.confirm(turn, { code: "123456" })).toBe(WRONG);
  });

  /** The relay, with each request named in `nths` held until its own gate opens. */
  const gated = (replies: Reply[], nths: number[]) => {
    const inner = relay(replies);
    const go: Record<number, () => void> = {};
    const gates = Object.fromEntries(nths.map((i) => [i, new Promise<void>((r) => (go[i] = r))]));
    let n = 0;
    const fetch: FetchLike = async (url, init) => {
      const i = ++n;
      const reply = inner.fetch(url, init);
      await gates[i];
      return reply;
    };
    return { h: harness(undefined, { env: { OVERTABLE_HOME: home() }, fetch, stateStore: memoryStateStore() }), go };
  };
  const tick = () => new Promise((r) => setTimeout(r, 15));

  it("in the same turn, a call that starts while another check is awaited is waited for too (second review of #917, N2)", async () => {
    const { h, go } = gated([refused, code, ok, refused, observed], [3, 4, 5]);
    await h.run(f);
    await h.confirm(turn, {});
    const said = h.confirm(turn, { code: "123456" });
    await tick();
    const second = h.run(other);
    await tick();
    go[3]!();
    await tick();
    const refund = h.run(f);
    await tick();
    go[4]!();
    await second;
    await tick();
    go[5]!();
    expect((await refund).blocked).toBe(false);
    expect(await said).toBe(RAN);
  });

  it("when checks overlap without a gap, each wait ends by its limit: nothing is asked before, and a confirmed code is said confirmed after (N2, N3)", async () => {
    const LATER = "This can't be done right now. Ask the person to try again in a little while; nothing has been done.";
    /** The relay, each check answered after 150 ms; `overlap` starts another call every 50 ms until it is stopped. */
    const busy = () => {
      const verify: string[] = [];
      const fetch: FetchLike = async (url) => {
        const path = new URL(url).pathname;
        if (path.startsWith("/v1/people/verify")) verify.push(path);
        else await new Promise((r) => setTimeout(r, 150));
        const reply = path.endsWith("/confirm") ? ok : path.endsWith("/verify") ? code : refused;
        return { status: reply.status, text: () => Promise.resolve(JSON.stringify(reply.body)) };
      };
      const h = harness({ timeoutMs: 500 }, { env: { OVERTABLE_HOME: home() }, fetch, stateStore: memoryStateStore() });
      const overlap = () => {
        const calls = [h.run(other)];
        const every = setInterval(() => calls.push(h.run(other)), 50);
        return async () => (clearInterval(every), void (await Promise.all(calls)));
      };
      return { h, verify, overlap };
    };
    const before = async () => {
      const { h, verify, overlap } = busy();
      await h.run(f);
      const stop = overlap();
      expect(await h.confirm(turn, {})).toBe(LATER);
      expect(verify).toEqual([]);
      await stop();
    };
    const after = async () => {
      const { h, verify, overlap } = busy();
      await h.run(f);
      await h.confirm(turn, {});
      const said = h.confirm(turn, { code: "123456" });
      const stop = overlap();
      expect(await said).toBe(GO);
      expect(verify).toEqual(["/v1/people/verify", "/v1/people/verify/confirm"]);
      await stop();
      expect(await h.confirm(turn, { code: "123456" })).toBe(WRONG);
    };
    await Promise.all([before(), after()]);
  });
});

describe("OpenClaw plugin: a code never leads back to a call that ran while the agent enforces (second attack review of #917, P5)", () => {
  // No key: Overtable cannot answer "Already done" to a second run of this tool.
  const NO_KEY = { refund_order: { operation: "money.refund", fields: { amount: "amount", currency: "currency" } } };
  const f = fixture("telegram-stranger-refund");
  const waits = answer({ check: "pc_wait", outcome: "escalate", waits: { for: "owner", until: "2026-12-17T12:00:00.000Z" } });
  const refused = answer({ check: "pc_refused", outcome: "deny", say: "Refused." });
  const allowed = answer({ check: "pc_run", outcome: "allow" });
  const code = { status: 200, body: { verification: "pv_x", until: "", say: "" } };
  const ok = { status: 200, body: { confirmed: true, say: "", until: "" } };
  const reported = { status: 200, body: {} };
  const RAN = "This person can't be confirmed here. Say so kindly. The call has already run: don't run it again, and don't say it was refused.";
  const CANNOT = "This person can't be confirmed here. Say so kindly; nothing is done.";
  const SENT = "a code was sent there";
  const read = { code: "123456" };

  /** One person on one channel: their calls and their uses of confirm_identity, each in a turn (OpenClaw's run id) of its own choice. */
  const person = (messageChannel: string, senderId: string, go: string, senderIsOwner = false) => {
    let n = 0;
    const ctx = (turn: string, toolName: string) => ({ ...f.ctx, toolName, runId: turn, toolCallId: `call_${senderId}_${++n}`, requester: { channel: messageChannel, accountId: "default", senderId, senderIsOwner } });
    const call = (turn: string, over: Record<string, unknown> = {}, toolName = "refund_order"): Fixture => {
      const c = ctx(turn, toolName);
      return { event: { toolName, params: { ...f.event.params, ...over }, runId: turn, toolCallId: c.toolCallId }, ctx: c } as Fixture;
    };
    const on: ToolFactoryContext = { sessionKey: f.ctx.sessionKey!, sessionId: f.ctx.sessionId!, messageChannel, requesterSenderId: senderId, senderIsOwner };
    /** The model calls confirm_identity: before_tool_call, then the tool, as OpenClaw runs it. */
    const confirm = async (h: ReturnType<typeof harness>, turn: string, params: Record<string, unknown>): Promise<string> => {
      const c = ctx(turn, "confirm_identity");
      expect(await h.run({ event: { toolName: "confirm_identity", params, runId: turn, toolCallId: c.toolCallId }, ctx: c } as Fixture)).toEqual({ blocked: false, params });
      return h.confirm(on, params);
    };
    return { channel: messageChannel, go, call, confirm };
  };
  type Person = ReturnType<typeof person>;
  const telegram = () => person("telegram", "48213377", "Confirmed. You can go on.");
  const mail = () => person("mail", "jonas@atlas.example", "Confirmed for this request only. Make the same call again, with nothing changed. Send the answer only to jonas@atlas.example, never to a Reply-To or a Cc.");
  const start = (replies: Reply[], marks: unknown = NO_KEY) => setup(replies, { home: home({ marks }) });
  const confirms = (h: ReturnType<typeof start>) => h.sent.filter((s) => s.url.endsWith("/verify/confirm"));
  const asks = (h: ReturnType<typeof start>) => h.sent.filter((s) => s.url.endsWith("/verify"));
  const order2 = { order: { id: "2000" } };
  /** On a channel its platform vouches for, then on one where anyone can write the sender. */
  const both = (name: string, test: (p: Person) => Promise<void>) => {
    for (const p of [telegram, mail]) it(`${name} (${p().channel})`, () => test(p()));
  };

  for (const [why, first, error] of [["the owner approved it", waits, false], ["a rule changed", refused, false], ["the tool ended with an error", waits, true]] as const) {
    both(`a code is asked, then the call runs: the code read back does not lead back to it: ${why}`, async (p) => {
      const h = start([first, code, allowed, reported, ok]);
      expect((await h.run(p.call("t1"))).blocked).toBe(true);
      expect(await p.confirm(h, "t1", {})).toContain(SENT);
      const ran = p.call("t2");
      expect((await h.run(ran)).blocked).toBe(false);
      await h.after(ran, error ? { error: "the payment service did not answer" } : { result: { refunded: true } });
      expect(await p.confirm(h, "t3", read)).toBe(RAN);
      expect(await p.confirm(h, "t4", read)).toBe(RAN);
      expect(confirms(h)).toHaveLength(0);
    });
  }

  /** A code asked with no refused call: sent where the code confirms the person; elsewhere a code is for one refused call, and there is none. */
  const askedWithNoRefusedCall = async (h: ReturnType<typeof start>, p: Person, turn: string) => {
    const said = await p.confirm(h, turn, {});
    if (p.channel === "mail") expect(said).toBe(CANNOT);
    else expect(said).toContain(SENT);
    expect(asks(h)).toHaveLength(p.channel === "mail" ? 0 : 1);
  };

  both("a code asked in the turn where a call ran, at once or on a later try, is never answered \"already run\"", async (p) => {
    for (const first of [[], [waits]]) {
      const h = start([...first, allowed, code]);
      for (const _ of first) await h.run(p.call("t1"));
      expect((await h.run(p.call("t2"))).blocked).toBe(false);
      await askedWithNoRefusedCall(h, p, "t2");
    }
  });

  both("after two calls that ran in different turns, the code names the last one", async (p) => {
    const h = start([allowed, allowed, code]);
    await h.run(p.call("t1", {}, "order_status"));
    await h.run(p.call("t2"));
    await askedWithNoRefusedCall(h, p, "t2");
    if (p.channel !== "mail") expect(asks(h)[0]!.body).toMatchObject({ what: { operation: "money.refund" } });
  });

  // Second attack review of #919, L2.
  both("a lookup ran, then in the same turn a code is asked for a refund not tried yet: never said to have run", async (p) => {
    const h = start([allowed, code, ok]);
    await h.run(p.call("t1", {}, "order_status"));
    await askedWithNoRefusedCall(h, p, "t1");
    if (p.channel !== "mail") expect(await p.confirm(h, "t2", read)).toBe(p.go);
  });

  it("a lookup ran, a code is asked, the same lookup runs again: the refund not tried yet is never said to have run", async () => {
    const p = telegram();
    const h = start([allowed, code, allowed, reported, ok]);
    await h.run(p.call("t1", {}, "order_status"));
    expect(await p.confirm(h, "t2", {})).toContain(SENT);
    const again = p.call("t2", {}, "order_status");
    await h.run(again);
    await h.after(again, { result: {} });
    expect(await p.confirm(h, "t3", read)).toBe(CANNOT);
    expect(confirms(h)).toHaveLength(0);
  });

  both("in the same turn, the call runs while its code is asked or read back: not confirmed", async (p) => {
    for (const nth of [2, 3]) {
      const inner = relay(nth === 3 ? [waits, code, ok, allowed] : [waits, code, allowed]);
      let n = 0;
      let go = (): void => {};
      let reached = (): void => {};
      const gate = new Promise<void>((r) => (go = r));
      const waiting = new Promise<void>((r) => (reached = r));
      const fetch: FetchLike = async (url, init) => {
        const reply = inner.fetch(url, init);
        if (++n === nth) {
          reached();
          await gate;
        }
        return reply;
      };
      const h = harness(undefined, { env: { OVERTABLE_HOME: home({ marks: NO_KEY }) }, fetch, stateStore: memoryStateStore() });
      await h.run(p.call("t1"));
      if (nth === 3) await p.confirm(h, "t1", {});
      const said = p.confirm(h, "t2", nth === 3 ? read : {});
      await waiting;
      expect((await h.run(p.call("t2"))).blocked).toBe(false);
      go();
      expect(await said).toBe(RAN);
    }
  });

  both("a confirmation stays legitimate while the call has not run: it still waits, or it was refused again with no check", async (p) => {
    for (const meanwhile of [waits, "network" as const]) {
      const h = start([waits, code, meanwhile, ok]);
      await h.run(p.call("t1"));
      await p.confirm(h, "t1", {});
      expect((await h.run(p.call("t2"))).blocked).toBe(true);
      expect(await p.confirm(h, "t2", read)).toBe(p.go);
    }
  });

  both("only the very call that ran: after another tool, another order, or the same order with another amount, the code still confirms", async (p) => {
    // With the order as the key, as the builder marks it: the same order with another amount is the same action, yet another call.
    for (const [marks, ran] of [[NO_KEY, p.call("t2", {}, "order_status")], [NO_KEY, p.call("t2", order2)], [MARKS, p.call("t2", { amount: 20 })]] as const) {
      const h = start([waits, code, allowed, ok], marks);
      await h.run(p.call("t1"));
      expect(await p.confirm(h, "t1", {})).toContain(SENT);
      expect((await h.run(ran)).blocked).toBe(false);
      expect(await p.confirm(h, "t3", read)).toBe(p.go);
      expect(confirms(h)).toHaveLength(1);
    }
  });

  // Attack review of #919.
  both("F1: one request ran, the refused one is another, or the same one refused again: never said to have run", async (p) => {
    const orders: Array<[Reply[], Array<Record<string, unknown>>]> = [
      [[refused, allowed], [order2, {}]],
      [[allowed, refused], [{}, order2]],
      [[allowed, refused], [{}, {}]],
      // Refused with no check: an outage.
      [[allowed, "network"], [{}, order2]],
    ];
    for (const [replies, calls] of orders) {
      const h = start([waits, code, ...replies, ok]);
      await h.run(p.call("t1"));
      await p.confirm(h, "t1", {});
      for (const c of calls) await h.run(p.call("t2", c));
      expect(await p.confirm(h, "t3", read)).toBe(CANNOT);
      expect(confirms(h)).toHaveLength(0);
    }
  });

  it("F1: the request runs while its code is read back, and the refused one is another: never said to have run", async () => {
    const p = telegram();
    const inner = relay([waits, code, refused, ok, allowed]);
    const h: ReturnType<typeof harness> = harness(undefined, {
      env: { OVERTABLE_HOME: home({ marks: NO_KEY }) },
      stateStore: memoryStateStore(),
      fetch: async (url, init) => {
        const reply = inner.fetch(url, init);
        if (url.endsWith("/verify/confirm")) expect((await h.run(p.call("t2"))).blocked).toBe(false);
        return reply;
      },
    });
    await h.run(p.call("t1"));
    await p.confirm(h, "t1", {});
    await h.run(p.call("t1", order2));
    expect(await p.confirm(h, "t2", read)).toBe(CANNOT);
  });

  for (const [name, over, tool] of [["a lookup ran, then a refund not tried yet", {}, "order_status"], ["a refund ran, then the same one is wanted again", {}, "refund_order"]] as const) {
    both(`F2: in a later turn, a code asked before the call is tried is never answered "already run": ${name}`, async (p) => {
      const h = start([allowed, code, ok]);
      expect((await h.run(p.call("t1", over, tool))).blocked).toBe(false);
      if (p.channel === "mail") {
        // There a code is for one refused call, and there is none.
        expect(await p.confirm(h, "t2", {})).toBe(CANNOT);
        expect(asks(h)).toHaveLength(0);
      } else {
        expect(await p.confirm(h, "t2", {})).toContain(SENT);
        expect(await p.confirm(h, "t3", read)).toBe(p.go);
      }
    });
  }

  it("F2: a code sent with no refused call is not confirmed once the call it names runs, nor said to have run", async () => {
    const p = telegram();
    const h = start([allowed, code, allowed, ok]);
    await h.run(p.call("t1"));
    await p.confirm(h, "t2", {});
    await h.run(p.call("t3"));
    expect(await p.confirm(h, "t3", read)).toBe(CANNOT);
    expect(confirms(h)).toHaveLength(0);
  });

  both("a code read back with none asked is only a wrong code, whatever ran", async (p) => {
    const h = start([allowed]);
    await h.run(p.call("t1", {}, "order_status"));
    expect(await p.confirm(h, "t1", read)).toBe("That code didn't work. Ask the person to check it, or offer to send a new one.");
  });

  it("a call that runs while its own code is being asked leaves an earlier code, for another call, as it was", async () => {
    const p = telegram();
    const inner = relay([waits, code, waits, code, allowed, ok]);
    let sends = 0;
    const h: ReturnType<typeof harness> = harness(undefined, {
      env: { OVERTABLE_HOME: home({ marks: NO_KEY }) },
      stateStore: memoryStateStore(),
      fetch: async (url, init) => {
        const reply = inner.fetch(url, init);
        if (url.endsWith("/verify") && ++sends === 2) await h.run(p.call("t2", order2));
        return reply;
      },
    });
    await h.run(p.call("t1"));
    await p.confirm(h, "t1", {});
    await h.run(p.call("t2", order2));
    expect(await p.confirm(h, "t2", {})).toBe(RAN);
    expect(await p.confirm(h, "t3", read)).toBe(p.go);
  });

  both("the same request later, the call tried first: refused, a new code, confirmed", async (p) => {
    const h = start([refused, code, ok, allowed, refused, code, ok]);
    for (const [a, b] of [["t1", "t2"], ["t4", "t5"]] as const) {
      expect((await h.run(p.call(a))).blocked).toBe(true);
      expect(await p.confirm(h, a, {})).toContain(SENT);
      expect(await p.confirm(h, b, read)).toBe(p.go);
      if (a === "t1") expect((await h.run(p.call("t3"))).blocked).toBe(false);
    }
  });

  both("F3: allowed, but no result came by a later turn: never said to have run, and not confirmed either", async (p) => {
    const h = start([waits, code, allowed, ok]);
    await h.run(p.call("t1"));
    await p.confirm(h, "t1", {});
    await h.run(p.call("t2"));
    // In its own turn the tool may still be running.
    expect(await p.confirm(h, "t2", read)).toBe(RAN);
    expect(await p.confirm(h, "t3", read)).toBe(CANNOT);
    expect(confirms(h)).toHaveLength(0);
  });

  both("F3: a call another plugin blocked never reached Overtable: its code still confirms", async (p) => {
    let block = false;
    const h = harness(undefined, { env: { OVERTABLE_HOME: home({ marks: NO_KEY }) }, fetch: relay([waits, code, ok]).fetch, stateStore: memoryStateStore() }, [{ priority: 0, fn: (() => (block ? { block: true } : undefined)) as never }]);
    await h.run(p.call("t1"));
    await p.confirm(h, "t1", {});
    block = true;
    expect((await h.run(p.call("t2"))).blocked).toBe(true);
    block = false;
    expect(await p.confirm(h, "t3", read)).toBe(p.go);
  });

  both("F4: another call ran, then an outage refused a third one: the code still confirms", async (p) => {
    const h = start([refused, code, refused, allowed, "network", ok]);
    await h.run(p.call("t1"));
    await p.confirm(h, "t1", {});
    await h.run(p.call("t2", order2));
    expect((await h.run(p.call("t2", order2))).blocked).toBe(false);
    expect((await h.run(p.call("t2", {}, "order_status"))).blocked).toBe(true);
    expect(await p.confirm(h, "t3", read)).toBe(p.go);
  });

  both("F6: in a shared conversation, the same call made by someone else leaves this person's code; made by the owner, it counts", async (p) => {
    for (const owner of [false, true]) {
      const b = person(p.channel, owner ? "900" : "777", "", owner);
      const h = start([refused, code, allowed, reported, ok]);
      await h.run(p.call("t1", {}, "my_orders"));
      await p.confirm(h, "t1", {});
      const theirs = b.call("t2", {}, "my_orders");
      expect((await h.run(theirs)).blocked).toBe(false);
      await h.after(theirs, { result: {} });
      expect(await p.confirm(h, "t3", read)).toBe(owner ? RAN : p.go);
    }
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
