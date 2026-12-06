#!/usr/bin/env node
// The release dry run (docs/publishing.md): what the release workflow does before it publishes, without
// publishing. For every package of scripts/publish/packages.json:
//   1. stage it (scripts/publish/build.mjs) and `npm pack` it;
//   2. install the tarball, with the tarballs of its sibling packages, in an empty folder outside the repository;
//   3. run every quickstart of its README as installed (the blocks after `<!-- quickstart -->`), word for word,
//      against a throwaway local relay (scripts/publish/local-relay.mjs), with OVERTABLE_URL and
//      OVERTABLE_API_KEY set and HOME in the temporary folder;
//   4. import every package from a TypeScript file and compile it (strict, NodeNext, lib check on).
//
//   node scripts/publish/dry-run.mjs                     build everything, then check
//   node scripts/publish/dry-run.mjs --skip-tsc          the workspaces' dist/ is already built: stage only
//   node scripts/publish/dry-run.mjs --skip-build        the workspaces' dist/ and .publish/ are already built
//   node scripts/publish/dry-run.mjs --version 0.2.0     stage another version
//   node scripts/publish/dry-run.mjs --keep              keep the temporary folder, print its path
//   node scripts/publish/dry-run.mjs --no-relay          no local relay and no quickstarts: pack, install outside the
//                                                        checkout and type-check only. The public repository of the
//                                                        packages has no relay; the quickstarts ran here before the copy
//   node scripts/publish/dry-run.mjs --from-registry     the weekly check: install from the npm registry instead of the
//                                                        tarballs, at the exact version of packages.json (never a tag
//                                                        or a range), with no install script; npm's signatures and
//                                                        attestations and each package's provenance must verify before
//                                                        any quickstart runs
//     --from-registry --install-only <dir>               its first half: install, verify and type-check into <dir>;
//                                                        runs nothing of the packages
//     --from-registry --quickstarts-only <dir>           its second half: the local relay and the quickstarts on what
//                                                        the first half verified in <dir>; needs no network
//
// Third-party dependencies come from the npm registry, within the ranges the packages declare; the packages
// themselves only from the tarballs (or, with --from-registry, only at that exact version).
// Exit code 0 only when every package packed, installed and ran every quickstart.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { OUT, loadConfig, publishedNames, versionOf } from "./build.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

/** The quickstart blocks of a README: the fenced block right after each `<!-- quickstart -->` line. */
export function quickstarts(readme) {
  const blocks = [];
  const re = /<!--\s*quickstart\s*-->\s*\n```(\w+)[^\n]*\n([\s\S]*?)\n```/g;
  for (const m of readme.matchAll(re)) blocks.push({ lang: m[1], code: m[2] });
  return blocks;
}

const REGISTRY = "https://registry.npmjs.org/";
const PROVENANCE = "https://slsa.dev/provenance/v1";
const RELEASE_WORKFLOW = ".github/workflows/release-packages.yml";

/**
 * What the weekly check installs: every package at its exact version in packages.json (its own, else the
 * top-level one), never a tag or a range.
 */
export function registrySpecs(config) {
  return Object.fromEntries(
    config.packages.filter(isReleased).map((p) => {
      const v = versionOf(config, p);
      if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(v ?? "")) throw new Error(`packages.json holds no exact version for ${p.name}: ${v}`);
      return [p.name, `${p.name}@${v}`];
    }),
  );
}

/**
 * A package that is on npm: every one but those marked `released: false` in packages.json. The weekly check
 * (--from-registry) installs and verifies only these; the release pull request of a package removes its marker.
 */
export const isReleased = (pkg) => pkg.released !== false;

/** A package whose README has a quickstart to run: every one but those marked `quickstart: false`. */
export const hasQuickstart = (pkg) => pkg.quickstart !== false;

/** What a set of versions reads as, in a log line or the verified marker: one per package. */
const versionsOf = (config) => config.packages.map((p) => `${p.name}@${versionOf(config, p)}`).join(" ");

/**
 * What is wrong with the provenance statement of an installed package, or null: it must be about this name,
 * version and tarball (the lockfile's integrity), built by the release workflow on main of the public
 * repository of packages.json. The statement's signature is what `npm audit signatures` verifies.
 */
export function provenanceProblem(statement, { name, version, integrity, repository }) {
  if (!integrity?.startsWith("sha512-")) return "the lockfile holds no sha512 integrity for it";
  const sha512 = Buffer.from(integrity.slice("sha512-".length), "base64").toString("hex");
  const purl = `pkg:npm/${name.replace(/^@/, "%40")}@${version}`;
  if (!statement?.subject?.some((s) => s.name === purl && s.digest?.sha512 === sha512)) return `its provenance is not about the installed tarball of ${name}@${version}`;
  const built = statement.predicate?.buildDefinition?.externalParameters?.workflow;
  if (built?.repository !== repository || built?.path !== RELEASE_WORKFLOW || built?.ref !== "refs/heads/main")
    return `its provenance names ${built?.repository} ${built?.path} ${built?.ref}, not ${repository} ${RELEASE_WORKFLOW} refs/heads/main`;
  return null;
}

async function getJson(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${url}`);
  return res.json();
}

/**
 * Verifies an install from the registry, in its folder: npm's registry signatures and attestations of
 * everything installed (`npm audit signatures`), then, for each package of packages.json found in the lockfile,
 * the exact version and a provenance statement for that tarball. Returns the problems, one line each.
 */
async function verifyRegistryInstall(dir, config, env) {
  const audit = run("npm", ["audit", "signatures", `--registry=${REGISTRY}`], { cwd: dir, env });
  if (audit.code !== 0) return [`npm audit signatures failed:\n${indent(audit.out)}`];
  console.log(indent(audit.out));
  const locked = JSON.parse(readFileSync(join(dir, "package-lock.json"), "utf8")).packages;
  const ours = new Set(config.packages.map((p) => p.name));
  const problems = [];
  let checked = 0;
  for (const [path, entry] of Object.entries(locked)) {
    const name = path.slice(path.lastIndexOf("node_modules/") + "node_modules/".length);
    if (!path || !ours.has(name)) continue;
    checked += 1;
    const want = versionOf(config, config.packages.find((p) => p.name === name));
    if (entry.version !== want) {
      problems.push(`${name}: installed ${entry.version}, packages.json says ${want}`);
      continue;
    }
    try {
      // npm audit signatures verifies the attestations the registry lists; a package that lists none passes it,
      // so the presence of a provenance is required here.
      const meta = await getJson(`${REGISTRY}${name}/${entry.version}`);
      const attestations = meta.dist?.attestations;
      if (attestations?.provenance?.predicateType !== PROVENANCE || !attestations.url?.startsWith(REGISTRY)) {
        problems.push(`${name}@${entry.version}: the registry lists no provenance`);
        continue;
      }
      const found = (await getJson(attestations.url)).attestations.find((a) => a.predicateType === PROVENANCE);
      const statement = found && JSON.parse(Buffer.from(found.bundle.dsseEnvelope.payload, "base64").toString("utf8"));
      const problem = provenanceProblem(statement, { name, version: entry.version, integrity: entry.integrity, repository: config.repository });
      if (problem) problems.push(`${name}@${entry.version}: ${problem}`);
    } catch (error) {
      problems.push(`${name}@${entry.version}: its provenance could not be read: ${error.message}`);
    }
  }
  if (checked === 0) problems.push("the lockfile holds none of the packages of packages.json");
  return problems;
}

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, ...opts });
  return { code: r.status ?? 1, out: `${r.stdout ?? ""}${r.stderr ?? ""}${r.error ? String(r.error) : ""}` };
}

function indent(text) {
  return text
    .trimEnd()
    .split("\n")
    .map((l) => `    ${l}`)
    .join("\n");
}

async function startRelay(work) {
  const state = join(work, "relay.json");
  const child = spawn(process.execPath, [join(ROOT, "scripts/publish/local-relay.mjs"), state], {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, NODE_ENV: "test" },
  });
  let log = "";
  child.stdout.on("data", (d) => (log += d));
  child.stderr.on("data", (d) => (log += d));
  for (let i = 0; i < 120 && !existsSync(state); i += 1) {
    if (child.exitCode !== null) break;
    await new Promise((r) => setTimeout(r, 500));
  }
  if (!existsSync(state)) {
    child.kill("SIGTERM");
    throw new Error(`the local relay did not start:\n${log}`);
  }
  await new Promise((r) => setTimeout(r, 200)); // the file is written in one call; let it land
  return { child, ...JSON.parse(readFileSync(state, "utf8")) };
}

async function main(argv) {
  let build = true;
  let tsc = true;
  let keep = false;
  let version;
  let registry = false;
  let relayRun = true;
  let installOnly = null;
  let quickstartsOnly = null;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--skip-build") build = false;
    else if (argv[i] === "--skip-tsc") tsc = false;
    else if (argv[i] === "--from-registry") registry = true; // takes no value: the version is packages.json's
    else if (argv[i] === "--install-only") installOnly = resolve(argv[++i] ?? "");
    else if (argv[i] === "--quickstarts-only") quickstartsOnly = resolve(argv[++i] ?? "");
    else if (argv[i] === "--keep") keep = true;
    else if (argv[i] === "--no-relay") relayRun = false;
    else if (argv[i] === "--version") version = argv[++i];
    else throw new Error(`unknown argument ${argv[i]}`);
  }
  const loaded = loadConfig();
  // From the registry, only the packages on npm: a name marked released: false is not there to install.
  const skipped = argv.includes("--from-registry") ? loaded.packages.filter((p) => !isReleased(p)) : [];
  const config = { ...loaded, packages: loaded.packages.filter((p) => !skipped.includes(p)) };
  if (skipped.length) console.log(`not on npm (released: false in packages.json), skipped: ${skipped.map((p) => p.name).join(", ")}`);
  const names = publishedNames(config);
  if (registry && version) throw new Error("--from-registry installs the version of packages.json: no --version");
  const published = registry ? registrySpecs(config) : null;
  const phaseDir = installOnly ?? quickstartsOnly;
  if (phaseDir) {
    if (!registry || (installOnly && quickstartsOnly)) throw new Error("--install-only and --quickstarts-only are the two halves of --from-registry: one at a time");
    build = false;
    if (installOnly) relayRun = false;
  }
  const registryArgs = ["--save-exact", "--ignore-scripts", `--registry=${REGISTRY}`];

  if (build && tsc) {
    // The packages, and what the local relay needs: relay and conformance (its in-process bootstrap). Every
    // workspace in dependency order, as copy-packages builds: the relay needs connector-kit and connectors first.
    const tsc = relayRun
      ? run("bash", [join(ROOT, "scripts/ci/build.sh"), "--no-scripts"], { cwd: ROOT, stdio: "inherit", env: { ...process.env, OVERTABLE_TSC: "5" } })
      : run(process.execPath, [join(ROOT, "scripts/publish/build.mjs"), ...(version ? ["--version", version] : [])], { cwd: ROOT, stdio: "inherit" });
    if (tsc.code !== 0) throw new Error("tsc build failed");
  }
  if (build && !registry && (relayRun || !tsc)) {
    const staged = run(process.execPath, [join(ROOT, "scripts/publish/build.mjs"), "--skip-tsc", ...(version ? ["--version", version] : [])], { cwd: ROOT, stdio: "inherit" });
    if (staged.code !== 0) throw new Error("staging failed");
  }

  const base = process.env.RUNNER_TEMP || tmpdir();
  const work = phaseDir ?? mkdtempSync(join(base, "overtable-dry-run-"));
  if (!relative(ROOT, work).startsWith("..")) throw new Error(`the dry run folder ${work} is inside the repository`);
  mkdirSync(work, { recursive: true });
  // Written by --install-only when everything verified; --quickstarts-only runs nothing without it.
  const verified = join(work, "verified.json");
  if (installOnly) rmSync(verified, { force: true });
  if (quickstartsOnly && (!existsSync(verified) || JSON.parse(readFileSync(verified, "utf8")).version !== versionsOf(config)))
    throw new Error(`${work} holds no verified install of ${versionsOf(config)}: run --from-registry --install-only first`);
  const tarballs = join(work, "tarballs");
  mkdirSync(tarballs, { recursive: true });

  const results = [];
  const tarballOf = {};
  for (const pkg of registry ? [] : config.packages) {
    const packed = run("npm", ["pack", "--json", "--pack-destination", tarballs], { cwd: join(OUT, pkg.workspace) });
    if (packed.code !== 0) {
      results.push({ name: pkg.name, ok: false, detail: `npm pack failed:\n${indent(packed.out)}` });
      continue;
    }
    const info = JSON.parse(packed.out.slice(packed.out.indexOf("[")))[0];
    tarballOf[pkg.name] = join(tarballs, info.filename);
    console.log(`packed ${info.id}: ${info.entryCount} files, ${(info.size / 1024).toFixed(1)} kB (${info.files.map((f) => f.path).join(", ")})`);
  }

  const relay = relayRun ? await startRelay(work) : null;
  if (relay) console.log(`local relay on ${relay.url}`);
  else console.log("no local relay: install and type-check only");
  try {
    for (const pkg of config.packages) {
      if (!registry && !tarballOf[pkg.name]) continue;
      const dir = join(work, pkg.workspace);
      const home = join(dir, "home");
      mkdirSync(home, { recursive: true });
      if (!quickstartsOnly) {
        writeFileSync(join(dir, "package.json"), `${JSON.stringify({ name: `dry-run-${pkg.workspace}`, private: true, type: "module" }, null, 2)}\n`);
        // The package and its siblings from the tarballs (none of them is on the registry before the first
        // publication), or, for the weekly check, the package and its siblings from the registry at the exact version.
        const wanted = [pkg.name, ...pkg.dependencies.filter((d) => names[d]).map((d) => names[d])];
        const specs = wanted.map((name) => (registry ? published[name] : tarballOf[name]));
        const install = run("npm", ["install", "--no-audit", "--no-fund", ...(registry ? registryArgs : ["--no-package-lock"]), ...specs], { cwd: dir, env: { ...process.env, HOME: home } });
        if (install.code !== 0) {
          results.push({ name: pkg.name, ok: false, detail: `npm install failed:\n${indent(install.out)}` });
          continue;
        }
        // Nothing installed from the registry runs before it verifies.
        const problems = registry ? await verifyRegistryInstall(dir, config, { ...process.env, HOME: home }) : [];
        if (problems.length > 0) {
          results.push({ name: pkg.name, ok: false, detail: indent(problems.join("\n")) });
          continue;
        }
      }
      const readme = readFileSync(join(dir, "node_modules", ...pkg.name.split("/"), "README.md"), "utf8");
      const blocks = quickstarts(readme);
      if (!hasQuickstart(pkg)) {
        // Installed by `npx overtable connect` or run inside a harness: the install outside the checkout is the check.
        results.push({ name: pkg.name, ok: blocks.length === 0, detail: blocks.length === 0 ? "  installed outside the checkout; no quickstart (quickstart: false in packages.json)" : "its README has a quickstart, and packages.json says quickstart: false" });
        continue;
      }
      if (!relay) {
        results.push({ name: pkg.name, ok: blocks.length > 0, detail: blocks.length > 0 ? `  installed outside the checkout; ${blocks.length} quickstart(s) not run (${installOnly ? "--install-only" : "--no-relay"})` : "its README has no quickstart" });
        continue;
      }
      if (blocks.length === 0) {
        results.push({ name: pkg.name, ok: false, detail: "its README has no quickstart" });
        continue;
      }
      const env = {
        PATH: process.env.PATH,
        HOME: home,
        CODEX_HOME: join(home, ".codex"),
        OVERTABLE_URL: relay.url,
        OVERTABLE_API_KEY: relay.apiKey,
        LANG: "en_US.UTF-8",
        npm_config_update_notifier: "false",
        // From the registry: npx in a quickstart runs what was installed and verified, and fetches nothing else.
        ...(registry ? { npm_config_offline: "true" } : {}),
      };
      const lines = [];
      let ok = true;
      blocks.forEach((block, i) => {
        let r;
        if (block.lang === "sh" || block.lang === "bash") {
          r = run("bash", ["-eo", "pipefail", "-c", block.code], { cwd: dir, env, timeout: 120_000 });
        } else if (block.lang === "js" || block.lang === "ts" || block.lang === "mjs") {
          const file = join(dir, `quickstart-${i + 1}.mjs`);
          writeFileSync(file, `${block.code}\n`);
          r = run(process.execPath, [file], { cwd: dir, env, timeout: 120_000 });
        } else {
          r = { code: 1, out: `a quickstart in ${block.lang} cannot run here` };
        }
        // Never print the bot's key, whatever a quickstart echoes.
        const out = r.out.replaceAll(relay.apiKey, "<api key>");
        ok &&= r.code === 0;
        lines.push(`  quickstart ${i + 1} (${block.lang}): ${r.code === 0 ? "ok" : `exit ${r.code}`}\n${indent(out || "(no output)")}`);
      });
      results.push({ name: pkg.name, ok, detail: lines.join("\n") });
    }
  } finally {
    relay?.child.kill("SIGTERM");
  }

  // Types: every package imported by name from a TypeScript file, compiled with the repository's tsc in strict
  // NodeNext mode without skipLibCheck, so the bundled .d.ts files are checked too.
  if (!quickstartsOnly) {
    const dir = join(work, "types");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "package.json"), `${JSON.stringify({ name: "dry-run-types", private: true, type: "module" }, null, 2)}\n`);
    const specs = registry ? Object.values(published) : config.packages.map((p) => tarballOf[p.name]).filter(Boolean);
    // From the registry, @types/node at the version this repository's lockfile holds.
    const nodeTypes = registry ? JSON.parse(readFileSync(join(ROOT, "package-lock.json"), "utf8")).packages["node_modules/@types/node"].version : "22";
    const env = { ...process.env, HOME: join(dir, "home") };
    let install = run("npm", ["install", "--no-audit", "--no-fund", ...(registry ? registryArgs : ["--no-package-lock"]), ...specs, `@types/node@${nodeTypes}`], { cwd: dir, env });
    if (registry && install.code === 0) {
      const problems = await verifyRegistryInstall(dir, config, env);
      if (problems.length > 0) install = { code: 1, out: problems.join("\n") };
    }
    // Only the packages that ship types: a plugin, a Python folder or an n8n node is not imported from TypeScript.
    const typed = config.packages.filter((p) => p.stage !== "workspace" || JSON.parse(readFileSync(join(ROOT, "packages", p.workspace, "package.json"), "utf8")).types);
    const imports = typed.map((p, i) => `import * as p${i} from "${p.name}";`).join("\n");
    writeFileSync(join(dir, "check.ts"), `${imports}\nexport const all = [${typed.map((_, i) => `p${i}`).join(", ")}];\n`);
    const tsc = install.code === 0
      ? run(join(ROOT, "node_modules/.bin/tsc"), ["--noEmit", "--strict", "--module", "nodenext", "--moduleResolution", "nodenext", "--target", "es2022", "--types", "node", "check.ts"], { cwd: dir })
      : install;
    results.push({ name: "types (every package from TypeScript, strict, NodeNext, lib check on)", ok: tsc.code === 0, detail: tsc.code === 0 ? "  tsc: ok" : indent(tsc.out) });
  }

  console.log("");
  for (const r of results) console.log(`${r.ok ? "PASS" : "FAIL"} ${r.name}\n${r.detail}\n`);
  const failed = results.filter((r) => !r.ok).length + config.packages.filter((p) => !results.some((r) => r.name === p.name)).length;
  const how = registry ? `installed from the npm registry (${versionsOf(config)}, signatures and provenance verified)` : "packed, installed outside the repository";
  const ran = quickstartsOnly ? "ran their quickstarts" : relayRun ? "ran their quickstarts and type-check" : `type-check (quickstarts not run: ${installOnly ? "--install-only" : "--no-relay"})`;
  console.log(failed === 0 ? `dry run: ${config.packages.length} of ${config.packages.length} packages ${how}, ${ran}` : `dry run: ${failed} check(s) failed`);
  if (installOnly && failed === 0) writeFileSync(verified, `${JSON.stringify({ version: versionsOf(config) })}\n`);
  if (keep || phaseDir) console.log(`kept ${work}`);
  else rmSync(work, { recursive: true, force: true });
  process.exitCode = failed === 0 ? 0 : 1;
}

const isMain = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) await main(process.argv.slice(2));
