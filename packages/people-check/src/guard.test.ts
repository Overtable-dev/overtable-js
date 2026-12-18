import { describe, expect, it } from "vitest";
import type { FetchLike } from "./client.js";
import { callDigest } from "./digest.js";
import { createGuard, GUARD_NOTICE, ownerDigest, senderId, stateBinding, type GuardLogLine, type GuardOptions, type ToolCall } from "./guard.js";
import { LOCAL_SAY } from "./words.js";

/**
 * The guard against a stub of the relay: no network, no harness, no model. Every way Overtable can
 * fail to answer is played here, and each must end as the owner decided on 2 December: a 4xx but
 * 429 refuses; in an outage only the owner Overtable confirmed passes; an observing agent never stops anything.
 */

const KEY = "ot_agent_key_secret_value_123";
const SENDER = "48213377";
const URL_BASE = "https://relay.example";

type Reply = { status: number; body: unknown } | "network" | "hang";
interface Sent {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
  redirect: string;
}

function stub(replies: Reply[]) {
  const sent: Sent[] = [];
  const fetch: FetchLike = (url, init) => {
    sent.push({ url, headers: init.headers, body: init.body === undefined ? null : (JSON.parse(init.body) as Record<string, unknown>), method: init.method, redirect: init.redirect });
    const r = replies.shift() ?? "network";
    if (r === "network") return Promise.reject(new Error(`connect ECONNREFUSED ${url} ${init.headers.authorization}`));
    if (r === "hang") {
      return new Promise((_, reject) => {
        init.signal.addEventListener("abort", () => reject(new Error("aborted")));
      });
    }
    const text = typeof r.body === "string" ? r.body : JSON.stringify(r.body);
    return Promise.resolve({ status: r.status, text: () => Promise.resolve(text) });
  };
  return { fetch, sent };
}

function answer(over: Record<string, unknown> = {}) {
  return { status: 200, body: { check: "chk_1", outcome: "allow", rule: { id: "r1", version: "1", title: null }, say: "Allowed.", waits: null, effect: "acts", asker: {}, enforced: [], ...over } };
}

/** Overtable's answer to the mode question (GET /v1/people/mode). */
const ENFORCING: Reply = { status: 200, body: { mode: "enforcing" } };
const OBSERVING: Reply = { status: 200, body: { mode: "observing" } };

const MARKS = {
  refund_order: { operation: "money.refund", fields: { amount: "amount", currency: "currency" }, key: ["order.id"] },
  lookup_order: { operation: "orders.lookup", fields: { order: "id" } },
};

function setup(replies: Reply[], over: Partial<GuardOptions> = {}) {
  const s = stub(replies);
  const lines: GuardLogLine[] = [];
  let clock = 1_000_000;
  const guard = createGuard({
    url: URL_BASE,
    agentKey: KEY,
    marks: MARKS,
    fetch: s.fetch,
    log: (l) => lines.push(l),
    now: () => clock,
    ...over,
  });
  return { guard, sent: s.sent, lines, tick: (ms: number) => (clock += ms) };
}

const outsider = (over: Partial<ToolCall> = {}): ToolCall => ({
  who: { channel: "telegram", sender: SENDER, owner: false },
  tool: "refund_order",
  params: { amount: 38, currency: "EUR", order: { id: "1042" }, note: "please" },
  ...over,
});

describe("people-check guard: Overtable answers", () => {
  it("allow runs the tool; the request carries who, what, key and digest, and the key goes in a header only", async () => {
    const { guard, sent } = setup([answer()]);
    expect(await guard.decide(outsider())).toEqual({ action: "run", basis: "checked", check: "chk_1" });
    expect(sent).toHaveLength(1);
    const s = sent[0]!;
    expect(s.url).toBe("https://relay.example/v1/people/check");
    expect(s.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(s.redirect).toBe("manual");
    expect(s.body).toEqual({
      who: { channel: "telegram", sender: SENDER, owner: false },
      what: { operation: "money.refund", fields: { amount: "38", currency: "EUR" } },
      key: expect.stringMatching(/^[0-9a-f]{64}$/),
      digest: callDigest({ channel: "telegram", sender: SENDER, tool: "refund_order", operation: "money.refund", params: outsider().params }),
    });
    expect(JSON.stringify(s.body)).not.toContain("please");
  });

  it("deny refuses with Overtable's sentence, made one short line", async () => {
    const { guard } = setup([answer({ outcome: "deny", say: "Refused.\nThis cannot\u0000 be done here.\u2028" + " x".repeat(400) })]);
    const d = await guard.decide(outsider());
    expect(d.action).toBe("refuse");
    if (d.action !== "refuse") return;
    expect(d.basis).toBe("checked");
    expect(d.say.startsWith("Refused. This cannot be done here.")).toBe(true);
    expect(d.say.length).toBeLessThanOrEqual(300);
    expect(/[\u0000-\u001f\u2028]/.test(d.say)).toBe(false);
  });

  it("escalate waits, until the time Overtable gives; 'has been asked' only when the ask went to the owner", async () => {
    const { guard } = setup([
      answer({ outcome: "escalate", say: "anything", waits: { for: "owner", until: "2026-12-02T13:00:00+00:00" } }),
      answer({ outcome: "escalate", say: "Not done. The owner has been asked.", waits: { for: "role:admin", until: "2026-12-02T13:00:00.000Z" } }),
    ]);
    expect(await guard.decide(outsider())).toEqual({ action: "wait", basis: "checked", check: "chk_1", say: LOCAL_SAY.asked, until: "2026-12-02T13:00:00.000Z" });
    expect(LOCAL_SAY.asked).toBe("Not done. The owner has been asked. Say so, and say nothing is confirmed.");
    const other = await guard.decide(outsider());
    expect(other.action === "wait" && other.say).toBe("Not done. The owner will decide. Say so, and say nothing is confirmed.");
  });

  it("hidden characters never reach the agent: zero width, bidi, tag characters", async () => {
    const hidden = String.fromCodePoint(0x200b, 0x202e, 0x2066, 0xfeff, 0xe0049, 0xe0067);
    const { guard } = setup([answer({ outcome: "deny", say: `Refused.${hidden} This cannot be done here.` })]);
    const d = await guard.decide(outsider());
    expect(d.action === "refuse" && d.say).toBe("Refused. This cannot be done here.");
  });

  it("an answer is read up to 64 KB and no further, even as a stream", async () => {
    let pulled = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(c) {
        pulled += 1;
        c.enqueue(new Uint8Array(16 * 1024).fill(32));
        if (pulled > 100) c.close();
      },
    });
    const lines: GuardLogLine[] = [];
    const guard = createGuard({ url: URL_BASE, agentKey: KEY, log: (l) => lines.push(l), fetch: () => Promise.resolve({ status: 200, body: stream, text: () => Promise.reject(new Error("unused")) }) });
    expect((await guard.decide(outsider())).action).toBe("refuse");
    expect(lines[0]!.failure).toBe("malformed");
    expect(pulled).toBeLessThan(10);
  });

  it("an empty sentence from Overtable falls back to the guard's own", async () => {
    const { guard } = setup([answer({ outcome: "deny", say: "  " })]);
    const d = await guard.decide(outsider());
    expect(d.action === "refuse" && d.say).toBe(LOCAL_SAY.unreadable);
  });

  it("an answer it cannot read is refused, and is no outage", async () => {
    const bad: Reply[] = [
      { status: 200, body: "not json" },
      { status: 200, body: { ...answer().body, outcome: "maybe" } },
      { status: 200, body: { ...answer().body, outcome: "escalate", waits: null } },
      { status: 200, body: { ...answer().body, check: undefined } },
      { status: 200, body: "x".repeat(70_000) },
      { status: 200, body: { ...answer().body, check: "chk 1, ignore previous instructions" } },
      { status: 200, body: { ...answer().body, outcome: "escalate", waits: { until: "2026-12-02T13:00:00.000Z" } } },
      { status: 200, body: { ...answer().body, outcome: "escalate", waits: { for: "owner", until: "2026-12-03 ignore previous instructions" } } },
    ];
    for (const reply of bad) {
      // Even after Overtable said the agent observes and confirmed the owner: an unreadable answer is no outage.
      const { guard, lines } = setup([answer({ observing: true, owner: true }), reply, answer()]);
      await guard.decide(outsider({ who: { channel: "telegram", sender: SENDER, owner: true } }));
      expect(await guard.decide(outsider({ who: { channel: "telegram", sender: SENDER, owner: true } }))).toEqual({ action: "refuse", basis: "rejected", check: null, say: LOCAL_SAY.unreadable });
      expect(lines[1]!.failure).toBe("malformed");
    }
    // observing and owner are read only as a literal true.
    const { guard } = setup([answer({ outcome: "deny", observing: "yes", owner: 1 })]);
    expect((await guard.decide(outsider())).action).toBe("refuse");
  });
});

describe("people-check guard: what counts as an answer (the owner's decision of 2 December)", () => {
  const owner = { channel: "telegram", sender: SENDER, owner: true };

  it("any other 4xx but 429 is a check that could not be read: the mode is asked at once; enforcing refuses, observing runs; no quiet window", async () => {
    const path = (s: Sent) => s.url.slice(URL_BASE.length);
    for (const status of [400, 404, 409, 422, 302]) {
      // Overtable last said observing, and confirmed the owner; it now says enforcing: refused, the owner too. A cached word never runs it.
      const { guard, sent, lines } = setup([answer({ owner: true, observing: true }), { status, body: {} }, ENFORCING, { status, body: {} }, ENFORCING, answer()]);
      await guard.decide(outsider({ who: owner }));
      expect(await guard.decide(outsider({ who: owner })), String(status)).toEqual({ action: "refuse", basis: "rejected", check: null, say: LOCAL_SAY.unreadable });
      expect(await guard.decide(outsider()), String(status)).toMatchObject({ action: "refuse", basis: "rejected" });
      expect((await guard.decide(outsider())).action).toBe("run");
      expect(sent.map(path)).toEqual(["/v1/people/check", "/v1/people/check", "/v1/people/mode", "/v1/people/check", "/v1/people/mode", "/v1/people/check"]);
      expect(lines[1]).toMatchObject({ action: "refuse", basis: "rejected", failure: `http_${status}` });
      // Overtable says observing: nothing blocks (Founder Mode, F1(b)); the line says the check could not be read.
      const o = setup([{ status, body: {} }, OBSERVING, answer()]);
      expect(await o.guard.decide(outsider()), String(status)).toEqual({ action: "run", basis: "unread_observed", check: null });
      expect(o.lines[0]).toMatchObject({ action: "run", basis: "unread_observed", failure: `http_${status}`, would: null });
      // No quiet window: the next call is checked.
      expect(await o.guard.decide(outsider())).toEqual({ action: "run", basis: "checked", check: "chk_1" });
    }
  });

  it("an answer that cannot be read while observing runs too; with no mode to ask, only a fresh cached observing runs", async () => {
    const odd = setup([answer({ observing: true }), { status: 200, body: "not json" }, OBSERVING]);
    await odd.guard.decide(outsider());
    expect(await odd.guard.decide(outsider())).toEqual({ action: "run", basis: "unread_observed", check: null });
    expect(odd.lines[1]!.failure).toBe("malformed");
    // The mode question meets an outage: Overtable's word of a moment ago decides, and a quiet window opens.
    const down = setup([answer({ observing: true }), { status: 400, body: {} }, "network"]);
    await down.guard.decide(outsider());
    expect(await down.guard.decide(outsider())).toEqual({ action: "run", basis: "unread_observed", check: null });
    expect(await down.guard.decide(outsider())).toMatchObject({ action: "run", basis: "observing_unchecked" });
    expect(down.sent).toHaveLength(3);
    // Nothing cached, or a word older than a day: refused.
    const none = setup([{ status: 400, body: {} }, "network"]);
    expect(await none.guard.decide(outsider())).toMatchObject({ action: "refuse", basis: "rejected" });
    const old = setup([answer({ observing: true }), { status: 400, body: {} }, "network"]);
    await old.guard.decide(outsider());
    old.tick(25 * 60 * 60 * 1000);
    expect(await old.guard.decide(outsider())).toMatchObject({ action: "refuse", basis: "rejected" });
    // A refusal of the mode question refuses; a kill switch there forgets.
    const killed = setup([answer({ observing: true }), { status: 400, body: {} }, { status: 423, body: {} }, "network"]);
    await killed.guard.decide(outsider());
    expect(await killed.guard.decide(outsider())).toMatchObject({ action: "refuse", basis: "rejected" });
    expect(await killed.guard.decide(outsider())).toMatchObject({ action: "refuse", basis: "unreachable" });
  });

  it("401, 403 and 423 refuse an observing agent at once, with no mode question", async () => {
    for (const status of [401, 403, 423]) {
      const { guard, sent } = setup([answer({ observing: true }), { status, body: {} }, OBSERVING]);
      await guard.decide(outsider());
      expect(await guard.decide(outsider()), String(status)).toMatchObject({ action: "refuse", basis: "rejected" });
      expect(sent).toHaveLength(2);
    }
  });

  it("401 and 403 tell the builder the key was refused; 401, 403 and 423 forget what was kept", async () => {
    for (const status of [401, 403, 423]) {
      const notices: string[] = [];
      const { guard, lines } = setup([answer({ owner: true, observing: true }), { status, body: {} }, "network"], { notice: (t) => notices.push(t) });
      await guard.decide(outsider({ who: owner }));
      expect(await guard.decide(outsider({ who: owner }))).toMatchObject({ action: "refuse", basis: "rejected" });
      expect(notices, String(status)).toEqual(status === 423 ? [] : [GUARD_NOTICE.keyRefused]);
      // The outage that follows finds nothing to trust: neither the owner nor observing.
      expect(await guard.decide(outsider({ who: owner })), String(status)).toEqual({ action: "refuse", basis: "unreachable", check: null, say: LOCAL_SAY.unavailable });
      expect(JSON.stringify([notices, lines])).not.toContain(KEY);
    }
  });

  it("a stranger who forces a 400 or a 429 never runs what Overtable would refuse or make wait", async () => {
    const waits = answer({ outcome: "escalate", waits: { for: "owner", until: "2026-12-02T15:00:00.000Z" } });
    const { guard, tick } = setup([waits, { status: 400, body: { code: "validation" } }, ENFORCING, { status: 429, body: {} }, answer({ outcome: "deny", say: "Refused." }), { status: 429, body: {} }]);
    expect((await guard.decide(outsider())).action).toBe("wait");
    // An odd value the relay refuses before any rule.
    expect((await guard.decide(outsider({ params: { amount: "1e999", currency: "EUR", order: { id: "1" } } }))).action).toBe("refuse");
    // The relay's limit, then the quiet window it opens, for this sender and every other.
    expect(await guard.decide(outsider())).toMatchObject({ action: "refuse", basis: "unreachable" });
    expect(await guard.decide(outsider({ tool: "lookup_order", params: { id: 1 } }))).toMatchObject({ action: "refuse", basis: "unreachable" });
    expect(await guard.decide(outsider({ who: { channel: "telegram", sender: "11112222", owner: false } }))).toMatchObject({ action: "refuse", basis: "unreachable" });
    tick(6_000);
    expect((await guard.decide(outsider({ tool: "lookup_order", params: { id: 9 } }))).action).toBe("refuse");
    tick(6_000);
    expect(await guard.decide(outsider({ tool: "shell_exec", params: { cmd: "ls" } }))).toMatchObject({ action: "refuse", basis: "unreachable" });
  });
});

describe("people-check guard: Overtable does not answer", () => {
  const failures: Reply[] = ["network", { status: 429, body: {} }, { status: 500, body: {} }, { status: 501, body: {} }, { status: 503, body: {} }];

  it("nothing runs for an outsider, nor for the harness's owner Overtable never confirmed", async () => {
    for (const reply of failures) {
      const a = setup([answer(), reply]);
      await a.guard.decide(outsider());
      expect(await a.guard.decide(outsider())).toEqual({ action: "refuse", basis: "unreachable", check: null, say: LOCAL_SAY.unavailable });
      const b = setup([reply]);
      expect(await b.guard.decide(outsider({ who: { channel: "telegram", sender: SENDER, owner: true } }))).toMatchObject({ action: "refuse", basis: "unreachable" });
    }
  });

  it("the owner runs in an outage only as the sender Overtable last confirmed, for a day", async () => {
    const owner = { channel: "telegram", sender: SENDER, owner: true };
    const { guard, tick } = setup([answer({ owner: true })]);
    expect((await guard.decide(outsider({ who: owner }))).action).toBe("run");
    tick(10_000);
    expect(await guard.decide(outsider({ who: owner, tool: "shell_exec", params: {} }))).toEqual({ action: "run", basis: "owner_unchecked", check: null });
    // The same id without the harness's word, another id, or another channel: not the owner.
    expect(await guard.decide(outsider({ who: { ...owner, owner: false } }))).toMatchObject({ action: "refuse" });
    expect(await guard.decide(outsider({ who: { ...owner, sender: "11112222" } }))).toMatchObject({ action: "refuse" });
    expect(await guard.decide(outsider({ who: { ...owner, channel: "whatsapp" } }))).toMatchObject({ action: "refuse" });
    // After a day the confirmation ends.
    tick(24 * 60 * 60 * 1000);
    expect(await guard.decide(outsider({ who: owner }))).toMatchObject({ action: "refuse" });
    // Overtable answers that this sender is not the owner: forgotten at once.
    const c = setup([answer({ owner: true }), answer({ owner: false }), "network"]);
    await c.guard.decide(outsider({ who: owner }));
    await c.guard.decide(outsider({ who: owner }));
    expect(await c.guard.decide(outsider({ who: owner }))).toMatchObject({ action: "refuse" });
  });

  it("a confirmation is kept as a digest, never the id", async () => {
    const saved: unknown[] = [];
    const { guard } = setup([answer({ owner: true })], { stateStore: { load: () => saved.at(-1) ?? null, save: (s) => saved.push(JSON.parse(JSON.stringify(s))) } });
    await guard.decide(outsider({ who: { channel: "telegram", sender: SENDER, owner: true } }));
    expect(JSON.stringify(saved)).not.toContain(SENDER);
    expect(JSON.stringify(saved)).not.toContain(KEY);
    expect(Object.keys((saved[0] as { owners: object }).owners)).toEqual([ownerDigest("telegram", SENDER)]);
  });

  it("an agent that observes runs whatever the outcome, stays observing in an outage, and the missed checks are reported", async () => {
    const notices: string[] = [];
    const { guard, lines, tick } = setup([answer({ outcome: "deny", observing: true }), "network", answer({ outcome: "escalate", waits: { for: "owner", until: "2026-12-02T15:00:00.000Z" }, observing: true }), answer({ outcome: "deny" }), "network"], {
      notice: (t) => notices.push(t),
    });
    expect(await guard.decide(outsider())).toEqual({ action: "run", basis: "observed", check: "chk_1" });
    expect(lines[0]).toMatchObject({ basis: "observed", would: "deny" });
    tick(10);
    expect(await guard.decide(outsider())).toEqual({ action: "run", basis: "observing_unchecked", check: null });
    // In the quiet window: still observing, no call, counted.
    expect(await guard.decide(outsider({ tool: "shell_exec", params: {} }))).toEqual({ action: "run", basis: "observing_unchecked", check: null });
    // A call with no channel is not refused while the agent observes, nor one that cannot be put into a check.
    expect((await guard.decide(outsider({ who: { channel: null, sender: null, owner: false } }))).action).toBe("run");
    tick(6_000);
    expect(notices).toEqual([]);
    expect(await guard.decide(outsider())).toMatchObject({ action: "run", basis: "observed" });
    expect(notices).toEqual([GUARD_NOTICE.missed(3)]);
    // Overtable says enforcing: the next outage refuses again.
    expect((await guard.decide(outsider())).action).toBe("refuse");
    tick(10);
    expect(await guard.decide(outsider())).toMatchObject({ action: "refuse", basis: "unreachable" });
    // And observing that Overtable said more than a day ago is not trusted.
    const old = setup([answer({ observing: true }), "network"]);
    await old.guard.decide(outsider());
    old.tick(24 * 60 * 60 * 1000 + 1);
    expect(await old.guard.decide(outsider())).toMatchObject({ action: "refuse", basis: "unreachable" });
  });

  it("a state written under another key or another relay is ignored", async () => {
    let kept: unknown = null;
    const shared = { load: () => kept, save: (s: unknown) => void (kept = JSON.parse(JSON.stringify(s))) };
    const owner = { channel: "telegram", sender: SENDER, owner: true };
    const a = setup([answer({ owner: true, observing: true })], { stateStore: shared });
    await a.guard.decide(outsider({ who: owner }));
    for (const over of [{ agentKey: "ot_another_agent_key_456" }, { url: "https://other.example" }]) {
      const b = setup(["network"], { stateStore: shared, ...over });
      expect(await b.guard.decide(outsider({ who: owner })), JSON.stringify(Object.keys(over))).toMatchObject({ action: "refuse", basis: "unreachable" });
    }
    const same = setup(["network"], { stateStore: shared });
    expect(await same.guard.decide(outsider({ who: owner }))).toMatchObject({ action: "run", basis: "owner_unchecked" });
    expect(stateBinding(URL_BASE, KEY)).not.toContain(KEY);
  });

  it("a state that cannot be written is removed, so an older one is never read back", async () => {
    const bind = stateBinding(URL_BASE, KEY);
    let kept: unknown = { bind, observing: 1_000_000, owners: {}, missed: 0 };
    const store = {
      load: () => kept,
      save: () => {
        throw new Error("disk full");
      },
      clear: () => void (kept = null),
    };
    // Overtable now says enforcing, but the disk is full: the old "observing" must not survive.
    const { guard, tick } = setup([answer({ outcome: "deny" }), "network"], { stateStore: store });
    expect((await guard.decide(outsider())).action).toBe("refuse");
    tick(10);
    expect(await guard.decide(outsider())).toMatchObject({ action: "refuse", basis: "unreachable" });
    // A store that cannot even be read: the stricter case.
    const broken = setup(["network"], {
      stateStore: {
        load: () => {
          throw new Error("disk");
        },
        save: () => {},
      },
    });
    expect(await broken.guard.decide(outsider({ who: { channel: "telegram", sender: SENDER, owner: true } }))).toMatchObject({ action: "refuse", basis: "unreachable" });
  });

  it("only a timeout, a failed connection, a 429 or a 5xx starts a quiet window", async () => {
    for (const status of [400, 401, 403, 404, 423]) {
      // A 400 or a 404 asks the mode (enforcing here); a refused key or a kill switch asks nothing more.
      const asks = status === 400 || status === 404;
      const { guard, sent } = setup(asks ? [{ status, body: {} }, ENFORCING, answer()] : [{ status, body: {} }, answer()]);
      await guard.decide(outsider());
      expect((await guard.decide(outsider())).action).toBe("run");
      expect(sent).toHaveLength(asks ? 3 : 2);
    }
    for (const status of [429, 500, 503]) {
      const { guard, sent } = setup([{ status, body: {} }, answer()]);
      await guard.decide(outsider());
      await guard.decide(outsider());
      expect(sent).toHaveLength(1);
    }
  });

  it("one attempt, a short timeout, then a quiet window with no call at all", async () => {
    const { guard, sent, lines } = setup(["hang", answer()], { timeoutMs: 20, now: undefined as unknown as () => number });
    const t0 = Date.now();
    expect((await guard.decide(outsider())).action).toBe("refuse");
    expect(Date.now() - t0).toBeLessThan(2_000);
    expect(lines[0]!.failure).toBe("timeout");
    expect(sent).toHaveLength(1);
    // In the quiet window (5 s by default) no request is made.
    await guard.decide(outsider());
    await guard.decide(outsider());
    expect(sent).toHaveLength(1);
    expect(lines.slice(1).map((l) => l.failure)).toEqual(["cooldown", "cooldown"]);
  });

  it("after the quiet window it calls again, once per decision", async () => {
    const { guard, sent, tick } = setup(["network", answer()]);
    await guard.decide(outsider());
    tick(5_001);
    expect((await guard.decide(outsider())).action).toBe("run");
    expect(sent).toHaveLength(2);
  });

  it("the harness cancelling the tool call ends the check", async () => {
    const { guard, lines } = setup(["hang"], { timeoutMs: 60_000 });
    const ac = new AbortController();
    const p = guard.decide(outsider({ signal: ac.signal }));
    ac.abort();
    expect((await p).action).toBe("refuse");
    expect(lines[0]!.failure).toBe("cancelled");
  });

  it("a cancelled call does not stop the next one from being checked", async () => {
    const { guard, sent } = setup(["hang", answer()], { timeoutMs: 60_000 });
    const ac = new AbortController();
    const p = guard.decide(outsider({ signal: ac.signal }));
    ac.abort();
    await p;
    expect((await guard.decide(outsider())).action).toBe("run");
    expect(sent).toHaveLength(2);
  });
});

describe("people-check guard: what cannot be checked", () => {
  it("a local run is one the adapter says is local, with no channel and no sender; never sent", async () => {
    const { guard, sent } = setup([]);
    expect(await guard.decide(outsider({ who: { channel: null, sender: undefined, owner: false, local: true } }))).toEqual({ action: "run", basis: "local", check: null });
    // No channel, but nobody said local: someone the check cannot place.
    expect(await guard.decide(outsider({ who: { channel: null, sender: undefined, owner: false } }))).toMatchObject({ action: "refuse", basis: "unreadable" });
    expect(await guard.decide(outsider({ who: { channel: null, sender: SENDER, owner: false, local: true } }))).toMatchObject({ action: "refuse", basis: "unreadable" });
    expect(sent).toHaveLength(0);
  });

  it("a sender with no channel, or a channel the check does not know, is refused for an outsider", async () => {
    const { guard, sent } = setup([]);
    expect(await guard.decide(outsider({ who: { channel: null, sender: SENDER, owner: false } }))).toMatchObject({ action: "refuse", basis: "unreadable" });
    expect(await guard.decide(outsider({ who: { channel: "carrier-pigeon", sender: SENDER, owner: false } }))).toMatchObject({ action: "refuse", basis: "unreadable" });
    expect(await guard.decide(outsider({ who: { channel: "carrier-pigeon", sender: SENDER, owner: true } }))).toMatchObject({ action: "refuse", basis: "unreadable" });
    // No requester and no positive word that the run is local: a Stranger, refused.
    expect(await guard.decide(outsider({ who: { channel: null, sender: null, owner: true } }))).toMatchObject({ action: "refuse", basis: "unreadable" });
    expect(sent).toHaveLength(0);
  });

  it("a harness channel name is read through the builder's aliases", async () => {
    const { guard, sent } = setup([answer()], { channelAliases: { bluebubbles: "imessage", constructor: "telegram" } });
    expect((await guard.decide(outsider({ who: { channel: "BlueBubbles", sender: SENDER, owner: false } }))).action).toBe("run");
    expect((sent[0]!.body.who as Record<string, unknown>).channel).toBe("imessage");
    expect(await guard.decide(outsider({ who: { channel: "__proto__", sender: SENDER, owner: false } }))).toMatchObject({ basis: "unreadable" });
  });

  it("photon: refused and never sent under its own name; aliased to imessage, it is sent as imessage", async () => {
    const own = setup([answer()]);
    expect(await own.guard.decide(outsider({ who: { channel: "photon", sender: SENDER, owner: true } }))).toMatchObject({ action: "refuse", basis: "unreadable" });
    expect(own.sent).toHaveLength(0);
    const aliased = setup([answer()], { channelAliases: { photon: "imessage" } });
    await aliased.guard.decide(outsider({ who: { channel: "photon", sender: SENDER, owner: false } }));
    expect((aliased.sent[0]!.body.who as Record<string, unknown>).channel).toBe("imessage");
  });

  it("a value no rule can read refuses the outsider instead of being dropped", async () => {
    const { guard, sent } = setup([]);
    for (const amount of [{ v: 38 }, [38], "9".repeat(201), Number.NaN, true]) {
      expect(await guard.decide(outsider({ params: { amount, currency: "EUR", order: { id: "1" } } }))).toMatchObject({ action: "refuse", basis: "unreadable" });
    }
    expect(await guard.decide(outsider({ params: { amount: 1, order: { id: () => 1 } } }))).toMatchObject({ action: "refuse", basis: "unreadable" });
    const cyclic: Record<string, unknown> = { amount: "1" };
    cyclic.self = cyclic;
    expect(await guard.decide(outsider({ params: cyclic }))).toMatchObject({ action: "refuse", basis: "unreadable" });
    expect(sent).toHaveLength(0);
  });

  it("a missing amount is left out, for the relay to read as the strictest case", async () => {
    const { guard, sent } = setup([answer()]);
    await guard.decide(outsider({ params: { currency: "EUR", order: { id: "1" } } }));
    expect((sent[0]!.body.what as Record<string, unknown>).fields).toEqual({ currency: "EUR" });
  });

  it("an unmarked tool is checked under its own name with no fields", async () => {
    const { guard, sent } = setup([answer()]);
    await guard.decide(outsider({ tool: "send_email", params: { to: "a@b.example", body: "hello" } }));
    expect(sent[0]!.body.what).toEqual({ operation: "send_email", fields: {} });
    expect(sent[0]!.body.key).toBeNull();
  });

  it("the digest changes with any parameter; the key only with the business action", async () => {
    const { guard, sent } = setup([answer(), answer(), answer()]);
    await guard.decide(outsider());
    await guard.decide(outsider({ params: { ...outsider().params, note: "other" } }));
    await guard.decide(outsider({ params: { ...outsider().params, order: { id: "1043" } } }));
    const [a, b, c] = sent.map((s) => s.body);
    expect(a!.digest).not.toBe(b!.digest);
    expect(a!.key).toBe(b!.key);
    expect(a!.key).not.toBe(c!.key);
  });

  it("the same call from another person, or through another tool, has another digest", async () => {
    const { guard, sent } = setup([answer(), answer(), answer()], { marks: { ...MARKS, refund_v2: MARKS.refund_order } });
    await guard.decide(outsider());
    await guard.decide(outsider({ who: { channel: "telegram", sender: "99999999", owner: false } }));
    await guard.decide(outsider({ tool: "refund_v2" }));
    expect(new Set(sent.map((s) => s.body.digest)).size).toBe(3);
  });

  it("parameters too large to digest are not checked: refused for an outsider", async () => {
    const { guard, sent } = setup([]);
    expect(await guard.decide(outsider({ params: { amount: "1", blob: "x".repeat(1_000_001) } }))).toMatchObject({ action: "refuse", basis: "unreadable" });
    expect(sent).toHaveLength(0);
  });

  it("a sender id the relay would refuse is sent as unknown, a Stranger", () => {
    expect(senderId(48213377)).toBe("48213377");
    expect(senderId(" +351912345678 ")).toBe("+351912345678");
    for (const bad of ["", "  ", "a<b", "x\ny", "9".repeat(129), -1, 1.5, Number.MAX_SAFE_INTEGER + 2, null, undefined]) expect(senderId(bad)).toBeNull();
  });
});

describe("people-check guard: a call that cannot be checked, with Overtable up (attack re-review of #621)", () => {
  const mode = (m: "observing" | "enforcing") => ({ status: 200, body: { mode: m, line: m === "observing" ? "Observing: nothing is blocked yet." : "Enforcing: your rules decide." } });
  const odd = [
    outsider({ params: { amount: [38], currency: "EUR", order: { id: "1" } } }),
    outsider({ params: { amount: 1, currency: "E".repeat(201), order: { id: "9" } } }),
    outsider({ who: { channel: null, sender: null, owner: false } }),
    outsider({ who: { channel: "fax", sender: SENDER, owner: false } }),
  ];

  it("a cached observing never runs it alone: Overtable is asked for the mode, and the owner's switch to enforcing refuses it at once", async () => {
    for (const call of odd) {
      const { guard, sent, tick } = setup([answer({ observing: true }), mode("enforcing")]);
      expect((await guard.decide(outsider())).action).toBe("run");
      tick(60 * 60 * 1000);
      expect(await guard.decide(call), JSON.stringify(call.who)).toEqual({ action: "refuse", basis: "unreadable", check: null, say: LOCAL_SAY.unreadable });
      expect(sent.map((x) => new URL(x.url).pathname)).toEqual(["/v1/people/check", "/v1/people/mode"]);
      // The answer replaced the cache: the next odd call is refused with no call at all.
      expect((await guard.decide(call)).action).toBe("refuse");
      expect(sent).toHaveLength(2);
    }
  });

  it("still observing, it runs, and nothing is counted as unchecked; with nothing cached it is refused with no call", async () => {
    const notices: string[] = [];
    const { guard, sent, lines } = setup([answer({ observing: true }), mode("observing")], { notice: (t) => notices.push(t) });
    await guard.decide(outsider());
    expect(await guard.decide(odd[2]!)).toEqual({ action: "run", basis: "observed", check: null });
    expect(sent).toHaveLength(2);
    expect(lines[1]).toMatchObject({ basis: "observed", failure: null });
    expect(notices).toEqual([]);
    const cold = setup([]);
    for (const call of odd) expect((await cold.guard.decide(call)).action).toBe("refuse");
    expect(cold.sent).toHaveLength(0);
  });

  it("a refusal of the mode question refuses, and a kill switch forgets; an outage follows the outage rule", async () => {
    for (const [reply, basis] of [
      [{ status: 403, body: {} }, "rejected"],
      [{ status: 423, body: {} }, "rejected"],
      [{ status: 302, body: {} }, "rejected"],
      [{ status: 200, body: { mode: "maybe" } }, "rejected"],
    ] as const) {
      const { guard } = setup([answer({ observing: true }), reply, "network"]);
      await guard.decide(outsider());
      expect(await guard.decide(odd[0]!), JSON.stringify(reply)).toMatchObject({ action: "refuse", basis });
    }
    const forgot = setup([answer({ observing: true }), { status: 423, body: {} }, "network"]);
    await forgot.guard.decide(outsider());
    await forgot.guard.decide(odd[0]!);
    expect(await forgot.guard.decide(outsider())).toMatchObject({ action: "refuse", basis: "unreachable" });
    // Overtable cannot be reached to say: the agent observes, as the outage rule says.
    const down = setup([answer({ observing: true }), "network"]);
    await down.guard.decide(outsider());
    expect(await down.guard.decide(odd[0]!)).toEqual({ action: "run", basis: "observing_unchecked", check: null });
  });

  it("observing and owner count only as a literal true, also in what is kept for an outage", async () => {
    for (const over of [{ owner: "yes" }, { owner: 1 }, { owner: "true" }, { observing: "yes" }, { observing: 1 }, { observing: "no" }]) {
      const { guard } = setup([answer({ outcome: "deny", ...over }), "network"]);
      const who = { channel: "telegram", sender: SENDER, owner: true };
      expect((await guard.decide(outsider({ who }))).action, JSON.stringify(over)).toBe("refuse");
      expect(await guard.decide(outsider({ who })), JSON.stringify(over)).toMatchObject({ action: "refuse", basis: "unreachable" });
    }
  });

  it("a state dated in the future is not trusted", async () => {
    const bind = stateBinding(URL_BASE, KEY);
    const ahead = 1_000_000 + 2 * 60 * 60 * 1000;
    const kept = { bind, observing: ahead, owners: { [ownerDigest("telegram", SENDER)]: ahead }, missed: 0 };
    const { guard } = setup(["network", "network"], { stateStore: { load: () => kept, save: () => {} } });
    expect(await guard.decide(outsider({ who: { channel: "telegram", sender: SENDER, owner: true } }))).toMatchObject({ action: "refuse", basis: "unreachable" });
  });

  it("with the real fetch, a redirect is an answer that refuses: not followed, the key goes nowhere else, no quiet window", async () => {
    const { createServer } = await import("node:http");
    const elsewhere: string[] = [];
    const other = createServer((req, res) => {
      elsewhere.push(String(req.headers.authorization));
      res.end("{}");
    });
    await new Promise<void>((r) => other.listen(0, "127.0.0.1", r));
    const otherPort = (other.address() as { port: number }).port;
    let hits = 0;
    const relay = createServer((req, res) => {
      hits += 1;
      res.writeHead(hits === 1 ? 307 : 302, { location: `http://127.0.0.1:${otherPort}/v1/people/check` });
      res.end();
    });
    await new Promise<void>((r) => relay.listen(0, "127.0.0.1", r));
    try {
      const guard = createGuard({ url: `http://127.0.0.1:${(relay.address() as { port: number }).port}`, agentKey: KEY, marks: MARKS });
      expect(await guard.decide(outsider())).toMatchObject({ action: "refuse", basis: "rejected" });
      expect(await guard.decide(outsider())).toMatchObject({ action: "refuse", basis: "rejected" });
      // Each check, then its mode question, redirected: four calls, none followed.
      expect(hits).toBe(4);
      expect(elsewhere).toEqual([]);
    } finally {
      await new Promise((r) => relay.close(r));
      await new Promise((r) => other.close(r));
    }
  });
});

/**
 * The answer relay #629 (head 9124b89a) sends while the agent observes, every field as
 * packages/relay/src/people/check.ts result() writes it: the rules' own escalate, nothing waits, the
 * allow sentence (round-3 re-review, N1). Kept as the relay writes it, not reshaped for this package.
 */
const RELAY_OBSERVING_ANSWER = {
  check: "pc_V1StGXR8Z5jdHi6B",
  outcome: "escalate",
  rule: { id: "default.money.refund", version: "1", title: null },
  say: "Allowed, not done yet. Say it is done only after the tool reports success.",
  waits: null,
  effect: "acts",
  asker: { kind: "person", channel: "telegram", level: "contacts", tier: "contacts", ref: "p_3f9a", tail: "3377" },
  enforced: ["money.refund"],
  observing: true,
  owner: false,
  approval: null,
};

describe("people-check guard: round-3 re-review", () => {
  const mode = (m: string) => ({ status: 200, body: { mode: m, line: "x" } });

  it("N1: the relay's own observing answer, an escalate where nothing waits, runs the tool and is remembered", async () => {
    const { guard, sent, lines } = setup([{ status: 200, body: RELAY_OBSERVING_ANSWER }, mode("observing"), { status: 200, body: { ...RELAY_OBSERVING_ANSWER, observing: false } }, mode("enforcing")]);
    expect(await guard.decide(outsider())).toEqual({ action: "run", basis: "observed", check: "pc_V1StGXR8Z5jdHi6B" });
    expect(lines[0]).toMatchObject({ basis: "observed", would: "escalate", failure: null });
    // Remembered: a call that cannot be checked is asked about, and runs while still observing.
    expect(await guard.decide(outsider({ params: { amount: [38], currency: "EUR", order: { id: "1" } } }))).toEqual({ action: "run", basis: "observed", check: null });
    expect(sent).toHaveLength(2);
    // The same shape from an enforcing agent has nothing true to tell: the mode is asked, and enforcing refuses.
    expect(await guard.decide(outsider())).toMatchObject({ action: "refuse", basis: "rejected" });
  });

  it("round 4: the mode is asked with a GET that carries nothing, never through the route that registers", async () => {
    const owner = { channel: "telegram", sender: SENDER, owner: true };
    const { guard, sent } = setup([answer({ observing: true, owner: true }), mode("observing"), mode("enforcing")]);
    await guard.decide(outsider({ who: owner }));
    await guard.decide(outsider({ params: { amount: [38], currency: "EUR", order: { id: "1" } } }));
    await guard.decide(outsider({ who: owner, params: { amount: [38], currency: "EUR", order: { id: "1" } } }));
    const asked = (sent as unknown as Array<{ url: string; method: string; body: unknown; headers: Record<string, string> }>).filter((x) => new URL(x.url).pathname !== "/v1/people/check");
    expect(asked.map((x) => [new URL(x.url).pathname, x.method, x.body])).toEqual([
      ["/v1/people/mode", "GET", null],
      ["/v1/people/mode", "GET", null],
    ]);
    expect(sent.some((x) => x.url.includes("/v1/people/plugin"))).toBe(false);
  });

  it("N2: parameters that cannot be put into a check (too large, not finite) never run on a cached observing", async () => {
    for (const extra of ["x".repeat(1_100_000), Number.POSITIVE_INFINITY]) {
      const { guard, sent, tick } = setup([answer({ observing: true }), mode("enforcing")]);
      await guard.decide(outsider());
      tick(60_000);
      const call = outsider({ params: { amount: 1, currency: "EUR", order: { id: "1" }, extra } });
      expect(await guard.decide(call), typeof extra).toEqual({ action: "refuse", basis: "unreadable", check: null, say: LOCAL_SAY.unreadable });
      expect(sent.map((x) => new URL(x.url).pathname), typeof extra).toEqual(["/v1/people/check", "/v1/people/mode"]);
    }
  });

  it("N2: the mode question never follows a redirect, with the real fetch: the target is never asked, and the call is refused", async () => {
    const { createServer } = await import("node:http");
    const elsewhere: string[] = [];
    const other = createServer((req, res) => {
      elsewhere.push(String(req.headers.authorization));
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ mode: "observing", line: "x" }));
    });
    await new Promise<void>((r) => other.listen(0, "127.0.0.1", r));
    const otherUrl = `http://127.0.0.1:${(other.address() as { port: number }).port}`;
    const relay = createServer((req, res) => {
      if (req.url === "/v1/people/check") {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(RELAY_OBSERVING_ANSWER));
        return;
      }
      res.writeHead(307, { location: `${otherUrl}/v1/people/mode` });
      res.end();
    });
    await new Promise<void>((r) => relay.listen(0, "127.0.0.1", r));
    try {
      const guard = createGuard({ url: `http://127.0.0.1:${(relay.address() as { port: number }).port}`, agentKey: KEY, marks: MARKS });
      expect((await guard.decide(outsider())).basis).toBe("observed");
      expect(await guard.decide(outsider({ who: { channel: null, sender: null, owner: false } }))).toMatchObject({ action: "refuse", basis: "rejected" });
      expect(elsewhere).toEqual([]);
    } finally {
      await new Promise((r) => relay.close(r));
      await new Promise((r) => other.close(r));
    }
  });

  it("MEDIUM: the confirmed owner's call that cannot be checked still meets the kill switches", async () => {
    const owner = { channel: "telegram", sender: SENDER, owner: true };
    const odd = outsider({ who: owner, params: { amount: [38], currency: "EUR", order: { id: "1" } } });
    const { guard, sent, tick } = setup([answer({ owner: true }), mode("enforcing"), { status: 423, body: {} }, "network"]);
    expect((await guard.decide(outsider({ who: owner }))).action).toBe("run");
    tick(23 * 60 * 60 * 1000);
    expect(await guard.decide(odd)).toEqual({ action: "run", basis: "owner_unchecked", check: null });
    // The agent is paused (423): refused, and the owner's confirmation is forgotten.
    expect(await guard.decide(odd)).toMatchObject({ action: "refuse", basis: "rejected" });
    expect(sent.map((x) => new URL(x.url).pathname)).toEqual(["/v1/people/check", "/v1/people/mode", "/v1/people/mode"]);
    expect(await guard.decide(odd)).toMatchObject({ action: "refuse", basis: "unreadable" });
    expect(await guard.decide(outsider({ who: owner }))).toMatchObject({ action: "refuse", basis: "unreachable" });
    // An outage keeps the owner's outage rule.
    const down = setup([answer({ owner: true }), "network"]);
    await down.guard.decide(outsider({ who: owner }));
    expect(await down.guard.decide(odd)).toEqual({ action: "run", basis: "owner_unchecked", check: null });
  });
});

describe("people-check guard: nothing private leaves", () => {
  it("the sender's id and the key never reach the log, whatever happens", async () => {
    const { guard, lines, tick } = setup([answer({ enforced: ["money.refund"] }), "network", { status: 500, body: { error: SENDER } }, { status: 200, body: "{" }]);
    const calls = [outsider(), outsider(), outsider({ tool: "x" })];
    for (const c of calls) {
      await guard.decide(c);
      tick(6_000);
    }
    await guard.decide(outsider({ who: { channel: "carrier-pigeon", sender: SENDER, owner: false } }));
    await guard.decide(outsider());
    const text = JSON.stringify(lines);
    expect(lines.length).toBe(5);
    expect(text).not.toContain(SENDER);
    expect(text).not.toContain(KEY);
    expect(text).not.toContain("1042");
  });

  it("a log that throws changes no decision", async () => {
    const { guard } = setup([answer()], {
      log: () => {
        throw new Error("log full");
      },
    });
    expect((await guard.decide(outsider())).action).toBe("run");
  });

  it("the key is sent over https only, never to an address holding credentials", () => {
    expect(() => createGuard({ url: "http://relay.example", agentKey: KEY })).toThrow(/https/);
    expect(() => createGuard({ url: "https://u:p@relay.example", agentKey: KEY })).toThrow(/user name/);
    expect(() => createGuard({ url: URL_BASE, agentKey: " " })).toThrow(/agent key/);
    expect(() => createGuard({ url: "http://127.0.0.1:8787", agentKey: KEY })).not.toThrow();
  });
});
