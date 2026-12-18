import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { constants, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import type { Transport } from "../transport.js";
import { YamlError, parseYaml, type YamlValue } from "./yaml.js";

/**
 * Rules as code (Overtable console, "Rules as code"): `overtable/rules.yaml` in your repo and the
 * rules in the console are one state, with a revision number.
 *
 * - pull: writes the state in force into the file and sets `base`.
 * - diff: shows what a push would change, rule by rule, tightening or widening. Changes nothing.
 * - test: runs the file's `tests` against the file's own rules, evaluate only. Changes nothing.
 * - push: sends overtable/operations.ts (definitions only) then the file. What tightens applies at
 *   once; what widens waits for your approval in Approvals (exit code 3 until then).
 *
 * They sign in with a console token (OVERTABLE_TOKEN), made in the console's Agents place: `read`
 * for pull, diff and test, `write` for push.
 */

export class RulesCliError extends Error {
  constructor(message: string, readonly exitCode = 1) {
    super(message);
  }
}

export interface RulesContext {
  relayUrl: string;
  token: string | undefined;
  transport: Transport;
  cwd: string;
  file: string;
  out: (line: string) => void;
}

interface Change {
  id: string;
  kind: "added" | "removed" | "changed" | "enforced";
  effect: "tightens" | "widens" | "neutral";
  title: string | null;
}

const OPERATION_FILES = ["overtable/operations.ts", "overtable/operations.mts", "overtable/operations.mjs", "overtable/operations.js"];
const OPERATION_MARK = "overtable.operation.v1";
const TOP_KEYS = ["base", "template", "rules", "tests"];
const TEST_KEYS = ["name", "given", "expect", "by"];

async function call<T>(ctx: RulesContext, method: "GET" | "POST", path: string, body?: unknown): Promise<{ status: number; body: T & { error?: string; code?: string } }> {
  if (!ctx.token) throw new RulesCliError("No token: set OVERTABLE_TOKEN to a console token made on Inbound, under Edit as a file (read for pull, diff and test; write for push).", 2);
  const res = await ctx.transport({
    method,
    url: `${ctx.relayUrl.replace(/\/$/, "")}${path}`,
    headers: { authorization: `Bearer ${ctx.token}`, accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  let parsed: T & { error?: string; code?: string };
  try {
    parsed = JSON.parse(res.body) as T & { error?: string; code?: string };
  } catch {
    throw new RulesCliError(`The relay answered ${res.status} with no JSON. Is ${ctx.relayUrl} an Overtable relay?`);
  }
  return { status: res.status, body: parsed };
}

function fail(res: { status: number; body: { error?: string; code?: string } }): never {
  throw new RulesCliError(`${res.body.error ?? `HTTP ${res.status}`}${res.body.code ? ` (${res.body.code})` : ""}`);
}

interface RulesFile {
  base: string;
  template?: string | null;
  rules: Array<Record<string, unknown>>;
  tests?: Array<Record<string, unknown>>;
}

function readFile(ctx: RulesContext): RulesFile {
  const path = resolve(ctx.cwd, ctx.file);
  if (!existsSync(path)) throw new RulesCliError(`No ${ctx.file}: run overtable pull first.`, 2);
  let doc: YamlValue;
  try {
    doc = parseYaml(readFileSync(path, "utf8"));
  } catch (err) {
    throw new RulesCliError(`${ctx.file}: ${err instanceof YamlError ? err.message : String(err)}`, 2);
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) throw new RulesCliError(`${ctx.file}: expected base, rules and tests at the top`, 2);
  const d = doc as Record<string, YamlValue>;
  // A key the file does not know (rule: for rules:) is refused, never ignored: an ignored rules key would empty your rules.
  const unknown = Object.keys(d).filter((k) => !TOP_KEYS.includes(k));
  if (unknown.length > 0) throw new RulesCliError(`${ctx.file}: unknown key${unknown.length === 1 ? "" : "s"} ${unknown.join(", ")} at the top (known: ${TOP_KEYS.join(", ")})`, 2);
  if (typeof d.base !== "string") throw new RulesCliError(`${ctx.file}: base is missing: run overtable pull`, 2);
  if (!("rules" in d) || d.rules === null) throw new RulesCliError(`${ctx.file}: rules is missing; write rules: [] to mean no rule`, 2);
  const rules = d.rules;
  if (!Array.isArray(rules) || rules.some((r) => !r || typeof r !== "object" || Array.isArray(r))) throw new RulesCliError(`${ctx.file}: rules is a list of rules`, 2);
  const tests = d.tests ?? undefined;
  if (tests !== undefined && tests !== null && !Array.isArray(tests)) throw new RulesCliError(`${ctx.file}: tests is a list`, 2);
  if (Array.isArray(tests)) {
    for (const [i, t] of tests.entries()) {
      const c = t as Record<string, YamlValue> | null;
      if (!c || typeof c !== "object" || Array.isArray(c)) throw new RulesCliError(`${ctx.file}: test ${i + 1} is not a test (name, given, expect, by)`, 2);
      const extra = Object.keys(c).filter((k) => !TEST_KEYS.includes(k));
      if (extra.length > 0) throw new RulesCliError(`${ctx.file}: test ${typeof c.name === "string" ? c.name : i + 1}: unknown key ${extra.join(", ")} (known: ${TEST_KEYS.join(", ")})`, 2);
      // A test that expects nothing checks nothing: refused, never counted as passed.
      if (typeof c.expect !== "string") throw new RulesCliError(`${ctx.file}: test ${typeof c.name === "string" ? c.name : i + 1} has no expect (allow, deny or escalate)`, 2);
    }
  }
  // The file names the operation `operation`; the relay accepts it as is.
  return { base: d.base, template: typeof d.template === "string" ? d.template : null, rules: rules as Array<Record<string, unknown>>, ...(Array.isArray(tests) ? { tests: tests as Array<Record<string, unknown>> } : {}) };
}

function changeLine(c: Change): string {
  const sign = c.kind === "added" ? "+" : c.kind === "removed" ? "-" : c.kind === "enforced" ? "!" : "~";
  const effect = c.effect === "widens" ? "widens: waits for your approval" : c.effect === "tightens" ? "tightens" : "decides nothing";
  return `  ${sign} ${c.id}${c.title ? ` (${c.title})` : ""}: ${c.kind}, ${effect}`;
}

/** The short commit of the file, for the console's "from overtable/rules.yaml at 4f2a91c". */
function commitOf(cwd: string): string | null {
  try {
    const sha = execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd, stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
    return /^[0-9a-f]{4,40}$/.test(sha) ? sha : null;
  } catch {
    return null;
  }
}

/**
 * The rules the file changed since its base (added, changed or removed), whoever changed the console
 * meanwhile: what a pull would lose. The relay says them (`fileEdits` of the diff route), so a rule
 * the console also changed still counts as the file's own edit. null when the file cannot be
 * compared (unreadable, a base the relay refuses or does not know).
 */
async function unpushed(ctx: RulesContext): Promise<{ lost: Change[]; notApproved: boolean } | null> {
  let file: RulesFile;
  try {
    file = readFile(ctx);
  } catch {
    return null;
  }
  const res = await call<{ changes: Change[]; fileEdits?: string[] | null; notApproved?: string[] }>(ctx, "POST", "/app/api/rules/diff", { base: file.base, template: file.template, rules: file.rules });
  if (res.status !== 200 || !Array.isArray(res.body.fileEdits)) return null;
  const said = new Map(res.body.changes.map((c) => [c.id, c]));
  // A version pushed from this file that was not approved (denied, or expired) is no edit to keep: the relay leaves it out of fileEdits.
  return { lost: res.body.fileEdits.map((id) => said.get(id) ?? { id, kind: "changed", effect: "neutral", title: null }), notApproved: Array.isArray(res.body.notApproved) && res.body.notApproved.length > 0 };
}

/** Whether something is at this path, a link included (a dangling link too): never followed. */
function present(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * The rules file is written only as a plain file of the project: a symbolic link at the file, or at
 * a folder between the project and it, is refused, so a checkout cannot point a pull or a push at a
 * file elsewhere on the machine (review of #598, low 3).
 */
function assertNoLink(ctx: Pick<RulesContext, "cwd" | "file">, path: string): void {
  const rel = relative(ctx.cwd, path);
  const inside = rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
  const steps = inside ? rel.split(sep).map((_, i, all) => resolve(ctx.cwd, ...all.slice(0, i + 1))) : [dirname(path), path];
  for (const step of steps) {
    let link = false;
    try {
      link = lstatSync(step).isSymbolicLink();
    } catch {
      // Not there yet: nothing to follow.
    }
    if (link) throw new RulesCliError(`${relative(ctx.cwd, step) || step} is a symbolic link: overtable writes ${ctx.file} only as a plain file. Replace the link with the file itself.`, 2);
  }
}

/**
 * Writes beside the file, then renames over it: the write never goes through a link. The temporary
 * name is random and removed whatever happens, so a failed write leaves nothing behind and a file
 * left by another run never stops this one (review of #607, low 2). The file keeps its mode.
 */
export function writeRules(ctx: Pick<RulesContext, "cwd" | "file">, path: string, text: string): void {
  assertNoLink(ctx, path);
  const tmp = `${path}.tmp-${randomBytes(6).toString("hex")}`;
  let mode: number | undefined;
  try {
    mode = statSync(path).mode & 0o777;
  } catch {
    // A new file: the default mode.
  }
  try {
    writeFileSync(tmp, text, { flag: "wx", ...(mode === undefined ? {} : { mode }) });
    renameSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
}

/** The first free backup name: rules.yaml.bak, then rules.yaml.bak.1, .bak.2: a second --force never overwrites the first backup. */
function backupPath(path: string): string {
  if (!present(`${path}.bak`)) return `${path}.bak`;
  for (let i = 1; ; i++) if (!present(`${path}.bak.${i}`)) return `${path}.bak.${i}`;
}

export async function pull(ctx: RulesContext, expand: boolean, force = false): Promise<number> {
  const path = resolve(ctx.cwd, ctx.file);
  assertNoLink(ctx, path);
  // The relay first (rules-file-panel-fixes, Grok's finding 2): a revoked or unknown token always gets the
  // relay's own sentence, whatever the local file, never a word about comparing it.
  const res = await call<{ base: string; yaml: string; file: { rules: unknown[] } }>(ctx, "GET", `/app/api/rules/pull${expand ? "?expand=1" : ""}`);
  if (res.status !== 200) fail(res);
  let notApproved = false;
  if (existsSync(path)) {
    // A pull never drops your unpushed edits silently: refused, or kept in a .bak with --force.
    const found = await unpushed(ctx);
    const lost = found?.lost ?? null;
    notApproved = found?.notApproved ?? false;
    if (lost === null || lost.length > 0) {
      if (!force) {
        if (lost === null) ctx.out(`${ctx.file} cannot be compared with the console (unreadable, or its base is refused).`);
        else {
          ctx.out(`Not pulled: ${ctx.file} has ${lost.length} change${lost.length === 1 ? "" : "s"} not pushed, which a pull would drop:`);
          for (const c of lost) ctx.out(changeLine(c));
        }
        ctx.out("Push them first, or pull --force to replace the file (the old one is kept as a .bak).");
        return 1;
      }
      const backup = backupPath(path);
      // COPYFILE_EXCL: never onto something already there, a link included.
      copyFileSync(path, backup, constants.COPYFILE_EXCL);
      ctx.out(`Your old ${ctx.file} is kept as ${ctx.file}${backup.slice(path.length)}.`);
    }
  }
  // Your tests stay: pull writes the rules, never your expectations.
  let tests: unknown[] = [];
  if (existsSync(path)) {
    try {
      const old = parseYaml(readFileSync(path, "utf8")) as Record<string, YamlValue> | null;
      if (old && Array.isArray(old.tests)) tests = old.tests;
    } catch {
      // An unreadable file is replaced: its tests cannot be read either. Say so.
      ctx.out(`${ctx.file} could not be read; its tests are not kept.`);
    }
  }
  mkdirSync(dirname(path), { recursive: true });
  const yaml = res.body.yaml + (tests.length > 0 ? `tests:\n${tests.map((t) => `  - ${JSON.stringify(t)}`).join("\n")}\n` : "");
  writeRules(ctx, path, yaml);
  if (notApproved) ctx.out("Your last version was not approved. This file now holds your rules in force.");
  ctx.out(`Pulled ${res.body.base}: ${res.body.file.rules.length} rule${res.body.file.rules.length === 1 ? "" : "s"} into ${ctx.file}${tests.length ? `, your ${tests.length} test${tests.length === 1 ? "" : "s"} kept` : ""}.`);
  return 0;
}

/** Exit code 1 with --exit-code when the file differs from the state in force (for CI). */
export async function diff(ctx: RulesContext, exitCode: boolean): Promise<number> {
  const file = readFile(ctx);
  const res = await call<{ base: string; current: string; consoleAhead: Change[]; changes: Change[] }>(ctx, "POST", "/app/api/rules/diff", { base: file.base, template: file.template, rules: file.rules });
  if (res.status !== 200) fail(res);
  const { consoleAhead, changes, current } = res.body;
  if (consoleAhead.length > 0) {
    ctx.out(`The console is ${consoleAhead.length} rule${consoleAhead.length === 1 ? "" : "s"} ahead of ${ctx.file} (${file.base}, the console is at ${current}). Run overtable pull before you push.`);
    for (const c of consoleAhead) ctx.out(changeLine(c));
  }
  if (changes.length === 0) ctx.out(`No change: ${ctx.file} says what is in force.`);
  else {
    ctx.out(`A push would change ${changes.length} rule${changes.length === 1 ? "" : "s"}:`);
    for (const c of changes) ctx.out(changeLine(c));
  }
  return exitCode && (changes.length > 0 || consoleAhead.length > 0) ? 1 : 0;
}

/** Exit code 1 when a test fails: it runs in CI. Evaluate only: nothing is saved, sent or woken. */
export async function test(ctx: RulesContext): Promise<number> {
  const file = readFile(ctx);
  const tests = file.tests ?? [];
  if (tests.length === 0) {
    ctx.out(`No tests in ${ctx.file}: add a tests list (name, given, expect, by).`);
    return 0;
  }
  if (tests.length > 50) throw new RulesCliError("At most 50 tests in one run", 2);
  const res = await call<{ results: Array<{ name: string; outcome: string; rule: { id: string; title: string }; refusedBeforeRules: string | null; pass: boolean | null }>; passed: number; failed: number }>(ctx, "POST", "/app/api/evaluate", {
    rules: file.rules,
    cases: tests,
  });
  if (res.status !== 200) fail(res);
  for (const [i, r] of res.body.results.entries()) {
    const want = tests[i] as { expect?: string; by?: string };
    const got = r.refusedBeforeRules ? `deny before any rule (${r.refusedBeforeRules})` : `${r.outcome} by ${r.rule.id}`;
    // pass null: the relay found nothing to compare; counted as a failure, never as a pass.
    ctx.out(r.pass !== true ? `FAIL ${r.name}: expected ${want.expect}${want.by ? ` by ${want.by}` : ""}, got ${got}` : `ok   ${r.name}: ${got}`);
  }
  const failed = res.body.results.filter((r) => r.pass !== true).length;
  ctx.out(`${res.body.results.length - failed} passed, ${failed} failed.`);
  return failed > 0 ? 1 : 0;
}

/** The definitions exported by overtable/operations.(ts|mjs|js), evaluated here, on your machine. */
async function operations(ctx: RulesContext): Promise<{ path: string; defs: unknown[] } | null> {
  const found = OPERATION_FILES.map((f) => resolve(ctx.cwd, f)).find((p) => existsSync(p));
  if (!found) return null;
  let mod: Record<string, unknown>;
  try {
    mod = (await import(pathToFileURL(found).href)) as Record<string, unknown>;
  } catch (err) {
    const hint = found.endsWith(".ts") ? " A .ts file needs Node 22.18 or later (type stripping); otherwise compile it to overtable/operations.js." : "";
    throw new RulesCliError(`${found}: ${err instanceof Error ? err.message : String(err)}.${hint}`, 2);
  }
  const defs = Object.values(mod)
    .filter((v) => !!v && typeof v === "object" && (v as { kind?: unknown }).kind === OPERATION_MARK)
    .map((v) => {
      const { kind: _k, ...def } = v as Record<string, unknown>;
      return def;
    });
  return { path: found, defs };
}

export async function push(ctx: RulesContext, force: boolean): Promise<number> {
  const filePath = resolve(ctx.cwd, ctx.file);
  // Checked before anything is sent: the new base is written back into the file.
  assertNoLink(ctx, filePath);
  const file = readFile(ctx);
  const ref = commitOf(ctx.cwd);
  const ops = await operations(ctx);
  if (ops && ops.defs.length > 0) {
    const res = await call<{ added: string[]; changed: string[]; unchanged: string[]; problems: Array<{ name: string; path: string; message: string }> }>(ctx, "POST", "/app/api/operations", { operations: ops.defs, ...(ref ? { ref } : {}) });
    if (res.status === 400 && Array.isArray(res.body.problems)) {
      ctx.out(`Not pushed: ${ops.path} has a definition the relay refuses.`);
      for (const p of res.body.problems) ctx.out(`  ${p.name} ${p.path}: ${p.message}`);
      return 1;
    }
    if (res.status !== 200) fail(res);
    const { added, changed } = res.body;
    ctx.out(added.length + changed.length === 0 ? "Methods: no change." : `Methods: ${[...added.map((n) => `${n} added`), ...changed.map((n) => `${n} new version`)].join(", ")}.`);
  }
  if (force) {
    // --force replaces what the console changed since the file's base: say what, before it goes (review of #598, low 4).
    const ahead = await call<{ consoleAhead: Change[] }>(ctx, "POST", "/app/api/rules/diff", { base: file.base, template: file.template, rules: file.rules });
    if (ahead.status === 200 && ahead.body.consoleAhead.length > 0) {
      ctx.out(`--force replaces ${ahead.body.consoleAhead.length} change${ahead.body.consoleAhead.length === 1 ? "" : "s"} made in the console since ${file.base}:`);
      for (const c of ahead.body.consoleAhead) ctx.out(changeLine(c));
      ctx.out("The console keeps its revisions: the one before this push stays in its history.");
    }
  }
  const res = await call<{ status: string; base: string; applied: Change[]; waiting: Change[]; confirmAt?: string; consoleAhead?: Change[]; notes?: string[] }>(ctx, "POST", "/app/api/rules/push", {
    base: file.base,
    template: file.template,
    rules: file.rules,
    ...(ref ? { ref } : {}),
    ...(force ? { force: true } : {}),
  });
  if (res.status === 409 && res.body.code === "console_ahead") {
    ctx.out(res.body.error ?? "Not pushed: the console is ahead of this file.");
    for (const c of res.body.consoleAhead ?? []) ctx.out(changeLine(c));
    ctx.out("Run overtable pull, then push again (or push --force to replace the console's rules; what widens still waits for your approval).");
    return 1;
  }
  if (res.status !== 200) fail(res);
  const { status, applied, waiting, base } = res.body;
  // The next push starts from the revision this one made.
  // A quoted key and a comment on the line are kept.
  writeRules(ctx, filePath, readFileSync(filePath, "utf8").replace(/^(["']?)base\1:[ \t]*[^#\n]*?([ \t]+#.*)?$/m, (_m, _q, comment: string | undefined) => `base: ${base}${comment ?? ""}`));
  if (status === "unchanged") ctx.out(`No change: the console already says what ${ctx.file} says (${base}).`);
  for (const c of applied) ctx.out(changeLine(c));
  // A rule kept as it is stored, in a shape refused when written now: said, never a reason to stop the push.
  for (const note of res.body.notes ?? []) ctx.out(note);
  if (status === "applied") ctx.out(`Pushed: ${applied.length} change${applied.length === 1 ? "" : "s"} in force (${base}).`);
  if (status === "needs_confirmation") {
    for (const c of waiting) ctx.out(changeLine(c));
    ctx.out(`${waiting.length} change${waiting.length === 1 ? "" : "s"} widen${waiting.length === 1 ? "s" : ""}: ${waiting.length === 1 ? "it waits" : "they wait"} for your approval in Approvals${res.body.confirmAt ? ` (${res.body.confirmAt})` : ""}. Until then nothing of ${waiting.length === 1 ? "it" : "them"} applies.`);
    // Not done until the owner confirms: CI reads exit code 3, never a plain success.
    return 3;
  }
  return 0;
}
