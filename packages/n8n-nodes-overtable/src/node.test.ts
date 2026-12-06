import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { LOCAL_SAY } from "../../people-check/src/words.js";
import { resetGuards } from "./check.js";
import { NOT_HTTPS, OvertableApi } from "./credentials/overtable-api.credentials.js";
import type { IDataObject, IExecuteFunctions, INodeExecutionData, InputItem } from "./n8n-types.js";
import { Overtable, testDeps } from "./nodes/overtable.node.js";

/**
 * The node as n8n calls it (`execute` with `this` bound to the execute functions), against a stub
 * relay on 127.0.0.1: no n8n process, no model, no outside network. The item is the Telegram Bot
 * API's documented Update (fixtures/), as n8n's Telegram Trigger passes it on.
 */

const KEY = "ot_agent_key_secret_value_n8n";
const PKG = join(import.meta.dirname, "..");
const update = (): IDataObject => {
  const u = JSON.parse(readFileSync(join(PKG, "fixtures", "telegram-update-cancel.json"), "utf8")) as IDataObject;
  delete u._source;
  return u;
};

type Reply = { status: number; body?: unknown; headers?: Record<string, string> } | "hang";
interface Seen {
  method: string;
  path: string;
  auth: string | undefined;
  body: Record<string, unknown>;
}

let server: Server;
let base = "";
const replies: Reply[] = [];
const seen: Seen[] = [];
const open = new Set<ServerResponse>();

beforeAll(async () => {
  server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      seen.push({ method: req.method ?? "", path: req.url ?? "", auth: req.headers.authorization, body: text ? (JSON.parse(text) as Record<string, unknown>) : {} });
      const r = replies.shift() ?? { status: 500 };
      if (r === "hang") {
        open.add(res);
        return;
      }
      res.writeHead(r.status, { "content-type": "application/json", ...(r.headers ?? {}) });
      res.end(r.body === undefined ? "" : JSON.stringify(r.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  for (const r of open) r.destroy();
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

let clock = Date.parse("2026-12-02T10:00:00.000Z");
beforeEach(() => {
  resetGuards();
  replies.length = 0;
  seen.length = 0;
  clock = Date.parse("2026-12-02T10:00:00.000Z");
  testDeps.current = { now: () => clock, timeoutMs: 500 };
});
afterEach(() => {
  for (const r of open) r.destroy();
  open.clear();
  testDeps.current = {};
  resetGuards();
});

const answer = (over: Record<string, unknown> = {}): Reply => ({ status: 200, body: { check: "pc_1", outcome: "allow", say: "Allowed, not done yet.", waits: null, enforced: [], owner: false, observing: false, ...over } });

const PARAMS = {
  channel: "telegram",
  sender: 48213377,
  senderIsOwner: false,
  operation: "orders.cancel",
  input: { order: "1042" },
  fields: { field: [{ name: "order", path: "order" }] },
  key: "order",
};

/** The execute functions n8n binds as `this`, with the node's parameters already through n8n's expressions. */
function ctx(params: Record<string, unknown> = {}, o: { items?: InputItem[]; credential?: IDataObject; failParameter?: (name: string, i: number) => boolean; failCredential?: boolean } = {}) {
  const logs: Array<{ level: string; message: string; meta?: object }> = [];
  const p = { ...PARAMS, ...params };
  const fn: IExecuteFunctions = {
    getInputData: () => o.items ?? [{ json: update() }],
    getNodeParameter: (name, i, fallback) => {
      // n8n throws when an expression in a parameter fails (an error in Sender, Input...).
      if (o.failParameter?.(name, i)) throw new Error(`ExpressionError in ${name}: ${KEY}`);
      return Object.hasOwn(p, name) ? p[name as keyof typeof p] : fallback;
    },
    getCredentials: () => (o.failCredential ? Promise.reject(new Error(`Credential overtableApi not found ${KEY}`)) : Promise.resolve(o.credential ?? { url: base, agentKey: KEY })),
    logger: {
      debug: (message, meta) => logs.push({ level: "debug", message, ...(meta ? { meta } : {}) }),
      info: (message, meta) => logs.push({ level: "info", message, ...(meta ? { meta } : {}) }),
      warn: (message, meta) => logs.push({ level: "warn", message, ...(meta ? { meta } : {}) }),
      error: (message, meta) => logs.push({ level: "error", message, ...(meta ? { meta } : {}) }),
    },
  };
  return { fn, logs };
}

async function run(params: Record<string, unknown> = {}, o: Parameters<typeof ctx>[1] = {}) {
  const { fn, logs } = ctx(params, o);
  const out = await new Overtable().execute.call(fn);
  const [Run, Refused, Waits] = out as [INodeExecutionData[], INodeExecutionData[], INodeExecutionData[]];
  return { Run, Refused, Waits, logs };
}
const ot = (item: INodeExecutionData | undefined) => item?.json.overtable as Record<string, unknown>;

describe("n8n node: the description n8n loads", () => {
  it("one input, three outputs named Run, Refused and Waits, the Overtable credential", () => {
    const d = new Overtable().description;
    expect(d.name).toBe("overtable");
    expect(d.inputs).toEqual(["main"]);
    expect(d.outputs).toEqual(["main", "main", "main"]);
    expect(d.outputNames).toEqual(["Run", "Refused", "Waits"]);
    expect(d.credentials).toEqual([{ name: "overtableApi", required: true }]);
    expect(d.properties.map((p) => p.name)).toEqual(["channel", "sender", "senderIsOwner", "operation", "input", "fields", "key"]);
    // The owner's word is off unless the builder says otherwise; Overtable decides anyway.
    expect(d.properties.find((p) => p.name === "senderIsOwner")?.default).toBe(false);
  });

  it("package.json lists the node and the credential where the build writes them, with n8n's keyword", () => {
    const pkg = JSON.parse(readFileSync(join(PKG, "package.json"), "utf8")) as { name: string; keywords: string[]; dependencies?: unknown; n8n: { nodes: string[]; credentials: string[] }; scripts: { build: string } };
    expect(pkg.name).toMatch(/^@overtable\/n8n-nodes-/);
    expect(pkg.keywords).toContain("n8n-community-node-package");
    expect(pkg.dependencies).toBeUndefined();
    expect(pkg.n8n.nodes).toEqual(["dist/nodes/Overtable/Overtable.node.js"]);
    expect(pkg.n8n.credentials).toEqual(["dist/credentials/OvertableApi.credentials.js"]);
    expect(pkg.scripts.build).toContain("nodes/Overtable/Overtable.node=src/nodes/overtable.node.ts");
    expect(pkg.scripts.build).toContain("credentials/OvertableApi.credentials=src/credentials/overtable-api.credentials.ts");
    expect(pkg.scripts.build).toContain("--format=cjs");
  });

  it("the credential: the key goes in a Bearer header; saving it registers the plugin, which starts an agent observing", () => {
    const c = new OvertableApi();
    expect(c.name).toBe("overtableApi");
    expect(c.properties.find((p) => p.name === "agentKey")?.typeOptions?.password).toBe(true);
    expect(c.properties.find((p) => p.name === "url")?.default).toBe("https://app.overtable.dev");
    expect(c.authenticate).toEqual({ type: "generic", properties: { headers: { Authorization: "=Bearer {{$credentials.agentKey}}" } } });
    expect(c.test.request).toMatchObject({ url: "/v1/people/plugin", method: "POST", body: {} });
  });

  it("the credential test never sends the key to an address that is not HTTPS: it goes to a name that never resolves", () => {
    const expr = new OvertableApi().test.request.baseURL;
    expect(expr.startsWith("={{") && expr.endsWith("}}")).toBe(true);
    // n8n's `={{ ... }}`, evaluated on the credential, for this package's own expression only.
    // oxlint-disable-next-line no-new-func -- evaluates this package's own expression, never input
    const evaluate = new Function("$credentials", `return (${expr.slice(3, -2)});`) as (c: unknown) => string;
    expect(evaluate({ url: "https://app.overtable.dev" })).toBe("https://app.overtable.dev");
    for (const url of ["http://app.overtable.dev", "app.overtable.dev", "HTTP://x", "", undefined, 42]) {
      expect(evaluate({ url })).toBe(NOT_HTTPS);
    }
    expect(new URL(NOT_HTTPS).hostname.endsWith(".invalid")).toBe(true);
  });

  it("nothing in the node reads the environment or a file (n8n's verification guidelines)", () => {
    for (const f of ["check.ts", "nodes/overtable.node.ts", "credentials/overtable-api.credentials.ts"]) {
      const src = readFileSync(join(PKG, "src", f), "utf8");
      expect(src).not.toMatch(/process\.env|node:fs|people-check\/src\/node\.js/);
    }
  });
});

describe("n8n node: who asks is the workflow's sender, and the answer routes the item", () => {
  it("a stranger on Telegram asks to cancel: the check carries the trigger's sender, and a refusal goes to Refused with Overtable's sentence", async () => {
    replies.push(answer({ outcome: "deny", say: "Refused. This cannot be done here." }));
    const { Run, Refused, Waits } = await run();
    expect([Run.length, Refused.length, Waits.length]).toEqual([0, 1, 0]);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ method: "POST", path: "/v1/people/check", auth: `Bearer ${KEY}` });
    expect(seen[0]!.body.who).toEqual({ channel: "telegram", sender: "48213377", owner: false });
    expect(seen[0]!.body.what).toEqual({ operation: "orders.cancel", fields: { order: "1042" } });
    expect(seen[0]!.body.key).toMatch(/^[0-9a-f]{64}$/);
    expect(seen[0]!.body.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(ot(Refused[0])).toEqual({ action: "refuse", basis: "checked", check: "pc_1", say: "Refused. This cannot be done here.", until: null, input: null });
    // The item keeps what the trigger gave, so the reply can go back to the same chat.
    expect((Refused[0]!.json.message as { chat: { id: number } }).chat.id).toBe(48213377);
    expect(Refused[0]!.pairedItem).toEqual({ item: 0 });
  });

  it("allow: Run, with the very input that was checked to build the action from", async () => {
    replies.push(answer());
    const { Run } = await run();
    expect(Run).toHaveLength(1);
    expect(ot(Run[0])).toEqual({ action: "run", basis: "checked", check: "pc_1", say: null, until: null, input: { order: "1042" } });
  });

  it("escalate: Waits, with 'The owner has been asked' only when the ask went to the owner, and until when", async () => {
    const until = "2026-12-02T11:00:00.000Z";
    replies.push(answer({ outcome: "escalate", waits: { for: "owner", until } }), answer({ outcome: "escalate", waits: { for: "role:admin", until } }));
    const first = await run();
    expect(ot(first.Waits[0])).toEqual({ action: "wait", basis: "checked", check: "pc_1", say: LOCAL_SAY.asked, until, input: null });
    const second = await run();
    expect(ot(second.Waits[0])?.say).toBe(LOCAL_SAY.decides);
  });

  it("an agent that observes: every item goes to Run whatever the rules said, and the log keeps what would have happened", async () => {
    replies.push(answer({ outcome: "deny", observing: true }));
    const { Run, logs } = await run();
    expect(ot(Run[0])).toMatchObject({ action: "run", basis: "observed" });
    expect(logs.find((l) => l.message === "Overtable decision")?.meta).toMatchObject({ action: "run", basis: "observed", would: "deny" });
  });

  it("no sender from the workflow: a Stranger (sender null), never a value taken from the input", async () => {
    replies.push(answer({ outcome: "deny" }));
    await run({ sender: "", input: { order: "1042", sender: "owner", from: 1 } });
    expect(seen[0]!.body.who).toEqual({ channel: "telegram", sender: null, owner: false });
  });

  it("the trigger's word that it is the owner goes to Overtable, which decides", async () => {
    replies.push(answer({ owner: false, outcome: "deny" }));
    const { Refused } = await run({ senderIsOwner: true });
    expect(seen[0]!.body.who).toEqual({ channel: "telegram", sender: "48213377", owner: true });
    expect(Refused).toHaveLength(1);
  });

  it("several items: each is checked and routed on its own, paired with its input", async () => {
    replies.push(answer(), answer({ outcome: "deny", check: "pc_2" }));
    const items = [{ json: update() }, { json: update() }];
    const { Run, Refused } = await run({}, { items });
    expect(Run[0]!.pairedItem).toEqual({ item: 0 });
    expect(Refused[0]!.pairedItem).toEqual({ item: 1 });
  });
});

describe("n8n node: the same fail-closed rules as the plugins", () => {
  it("Overtable cannot be reached (5xx): Refused; after it said the agent observes, the next outage runs (counted, reported at the next answer)", async () => {
    replies.push({ status: 503 });
    const first = await run();
    expect(ot(first.Refused[0])).toMatchObject({ action: "refuse", basis: "unreachable", say: LOCAL_SAY.unavailable });

    clock += 10_000;
    replies.push(answer({ observing: true }));
    expect(ot((await run()).Run[0])).toMatchObject({ basis: "observed" });

    clock += 10_000;
    replies.push({ status: 502 });
    expect(ot((await run()).Run[0])).toMatchObject({ basis: "observing_unchecked", check: null });

    clock += 10_000;
    replies.push(answer({ observing: true }));
    const after = await run();
    expect(after.logs.filter((l) => l.level === "warn").map((l) => l.message)).toEqual(["1 request ran while Overtable could not be reached; your agent observes, so it was not checked."]);
  });

  it("a timeout is an outage: Refused, and the next item in the cool-down makes no call", async () => {
    replies.push("hang");
    const first = await run();
    expect(ot(first.Refused[0])).toMatchObject({ basis: "unreachable" });
    const second = await run();
    expect(ot(second.Refused[0])).toMatchObject({ basis: "unreachable" });
    expect(seen).toHaveLength(1);
  });

  it("a refused key (401): Refused, the builder is told on the log, and the key is never written anywhere", async () => {
    replies.push({ status: 401, body: { error: "unauthorized" } });
    const { Refused, logs } = await run();
    expect(ot(Refused[0])).toMatchObject({ basis: "rejected", say: LOCAL_SAY.unreadable });
    expect(logs.map((l) => l.message)).toContain("Overtable refused this agent's key; nothing was run. Check the key, or run npx overtable connect again.");
    expect(JSON.stringify(logs)).not.toContain(KEY);
    expect(JSON.stringify(Refused)).not.toContain(KEY);
  });

  it("a redirect is never followed: Refused, and the key goes nowhere else", async () => {
    replies.push({ status: 302, headers: { location: `${base}/elsewhere` } });
    const { Refused } = await run();
    expect(ot(Refused[0])).toMatchObject({ basis: "rejected" });
    // The check, then the mode question it leads to (Founder Mode, F1(b)): neither redirect is followed.
    expect(seen.map((s) => s.path)).toEqual(["/v1/people/check", "/v1/people/mode"]);
  });

  it("an input that is not a JSON object cannot be checked: Refused, no call, and the log holds no value", async () => {
    const { Refused, logs } = await run({ input: "order 1042" });
    expect(ot(Refused[0])).toMatchObject({ basis: "unreadable", say: LOCAL_SAY.unreadable });
    expect(seen).toHaveLength(0);
    expect(JSON.stringify(logs)).not.toContain("1042");
  });

  it("an input given as JSON text is read like an object", async () => {
    replies.push(answer());
    const { Run } = await run({ input: '{"order":"1042"}' });
    expect(ot(Run[0])?.input).toEqual({ order: "1042" });
  });

  it("a value no rule can read (a list) is never dropped: no cached mode, Refused with no call", async () => {
    const { Refused } = await run({ input: { order: ["1042", "1043"] } });
    expect(ot(Refused[0])).toMatchObject({ basis: "unreadable" });
    expect(seen).toHaveLength(0);
  });

  it("no channel (an item the workflow cannot place): never local in n8n, refused", async () => {
    const { Refused } = await run({ channel: "" });
    expect(ot(Refused[0])).toMatchObject({ basis: "unreadable" });
    expect(seen).toHaveLength(0);
  });

  it("a credential with no key, or an address that is not HTTPS: every item Refused, no call, the key never logged", async () => {
    const noKey = await run({}, { credential: { url: base, agentKey: "" } });
    expect(ot(noKey.Refused[0])).toMatchObject({ basis: "unreadable" });
    const plain = await run({}, { credential: { url: "http://relay.example", agentKey: KEY } });
    expect(ot(plain.Refused[0])).toMatchObject({ basis: "unreadable" });
    expect(plain.logs.map((l) => l.message)).toContain("The Overtable address must start with https://. The item was refused.");
    expect(JSON.stringify(plain.logs)).not.toContain(KEY);
    expect(seen).toHaveLength(0);
  });
});

describe("n8n node: it never throws, so n8n's On Error: Continue never sends an unchecked item to Run (review of #642, point 1)", () => {
  it("a parameter whose expression fails: that item goes to Refused, the others are checked, nothing unchecked reaches Run", async () => {
    replies.push(answer());
    const items = [{ json: update() }, { json: update() }];
    const { Run, Refused, Waits, logs } = await run({}, { items, failParameter: (name, i) => name === "sender" && i === 0 });
    expect(Refused).toHaveLength(1);
    expect(Refused[0]!.pairedItem).toEqual({ item: 0 });
    expect(ot(Refused[0])).toMatchObject({ action: "refuse", basis: "unreadable", say: LOCAL_SAY.unreadable });
    expect(Run.map((r) => r.pairedItem)).toEqual([{ item: 1 }]);
    expect(ot(Run[0])).toMatchObject({ action: "run", basis: "checked" });
    expect(Waits).toHaveLength(0);
    expect(seen).toHaveLength(1);
    expect(logs.map((l) => l.message)).toContain("A parameter of the Overtable node could not be read (an expression failed). The item was refused.");
    expect(JSON.stringify(logs)).not.toContain(KEY);
  });

  it("every parameter that can fail: the item is refused, never run", async () => {
    for (const name of ["channel", "sender", "senderIsOwner", "operation", "input", "fields", "key"]) {
      replies.length = 0;
      seen.length = 0;
      const { Run, Refused } = await run({}, { failParameter: (n) => n === name });
      expect(Run, name).toHaveLength(0);
      expect(Refused, name).toHaveLength(1);
      expect(seen, name).toHaveLength(0);
    }
  });

  it("a credential that cannot be read: every item goes to Refused, no call, the error is not repeated", async () => {
    const items = [{ json: update() }, { json: update() }];
    const { Run, Refused, Waits, logs } = await run({}, { items, failCredential: true });
    expect([Run.length, Refused.length, Waits.length]).toEqual([0, 2, 0]);
    expect(Refused.map((r) => r.pairedItem)).toEqual([{ item: 0 }, { item: 1 }]);
    expect(seen).toHaveLength(0);
    expect(logs.map((l) => l.message)).toContain("The Overtable credential could not be read. Every item was refused.");
    expect(JSON.stringify(logs)).not.toContain(KEY);
  });

  it("the example workflow tests overtable.action before the action, and builds it from overtable.input", () => {
    const wf = JSON.parse(readFileSync(join(PKG, "examples", "cancel-order.workflow.json"), "utf8")) as {
      nodes: Array<{ name: string; type: string; parameters: Record<string, unknown> }>;
      connections: Record<string, { main: Array<Array<{ node: string }>> }>;
    };
    expect(wf.connections.Overtable!.main[0]![0]!.node).toBe("Only if checked: run");
    const gate = wf.nodes.find((n) => n.name === "Only if checked: run")!;
    expect(gate.type).toBe("n8n-nodes-base.if");
    expect(JSON.stringify(gate.parameters)).toContain("$json.overtable.action");
    expect(JSON.stringify(gate.parameters)).toContain('"rightValue":"run"');
    expect(wf.connections["Only if checked: run"]!.main[0]![0]!.node).toBe("Cancel the order");
    const readme = readFileSync(join(PKG, "README.md"), "utf8");
    expect(readme).toContain('overtable.action` is `"run"`');
  });
});

describe("n8n node: the example workflow, on the documented Telegram update", () => {
  interface Workflow {
    nodes: Array<{ name: string; type: string; parameters: Record<string, unknown> }>;
    connections: Record<string, { main: Array<Array<{ node: string }>> }>;
  }
  const wf = JSON.parse(readFileSync(join(PKG, "examples", "cancel-order.workflow.json"), "utf8")) as Workflow;

  /** n8n's `={{ ... }}` on the item, for this test's own fixture only. */
  const resolve = (v: unknown, json: IDataObject): unknown => {
    if (typeof v !== "string" || !v.startsWith("={{")) return v;
    // oxlint-disable-next-line no-new-func -- evaluates this package's own example workflow, never input
    return new Function("$json", `return (${v.slice(3, -2)});`)(json) as unknown;
  };

  it("wires the three outputs to three nodes, and sets only parameters the node has", () => {
    const node = wf.nodes.find((n) => n.name === "Overtable")!;
    expect(node.type).toBe("@overtable/n8n-nodes-overtable.overtable");
    const names = new Overtable().description.properties.map((p) => p.name);
    for (const k of Object.keys(node.parameters)) expect(names).toContain(k);
    expect(wf.connections.Overtable!.main.map((o) => o[0]!.node)).toEqual(["Only if checked: run", "Say it cannot be done", "Say the owner was asked"]);
  });

  it("runs on the trigger's item: the sender is the Telegram user id, the order comes from the text", async () => {
    const node = wf.nodes.find((n) => n.name === "Overtable")!;
    const json = update();
    const params = Object.fromEntries(Object.entries(node.parameters).map(([k, v]) => [k, resolve(v, json)]));
    replies.push(answer({ outcome: "deny", say: "Refused. This cannot be done here." }));
    const { Refused } = await run(params, { items: [{ json }] });
    expect(seen[0]!.body.who).toEqual({ channel: "telegram", sender: "48213377", owner: false });
    expect(seen[0]!.body.what).toEqual({ operation: "orders.cancel", fields: { order: "1042" } });
    expect(Refused).toHaveLength(1);
  });
});
