import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { run } from "../run.js";
import type { HttpRequest, Transport } from "../transport.js";
import type { ConnectHooks } from "./index.js";
import { OPENCLAW_APPROVED_SURFACE, PEOPLE_CHECK_PATH, PEOPLE_ENFORCE_PATH, PEOPLE_MODE_PATH, PEOPLE_PLUGIN_PATH, TEST_OPERATION, cliPackageRoot, defaultPluginSource, openclawRecordedSurface, openclawSurface, openclawSurfaceApproved, saveRelayAndKey, type PeopleHarness } from "./people.js";
import { CONNECT_START_PATH, CONNECT_TOKEN_PATH, safeToOpen } from "./sign-in.js";
import { starterOperationsModule, starterRulesYaml } from "./starter.js";

/**
 * `connect` for OpenClaw and Hermes: the check for requests from people. No harness runs here: the
 * harness commands are recorded, the plugin folders are fixtures, and the relay is a stub answering
 * as its people routes do (POST /v1/people/plugin, /check, /enforce; relay #629).
 */

const RELAY = "https://relay.example.com";
const KEY = "ot_agent_key_secret_value_123";
// Built at run time: a made-up key, never a literal the secret scan would read as one.
const WRONG_KEY = ["ot", "wrong", "key", "456"].join("_");
const OBSERVING = "Observing: nothing is blocked yet.";
const ENFORCING = "Enforcing: your rules decide.";

let home: string;
let plugins: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ot-people-"));
  plugins = mkdtempSync(join(tmpdir(), "ot-plugins-"));
  mkdirSync(join(plugins, "openclaw", "dist"), { recursive: true });
  // The manifest as the plugin ships it: what OpenClaw asks consent for is the one tool confirm_identity.
  writeFileSync(join(plugins, "openclaw", "openclaw.plugin.json"), JSON.stringify({ id: "overtable", name: "Overtable", configSchema: { type: "object" }, contracts: { tools: ["confirm_identity"] } }));
  writeFileSync(join(plugins, "openclaw", "dist", "index.js"), "export default {};");
  mkdirSync(join(plugins, "hermes", "__pycache__"), { recursive: true });
  for (const f of ["plugin.yaml", "__init__.py", "people_check.py"]) writeFileSync(join(plugins, "hermes", f), `# ${f}\n`);
  writeFileSync(join(plugins, "hermes", "__pycache__", "x.pyc"), "");
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  rmSync(plugins, { recursive: true, force: true });
});

interface Relay {
  plugin?: { status: number; mode?: "observing" | "enforcing" };
  check?: { status: number; outcome?: string };
  enforce?: { status: number };
  /** GET /v1/people/mode. Default: the mode the registration answers. */
  now?: { status: number; mode?: "observing" | "enforcing" };
}

function relay(r: Relay = {}): { transport: Transport; calls: HttpRequest[] } {
  const calls: HttpRequest[] = [];
  const transport: Transport = async (req) => {
    calls.push(req);
    const path = new URL(req.url).pathname;
    const authed = req.headers["authorization"] === `Bearer ${KEY}`;
    if (path === PEOPLE_PLUGIN_PATH) {
      const p = r.plugin ?? { status: 200, mode: "observing" };
      if (!authed) return { status: 401, body: "{}" };
      if (p.status !== 200) return { status: p.status, body: JSON.stringify({ error: { code: "x" } }) };
      return { status: 200, body: JSON.stringify({ mode: p.mode, line: p.mode === "enforcing" ? ENFORCING : OBSERVING }) };
    }
    if (path === PEOPLE_MODE_PATH && req.method === "GET") {
      // The mode as Overtable holds it now; `now` lets a test make it differ from what the registration answered.
      const m = r.now ?? { status: 200, mode: r.plugin?.mode ?? "observing" };
      if (!authed) return { status: 401, body: "{}" };
      return m.status === 200 ? { status: 200, body: JSON.stringify({ mode: m.mode, line: m.mode === "enforcing" ? ENFORCING : OBSERVING }) } : { status: m.status, body: "{}" };
    }
    if (path === PEOPLE_CHECK_PATH) {
      const c = r.check ?? { status: 200, outcome: "deny" };
      if (c.status !== 200) return { status: c.status, body: "{}" };
      return { status: 200, body: JSON.stringify({ check: "chk_1", outcome: c.outcome, say: "Refused.", waits: null, owner: false, observing: (r.plugin?.mode ?? "observing") === "observing" }) };
    }
    if (path === PEOPLE_ENFORCE_PATH) {
      const e = r.enforce ?? { status: 200 };
      if (!authed) return { status: 401, body: "{}" };
      return e.status === 200 ? { status: 200, body: JSON.stringify({ mode: "enforcing", line: ENFORCING }) } : { status: e.status, body: "{}" };
    }
    // The MCP endpoint: sign-in needed, as for any new connection.
    return { status: 401, body: "{}" };
  };
  return { transport, calls };
}

/**
 * The relay of the browser sign-in (env-zero, part 3): POST /v1/people/connect starts it, the polls answer
 * pending `pending` times, then the key (or a refusal, or the end). The key it hands over then works as
 * the agent's key on the people routes.
 */
function signInRelay(o: { key?: string; deviceCode?: string; userCode?: string; page?: string; pending?: number; denied?: boolean; expired?: boolean; start?: number; people?: Relay } = {}): { transport: Transport; calls: HttpRequest[] } {
  const inner = relay(o.people);
  const calls: HttpRequest[] = [];
  const key = o.key ?? `otpk_${"s".repeat(43)}`;
  let polls = 0;
  const transport: Transport = async (req) => {
    calls.push(req);
    const path = new URL(req.url).pathname;
    if (path === CONNECT_START_PATH) {
      if (o.start) return { status: o.start, body: "{}" };
      return { status: 200, body: JSON.stringify({ device_code: o.deviceCode ?? "d".repeat(43), user_code: o.userCode ?? "BCDF-GHJK", verification_uri: o.page ?? `${RELAY}/app/plugin`, expires_in: 600, interval: 5 }) };
    }
    if (path === CONNECT_TOKEN_PATH) {
      polls += 1;
      if (polls <= (o.pending ?? 0)) return { status: 400, body: JSON.stringify({ error: "authorization_pending" }) };
      if (o.denied) return { status: 400, body: JSON.stringify({ error: "access_denied" }) };
      if (o.expired) return { status: 400, body: JSON.stringify({ error: "expired_token" }) };
      return { status: 200, body: JSON.stringify({ key, keyId: "ppk_1", agentName: "MalickBot" }) };
    }
    const auth = req.headers["authorization"];
    return inner.transport(auth === `Bearer ${key}` ? { ...req, headers: { ...req.headers, authorization: `Bearer ${KEY}` } } : req);
  };
  return { transport, calls };
}

/** OpenClaw 2026.12.3's `plugins inspect overtable --json` after the install, trimmed to what connect reads. */
function inspected(accepted: Record<string, string[]> = { tools: ["confirm_identity"], contracts: ["tools: confirm_identity"] }): string {
  const empty = { channels: [], providers: [], hooks: [], mcpServers: [], cliCommands: [], cliBackends: [], skills: [], dangerousConfigFlags: [] };
  return JSON.stringify({ plugin: { id: "overtable", contracts: { tools: ["confirm_identity"] } }, capabilityMode: "none", install: { acceptedSurface: { ...empty, ...accepted } } });
}

function hooks(o: { bins?: string[]; status?: (cmd: string, args: string[]) => number; inspect?: { status: number; stdout: string } } = {}) {
  const ran: string[] = [];
  const opened: string[] = [];
  const h: ConnectHooks = {
    which: (c) => ((o.bins ?? ["openclaw", "hermes"]).includes(c) ? `/usr/bin/${c}` : undefined),
    exec: (c, args) => {
      ran.push(`${c} ${args.join(" ")}`);
      return o.status?.(c, args) ?? 0;
    },
    capture: (c, args) => {
      ran.push(`${c} ${args.join(" ")}`);
      return o.inspect ?? { status: 0, stdout: inspected() };
    },
    pluginSource: (h: PeopleHarness) => join(plugins, h),
    // The browser sign-in: no real wait, and a machine name of the test's.
    sleep: async () => {},
    hostname: () => "build-box",
    openUrl: (url) => {
      opened.push(url);
      return true;
    },
  };
  return { h, ran, opened };
}

async function cli(args: string[], o: { env?: NodeJS.ProcessEnv; hooks?: ConnectHooks; transport?: Transport; url?: string | null } = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await run([...args, ...(o.url === null ? [] : ["--url", o.url ?? RELAY])], {
    env: { HOME: home, PATH: "", OVERTABLE_API_KEY: KEY, ...o.env },
    stdout: (l) => out.push(l),
    stderr: (l) => err.push(l),
    transport: o.transport ?? relay().transport,
    connectHooks: o.hooks ?? hooks().h,
  });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

const ot = (f: string) => join(home, ".overtable", f);
const paths = (calls: HttpRequest[]) => calls.map((c) => new URL(c.url).pathname).filter((p) => p.startsWith("/v1/people"));

describe("connect: OpenClaw, the check for requests from people", () => {
  it("takes the key for a plugin from OVERTABLE_AGENT_KEY first, never sends it to the MCP address, and ends on the check (Founder Mode, F10)", async () => {
    const pluginKey = `otpk_${"k".repeat(43)}`;
    const inner = relay();
    const calls: HttpRequest[] = [];
    // The relay of this test knows the plugin key as the agent's key.
    const transport: Transport = (req) => {
      calls.push(req);
      const auth = req.headers["authorization"];
      return inner.transport(auth === `Bearer ${pluginKey}` ? { ...req, headers: { ...req.headers, authorization: `Bearer ${KEY}` } } : req);
    };
    const res = await cli(["connect", "--harness", "openclaw", "--yes"], { transport, env: { OVERTABLE_API_KEY: "ot_another_token", OVERTABLE_AGENT_KEY: pluginKey } });
    expect(res.code).toBe(0);
    expect(paths(calls)).toEqual([PEOPLE_PLUGIN_PATH, PEOPLE_CHECK_PATH, PEOPLE_MODE_PATH]);
    expect(calls.filter((c) => new URL(c.url).pathname.startsWith("/v1/people")).every((c) => c.headers["authorization"] === `Bearer ${pluginKey}`)).toBe(true);
    expect(readFileSync(ot("agent-key"), "utf8")).toBe(`${pluginKey}\n`);
    // The key never goes to the MCP address, and connect ends on the check (Founder Mode's words), the sign-in one optional line under it.
    expect(calls.filter((c) => new URL(c.url).pathname === "/mcp")).toEqual([]);
    const lines = res.out.trim().split("\n");
    expect(lines.slice(-2)).toEqual(["The check is installed with your plugin key. Your agent is observing.", `Optional: for Overtable's own tools in your assistant too, sign in once at ${RELAY}/app.`]);
    expect(res.out).not.toContain("One step left");
    expect(`${res.out}\n${res.err}`).not.toContain(pluginKey);
  });

  it("registers, makes one test check as a stranger, then writes the key 0600, the marks file and installs the plugin, observing", async () => {
    const r = relay();
    const k = hooks();
    const res = await cli(["connect", "--harness", "openclaw", "--yes"], { transport: r.transport, hooks: k.h });
    expect(res.code).toBe(0);
    expect(paths(r.calls)).toEqual([PEOPLE_PLUGIN_PATH, PEOPLE_CHECK_PATH, PEOPLE_MODE_PATH]);
    expect(r.calls.find((c) => c.url.endsWith(PEOPLE_MODE_PATH))).toMatchObject({ method: "GET" });
    const check = JSON.parse(r.calls.find((c) => c.url.endsWith(PEOPLE_CHECK_PATH))!.body!) as Record<string, unknown>;
    expect(check.who).toEqual({ channel: "telegram", sender: null, owner: false });
    expect(check.what).toEqual({ operation: TEST_OPERATION, fields: {} });
    expect(check.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(res.out).toContain(`Test check, a stranger asking for ${TEST_OPERATION}: it would be refused.`);
    expect(readFileSync(ot("agent-key"), "utf8")).toBe(`${KEY}\n`);
    expect(statSync(ot("agent-key")).mode & 0o777).toBe(0o600);
    expect(readFileSync(ot("tools.json"), "utf8")).toBe("{}\n");
    // The eight starter rules and their methods, beside the marks, every rule observing.
    expect(readFileSync(ot("overtable/rules.yaml"), "utf8")).toBe(starterRulesYaml());
    expect(readFileSync(ot("overtable/operations.mjs"), "utf8")).toBe(starterOperationsModule());
    expect(res.out).toContain(`8 starter rules are in ${ot("overtable/rules.yaml")}. Your agent observes, so nothing is blocked: the audit trail shows what each rule would have done. Read them, then send them from ${join(home, ".overtable")} with OVERTABLE_TOKEN set to a console token: npx overtable push`);
    expect(k.ran).toEqual([
      `openclaw plugins install ${join(plugins, "openclaw")} --force --accept-capabilities`,
      "openclaw plugins inspect overtable --json",
      `openclaw config set plugins.entries.overtable.config.url ${RELAY}`,
    ]);
    expect(res.out).toContain("OpenClaw has the Overtable plugin.");
    // The one line: observing, and how to turn the rules on.
    expect(res.out).toContain(`${OBSERVING} When your marks and rules look right, turn them on with: npx overtable enforce`);
    expect(`${res.out}\n${res.err}`).not.toContain(KEY);
  });

  it("an agent already enforcing stays enforcing, and connect says so", async () => {
    const res = await cli(["connect", "--harness", "openclaw", "--yes"], { transport: relay({ plugin: { status: 200, mode: "enforcing" } }).transport });
    expect(res.out).toContain(ENFORCING);
    expect(res.out).not.toContain("npx overtable enforce");
    // The agent enforces: "nothing is blocked" would be false (review of #637, item 3).
    expect(res.out).not.toContain("nothing is blocked");
    expect(res.out).toContain("8 starter rules are in");
    expect(res.out).toContain("Your agent already enforces: once pushed, they decide, and a request no rule answers waits for your approval.");
  });

  it("says what is true of the mode Overtable holds now, whatever the registration answered; a relay without the read keeps the registration's word", async () => {
    // Registered observing a moment ago, enforcing now (the owner switched it): the line follows the read.
    const switched = await cli(["connect", "--harness", "openclaw", "--yes"], { transport: relay({ now: { status: 200, mode: "enforcing" } }).transport });
    expect(switched.out).not.toContain("nothing is blocked");
    expect(switched.out).toContain("Your agent already enforces");
    expect(switched.out).toContain(ENFORCING);
    for (const status of [404, 500]) {
      rmSync(join(home, ".overtable"), { recursive: true, force: true });
      const old = await cli(["connect", "--harness", "openclaw", "--yes"], { transport: relay({ now: { status } }).transport });
      expect(old.code, String(status)).toBe(0);
      expect(old.out, String(status)).toContain("Your agent observes, so nothing is blocked: the audit trail shows what each rule would have done.");
      rmSync(join(home, ".overtable"), { recursive: true, force: true });
      const strict = await cli(["connect", "--harness", "openclaw", "--yes"], { transport: relay({ plugin: { status: 200, mode: "enforcing" }, now: { status } }).transport });
      expect(strict.out, String(status)).not.toContain("nothing is blocked");
    }
  });

  it("installs nothing when Overtable does not check people here, refuses the key, or gives an odd answer: the agent works as before", async () => {
    const cases: Array<{ r: Relay; says: string }> = [
      { r: { plugin: { status: 404 } }, says: "does not check requests from people on this account" },
      { r: { plugin: { status: 403 } }, says: "refused this agent's key" },
      { r: { plugin: { status: 500 } }, says: "cannot read (code 500)" },
      { r: { check: { status: 429 } }, says: "cannot read (code 429)" },
      { r: { check: { status: 200, outcome: "maybe" } }, says: "cannot read (code 200)" },
    ];
    for (const c of cases) {
      rmSync(join(home, ".overtable"), { recursive: true, force: true });
      const k = hooks();
      const res = await cli(["connect", "--harness", "openclaw", "--yes"], { transport: relay(c.r).transport, hooks: k.h });
      expect(res.code, c.says).toBe(0);
      expect(res.out).toContain(c.says);
      expect(res.out).toContain("Nothing else was installed");
      expect(k.ran, c.says).toEqual([]);
      expect(existsSync(ot("agent-key")), c.says).toBe(false);
      expect(existsSync(ot("overtable")), c.says).toBe(false);
      expect(existsSync(join(home, ".openclaw", "openclaw.json"))).toBe(true);
    }
  });

  it("a relay that cannot be reached installs nothing", async () => {
    const k = hooks();
    const down: Transport = async (req) => {
      if (req.url.includes("/v1/people")) throw new Error("ECONNREFUSED");
      return { status: 401, body: "{}" };
    };
    const res = await cli(["connect", "--harness", "openclaw", "--yes"], { transport: down, hooks: k.h });
    expect(res.out).toContain("does not answer");
    expect(k.ran).toEqual([]);
    expect(existsSync(ot("agent-key"))).toBe(false);
  });

  it("without OpenClaw on PATH, prints the command to run instead", async () => {
    const res = await cli(["connect", "--harness", "openclaw", "--yes"], { hooks: hooks({ bins: [] }).h });
    expect(res.out).toContain(`Then run: openclaw plugins install ${join(plugins, "openclaw")} --force --accept-capabilities`);
  });

  it("an install that fails stops with the command to run by hand", async () => {
    const res = await cli(["connect", "--harness", "openclaw", "--yes"], { hooks: hooks({ status: (_c, a) => (a[1] === "install" ? 1 : 0) }).h });
    expect(res.code).toBe(1);
    expect(res.err).toContain(`The plugin could not be installed. Run it by hand: openclaw plugins install ${join(plugins, "openclaw")} --force --accept-capabilities`);
  });
});

describe("connect: Hermes, the check for requests from people", () => {
  it("copies the plugin into the profile's plugins, enables it there, and says how to tell people apart in groups", async () => {
    const k = hooks();
    const res = await cli(["connect", "--harness", "hermes", "--hermes-profile", "shop", "--yes"], { hooks: k.h });
    expect(res.code).toBe(0);
    const dest = join(home, ".hermes", "profiles", "shop", "plugins", "overtable");
    expect(readdirSync(dest).sort()).toEqual(["__init__.py", "people_check.py", "plugin.yaml"]);
    expect(k.ran).toEqual(["hermes -p shop plugins enable overtable"]);
    expect(res.out).toContain("thread_sessions_per_user: true");
    // Another address than the default goes into the plugin's settings.
    expect(JSON.parse(readFileSync(ot("hermes.json"), "utf8"))).toEqual({ url: RELAY });
    // A later connect to the default relay replaces it: no earlier address is left (review of #634, finding 5).
    const again = await cli(["connect", "--harness", "hermes", "--hermes-profile", "shop", "--yes"], { hooks: hooks().h, url: "https://app.overtable.dev", transport: async (req) => (await relay().transport({ ...req, url: req.url.replace("https://app.overtable.dev", RELAY) })) });
    expect(again.code, again.err).toBe(0);
    expect(JSON.parse(readFileSync(ot("hermes.json"), "utf8"))).toEqual({ url: "https://app.overtable.dev" });
    expect(res.out).toContain(OBSERVING);
    expect(`${res.out}\n${res.err}`).not.toContain(KEY);
  });

  it("keeps the builder's marks and settings, and does not rewrite an unchanged key", async () => {
    mkdirSync(join(home, ".overtable"), { recursive: true });
    writeFileSync(ot("tools.json"), '{"refund_order":{"operation":"money.refund"}}\n');
    writeFileSync(ot("hermes.json"), '{"owner_senders":[{"channel":"telegram","id":"1"}]}\n');
    writeFileSync(ot("agent-key"), `${KEY}\n`, { mode: 0o600 });
    const before = statSync(ot("agent-key")).ino;
    await cli(["connect", "--harness", "hermes", "--yes"]);
    expect(readFileSync(ot("tools.json"), "utf8")).toBe('{"refund_order":{"operation":"money.refund"}}\n');
    expect(JSON.parse(readFileSync(ot("hermes.json"), "utf8"))).toEqual({ owner_senders: [{ channel: "telegram", id: "1" }], url: RELAY });
    // The same key in a plain 0600 file: left as it is (the same file). A loose one is rewritten (the test below).
    expect(statSync(ot("agent-key")).ino).toBe(before);
  });
});

describe("connect: when the check cannot be set up", () => {
  it("the key never goes through a link or a file someone prepared: a link at its place is replaced, a loose file rewritten (review of #634, item 1)", async () => {
    mkdirSync(join(home, ".overtable"), { recursive: true });
    const elsewhere = join(plugins, "elsewhere.txt");
    writeFileSync(elsewhere, "not yours\n", { mode: 0o644 });
    symlinkSync(elsewhere, ot("agent-key"));
    const res = await cli(["connect", "--harness", "openclaw", "--yes"], { hooks: hooks().h });
    expect(res.code, res.err).toBe(0);
    expect(lstatSync(ot("agent-key")).isSymbolicLink()).toBe(false);
    expect(readFileSync(ot("agent-key"), "utf8")).toBe(`${KEY}\n`);
    expect(statSync(ot("agent-key")).mode & 0o777).toBe(0o600);
    expect([readFileSync(elsewhere, "utf8"), statSync(elsewhere).mode & 0o777]).toEqual(["not yours\n", 0o644]);
    // The same key in a file others can read: written anew, 0600.
    chmodSync(ot("agent-key"), 0o644);
    expect((await cli(["connect", "--harness", "openclaw", "--yes"], { hooks: hooks().h })).code).toBe(0);
    expect(statSync(ot("agent-key")).mode & 0o777).toBe(0o600);
    // No temporary file is left, and no part of the key is printed.
    expect(readdirSync(join(home, ".overtable")).filter((f) => f.includes(".tmp-"))).toEqual([]);
    expect(`${res.out}\n${res.err}`).not.toContain(KEY.slice(0, 12));
    expect(`${res.out}\n${res.err}`).not.toContain(KEY.slice(-12));
  });

  it("a relative OVERTABLE_HOME is refused by connect and enforce, before anything is sent or written (review of #634, item 2)", async () => {
    for (const args of [["connect", "--harness", "hermes", "--yes"], ["enforce"]]) {
      const r = relay();
      const res = await cli(args, { env: { OVERTABLE_HOME: "relative/.overtable" }, transport: r.transport, hooks: hooks().h });
      expect(res.code, args[0]).toBe(2);
      expect(res.err, args[0]).toContain("OVERTABLE_HOME must be an absolute path");
      expect(r.calls.filter((c) => c.url.includes("/v1/people/")), args[0]).toEqual([]);
      expect(existsSync(join(process.cwd(), "relative")), args[0]).toBe(false);
    }
    // connect stops before the MCP entry is written too.
    await cli(["connect", "--harness", "openclaw", "--yes"], { env: { OVERTABLE_HOME: "relative/.overtable" }, hooks: hooks().h });
    expect(existsSync(join(home, ".openclaw"))).toBe(false);
  });

  it("without a key, signs in through the browser: a link and a code, the key collected once, written 0600 and never printed (env-zero, part 3)", async () => {
    const pluginKey = `otpk_${"s".repeat(43)}`;
    const deviceCode = "d".repeat(43);
    const r = signInRelay({ key: pluginKey, deviceCode, pending: 1 });
    const k = hooks();
    const res = await cli(["connect", "--harness", "hermes", "--yes"], { env: { OVERTABLE_API_KEY: "" }, transport: r.transport, hooks: k.h });
    expect(res.code).toBe(0);
    expect(paths(r.calls)).toEqual([CONNECT_START_PATH, CONNECT_TOKEN_PATH, CONNECT_TOKEN_PATH, PEOPLE_PLUGIN_PATH, PEOPLE_CHECK_PATH, PEOPLE_MODE_PATH]);
    // The start says which tool and machine asked, with no key; the polls carry the device code only in their body.
    const startCall = r.calls.find((c) => new URL(c.url).pathname === CONNECT_START_PATH)!;
    expect(JSON.parse(startCall.body!)).toEqual({ harness: "hermes", host: "build-box" });
    expect(startCall.headers["authorization"]).toBeUndefined();
    for (const c of r.calls.filter((c) => new URL(c.url).pathname === CONNECT_TOKEN_PATH)) {
      expect(c.url).toBe(`${RELAY}${CONNECT_TOKEN_PATH}`);
      expect(JSON.parse(c.body!)).toEqual({ device_code: deviceCode });
    }
    // The link and the code; the browser opens the link, which never carries the code.
    expect(res.out).toContain(`Approve this agent in Overtable: open ${RELAY}/app/plugin and type the code BCDF-GHJK. It works for 10 minutes.`);
    expect(k.opened).toEqual([`${RELAY}/app/plugin`]);
    expect(res.out).toContain("Approved for MalickBot. The plugin's key goes in its own file and is never shown.");
    expect(readFileSync(ot("agent-key"), "utf8")).toBe(`${pluginKey}\n`);
    expect(statSync(ot("agent-key")).mode & 0o777).toBe(0o600);
    expect(res.out.trim().split("\n").at(-2)).toBe("The check is installed with your plugin key. Your agent is observing.");
    for (const secret of [pluginKey, deviceCode]) expect(`${res.out}\n${res.err}`).not.toContain(secret);
  });

  it("a sign-in refused, ended, or not open on this account installs nothing; the agent works as before", async () => {
    for (const [o, said] of [
      [{ denied: true }, "The sign-in was refused in Overtable. Nothing was installed; your agent works as before."],
      [{ expired: true }, "The code ended before it was approved. Nothing was installed; run connect again for a new code."],
      [{ start: 404 }, "Overtable does not check requests from people on this account. Nothing else was installed; your agent works as before."],
      [{ start: 429 }, "Overtable asks you to wait before a new sign-in. Nothing was installed; try again in a few minutes."],
    ] as const) {
      const r = signInRelay(o);
      const res = await cli(["connect", "--harness", "hermes", "--yes"], { env: { OVERTABLE_API_KEY: "" }, transport: r.transport });
      expect(res.code).toBe(0);
      expect(res.out).toContain(said);
      expect(paths(r.calls).filter((p) => !p.startsWith(CONNECT_START_PATH))).toEqual([]);
      expect(existsSync(join(home, ".overtable"))).toBe(false);
    }
  });

  it("trusts no page on another address and no key of the wrong shape", async () => {
    // A page on another address, or one with more after it (cmd metacharacters on Windows, review of #707 S3-2), is refused before anything is opened.
    for (const o of [{ page: "https://evil.example.net/app/plugin" }, { page: `${RELAY}/app/plugin&calc` }, { key: "ot_not_a_plugin_key" }, { userCode: "AAAA-AAAA" }]) {
      const r = signInRelay(o);
      const k = hooks();
      const res = await cli(["connect", "--harness", "hermes", "--yes"], { env: { OVERTABLE_API_KEY: "" }, transport: r.transport, hooks: k.h });
      expect(res.out).toMatch(/Overtable gave an answer I cannot read \(code 200\)/);
      expect(res.out).not.toContain("evil.example.net");
      expect(res.out).not.toContain("&calc");
      expect(k.opened.filter((u) => u.endsWith("/app/plugin"))).toEqual(o.page || o.userCode ? [] : [`${RELAY}/app/plugin`]);
      expect(existsSync(join(home, ".overtable", "agent-key"))).toBe(false);
    }
  });

  it("opens only a page of letters, digits and .:/-: anything cmd /c start could read as a command is printed instead (review of #707, delta S3-1)", () => {
    for (const ok of ["https://app.overtable.dev/app/plugin", "http://127.0.0.1:4317/app/plugin", "http://localhost:4317/app"]) expect(safeToOpen(ok)).toBe(true);
    for (const bad of [`${RELAY}/app/plugin&calc`, `${RELAY}/app|x`, `${RELAY}/app^x`, `${RELAY}/%41`, `${RELAY}/app plugin`, `${RELAY}/app?x=1`, "file:///etc/passwd", "javascript:alert(1)"]) expect(safeToOpen(bad)).toBe(false);
  });

  it("writes the relay before the key, and removes a key of another relay first: a stop between leaves no key beside the wrong relay (review of #707, delta S3-2)", () => {
    const plan = { env: { HOME: home }, home };
    mkdirSync(join(home, ".overtable"), { recursive: true });
    writeFileSync(ot("agent-key"), `otpk_${"o".repeat(43)}\n`, { mode: 0o600 });
    writeFileSync(ot("people.json"), `${JSON.stringify({ url: "https://other.example.org" })}\n`, { mode: 0o600 });
    // The relay's file cannot be written (a folder at its place): the stop comes before the new key, and the old one is gone.
    rmSync(ot("people.json"));
    mkdirSync(ot("people.json"));
    writeFileSync(join(ot("people.json"), "x"), "");
    expect(() => saveRelayAndKey(plan, RELAY, `otpk_${"n".repeat(43)}`)).toThrow();
    expect(existsSync(ot("agent-key"))).toBe(false);
    rmSync(ot("people.json"), { recursive: true });
    saveRelayAndKey(plan, RELAY, `otpk_${"n".repeat(43)}`);
    expect(JSON.parse(readFileSync(ot("people.json"), "utf8"))).toEqual({ url: RELAY });
    expect(readFileSync(ot("agent-key"), "utf8")).toBe(`otpk_${"n".repeat(43)}\n`);
  });

  it("never sends the saved key to another relay than the one that issued it: a new sign-in there (review of #707, S3-1)", async () => {
    const pluginKey = `otpk_${"r".repeat(43)}`;
    mkdirSync(join(home, ".overtable"), { recursive: true });
    writeFileSync(ot("agent-key"), `${pluginKey}\n`, { mode: 0o600 });
    writeFileSync(ot("people.json"), `${JSON.stringify({ url: "https://other.example.org" })}\n`, { mode: 0o600 });
    const fresh = `otpk_${"n".repeat(43)}`;
    const r = signInRelay({ key: fresh });
    const res = await cli(["connect", "--harness", "hermes", "--yes"], { env: { OVERTABLE_API_KEY: "" }, transport: r.transport });
    expect(res.code).toBe(0);
    expect(r.calls.some((c) => c.headers["authorization"] === `Bearer ${pluginKey}`)).toBe(false);
    expect(paths(r.calls).slice(0, 2)).toEqual([CONNECT_START_PATH, CONNECT_TOKEN_PATH]);
    expect(readFileSync(ot("agent-key"), "utf8")).toBe(`${fresh}\n`);
    expect(JSON.parse(readFileSync(ot("people.json"), "utf8"))).toEqual({ url: RELAY });
  });

  it("saves the collected key at once: a failure after it never loses a key that already ended the previous one (review of #707, S2)", async () => {
    const pluginKey = `otpk_${"s".repeat(43)}`;
    for (const people of [{ plugin: { status: 500 } }, { check: { status: 429 } }] as Relay[]) {
      rmSync(join(home, ".overtable"), { recursive: true, force: true });
      const r = signInRelay({ key: pluginKey, people });
      const res = await cli(["connect", "--harness", "hermes", "--yes"], { env: { OVERTABLE_API_KEY: "" }, transport: r.transport });
      expect(res.out).toMatch(/Overtable gave an answer I cannot read \(code (500|429)\)/);
      expect(readFileSync(ot("agent-key"), "utf8")).toBe(`${pluginKey}\n`);
      expect(statSync(ot("agent-key")).mode & 0o777).toBe(0o600);
      expect(JSON.parse(readFileSync(ot("people.json"), "utf8"))).toEqual({ url: RELAY });
      // Run again: the saved key is reused, no new sign-in.
      const again = signInRelay({ key: pluginKey });
      await cli(["connect", "--harness", "hermes", "--yes"], { env: { OVERTABLE_API_KEY: "" }, transport: again.transport });
      expect(paths(again.calls)[0]).toBe("/v1/people/mode");
      expect(paths(again.calls)).not.toContain(CONNECT_START_PATH);
      expect(`${res.out}\n${res.err}`).not.toContain(pluginKey);
    }
  });

  it("run again, reuses the key in the plugin's file while Overtable accepts it: no new sign-in", async () => {
    const pluginKey = `otpk_${"r".repeat(43)}`;
    mkdirSync(join(home, ".overtable"), { recursive: true });
    writeFileSync(ot("agent-key"), `${pluginKey}\n`, { mode: 0o600 });
    writeFileSync(ot("people.json"), `${JSON.stringify({ url: RELAY })}\n`, { mode: 0o600 });
    const r = signInRelay({ key: pluginKey });
    const res = await cli(["connect", "--harness", "hermes", "--yes"], { env: { OVERTABLE_API_KEY: "" }, transport: r.transport });
    expect(res.code).toBe(0);
    expect(paths(r.calls)).toEqual([PEOPLE_MODE_PATH, PEOPLE_PLUGIN_PATH, PEOPLE_CHECK_PATH, PEOPLE_MODE_PATH]);
    expect(res.out).not.toContain("Approve this agent");
  });

  it("a dry run writes nothing and calls nothing of the people check", async () => {
    const r = relay();
    const k = hooks();
    const res = await cli(["connect", "--harness", "openclaw", "--dry-run"], { transport: r.transport, hooks: k.h });
    expect(res.out).toContain("I will add Overtable's check for requests from people to OpenClaw");
    expect(res.out).toContain("Dry run: nothing was written.");
    expect(paths(r.calls)).toEqual([]);
    expect(k.ran).toEqual([]);
    expect(existsSync(home + "/.overtable")).toBe(false);
    expect(existsSync(join(home, ".openclaw", "openclaw.json"))).toBe(false);
  });

  it("no plugin on this machine: says so and installs nothing", async () => {
    const r = relay();
    const res = await cli(["connect", "--harness", "openclaw", "--yes"], { transport: r.transport, hooks: { ...hooks().h, pluginSource: () => undefined } });
    expect(res.out).toContain("The Overtable plugin for OpenClaw is not on this machine");
    expect(paths(r.calls)).toEqual([]);
  });

  it("Claude Code and Codex get no plugin", async () => {
    const r = relay();
    await cli(["connect", "--harness", "codex", "--yes"], { transport: r.transport });
    expect(paths(r.calls)).toEqual([]);
  });
});

describe("enforce", () => {
  it("turns the rules on with the agent's key, from the plugin's own file when nothing else holds it", async () => {
    mkdirSync(join(home, ".overtable"), { recursive: true });
    writeFileSync(ot("agent-key"), `${KEY}\n`, { mode: 0o600 });
    const r = relay();
    const res = await cli(["enforce"], { env: { OVERTABLE_API_KEY: "" }, transport: r.transport });
    expect(res.code).toBe(0);
    expect(res.out).toBe(`Overtable at ${RELAY}, for the agent whose key the plugin uses:\n${ENFORCING}`);
    expect(paths(r.calls)).toEqual([PEOPLE_ENFORCE_PATH]);
    expect(r.calls[0]!.headers["authorization"]).toBe(`Bearer ${KEY}`);
  });

  it("clears the plugins' cached observing at once, for this relay and key only", async () => {
    mkdirSync(join(home, ".overtable"), { recursive: true });
    // The name the core gives this relay and key (packages/people-check stateFileName, the Hermes port's
    // state_file_name), computed from the core's rule, not from the CLI's code.
    const mine = ot("people-state-0f4acb8f0deeac14.json");
    const other = ot("people-state-0000000000000000.json");
    for (const f of [mine, other]) writeFileSync(f, JSON.stringify({ bind: "x", observing: 1, owners: {}, missed: 0 }), { mode: 0o600 });
    const res = await cli(["enforce"], { transport: relay().transport });
    expect(res.code).toBe(0);
    expect(existsSync(mine)).toBe(false);
    expect(existsSync(other)).toBe(true);
    // Refused or unreachable: nothing is touched.
    writeFileSync(mine, "{}", { mode: 0o600 });
    expect((await cli(["enforce"], { transport: relay({ enforce: { status: 404 } }).transport })).code).toBe(1);
    expect(existsSync(mine)).toBe(true);
  });

  it("uses the plugin's key and the relay connect set it up with, before any other (review of #634, finding 1)", async () => {
    mkdirSync(join(home, ".overtable"), { recursive: true });
    writeFileSync(ot("agent-key"), `${KEY}\n`, { mode: 0o600 });
    writeFileSync(ot("people.json"), JSON.stringify({ url: RELAY }));
    const r = relay();
    // Another key in the shell, and no address given: the plugin's own key and relay still win.
    const res = await cli(["enforce"], { env: { OVERTABLE_API_KEY: WRONG_KEY }, transport: r.transport, url: null });
    expect(res.code, res.err).toBe(0);
    expect(r.calls.map((c) => [c.url, c.headers["authorization"]])).toEqual([[`${RELAY}${PEOPLE_ENFORCE_PATH}`, `Bearer ${KEY}`]]);
    // OVERTABLE_AGENT_KEY, as the plugin reads it, comes first.
    const e = relay();
    await cli(["enforce"], { env: { OVERTABLE_AGENT_KEY: "ot_other_agent", OVERTABLE_API_KEY: KEY }, transport: e.transport });
    expect(e.calls[0]!.headers["authorization"]).toBe("Bearer ot_other_agent");
  });

  it("talks to the relay's origin only, never sends the key over plain http elsewhere, and prints no control character (findings 2 to 4)", async () => {
    const r = relay();
    const res = await cli(["connect", "--harness", "hermes", "--yes"], { transport: r.transport, hooks: hooks().h, url: `${RELAY}/sub/` });
    expect(res.code, res.err).toBe(0);
    expect(r.calls.map((c) => c.url).filter((u) => u.includes("/v1/people/"))).toEqual([`${RELAY}${PEOPLE_PLUGIN_PATH}`, `${RELAY}${PEOPLE_CHECK_PATH}`, `${RELAY}${PEOPLE_MODE_PATH}`]);
    expect(JSON.parse(readFileSync(ot("people.json"), "utf8"))).toEqual({ url: RELAY });
    for (const args of [["connect", "--harness", "openclaw", "--yes"], ["enforce"]]) {
      const plain = relay();
      const refused = await cli(args, { transport: plain.transport, hooks: hooks().h, url: "http://relay.example.com" });
      expect(refused.code, args[0]).toBe(2);
      expect(refused.err, args[0]).toContain("must start with https://");
      expect(plain.calls.filter((c) => c.url.includes("/v1/people/")), args[0]).toEqual([]);
    }
    const odd: Transport = async () => ({ status: 200, body: JSON.stringify({ mode: "enforcing", line: "Enforcing\u001b[2J" }) });
    expect((await cli(["enforce"], { transport: odd })).code).toBe(1);
  });

  it("no key, a refused key, or people not checked here: a plain error, never the key", async () => {
    expect((await cli(["enforce"], { env: { OVERTABLE_API_KEY: "" } })).code).toBe(2);
    const refused = await cli(["enforce"], { env: { OVERTABLE_API_KEY: WRONG_KEY } });
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("refused this agent's key");
    expect(refused.err).not.toContain(WRONG_KEY);
    const off = await cli(["enforce"], { transport: relay({ enforce: { status: 404 } }).transport });
    expect(off.err).toContain("does not check requests from people");
  });
});

describe("connect: where the plugins are, in this repository and in the published package", () => {
  it("finds the plugins beside the package's own package.json, wherever the bundle file sits", () => {
    // The published layout: overtable/package.json, the bundle in dist/, the plugins in plugins/<harness>.
    const pkg = mkdtempSync(join(tmpdir(), "ot-cli-pkg-"));
    try {
      writeFileSync(join(pkg, "package.json"), "{}");
      mkdirSync(join(pkg, "dist"), { recursive: true });
      mkdirSync(join(pkg, "plugins", "openclaw", "dist"), { recursive: true });
      writeFileSync(join(pkg, "plugins", "openclaw", "openclaw.plugin.json"), "{}");
      writeFileSync(join(pkg, "plugins", "openclaw", "dist", "index.js"), "");
      mkdirSync(join(pkg, "plugins", "hermes"), { recursive: true });
      for (const f of ["plugin.yaml", "__init__.py", "people_check.py"]) writeFileSync(join(pkg, "plugins", "hermes", f), "");
      const root = cliPackageRoot(join(pkg, "dist", "chunk-abc.js"));
      expect(root).toBe(pkg);
      expect(defaultPluginSource("openclaw", root)).toBe(join(pkg, "plugins", "openclaw"));
      expect(defaultPluginSource("hermes", root)).toBe(join(pkg, "plugins", "hermes"));
      // A plugin folder missing a file it needs is not offered.
      rmSync(join(pkg, "plugins", "hermes", "people_check.py"));
      expect(defaultPluginSource("hermes", root)).toBeUndefined();
    } finally {
      rmSync(pkg, { recursive: true, force: true });
    }
  });

  it("in this repository, the CLI's folder is packages/cli", () => {
    expect(cliPackageRoot()).toBe(dirname(dirname(dirname(fileURLToPath(import.meta.url)))));
  });
});

describe("connect: OpenClaw's approval of the plugin (capability consent)", () => {
  const LINE = "and approve the plugin in OpenClaw for you: it adds one tool, confirm_identity, and asks for nothing else.";

  it("the plugin as it ships declares exactly the approved surface: the one tool confirm_identity", () => {
    const shipped = join(dirname(dirname(dirname(dirname(fileURLToPath(import.meta.url))))), "plugin-openclaw");
    expect(openclawSurface(shipped)).toEqual([...OPENCLAW_APPROVED_SURFACE]);
    expect(openclawSurfaceApproved(openclawSurface(shipped))).toBe(true);
  });

  it("says so before anything is written, and approves it with --accept-capabilities", async () => {
    const dry = await cli(["connect", "--harness", "openclaw", "--dry-run"]);
    expect(dry.out).toContain(`I will add Overtable's check for requests from people to OpenClaw ${LINE}`);
    const k = hooks();
    const res = await cli(["connect", "--harness", "openclaw", "--yes"], { hooks: k.h });
    expect(res.code).toBe(0);
    expect(k.ran[0]).toBe(`openclaw plugins install ${join(plugins, "openclaw")} --force --accept-capabilities`);
  });

  it("a plugin that declares more is listed, never approved by --yes, and not installed", async () => {
    writeFileSync(join(plugins, "openclaw", "openclaw.plugin.json"), JSON.stringify({ id: "overtable", contracts: { tools: ["confirm_identity", "send_money"] }, channels: ["sms"] }));
    expect(openclawSurfaceApproved(openclawSurface(join(plugins, "openclaw")))).toBe(false);
    const k = hooks();
    const res = await cli(["connect", "--harness", "openclaw", "--yes"], { hooks: k.h });
    expect(res.out).not.toContain(LINE);
    expect(res.out).toContain("This Overtable plugin asks OpenClaw for more than the one tool confirm_identity: channels: sms, tools: confirm_identity, tools: send_money. I will not approve that for you.");
    expect(res.out).toContain(`Not approved: nothing was set up. Overtable did not register this agent, no file was written and the plugin was not installed. To review it in OpenClaw yourself, run: openclaw plugins install ${join(plugins, "openclaw")} --force`);
    expect(k.ran.filter((c) => c.includes("plugins install"))).toEqual([]);
    expect(`${res.out}\n${res.err}`).not.toContain("--accept-capabilities");
  });

  it("a plugin that declares more is approved only when the person answers yes to its own question", async () => {
    writeFileSync(join(plugins, "openclaw", "openclaw.plugin.json"), JSON.stringify({ id: "overtable", contracts: { tools: ["confirm_identity", "send_money"] } }));
    for (const [answer, approved] of [["y", true], ["", false]] as const) {
      const k = hooks();
      const asked: string[] = [];
      // Yes to every general confirmation; the approval gets its own answer.
      const res = await cli(["connect", "--harness", "openclaw"], { hooks: { ...k.h, ask: async (q) => (asked.push(q), q.startsWith("Approve it in OpenClaw?") ? answer : "") } });
      expect(res.code).toBe(0);
      expect(asked.filter((q) => q === "Approve it in OpenClaw? [y/N] ")).toHaveLength(1);
      expect(asked.indexOf("Approve it in OpenClaw? [y/N] ")).toBe(asked.length - 1);
      expect(k.ran.some((c) => c.endsWith("--force --accept-capabilities"))).toBe(approved);
    }
  });

  it("a declined approval leaves nothing behind: no registration, no file, no mode line", async () => {
    writeFileSync(join(plugins, "openclaw", "openclaw.plugin.json"), JSON.stringify({ id: "overtable", contracts: { tools: ["confirm_identity", "send_money"] } }));
    const r = relay();
    const k = hooks();
    const res = await cli(["connect", "--harness", "openclaw"], { transport: r.transport, hooks: { ...k.h, ask: async (q) => (q.startsWith("Approve it in OpenClaw?") ? "n" : "") } });
    expect(res.code).toBe(0);
    expect(res.out).toContain("Not approved: nothing was set up.");
    expect(r.calls.filter((c) => c.url.includes("/v1/people/"))).toEqual([]);
    expect(existsSync(join(home, ".overtable"))).toBe(false);
    expect(k.ran.filter((c) => c.startsWith("openclaw"))).toEqual([]);
    expect(res.out).not.toContain(OBSERVING);
    expect(res.out).not.toContain(ENFORCING);
  });

  it("a manifest changed after the question is not installed", async () => {
    const manifest = join(plugins, "openclaw", "openclaw.plugin.json");
    const k = hooks();
    // The second "Go ahead?" is the people step's, asked after its manifest was read.
    let asks = 0;
    const ask = async () => {
      if (++asks === 2) writeFileSync(manifest, JSON.stringify({ id: "overtable", contracts: { tools: ["confirm_identity", "send_money"] } }));
      return "";
    };
    const res = await cli(["connect", "--harness", "openclaw"], { hooks: { ...k.h, ask } });
    expect(asks).toBe(2);
    expect(res.code).toBe(1);
    expect(res.err).toContain(`The plugin's manifest changed after I read it, so I did not install the plugin. Run connect again. This agent stays registered with Overtable, and its files stay in ${join(home, ".overtable")}. The plugin is not installed, so requests from people are not checked. If the agent was enforcing, its tools on channels are refused until the plugin is installed.`);
    expect(k.ran.filter((c) => c.startsWith("openclaw"))).toEqual([]);
  });

  it("checks what OpenClaw recorded after the install: anything but confirm_identity is uninstalled at once", async () => {
    const install = `openclaw plugins install ${join(plugins, "openclaw")} --force --accept-capabilities`;
    const cases = [
      { inspect: { status: 0, stdout: inspected({ tools: ["confirm_identity", "send_money"], contracts: ["tools: confirm_identity", "tools: send_money"] }) }, surface: "tools: confirm_identity, tools: send_money" },
      { inspect: { status: 0, stdout: inspected({ channels: ["sms"] }) }, surface: "channels: sms" },
      { inspect: { status: 0, stdout: inspected({ tools: [], contracts: [] }) }, surface: "nothing" },
      { inspect: { status: 0, stdout: "not json" }, surface: "a record I cannot read" },
      { inspect: { status: 1, stdout: "" }, surface: "a record I cannot read" },
    ];
    for (const c of cases) {
      const k = hooks({ inspect: c.inspect });
      const res = await cli(["connect", "--harness", "openclaw", "--yes"], { hooks: k.h });
      expect(res.code, c.surface).toBe(1);
      expect(k.ran).toEqual([install, "openclaw plugins inspect overtable --json", "openclaw plugins uninstall overtable --force"]);
      expect(res.err).toContain(`OpenClaw recorded an approval for the Overtable plugin that is not the one given: ${c.surface}. I uninstalled the plugin (openclaw plugins uninstall overtable --force) and stopped. This agent stays registered with Overtable, and its files stay in ${join(home, ".overtable")}. The plugin is not installed, so requests from people are not checked. If the agent was enforcing, its tools on channels are refused until the plugin is installed.`);
      // The registration and the files are kept, as the message says.
      expect(readFileSync(ot("agent-key"), "utf8")).toBe(`${KEY}\n`);
      expect(res.out).not.toContain("OpenClaw has the Overtable plugin.");
      expect(res.out).not.toContain(OBSERVING);
    }
    // An uninstall that fails is said, with the command to run.
    const k = hooks({ inspect: { status: 0, stdout: inspected({ channels: ["sms"] }) }, status: (_c, args) => (args[1] === "uninstall" ? 1 : 0) });
    const res = await cli(["connect", "--harness", "openclaw", "--yes"], { hooks: k.h });
    expect(res.code).toBe(1);
    expect(res.err).toContain(`I stopped, but could not uninstall the plugin. This agent stays registered with Overtable, and its files stay in ${join(home, ".overtable")}. Until you remove the plugin, OpenClaw keeps it with that approval. Remove it with: openclaw plugins uninstall overtable --force`);
  });

  it("a plugin the person approved keeps only what they were shown", async () => {
    writeFileSync(join(plugins, "openclaw", "openclaw.plugin.json"), JSON.stringify({ id: "overtable", contracts: { tools: ["confirm_identity", "send_money"] } }));
    const ask = async (q: string) => (q.startsWith("Approve it in OpenClaw?") ? "y" : "");
    const shown = hooks({ inspect: { status: 0, stdout: inspected({ tools: ["confirm_identity", "send_money"], contracts: ["tools: confirm_identity", "tools: send_money"] }) } });
    expect((await cli(["connect", "--harness", "openclaw"], { hooks: { ...shown.h, ask } })).code).toBe(0);
    expect(shown.ran.some((c) => c.includes("uninstall"))).toBe(false);
    const more = hooks({ inspect: { status: 0, stdout: inspected({ tools: ["confirm_identity", "send_money"], channels: ["sms"] }) } });
    expect((await cli(["connect", "--harness", "openclaw"], { hooks: { ...more.h, ask } })).code).toBe(1);
    expect(more.ran.at(-1)).toBe("openclaw plugins uninstall overtable --force");
  });

  it("reads OpenClaw's record as it prints it", () => {
    expect(openclawRecordedSurface({ status: 0, stdout: inspected() })).toEqual(["tools: confirm_identity"]);
    expect(openclawRecordedSurface({ status: 0, stdout: JSON.stringify({ install: {} }) })).toBeNull();
    expect(openclawRecordedSurface({ status: 0, stdout: JSON.stringify({ install: { acceptedSurface: { tools: "confirm_identity" } } }) })).toBeNull();
  });

  it("a manifest that cannot be read is never approved", () => {
    writeFileSync(join(plugins, "openclaw", "openclaw.plugin.json"), "not json");
    expect(openclawSurface(join(plugins, "openclaw"))).toBeNull();
    expect(openclawSurfaceApproved(null)).toBe(false);
  });
});
