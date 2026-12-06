import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FetchLike } from "../../people-check/src/client.js";
import { createGuard, memoryStateStore } from "../../people-check/src/guard.js";
import { LOCAL_SAY } from "../../people-check/src/words.js";
import type { RawRequest, Reply } from "./http.js";
import { VAPI_BUDGET_MS, VAPI_REFUSED_CALL, vapiAssistantRequest, vapiToolCalls, verifyVapiBearer } from "./vapi.js";
import { createVapiServer, parseVapiSettings } from "./vapi-server.js";

/**
 * The Vapi recipe on Vapi's documented payloads (fixtures/, made-up ids), with the Bearer credential
 * Vapi documents, against a stub relay (a fetch) and a stub builder endpoint on 127.0.0.1. No Vapi
 * account, no phone call. Every caller is a Stranger: the documented payloads carry no number.
 */

const KEY = "ot_agent_key_secret_value_vapi";
const SECRET = "vapi_fixture_credential_token";
const NOW = Date.parse("2026-12-02T10:00:00.000Z");
const PKG = join(import.meta.dirname, "..");
const MARKS = {
  move_appointment: { operation: "appointments.move", fields: { appointment: "appointment", to: "to" }, key: ["appointment", "to"] },
  read_scan_result: { operation: "health.scan_result", fields: { appointment: "appointment" } },
};

const fixture = (name: string): Record<string, unknown> => {
  const f = JSON.parse(readFileSync(join(PKG, "fixtures", `${name}.json`), "utf8")) as Record<string, unknown>;
  delete f._source;
  return f;
};
const request = (payload: unknown, o: { secret?: string | null; body?: string } = {}): RawRequest => ({
  method: "POST",
  path: "/",
  headers: { "content-type": "application/json", ...(o.secret === null ? {} : { authorization: `Bearer ${o.secret ?? SECRET}` }) },
  body: o.body ?? JSON.stringify(payload),
});

type RelayReply = { status: number; body: unknown } | "network";
function relay(replies: RelayReply[]) {
  const sent: Array<{ body: Record<string, unknown> }> = [];
  const fetch: FetchLike = (_url, init) => {
    sent.push({ body: init.body === undefined ? {} : (JSON.parse(init.body) as Record<string, unknown>) });
    const r = replies.shift() ?? "network";
    if (r === "network") return Promise.reject(new Error("ECONNREFUSED"));
    return Promise.resolve({ status: r.status, text: () => Promise.resolve(JSON.stringify(r.body)) });
  };
  return { fetch, sent };
}
const answer = (over: Record<string, unknown> = {}): RelayReply => ({ status: 200, body: { check: "pc_1", outcome: "allow", say: "Allowed, not done yet.", waits: null, enforced: [], owner: false, observing: false, ...over } });
const deny = answer({ outcome: "deny", say: "Refused. This cannot be done here." });

function opts(replies: RelayReply[], extra: { assistantId?: string } = {}) {
  const r = relay(replies);
  const guard = createGuard({ url: "https://app.overtable.dev", agentKey: KEY, marks: MARKS, fetch: r.fetch, now: () => NOW, stateStore: memoryStateStore() });
  return { o: { guard, secret: SECRET, ...extra }, sent: r.sent };
}

const ran: RawRequest[] = [];
/** The builder's endpoint: answers every tool call it receives, in Vapi's format. */
const builder = (req: RawRequest): Promise<Reply> => {
  ran.push(req);
  const calls = (JSON.parse(req.body) as { message: { toolCallList: Array<{ id: string }> } }).message.toolCallList;
  return Promise.resolve({ status: 200, body: JSON.stringify({ results: calls.map((c) => ({ toolCallId: c.id, result: `done ${c.id}` })) }) });
};
beforeEach(() => {
  ran.length = 0;
});

describe("Vapi: the credential, as Vapi documents it", () => {
  it("Authorization: Bearer <token>, compared in constant time", () => {
    expect(verifyVapiBearer(`Bearer ${SECRET}`, SECRET)).toBe(true);
    for (const h of [undefined, SECRET, `Bearer ${SECRET}x`, `bearer ${SECRET}`, "Bearer ", `Basic ${SECRET}`]) expect(verifyVapiBearer(h, SECRET)).toBe(false);
    expect(verifyVapiBearer("Bearer x", "")).toBe(false);
  });
});

describe("Vapi: tool calls", () => {
  it("without the credential: 401, no check, nothing runs", async () => {
    const { o, sent } = opts([]);
    for (const secret of [null, "wrong"]) expect((await vapiToolCalls(request(fixture("vapi-tool-calls"), { secret }), o, builder)).status).toBe(401);
    expect(sent).toHaveLength(0);
    expect(ran).toHaveLength(0);
  });

  it("every caller is a Stranger on the phone channel: no sender, never the owner, whatever the call says", async () => {
    const payload = fixture("vapi-tool-calls");
    // Even a payload that carried a customer number is not read: it would be a claimed number.
    ((payload.message as Record<string, unknown>).call as Record<string, unknown>).customer = { number: "+12025550142" };
    const { o, sent } = opts([answer(), answer({ check: "pc_2" })]);
    await vapiToolCalls(request(payload), o, builder);
    expect(sent.map((s) => s.body.who)).toEqual([
      { channel: "phone", sender: null, owner: false },
      { channel: "phone", sender: null, owner: false },
    ]);
    expect(sent.map((s) => s.body.what)).toEqual([
      { operation: "appointments.move", fields: { appointment: "A-2041", to: "2026-12-03T14:00" } },
      { operation: "health.scan_result", fields: { appointment: "A-2041" } },
    ]);
    expect(JSON.stringify(sent)).not.toContain("+12025550142");
  });

  it("all allowed: the original request goes to the builder unchanged, with Vapi's credential; its results come back, HTTP 200", async () => {
    const { o } = opts([answer(), answer({ check: "pc_2" })]);
    const req = request(fixture("vapi-tool-calls"));
    const r = await vapiToolCalls(req, o, builder);
    expect(ran).toEqual([req]);
    expect(r).toEqual({ status: 200, body: { results: [{ toolCallId: "toolu_fixture_move", result: "done toolu_fixture_move" }, { toolCallId: "toolu_fixture_scan", result: "done toolu_fixture_scan" }] } });
  });

  it("one allowed, one waiting for the owner: only the allowed call reaches the builder; the other gets its sentence, in order", async () => {
    const until = "2026-12-02T11:00:00.000Z";
    const { o } = opts([answer(), answer({ outcome: "escalate", waits: { for: "owner", until } })]);
    const r = await vapiToolCalls(request(fixture("vapi-tool-calls")), o, builder);
    expect(ran).toHaveLength(1);
    const forwarded = JSON.parse(ran[0]!.body) as { message: { toolCallList: Array<{ id: string }>; toolWithToolCallList: Array<{ toolCall: { id: string } }>; call: unknown } };
    expect(forwarded.message.toolCallList.map((c) => c.id)).toEqual(["toolu_fixture_move"]);
    expect(forwarded.message.toolWithToolCallList.map((c) => c.toolCall.id)).toEqual(["toolu_fixture_move"]);
    expect(forwarded.message.call).toEqual({ id: "call-fixture-uuid", orgId: "org-fixture-uuid", type: "webCall", assistant: {} });
    expect(ran[0]!.headers.authorization).toBe(`Bearer ${SECRET}`);
    expect(r).toEqual({
      status: 200,
      body: {
        results: [
          { toolCallId: "toolu_fixture_move", result: "done toolu_fixture_move" },
          { toolCallId: "toolu_fixture_scan", error: `${LOCAL_SAY.asked} (until ${until})` },
        ],
      },
    });
  });

  it("all refused: nothing reaches the builder, each call gets the sentence as Vapi's error, never as a result", async () => {
    const { o } = opts([deny, "network"]);
    const r = await vapiToolCalls(request(fixture("vapi-tool-calls")), o, builder);
    expect(ran).toHaveLength(0);
    expect(r).toEqual({
      status: 200,
      body: {
        results: [
          { toolCallId: "toolu_fixture_move", error: "Refused. This cannot be done here." },
          { toolCallId: "toolu_fixture_scan", error: LOCAL_SAY.unavailable },
        ],
      },
    });
  });

  it("an agent that observes: every call runs whatever the rules said", async () => {
    const { o } = opts([answer({ outcome: "deny", observing: true }), answer({ outcome: "escalate", observing: true })]);
    await vapiToolCalls(request(fixture("vapi-tool-calls")), o, builder);
    expect(ran).toHaveLength(1);
  });

  it("the builder's endpoint fails or forgets a call: that call is told nothing is confirmed, never silence", async () => {
    const { o } = opts([answer(), answer({ check: "pc_2" })]);
    const failing = (): Promise<Reply> => Promise.resolve({ status: 502, body: { error: "forward_failed" } });
    const r = await vapiToolCalls(request(fixture("vapi-tool-calls")), o, failing);
    expect(r.status).toBe(200);
    expect((r.body as { results: Array<{ error?: string }> }).results.map((x) => x.error)).toEqual(["The tool did not answer. Nothing is confirmed.", "The tool did not answer. Nothing is confirmed."]);
  });

  it("arguments given as JSON text are read; arguments that are not an object are refused with no check", async () => {
    const payload = fixture("vapi-tool-calls");
    const list = (payload.message as { toolCallList: Array<{ function: { arguments: unknown } }> }).toolCallList;
    list[0]!.function.arguments = JSON.stringify(list[0]!.function.arguments);
    list[1]!.function.arguments = "[1, 2]";
    const { o, sent } = opts([answer()]);
    const r = await vapiToolCalls(request(payload), o, builder);
    expect(sent).toHaveLength(1);
    expect((r.body as { results: Array<{ result?: string }> }).results[1]).toEqual({ toolCallId: "toolu_fixture_scan", error: LOCAL_SAY.unreadable });
  });

  it("two tool calls with the same id, one the rules allow and one they refuse: 400, nothing checked, nothing forwarded (review of #645)", async () => {
    for (const order of [
      ["move_appointment", "read_scan_result"],
      ["read_scan_result", "move_appointment"],
    ]) {
      const payload = fixture("vapi-tool-calls");
      const list = (payload.message as { toolCallList: Array<{ id: string; function: { name: string } }> }).toolCallList;
      list[0]!.function.name = order[0]!;
      list[1]!.function.name = order[1]!;
      list[1]!.id = list[0]!.id;
      const { o, sent } = opts([answer(), deny]);
      const r = await vapiToolCalls(request(payload), o, builder);
      expect(r).toEqual({ status: 400, body: { error: "not_tool_calls" } });
      expect(sent).toHaveLength(0);
      expect(ran).toHaveLength(0);
    }
  });

  it("the checks and the forward stay inside Vapi's 20 s: the forward gets what is left of 17 s", async () => {
    let clock = NOW;
    const r = relay([answer(), answer({ check: "pc_2" })]);
    // Each check takes 2.5 s of the relay's time.
    const slowRelay: FetchLike = (url, init) => {
      clock += 2_500;
      return r.fetch(url, init);
    };
    const guard = createGuard({ url: "https://app.overtable.dev", agentKey: KEY, marks: MARKS, fetch: slowRelay, now: () => clock, stateStore: memoryStateStore() });
    const given: number[] = [];
    await vapiToolCalls(request(fixture("vapi-tool-calls")), { guard, secret: SECRET, now: () => clock }, (req, t) => {
      given.push(t);
      return builder(req);
    });
    expect(given).toEqual([VAPI_BUDGET_MS - 5_000]);
    expect(VAPI_BUDGET_MS).toBeLessThan(20_000);
  });

  it("the forward waits for every check: the first check answers last, a refusal, and its call never reaches the builder", async () => {
    const first = relay([deny]);
    const second = relay([answer({ check: "pc_2" })]);
    let releaseFirst: () => void = () => undefined;
    const firstHeld = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let calls = 0;
    const events: string[] = [];
    // The first check (move_appointment) is held until released; the second answers at once.
    const delayedRelay: FetchLike = async (url, init) => {
      const n = ++calls;
      if (n === 1) await firstHeld;
      events.push(`check ${n} answered`);
      return (n === 1 ? first : second).fetch(url, init);
    };
    const guard = createGuard({ url: "https://app.overtable.dev", agentKey: KEY, marks: MARKS, fetch: delayedRelay, now: () => NOW, stateStore: memoryStateStore() });
    const pending = vapiToolCalls(request(fixture("vapi-tool-calls")), { guard, secret: SECRET }, (req) => {
      events.push("forward");
      return builder(req);
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(events).toEqual(["check 2 answered"]);
    expect(ran).toHaveLength(0);
    releaseFirst();
    const res = await pending;
    expect(events).toEqual(["check 2 answered", "check 1 answered", "forward"]);
    expect(ran).toHaveLength(1);
    const forwarded = JSON.parse(ran[0]!.body) as { message: { toolCallList: Array<{ id: string }> } };
    expect(forwarded.message.toolCallList.map((c) => c.id)).toEqual(["toolu_fixture_scan"]);
    expect(res).toEqual({
      status: 200,
      body: {
        results: [
          { toolCallId: "toolu_fixture_move", error: "Refused. This cannot be done here." },
          { toolCallId: "toolu_fixture_scan", result: "done toolu_fixture_scan" },
        ],
      },
    });
  });

  it("another message type, or a body that is not JSON: 400, nothing runs", async () => {
    const { o, sent } = opts([]);
    expect((await vapiToolCalls(request({ message: { type: "status-update" } }), o, builder)).status).toBe(400);
    expect((await vapiToolCalls(request(null, { body: "nope" }), o, builder)).status).toBe(400);
    expect(sent).toHaveLength(0);
    expect(ran).toHaveLength(0);
  });
});

describe("Vapi: the assistant request", () => {
  it("without the credential: 401, no check", async () => {
    const { o, sent } = opts([], { assistantId: "asst_fixture" });
    expect((await vapiAssistantRequest(request(fixture("vapi-assistant-request"), { secret: "wrong" }), o)).status).toBe(401);
    expect(sent).toHaveLength(0);
  });

  it("checks calls.answer for a Stranger; answers with the builder's assistant", async () => {
    const { o, sent } = opts([answer()], { assistantId: "asst_fixture" });
    expect(await vapiAssistantRequest(request(fixture("vapi-assistant-request")), o)).toEqual({ status: 200, body: { assistantId: "asst_fixture" } });
    expect(sent[0]!.body.who).toEqual({ channel: "phone", sender: null, owner: false });
    expect(sent[0]!.body.what).toEqual({ operation: "calls.answer", fields: {} });
  });

  it("Overtable refuses: the error is spoken and the call ends", async () => {
    const { o } = opts([deny], { assistantId: "asst_fixture" });
    expect(await vapiAssistantRequest(request(fixture("vapi-assistant-request")), o)).toEqual({ status: 200, body: { error: VAPI_REFUSED_CALL } });
  });

  it("a call that waits, an outage, or an agent that observes: answered", async () => {
    for (const reply of [answer({ outcome: "escalate", waits: { for: "owner", until: "2026-12-02T11:00:00.000Z" } }), "network" as RelayReply, { status: 500, body: {} } as RelayReply, answer({ outcome: "deny", observing: true })]) {
      const { o } = opts([reply], { assistantId: "asst_fixture" });
      expect((await vapiAssistantRequest(request(fixture("vapi-assistant-request")), o)).body).toEqual({ assistantId: "asst_fixture" });
    }
  });

  it("no assistant set: 404, no check", async () => {
    const { o, sent } = opts([]);
    expect((await vapiAssistantRequest(request(fixture("vapi-assistant-request")), o)).status).toBe(404);
    expect(sent).toHaveLength(0);
  });
});

describe("Vapi: the server, end to end over HTTP", () => {
  let endpoint: Server;
  let endpointUrl = "";
  const received: Array<{ body: string; authorization: string | undefined }> = [];
  beforeAll(async () => {
    endpoint = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        received.push({ body, authorization: req.headers.authorization });
        const calls = (JSON.parse(body) as { message: { toolCallList: Array<{ id: string }> } }).message.toolCallList;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ results: calls.map((c) => ({ toolCallId: c.id, result: "Moved to Thursday 14:00." })) }));
      });
    });
    await new Promise<void>((r) => endpoint.listen(0, "127.0.0.1", r));
    endpointUrl = `http://127.0.0.1:${(endpoint.address() as AddressInfo).port}/vapi/tools`;
  });
  let server: Server | null = null;
  afterEach(async () => {
    if (server) {
      server.closeAllConnections();
      await new Promise<void>((r) => server!.close(() => r()));
      server = null;
    }
    received.length = 0;
  });
  afterAll(async () => {
    endpoint.closeAllConnections();
    await new Promise<void>((r) => endpoint.close(() => r()));
  });
  async function start(replies: RelayReply[], extra: Record<string, unknown> = {}) {
    const r = relay(replies);
    const logs: string[] = [];
    server = createVapiServer({ settings: parseVapiSettings({ forward: endpointUrl, port: 0, ...extra }), agentKey: KEY, secret: SECRET, marks: MARKS, fetch: r.fetch, now: () => NOW, stateStore: memoryStateStore(), log: (l) => logs.push(l) });
    await new Promise<void>((res) => server!.listen(0, "127.0.0.1", res));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const post = async (path: string, req: RawRequest) => {
      const res = await fetch(`${base}${path}`, { method: "POST", headers: req.headers as Record<string, string>, body: req.body });
      return { status: res.status, body: (await res.json()) as unknown };
    };
    return { post, logs };
  }

  it("one tool allowed, one refused: the builder gets only the allowed one with Vapi's credential; the answer has both, in order", async () => {
    const { post, logs } = await start([answer(), deny], { assistantId: "asst_fixture" });
    const r = await post("/vapi/tools", request(fixture("vapi-tool-calls")));
    expect(r).toEqual({ status: 200, body: { results: [{ toolCallId: "toolu_fixture_move", result: "Moved to Thursday 14:00." }, { toolCallId: "toolu_fixture_scan", error: "Refused. This cannot be done here." }] } });
    expect(received).toHaveLength(1);
    expect(received[0]!.authorization).toBe(`Bearer ${SECRET}`);
    expect(logs.join("\n")).not.toContain(SECRET);
    expect(logs.join("\n")).not.toContain(KEY);
  });

  it("the assistant route is served only with an assistant set", async () => {
    const none = await start([]);
    expect((await none.post("/vapi/assistant", request(fixture("vapi-assistant-request")))).status).toBe(404);
  });
});

describe("Vapi: settings", () => {
  it("the forward address is HTTPS, or http on this machine; unknown settings are refused", () => {
    expect(parseVapiSettings({ forward: "https://tools.example/vapi", assistantId: "asst_1" })).toEqual({ forward: "https://tools.example/vapi", port: 8788, host: "127.0.0.1", url: "https://app.overtable.dev", assistantId: "asst_1" });
    expect(() => parseVapiSettings({ forward: "http://tools.example/vapi" })).toThrow(/https/);
    expect(() => parseVapiSettings({ forward: "https://tools.example", token: "x" })).toThrow(/not a known setting/);
    expect(() => parseVapiSettings({ forward: "https://tools.example", assistantId: "" })).toThrow(/assistantId/);
  });
});
