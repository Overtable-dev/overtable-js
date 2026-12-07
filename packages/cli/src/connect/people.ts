import { createHash, randomBytes } from "node:crypto";
import { closeSync, constants, cpSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CliError } from "../profile.js";
import type { Transport } from "../transport.js";
import type { HarnessId, PlanEnv } from "./adapters.js";
import { say, type ConnectKey, type ConnectLang } from "./messages.js";
import { signInForKey, type SignInIo } from "./sign-in.js";
import { OPERATION_FILE_NAMES, STARTER_DIR, STARTER_OPERATIONS_FILE, STARTER_RULES, STARTER_RULES_FILE, starterOperationsModule, starterRulesYaml } from "./starter.js";

/**
 * The check for requests from people (lane P4, pull request 4b): `connect` installs the Overtable
 * plugin in OpenClaw or Hermes, so every request from a person passes Overtable's check at the
 * harness's hook, never through the model.
 *
 * The order matters, because installing must never break an agent that works (owner, 2 December):
 * 1. Overtable registers the agent's plugin. A new agent starts observing: nothing is blocked, each
 *    check is still made and recorded. An agent already enforcing stays enforcing (relay, #629).
 * 2. One test check, as a stranger asking for an operation no rule names: Overtable answers without
 *    asking the owner anything, and connect prints what it got.
 * 3. Only then the files: the agent key (0600, never printed), an empty marks file if there is none,
 *    the eight starter rules if there is no rules file (src/connect/starter.ts), the plugin itself. If Overtable does not check requests from people on this account (404), or
 *    refuses the key, nothing is installed: the plugin would refuse every request.
 */

export const PEOPLE_HARNESSES = ["openclaw", "hermes"] as const;
export type PeopleHarness = (typeof PEOPLE_HARNESSES)[number];
export const isPeopleHarness = (id: HarnessId): id is PeopleHarness => (PEOPLE_HARNESSES as readonly string[]).includes(id);

export const PLUGIN_ID = "overtable";

/**
 * What OpenClaw asks the person to approve for a plugin it installs from a path (its "capability consent"):
 * the surface the plugin's manifest declares. The surface connect approves for the person: exactly the one
 * tool confirm_identity, nothing else (Founder Mode, 6 December 2026, after a real OpenClaw 2026.12.3 asked
 * for consent on it). Anything more, or any manifest field connect does not know, is listed and asked again.
 */
export const OPENCLAW_APPROVED_SURFACE = ["tools: confirm_identity"] as const;
/** Manifest fields that declare nothing OpenClaw asks consent for. */
const OPENCLAW_PLAIN_FIELDS = new Set(["id", "name", "description", "version", "categories", "activation", "configSchema", "contracts", "$schema"]);

/** The surface an OpenClaw plugin folder declares, one "kind: value" line each, sorted; null if its manifest cannot be read. */
export function openclawSurface(dir: string): string[] | null {
  let manifest: Record<string, unknown>;
  try {
    manifest = JSON.parse(readFileSync(join(dir, "openclaw.plugin.json"), "utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (typeof manifest !== "object" || manifest === null || Array.isArray(manifest)) return null;
  const surface: string[] = [];
  for (const [key, value] of Object.entries(manifest)) {
    if (key === "contracts") {
      if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
      for (const [kind, items] of Object.entries(value as Record<string, unknown>)) {
        for (const item of Array.isArray(items) ? items : [items]) surface.push(`${kind}: ${typeof item === "string" ? item : JSON.stringify(item)}`);
      }
    } else if (!OPENCLAW_PLAIN_FIELDS.has(key)) {
      // A list of names reads as OpenClaw records it ("channels: sms"); anything else as written.
      if (Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === "string")) for (const item of value) surface.push(`${key}: ${item}`);
      else surface.push(`${key}: ${JSON.stringify(value)}`);
    }
  }
  return surface.sort();
}

/** True when the plugin declares exactly what connect approves for the person, and nothing else. */
export function openclawSurfaceApproved(surface: string[] | null): boolean {
  return surface !== null && surface.length === OPENCLAW_APPROVED_SURFACE.length && surface.every((line, i) => line === OPENCLAW_APPROVED_SURFACE[i]);
}
/**
 * What OpenClaw recorded as approved for the installed plugin, from `openclaw plugins inspect overtable --json`
 * (`install.acceptedSurface`), in the lines of openclawSurface ("tools: confirm_identity"). Its `contracts` list
 * repeats the other kinds in that form, so a line is counted once. Null when the answer cannot be read.
 */
export function openclawRecordedSurface(result: { status: number; stdout: string }): string[] | null {
  if (result.status !== 0) return null;
  let answer: unknown;
  try {
    answer = JSON.parse(result.stdout.slice(result.stdout.indexOf("{")));
  } catch {
    return null;
  }
  const accepted = (answer as { install?: { acceptedSurface?: unknown } } | null)?.install?.acceptedSurface;
  if (typeof accepted !== "object" || accepted === null || Array.isArray(accepted)) return null;
  const lines = new Set<string>();
  for (const [kind, items] of Object.entries(accepted as Record<string, unknown>)) {
    if (!Array.isArray(items)) return null;
    for (const item of items) {
      if (kind === "contracts") lines.add(typeof item === "string" ? item : `contracts: ${JSON.stringify(item)}`);
      else lines.add(`${kind}: ${typeof item === "string" ? item : JSON.stringify(item)}`);
    }
  }
  return [...lines].sort();
}

/**
 * True when what OpenClaw recorded is what the person approved: the one tool confirm_identity, and nothing
 * outside the surface they were shown (exactly confirm_identity when connect approved it for them).
 */
export function openclawRecordedApproved(recorded: string[] | null, approved: readonly string[]): boolean {
  return recorded !== null && recorded.includes(OPENCLAW_APPROVED_SURFACE[0]) && recorded.every((line) => approved.includes(line));
}

export const PEOPLE_PLUGIN_PATH = "/v1/people/plugin";
export const PEOPLE_ENFORCE_PATH = "/v1/people/enforce";
export const PEOPLE_MODE_PATH = "/v1/people/mode";
export const PEOPLE_CHECK_PATH = "/v1/people/check";
/** No rule can name it (an operation is the builder's own): the test check never asks the owner anything. */
export const TEST_OPERATION = "overtable.connect_test";
export const AGENT_KEY_FILE = "agent-key";
export const MARKS_FILE = "tools.json";
export const HERMES_SETTINGS_FILE = "hermes.json";
/** The relay the plugins were set up with, written by connect, read by enforce when no address is given. */
export const PEOPLE_SETTINGS_FILE = "people.json";

/**
 * The relay's origin, as the plugins use it (packages/people-check, checkUrl): https, or http on
 * this machine only; no user name or password. A path is dropped, as the plugins drop it, so the
 * CLI and the plugin always talk to the same place (review of #634, findings 2 and 3).
 */
export function peopleOrigin(relayUrl: string, lang: ConnectLang): string {
  let u: URL;
  try {
    u = new URL(relayUrl);
  } catch {
    throw new CliError(say(lang, "checkHttps"), 2);
  }
  const loopback = u.hostname === "localhost" || u.hostname === "127.0.0.1" || u.hostname === "[::1]";
  if ((u.protocol !== "https:" && !(u.protocol === "http:" && loopback)) || u.username || u.password) throw new CliError(say(lang, "checkHttps"), 2);
  return u.origin;
}

/** The relay connect set the plugins up with, if any. */
export function configuredRelay(p: PlanEnv): string | undefined {
  try {
    const parsed = JSON.parse(readFileSync(join(overtableHome(p), PEOPLE_SETTINGS_FILE), "utf8")) as { url?: unknown };
    return typeof parsed.url === "string" && parsed.url ? parsed.url : undefined;
  } catch {
    return undefined;
  }
}

export type PeopleMode = "observing" | "enforcing";

/** The Overtable folder the plugins read: OVERTABLE_HOME, else ~/.overtable (packages/people-check, src/node.ts). */
export function overtableHome(p: PlanEnv): string {
  const preferred = p.env["OVERTABLE_HOME"]?.trim();
  // A relative folder would resolve against each process's own working directory: connect, enforce
  // and the plugins could each read another one (review of #634, item 2).
  if (preferred && !isAbsolute(preferred)) throw new CliError("OVERTABLE_HOME must be an absolute path, such as /home/you/.overtable. Nothing was written.", 2);
  return preferred || join(p.home, ".overtable");
}

/**
 * The plugins' cached word from Overtable for one relay and key (packages/people-check: stateBinding
 * and stateFileName in src/guard.ts and src/node.ts; the Hermes port's state_file_name). Same rule,
 * same name: the relay's check address, then the key.
 */
export function peopleStateFile(p: PlanEnv, relayUrl: string, agentKey: string): string {
  const check = new URL("/v1/people/check", new URL(relayUrl).origin).toString();
  const bind = createHash("sha256").update(`overtable-state\n${check}\n${agentKey.trim()}`, "utf8").digest("hex");
  return join(overtableHome(p), `people-state-${bind.slice(0, 16)}.json`);
}

function hermesHome(p: PlanEnv): string {
  const base = p.env["HERMES_HOME"]?.trim() || join(p.home, ".hermes");
  return p.hermesProfile ? join(base, "profiles", p.hermesProfile) : base;
}

/** What a plugin folder must hold to be installed. */
function pluginReady(harness: PeopleHarness, dir: string): boolean {
  return harness === "openclaw"
    ? existsSync(join(dir, "openclaw.plugin.json")) && existsSync(join(dir, "dist", "index.js"))
    : existsSync(join(dir, "plugin.yaml")) && existsSync(join(dir, "__init__.py")) && existsSync(join(dir, "people_check.py"));
}

/**
 * The CLI package's own folder: the nearest folder above this file that holds a package.json. In this
 * repository that is packages/cli (from dist/connect/); in the published package, whose bundle sits
 * in dist/, it is the package's root. Never a fixed depth, which would land outside the package.
 */
export function cliPackageRoot(from: string = fileURLToPath(import.meta.url)): string | undefined {
  for (let dir = dirname(from); ; dir = dirname(dir)) {
    if (existsSync(join(dir, "package.json"))) return dir;
    if (dirname(dir) === dir) return undefined;
  }
}

/**
 * Where the plugin's files are: a copy packed beside the CLI (`plugins/<harness>`, what the published
 * package ships), else the repository's own package, next to this one. Nothing is fetched from a registry.
 */
export function defaultPluginSource(harness: PeopleHarness, cliRoot: string | undefined = cliPackageRoot()): string | undefined {
  if (!cliRoot) return undefined;
  const candidates =
    harness === "openclaw"
      ? [join(cliRoot, "plugins", "openclaw"), join(cliRoot, "..", "plugin-openclaw")]
      : [join(cliRoot, "plugins", "hermes"), join(cliRoot, "..", "plugin-hermes", "overtable")];
  return candidates.find((d) => pluginReady(harness, d));
}

export interface PeopleIo {
  env: NodeJS.ProcessEnv;
  stdout: (line: string) => void;
  transport: Transport;
  which: (command: string) => string | undefined;
  exec?: ((command: string, args: string[]) => number) | undefined;
  /** Runs a command and returns what it printed: connect reads OpenClaw's record of what was approved. */
  capture?: ((command: string, args: string[]) => { status: number; stdout: string }) | undefined;
  ask?: ((question: string) => Promise<string>) | undefined;
  pluginSource?: ((harness: PeopleHarness) => string | undefined) | undefined;
  /**
   * The browser sign-in (env-zero, part 3: src/connect/sign-in.ts), used when no key was given: absent,
   * connect says how to get one and installs nothing.
   */
  signIn?: Omit<SignInIo, "transport" | "stdout"> | undefined;
}

export interface PeopleOptions {
  harness: PeopleHarness;
  relayUrl: string;
  defaultUrl: string;
  token: string | undefined;
  plan: PlanEnv;
  dryRun: boolean;
  yes: boolean;
  lang: ConnectLang;
}

interface ModeView {
  mode: PeopleMode;
  line: string;
}

const JSON_HEADERS = { "content-type": "application/json", accept: "application/json" };

function readMode(body: string): ModeView | null {
  try {
    const r = JSON.parse(body) as { mode?: unknown; line?: unknown };
    if ((r.mode === "observing" || r.mode === "enforcing") && typeof r.line === "string" && r.line.length <= 200 && !/[\u0000-\u001f\u007f-\u009f]/.test(r.line)) {
      return { mode: r.mode, line: r.line };
    }
  } catch {
    // An answer that cannot be read: handled by the caller.
  }
  return null;
}

/** A file written whole (tmp + rename), with its mode. */
/**
 * Written whole, then renamed into place: a temporary file with a random name, created new (it
 * fails if anything is already there, a symlink included) with its mode from the start, so the
 * content never goes through a file someone else prepared (review of #634, item 1). The rename
 * replaces a link at the path itself, never what it points to.
 */
function writeWhole(path: string, content: string, mode: number): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp-${randomBytes(12).toString("hex")}`;
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, mode);
  try {
    try {
      writeSync(fd, content);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, path);
  } catch (err) {
    // A write or a rename that fails leaves no temporary file behind.
    rmSync(tmp, { force: true });
    throw err;
  }
}

/** The agent key, in the file the plugins read: 0600, written only when it changed, never printed. */
export function writeAgentKey(p: PlanEnv, key: string): "written" | "unchanged" {
  const path = join(overtableHome(p), AGENT_KEY_FILE);
  try {
    // Only a plain file of the builder's, already 0600, counts as unchanged: a link or a file others
    // can read is written anew, which replaces it (review of #634, item 1).
    const st = lstatSync(path);
    if (st.isFile() && (st.mode & 0o077) === 0 && readFileSync(path, "utf8").trim() === key) return "unchanged";
  } catch {
    // No file yet.
  }
  writeWhole(path, `${key}\n`, 0o600);
  return "written";
}

/**
 * The relay, then the key it issued (review of #707, delta S3-2). A key on file for another relay is removed
 * first: a stop at any point leaves either no key or a key beside the relay that issued it, so `savedKey`
 * never sends one relay's key to another.
 */
export function saveRelayAndKey(p: PlanEnv, base: string, key: string): void {
  const home = overtableHome(p);
  if (configuredRelay(p) !== base) {
    let onFile: string | undefined;
    try {
      onFile = readFileSync(join(home, AGENT_KEY_FILE), "utf8").trim();
    } catch {
      // No key on file.
    }
    if (onFile !== undefined && onFile !== key) rmSync(join(home, AGENT_KEY_FILE), { force: true });
  }
  writeWhole(join(home, PEOPLE_SETTINGS_FILE), `${JSON.stringify({ url: base })}\n`, 0o600);
  writeAgentKey(p, key);
}

/**
 * The eight starter rules and the methods they name, beside the marks file: `overtable/rules.yaml`
 * and `overtable/operations.mjs` (src/connect/starter.ts), where `overtable push` reads them when it
 * runs from the Overtable folder. Every rule observes. Written once: a rules file already there is
 * the builder's, and nothing of it is touched; the methods are written only when the folder has no
 * operations file of any kind.
 */
export function writeStarter(p: PlanEnv): { path: string; written: boolean } {
  const dir = join(overtableHome(p), STARTER_DIR);
  const path = join(dir, STARTER_RULES_FILE);
  if (existsSync(path)) return { path, written: false };
  if (!OPERATION_FILE_NAMES.some((name) => existsSync(join(dir, name)))) writeWhole(join(dir, STARTER_OPERATIONS_FILE), starterOperationsModule(), 0o600);
  writeWhole(path, starterRulesYaml(), 0o600);
  return { path, written: true };
}

const describeOutcome = (outcome: unknown): ConnectKey | null =>
  outcome === "allow" ? "checkWouldRun" : outcome === "deny" ? "checkWouldRefuse" : outcome === "escalate" ? "checkWouldWait" : null;

/**
 * The key already in the plugin's own file, when it is a key for a plugin that Overtable still accepts
 * (GET /v1/people/mode answers 200): running connect again then needs no new approval. Only on the relay
 * connect set the plugins up with (review of #707, S3-1): the key is never sent to another origin.
 */
async function savedKey(io: PeopleIo, p: PlanEnv, base: string): Promise<string | undefined> {
  const issuer = configuredRelay(p);
  if (issuer === undefined || issuer !== base) return undefined;
  let key: string;
  try {
    key = readFileSync(join(overtableHome(p), AGENT_KEY_FILE), "utf8").trim();
  } catch {
    return undefined;
  }
  if (!/^otpk_[A-Za-z0-9_-]{43}$/.test(key)) return undefined;
  try {
    const read = await io.transport({ method: "GET", url: `${base}${PEOPLE_MODE_PATH}`, headers: { accept: "application/json", authorization: `Bearer ${key}` } });
    return read.status === 200 ? key : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The plugin, the agent key and the marks file. Returns without installing anything when Overtable
 * does not check requests from people for this agent, so the agent keeps working as it did (null);
 * once installed, the agent's mode.
 */
export async function connectPeople(io: PeopleIo, o: PeopleOptions): Promise<"observing" | "enforcing" | null> {
  const out = (key: ConnectKey, vars: Record<string, string | number> = {}) => io.stdout(say(o.lang, key, vars));
  const home = overtableHome(o.plan);
  const label = o.harness === "openclaw" ? "OpenClaw" : "Hermes";

  const source = (io.pluginSource ?? defaultPluginSource)(o.harness);
  if (source === undefined) {
    out("checkNoPlugin", { harness: label });
    return null;
  }
  // OpenClaw asks the person to approve what a plugin installed from a path declares. connect approves it for
  // them only while that is exactly the one tool confirm_identity; anything more is listed and asked again.
  const surface = o.harness === "openclaw" ? openclawSurface(source) : null;
  const preApproved = o.harness === "openclaw" && openclawSurfaceApproved(surface);
  if (preApproved) out("checkWillInstallApproved", { path: home });
  else out("checkWillInstall", { harness: label, path: home });
  if (o.harness === "openclaw" && !preApproved) out("checkAsksMore", { surface: surface === null ? "a manifest I cannot read" : surface.join(", ") });
  // A dry run stops here; connect says that nothing was written.
  if (o.dryRun) return null;
  if (!o.yes) {
    if (!io.ask) throw new CliError(say(o.lang, "needYes"), 2);
    const answer = (await io.ask(`${say(o.lang, "confirm")} [${o.lang === "fr" ? "O/n" : "Y/n"}] `)).trim().toLowerCase();
    if (!["", "y", "yes", "o", "oui"].includes(answer)) {
      out("cancelled");
      return null;
    }
  }
  // More than the approved surface: a question of its own, never covered by --yes; no answer means no.
  let approve = preApproved;
  if (o.harness === "openclaw" && !preApproved && surface !== null && io.ask) {
    approve = ["y", "yes", "o", "oui"].includes((await io.ask(`${say(o.lang, "checkApproveMore")} [${o.lang === "fr" ? "o/N" : "y/N"}] `)).trim().toLowerCase());
  }
  // Not approved: stop before anything is registered or written (review of #702, S2). OpenClaw shows its own
  // review when the person runs the install without the flag.
  if (o.harness === "openclaw" && !approve) {
    out("checkNotApproved", { command: `openclaw plugins install ${source} --force` });
    return null;
  }

  const base = peopleOrigin(o.relayUrl, o.lang);
  // The key: the one given (OVERTABLE_AGENT_KEY or a profile), else the plugin's own file when Overtable
  // still accepts it, else the browser sign-in, where the owner approves this agent (env-zero, part 3).
  let token = o.token ?? (await savedKey(io, o.plan, base)) ?? null;
  if (!token && !io.signIn) {
    out("checkNoKey");
    return null;
  }
  if (!token) {
    token = await signInForKey({ ...io.signIn!, transport: io.transport, stdout: io.stdout }, { base, harness: o.harness, lang: o.lang });
    if (!token) return null;
    // Saved at once, with the relay that issued it (review of #707, S2 and S3-1): collecting the key ended
    // the agent's previous one, so a failure below must never lose it. Run again, connect reuses it there only.
    saveRelayAndKey(o.plan, base, token);
  }
  const auth = { authorization: `Bearer ${token}` };
  // 1. Overtable registers the plugin: observing for a new agent, unchanged for one already enforcing.
  let mode: ModeView | null;
  try {
    const reg = await io.transport({ method: "POST", url: `${base}${PEOPLE_PLUGIN_PATH}`, headers: { ...JSON_HEADERS, ...auth }, body: "{}" });
    if (reg.status === 404) {
      out("checkNotOpen");
      return null;
    }
    if (reg.status === 401 || reg.status === 403) {
      out("checkKeyRefused");
      return null;
    }
    mode = reg.status === 200 ? readMode(reg.body) : null;
    if (mode === null) {
      out("checkBadAnswer", { status: reg.status });
      return null;
    }
  } catch {
    out("checkUnreachable", { url: base });
    return null;
  }

  // 2. One test check, as a stranger, on an operation no rule names.
  try {
    const digest = createHash("sha256").update(`overtable connect test ${randomBytes(16).toString("hex")}`).digest("hex");
    const request = { who: { channel: "telegram", sender: null, owner: false }, what: { operation: TEST_OPERATION, fields: {} }, key: null, digest };
    const res = await io.transport({ method: "POST", url: `${base}${PEOPLE_CHECK_PATH}`, headers: { ...JSON_HEADERS, ...auth }, body: JSON.stringify(request) });
    let answer: { outcome?: unknown; observing?: unknown } = {};
    try {
      answer = JSON.parse(res.body) as typeof answer;
    } catch {
      // Read below as an answer it cannot use.
    }
    const would = res.status === 200 ? describeOutcome(answer.outcome) : null;
    if (would === null) {
      out("checkBadAnswer", { status: res.status });
      return null;
    }
    out("checkTest", { operation: TEST_OPERATION, result: say(o.lang, would) });
  } catch {
    out("checkUnreachable", { url: base });
    return null;
  }

  // 3. The files. The key is never printed, not even in part.
  saveRelayAndKey(o.plan, base, token);
  const marks = join(home, MARKS_FILE);
  if (!existsSync(marks)) writeWhole(marks, "{}\n", 0o600);
  out("checkMarks", { path: marks });
  // The agent's mode as Overtable holds it now (GET /v1/people/mode, read only): "nothing is blocked"
  // is said only to an agent that observes. An agent that already enforces is told what is true for
  // it: the starter rules observe, so what no enforced rule answers waits (review of #637, item 3).
  // A relay that does not answer the read leaves the mode the registration just gave.
  try {
    const read = await io.transport({ method: "GET", url: `${base}${PEOPLE_MODE_PATH}`, headers: { accept: "application/json", ...auth } });
    mode = (read.status === 200 ? readMode(read.body) : null) ?? mode;
  } catch {
    // Kept: the registration's answer.
  }
  const starter = writeStarter(o.plan);
  out(starter.written ? (mode.mode === "observing" ? "checkStarter" : "checkStarterEnforcing") : "checkStarterKept", { path: starter.path, count: STARTER_RULES.length, home });

  if (o.harness === "openclaw") installOpenclaw(io, o, base, source, out, surface ?? []);
  else installHermes(io, o, base, source, out);

  // The one line the owner asked for: the mode, and how to turn the rules on.
  out(mode.mode === "observing" ? "checkObserving" : "checkEnforcing", { line: mode.line });
  return mode.mode === "observing" ? "observing" : "enforcing";
}

function installOpenclaw(io: PeopleIo, o: PeopleOptions, base: string, source: string, out: (key: ConnectKey, vars?: Record<string, string | number>) => void, approved: readonly string[]): void {
  // --accept-capabilities: the person's approval in OpenClaw, given by connect only for the approved surface
  // (OpenClaw 2026.12.3 refuses a path install without it: "requires capability consent").
  const install = ["plugins", "install", source, "--force", "--accept-capabilities"];
  if (!io.exec || !io.capture || !io.which("openclaw")) {
    out("checkByHand", { command: `openclaw ${install.join(" ")}` });
    return;
  }
  // Read again just before the install: the manifest approved at the question is the one installed.
  const now = openclawSurface(source);
  if (now === null || now.length !== approved.length || now.some((line, i) => line !== approved[i])) throw new CliError(`${say(o.lang, "checkManifestChanged")} ${say(o.lang, "checkWhatStays", { home: overtableHome(o.plan) })}`, 1);
  // --force: a source from a path, not ClawHub, and a reinstall over the plugin's earlier copy.
  if (io.exec("openclaw", install) !== 0) {
    throw new CliError(say(o.lang, "checkInstallFailed", { command: `openclaw ${install.join(" ")}` }), 1);
  }
  // The flag approves whatever this OpenClaw asks for, so what it recorded is checked, not only our manifest:
  // anything outside what the person approved (for connect's own approval, anything but the one tool
  // confirm_identity) is uninstalled at once, and connect stops (review of #702, S2).
  const recorded = openclawRecordedSurface(io.capture("openclaw", ["plugins", "inspect", PLUGIN_ID, "--json"]));
  if (!openclawRecordedApproved(recorded, approved)) {
    const uninstall = ["plugins", "uninstall", PLUGIN_ID, "--force"];
    const removed = io.exec("openclaw", uninstall) === 0;
    const vars = { surface: recorded === null ? "a record I cannot read" : recorded.length === 0 ? "nothing" : recorded.join(", "), command: `openclaw ${uninstall.join(" ")}`, home: overtableHome(o.plan) };
    // The registration and the files are kept (review of #702): the message says plainly what stays.
    throw new CliError(`${say(o.lang, removed ? "checkRecordedMore" : "checkRecordedMoreKept", vars)} ${say(o.lang, removed ? "checkWhatStays" : "checkWhatStaysKept", vars)}`, 1);
  }
  // Always set: a later connect to the default relay must not leave an earlier address (review of #634, finding 5).
  io.exec("openclaw", ["config", "set", `plugins.entries.${PLUGIN_ID}.config.url`, base]);
  out("checkLoaded", { harness: "OpenClaw" });
  out("checkRestart", { harness: "OpenClaw" });
}

function installHermes(io: PeopleIo, o: PeopleOptions, base: string, source: string, out: (key: ConnectKey, vars?: Record<string, string | number>) => void): void {
  const dest = join(hermesHome(o.plan), "plugins", PLUGIN_ID);
  // The plugin's own folder: replaced whole, never anything beside it. Copied beside it first, so a
  // copy that fails leaves the plugin that was there.
  const next = `${dest}.new`;
  rmSync(next, { recursive: true, force: true });
  mkdirSync(dirname(dest), { recursive: true });
  cpSync(source, next, { recursive: true, filter: (src) => !/__pycache__|\.pyc$/.test(src) });
  // The old plugin is moved aside, the new one put in place, and only then is the old one removed.
  const old = `${dest}.old`;
  rmSync(old, { recursive: true, force: true });
  if (existsSync(dest)) renameSync(dest, old);
  renameSync(next, dest);
  rmSync(old, { recursive: true, force: true });
  {
    const path = join(overtableHome(o.plan), HERMES_SETTINGS_FILE);
    let settings: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) settings = parsed as Record<string, unknown>;
    } catch {
      // No settings yet.
    }
    // Always written: a later connect to the default relay must not leave an earlier address (review of #634, finding 5).
    writeWhole(path, `${JSON.stringify({ ...settings, url: base }, null, 2)}\n`, 0o600);
  }
  const enable = [...(o.plan.hermesProfile ? ["-p", o.plan.hermesProfile] : []), "plugins", "enable", PLUGIN_ID];
  if (!io.exec || !io.which("hermes")) {
    out("checkCopied", { path: dest });
    out("checkByHand", { command: `hermes ${enable.join(" ")}` });
  } else if (io.exec("hermes", enable) !== 0) {
    throw new CliError(say(o.lang, "checkInstallFailed", { command: `hermes ${enable.join(" ")}` }), 1);
  } else {
    out("checkCopied", { path: dest });
  }
  out("checkHermesThreads");
  out("checkRestart", { harness: "Hermes" });
}

/** `overtable enforce`: the agent's key turns its rules on, at once. Only the console turns them off. */
export async function enforce(io: { stdout: (line: string) => void; transport: Transport }, o: { relayUrl: string; token: string | undefined; lang: ConnectLang; plan: PlanEnv }): Promise<void> {
  if (!o.token) throw new CliError(say(o.lang, "checkNoKey"), 2);
  const base = peopleOrigin(o.relayUrl, o.lang);
  let res;
  try {
    res = await io.transport({ method: "POST", url: `${base}${PEOPLE_ENFORCE_PATH}`, headers: { ...JSON_HEADERS, authorization: `Bearer ${o.token}` }, body: "{}" });
  } catch {
    throw new CliError(say(o.lang, "checkUnreachable", { url: base }), 1);
  }
  if (res.status === 404) throw new CliError(say(o.lang, "checkNotOpen"), 1);
  if (res.status === 401 || res.status === 403) throw new CliError(say(o.lang, "checkKeyRefused"), 1);
  const mode = res.status === 200 ? readMode(res.body) : null;
  if (mode === null) throw new CliError(say(o.lang, "checkBadAnswer", { status: res.status }), 1);
  // The plugin's cached "observing" goes at once: the plugin reads this file at every request, so
  // from now on only a new answer from Overtable can say observing (round-3 re-review of #621).
  rmSync(peopleStateFile(o.plan, base, o.token), { force: true });
  io.stdout(say(o.lang, "enforcedAt", { url: base }));
  io.stdout(mode.line);
}
