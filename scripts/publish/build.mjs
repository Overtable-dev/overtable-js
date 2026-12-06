#!/usr/bin/env node
// Builds the npm packages of scripts/publish/packages.json into .publish/<workspace>/, ready for
// `npm pack` or `npm publish` (docs/publishing.md). Publishes nothing.
//
//   node scripts/publish/build.mjs                    every package, version from packages.json
//   node scripts/publish/build.mjs --version 0.2.0    every package at that version (a dry run of another version)
//   node scripts/publish/build.mjs --skip-tsc         the workspaces' dist/ is already built
//
// For each package: the workspace's own tsc build, then esbuild bundles its entries with every private
// workspace inlined (@overtable/shared, never @overtable/relay) and its npm dependencies left as imports;
// rollup-plugin-dts does the same for the types. The published package.json is written from packages.json
// and the workspace's dependency ranges. A check then refuses any import the package.json does not declare,
// and any file that is not the bundle, the README, the CHANGELOG, the LICENSE or a declared asset.
//
// A package with `stage: "workspace"` (the plugins, the n8n node, the voice recipes, the people check) ships
// its workspace's own build instead: the folders of the workspace's `files`, as its own build script wrote
// them, under a package.json written from packages.json and the workspace's own fields (openclaw, n8n...).
// `carries` copies a staged package into another one: the CLI ships the two plugins `connect` installs.
// Each package has its own version: its `version` in packages.json, else the top-level one.
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
export const CONFIG_PATH = join(ROOT, "scripts/publish/packages.json");
export const OUT = join(ROOT, ".publish");
const PRIVATE = ["@overtable/shared", "@overtable/relay", "@overtable/conformance"];

export function loadConfig() {
  return JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * What is wrong with a CHANGELOG for a version, or null. Every run needs a section `## <version>`; a real
 * publication (release: true) needs its heading dated, `## <version> (yyyy-mm-dd)`, so a heading that still
 * says "unreleased" never ships in a tarball.
 */
export function changelogProblem(text, version, { release = false } = {}) {
  const heading = text.split("\n").find((line) => new RegExp(`^##\\s+${escapeRe(version)}(\\s|$)`).test(line));
  if (!heading) return `has no section ## ${version}`;
  if (release && !new RegExp(`^##\\s+${escapeRe(version)}\\s+\\((19|20)\\d\\d-\\d\\d-\\d\\d\\)\\s*$`).test(heading.trimEnd()))
    return `heading "${heading.trim()}" is not "## ${version} (yyyy-mm-dd)": date it before a real publication`;
  return null;
}

/** The version a package is published at: its own `version` in packages.json, else the top-level one. */
export function versionOf(config, pkg) {
  return pkg.version ?? config.version;
}

/**
 * The CHANGELOG problems of the packages of packages.json, one line each: every package at its own version
 * (versionOf), or all at `version` when one is given; only the packages named in `only` when it is given.
 */
export function changelogProblems(config, version, options = {}) {
  const only = options.only ? new Set(options.only) : null;
  return config.packages.flatMap((p) => {
    if (only && !only.has(p.name)) return [];
    const path = join(ROOT, "packages", p.workspace, "CHANGELOG.md");
    if (!existsSync(path)) return [`packages/${p.workspace}/CHANGELOG.md is missing`];
    const problem = changelogProblem(readFileSync(path, "utf8"), version ?? versionOf(config, p), options);
    return problem ? [`packages/${p.workspace}/CHANGELOG.md ${problem}`] : [];
  });
}

const readJson = (p) => JSON.parse(readFileSync(p, "utf8"));
const workspaceManifest = (ws) => readJson(join(ROOT, "packages", ws, "package.json"));
const isBuiltin = (id) => id.startsWith("node:") || builtinModules.includes(id.split("/")[0]);
/** The package name of a bare import: "@scope/name/sub" -> "@scope/name", "name/sub" -> "name". */
export const packageOf = (id) => (id.startsWith("@") ? id.split("/").slice(0, 2).join("/") : id.split("/")[0]);

/** Workspace name (as imported in this repo) -> published name, for the packages of the config. */
export function publishedNames(config) {
  return Object.fromEntries(config.packages.map((p) => [workspaceManifest(p.workspace).name, p.name]));
}

/** The fields a package.json written for npm takes from packages.json, whatever the stage. */
function commonFields(config, pkg, version) {
  const repo = config.repository.replace(/\/+$/, "");
  return {
    name: pkg.name,
    version,
    description: pkg.description,
    keywords: pkg.keywords,
    license: config.license,
    author: config.author,
    homepage: config.homepage,
    repository: { type: "git", url: `git+${repo}.git`, directory: `packages/${pkg.workspace}` },
    bugs: { url: config.bugs },
  };
}

/** Fields of a workspace's package.json that only matter in this repository. */
const WORKSPACE_ONLY = new Set(["name", "version", "private", "description", "keywords", "license", "scripts", "devDependencies", "files", "engines", "author", "homepage", "repository", "bugs", "publishConfig"]);

/**
 * The published package.json of a package staged from its workspace: the workspace's own fields that tell a
 * harness or n8n what to load (main, exports, openclaw, n8n...), the rest from packages.json. Such a package
 * declares no dependency: what it needs is in its build.
 */
function workspaceManifestFor(config, pkg, version) {
  const ws = workspaceManifest(pkg.workspace);
  if (ws.name !== pkg.name) throw new Error(`packages/${pkg.workspace}/package.json is named ${ws.name}, packages.json says ${pkg.name}`);
  if (Object.keys(ws.dependencies ?? {}).length || pkg.dependencies.length) throw new Error(`${pkg.name}: a package staged from its workspace ships its build, with no dependency`);
  if (!ws.files?.length) throw new Error(`packages/${pkg.workspace}/package.json has no files list`);
  const own = Object.fromEntries(Object.entries(ws).filter(([k]) => !WORKSPACE_ONLY.has(k) && k !== "dependencies"));
  return {
    ...commonFields(config, pkg, version),
    ...own,
    // npm adds package.json, README and LICENSE by itself, not the CHANGELOG.
    files: [...ws.files, ...(pkg.assets ?? []), "CHANGELOG.md"],
    engines: { node: ">=20" },
    publishConfig: { access: "public", provenance: true },
  };
}

/** The published package.json of one package. */
export function manifestFor(config, pkg, version = versionOf(config, pkg)) {
  if (pkg.stage === "workspace") return workspaceManifestFor(config, pkg, version);
  const ws = workspaceManifest(pkg.workspace);
  const names = publishedNames(config);
  const dependencies = {};
  for (const dep of pkg.dependencies) {
    if (names[dep]) {
      // Packages that depend on each other move together: same version, exact.
      const sibling = config.packages.find((p) => p.name === names[dep]);
      if (versionOf(config, sibling) !== versionOf(config, pkg)) throw new Error(`${pkg.name} depends on ${sibling.name}: give them the same version in packages.json`);
      dependencies[names[dep]] = version;
      continue;
    }
    const range = ws.dependencies?.[dep];
    if (!range) throw new Error(`${pkg.name}: ${dep} is not a dependency of packages/${pkg.workspace}/package.json`);
    dependencies[dep] = range;
  }
  const exports = {};
  for (const key of Object.keys(pkg.entries)) {
    const base = key === "." ? "index" : key.slice(2);
    exports[key] = { types: `./dist/${base}.d.ts`, import: `./dist/${base}.js` };
  }
  if (pkg.jsonSchema) exports["./json-schema/*"] = "./dist/json-schema/*";
  exports["./package.json"] = "./package.json";
  return {
    ...commonFields(config, pkg, version),
    type: "module",
    main: "./dist/index.js",
    types: "./dist/index.d.ts",
    exports,
    ...(pkg.bin ? { bin: Object.fromEntries(Object.entries(pkg.bin).map(([name, src]) => [name, `./dist/${baseName(src)}.js`])) } : {}),
    // npm adds package.json, README and LICENSE by itself, not the CHANGELOG.
    files: ["dist", ...(pkg.assets ?? []), "CHANGELOG.md"],
    sideEffects: Boolean(pkg.bin),
    engines: { node: ">=20" },
    dependencies,
    publishConfig: { access: "public", provenance: true },
  };
}

const baseName = (src) => src.replace(/^src\//, "").replace(/\.ts$/, "");

function walk(dir) {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

/** Bare imports of a bundled file (static, dynamic, re-exports, and `import("x")` types). */
export function importsOf(text) {
  const ids = new Set();
  // Statements at the start of a line, as esbuild and rollup write them: import/export ... from "x", import "x".
  for (const m of text.matchAll(/^\s*(?:import|export)\b[^;"']*?\bfrom\s*["']([^"']+)["']/gm)) ids.add(m[1]);
  for (const m of text.matchAll(/^\s*import\s*["']([^"']+)["']/gm)) ids.add(m[1]);
  // import("x") and require("x"), in code and in types.
  for (const m of text.matchAll(/\b(?:import|require)\(\s*["']([^"']+)["']\s*\)/g)) ids.add(m[1]);
  return [...ids].filter((id) => !id.startsWith(".") && !id.startsWith("/"));
}

/** Problems of a staged package: undeclared or private imports, files that do not belong. */
export function checkStaged(dir, manifest) {
  const problems = [];
  const declared = new Set(Object.keys(manifest.dependencies ?? {}));
  const allowedTop = new Set(["package.json", "README.md", "CHANGELOG.md", "LICENSE", ...manifest.files]);
  for (const f of readdirSync(dir)) if (!allowedTop.has(f)) problems.push(`unexpected file ${f}`);
  for (const file of walk(dir)) {
    const rel = relative(dir, file);
    if (/\.(test|spec)\.|\.map$|(^|\/)src\/|\.tsbuildinfo$|(^|\/)\.env/.test(rel)) problems.push(`private or build file ${rel}`);
    if (!/\.(m?js|d\.ts)$/.test(file)) continue;
    const text = readFileSync(file, "utf8");
    // The JSDoc of the types is what a user reads in the editor: no path to a file of the private repository.
    if (file.endsWith(".d.ts"))
      text.split("\n").forEach((line, i) => {
        if (/\bdocs\/[\w./-]+\.md\b|\bpackages\/(relay|conformance)\//.test(line)) problems.push(`${rel}:${i + 1} names a file of the private repository`);
      });
    for (const id of importsOf(text)) {
      if (isBuiltin(id)) continue;
      const name = packageOf(id);
      if (PRIVATE.includes(name)) problems.push(`${rel} imports the private workspace ${name}`);
      else if (!declared.has(name)) problems.push(`${rel} imports ${id}, not a dependency`);
    }
  }
  for (const f of ["README.md", "CHANGELOG.md", "LICENSE"]) if (!existsSync(join(dir, f))) problems.push(`missing ${f}`);
  // esbuild writes the path of every inlined file as a comment: third-party code needs its notice in the LICENSE.
  const license = existsSync(join(dir, "LICENSE")) ? readFileSync(join(dir, "LICENSE"), "utf8") : "";
  const notices = license.includes(NOTICES_HEADING) ? license.slice(license.indexOf(NOTICES_HEADING)) : "";
  const inlined = new Set();
  for (const file of walk(dir).filter((f) => /\.m?js$/.test(f)))
    for (const m of readFileSync(file, "utf8").matchAll(/^\/\/ (\S+)$/gm)) {
      const pkg = packageDirOf(m[1]);
      if (pkg) inlined.add(pkg.name);
    }
  for (const name of [...inlined].sort()) if (!new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")} \\S+ \\(`, "m").test(notices)) problems.push(`the bundle inlines ${name}, and the LICENSE has no notice for it`);
  return problems;
}

/** The heading of the notices the build appends to a staged LICENSE. */
export const NOTICES_HEADING = "Third-party code bundled in this package";

/** The npm package a bundled file comes from, from its last node_modules folder; null for this repository's own code. */
export function packageDirOf(path) {
  const m = /^(.*\bnode_modules\/)((?:@[^/]+\/)?[^/]+)\//.exec(path.replaceAll("\\", "/"));
  return m ? { name: m[2], dir: `${m[1]}${m[2]}` } : null;
}

/**
 * The third-party packages esbuild inlined (the inputs of its metafile under a node_modules folder), with
 * their licence text: npm's own dependencies stay imports and are not here. Sorted by name.
 */
export function thirdPartyOf(inputs, root) {
  const found = new Map();
  for (const input of inputs) {
    const pkg = packageDirOf(input);
    if (!pkg || found.has(pkg.dir)) continue;
    const dir = resolve(root, pkg.dir);
    const meta = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    const licenseFile = readdirSync(dir).find((f) => /^(licen[cs]e|copying)(\.(md|txt))?$/i.test(f));
    if (!licenseFile) throw new Error(`${meta.name}@${meta.version} is bundled but ships no licence file to copy`);
    found.set(pkg.dir, { name: meta.name, version: meta.version, license: meta.license ?? "see below", text: readFileSync(join(dir, licenseFile), "utf8").trim() });
  }
  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
}

/** What the build appends to the LICENSE of a package that inlines third-party code. Empty when it inlines none. */
export function noticesOf(packages) {
  if (packages.length === 0) return "";
  const parts = packages.map((p) => `${p.name} ${p.version} (${p.license})\n\n${p.text}`);
  return `\n\n${"-".repeat(72)}\n${NOTICES_HEADING}\n\nThe files in dist/ include code of the packages below, each under its own licence:\n\n${parts.join(`\n\n${"-".repeat(72)}\n\n`)}\n`;
}

async function bundle(config, pkg, version, outDir) {
  const { build } = await import("esbuild");
  const { rollup } = await import("rollup");
  const { dts } = await import("rollup-plugin-dts");
  const manifest = manifestFor(config, pkg, version);
  const wsDir = join(ROOT, "packages", pkg.workspace);
  const external = [...Object.keys(manifest.dependencies), ...Object.keys(publishedNames(config))];
  const isExternal = (id) => isBuiltin(id) || external.includes(packageOf(id));

  const entryPoints = Object.fromEntries(
    [...Object.entries(pkg.entries).map(([key, src]) => [key === "." ? "index" : key.slice(2), src]), ...Object.values(pkg.bin ?? {}).map((src) => [baseName(src), src])].map(([name, src]) => [
      name,
      join(wsDir, src),
    ]),
  );
  const result = await build({
    absWorkingDir: ROOT,
    metafile: true,
    entryPoints,
    outdir: join(outDir, "dist"),
    bundle: true,
    splitting: true,
    format: "esm",
    platform: "node",
    target: "node20",
    external: [...external, ...external.map((e) => `${e}/*`)],
    // Private workspaces resolve to their built JS (packages/*/dist) through node_modules, and are inlined.
    legalComments: "none",
    logLevel: "warning",
  });

  for (const key of Object.keys(pkg.entries)) {
    const base = key === "." ? "index" : key.slice(2);
    const input = join(wsDir, "dist", `${base}.d.ts`);
    const bundleDts = await rollup({ input, external: isExternal, plugins: [dts({ respectExternal: true })], onwarn: () => {} });
    await bundleDts.write({ file: join(outDir, "dist", `${base}.d.ts`), format: "es" });
    await bundleDts.close();
  }

  if (pkg.jsonSchema) {
    const { jsonSchemaFiles } = await import(pathToFileURL(join(wsDir, "dist/json-schema.js")).href);
    for (const [path, schema] of Object.entries(jsonSchemaFiles())) {
      const target = join(outDir, "dist/json-schema", path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, `${JSON.stringify(schema, null, 2)}\n`);
    }
  }

  // Imports of a sibling package use its workspace name in this repo; the published one may differ.
  const names = publishedNames(config);
  for (const file of walk(join(outDir, "dist")).filter((f) => /\.(js|d\.ts)$/.test(f))) {
    let text = readFileSync(file, "utf8");
    for (const [from, to] of Object.entries(names)) if (from !== to) text = text.replaceAll(`"${from}"`, `"${to}"`);
    writeFileSync(file, text);
  }

  for (const asset of pkg.assets ?? []) if (!carried(pkg, asset)) cpSync(join(wsDir, asset), join(outDir, asset), { recursive: true });
  writeDocs(config, pkg, outDir, thirdPartyOf(Object.keys(result.metafile.inputs), ROOT));
  writeFileSync(join(outDir, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

/** An asset that `carries` fills from staged packages, not from the workspace. */
const carried = (pkg, asset) => Object.keys(pkg.carries ?? {}).some((dest) => dest === asset || dest.startsWith(`${asset}/`));

/** README (with {{docs}}), CHANGELOG, and the LICENSE with the notices of inlined third-party code. */
function writeDocs(config, pkg, outDir, thirdParty) {
  const wsDir = join(ROOT, "packages", pkg.workspace);
  // A missing README or CHANGELOG is reported by checkStaged. {{docs}} in a README is the docs address of packages.json.
  for (const f of ["README.md", "CHANGELOG.md"]) {
    if (existsSync(join(wsDir, f))) writeFileSync(join(outDir, f), readFileSync(join(wsDir, f), "utf8").replaceAll("{{docs}}", config.docs.replace(/\/+$/, "")));
  }
  // The package's own licence, then the notice of every third-party package its bundle inlines (zod's MIT
  // text in the CLI, which inlines zod v3 through @overtable/shared): their licences ask for it.
  const ownLicense = readFileSync(existsSync(join(wsDir, "LICENSE")) ? join(wsDir, "LICENSE") : join(ROOT, "LICENSE"), "utf8");
  writeFileSync(join(outDir, "LICENSE"), `${ownLicense.trimEnd()}\n${noticesOf(thirdParty)}`);
}

/** Never shipped from a workspace's build folders: Python caches, tests, source maps, build info. */
const SHIPS_NOT = /(^|\/)__pycache__(\/|$)|\.py[co]$|\.(test|spec)\.|\.map$|\.tsbuildinfo$|(^|\/)\.DS_Store$/;

/**
 * Stages a package from its workspace's own build: the folders and files of the workspace's `files` (its
 * build script ran before: scripts/ci/build.sh, or npm run build in the public repository), plus declared
 * assets. Its build inlines what it needs from people-check (esbuild) and declares no dependency, so the
 * notices come from the JS it ships: only this repository's code today, checked by checkStaged.
 */
function stageWorkspace(config, pkg, version, outDir) {
  const manifest = manifestFor(config, pkg, version);
  const wsDir = join(ROOT, "packages", pkg.workspace);
  mkdirSync(outDir, { recursive: true });
  for (const entry of manifest.files) {
    if (entry === "CHANGELOG.md") continue;
    const from = join(wsDir, entry);
    if (!existsSync(from)) throw new Error(`${pkg.name}: packages/${pkg.workspace}/${entry} is missing: build the workspace first`);
    cpSync(from, join(outDir, entry), { recursive: true, filter: (src) => !SHIPS_NOT.test(relative(wsDir, src)) });
  }
  writeDocs(config, pkg, outDir, []);
  writeFileSync(join(outDir, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

/** Copies the staged packages a package carries (the CLI's plugins) into it, after they were staged. */
/**
 * A carried copy is the plugin as the harness loads it, not an npm package: its own README and CHANGELOG stay
 * out (they speak of the standalone package), and its package.json keeps only what the harness reads, under a
 * private name that is no npm name. The carrying package's README and CHANGELOG describe it.
 */
const CARRIED_LEAVES_OUT = new Set(["README.md", "CHANGELOG.md"]);
const CARRIED_MANIFEST_KEEPS = ["type", "main", "exports", "openclaw", "license"];

function stageCarried(pkg, outDir) {
  for (const [dest, source] of Object.entries(pkg.carries ?? {})) {
    const from = join(OUT, source);
    if (!existsSync(from)) throw new Error(`${pkg.name} carries ${source}, which is not staged: list it before ${pkg.name} in packages.json`);
    const to = join(outDir, dest);
    cpSync(from, to, { recursive: true, filter: (src) => !CARRIED_LEAVES_OUT.has(relative(from, src)) });
    const manifest = join(to, "package.json");
    if (existsSync(manifest)) {
      const own = JSON.parse(readFileSync(manifest, "utf8"));
      const kept = Object.fromEntries(CARRIED_MANIFEST_KEEPS.filter((k) => own[k] !== undefined).map((k) => [k, own[k]]));
      const harness = dest.split("/").pop();
      writeFileSync(manifest, `${JSON.stringify({ name: `${pkg.name}-${harness}-plugin`, private: true, version: own.version, description: `The Overtable plugin for ${{ openclaw: "OpenClaw", hermes: "Hermes" }[harness] ?? harness}, shipped inside ${pkg.name}.`, ...kept }, null, 2)}\n`);
    }
  }
}

/**
 * What a package that carries others must hold: each carried folder, with the files the CLI looks for before it
 * installs a plugin (packages/cli/src/connect/people.ts, pluginReady). Empty when all is there.
 */
export function carriedProblems(pkg, outDir, config = loadConfig()) {
  const needs = { openclaw: ["openclaw.plugin.json", "package.json", "dist/index.js"], hermes: ["plugin.yaml", "__init__.py", "people_check.py"] };
  // A package that is not on npm (released: false) is never named inside a released one: a published file
  // cannot be fixed without a new version (review of #701).
  const unreleased = pkg.released === false ? [] : config.packages.filter((p) => p.released === false).map((p) => p.name);
  const problems = [];
  for (const dest of Object.keys(pkg.carries ?? {})) {
    const harness = dest.split("/").pop();
    for (const f of needs[harness] ?? []) if (!existsSync(join(outDir, dest, f))) problems.push(`carries ${dest} without ${f}`);
    if (!existsSync(join(outDir, dest))) continue;
    for (const file of walk(join(outDir, dest))) {
      const text = readFileSync(file, "utf8");
      for (const name of unreleased) if (text.includes(name)) problems.push(`${relative(outDir, file)} names ${name}, which is not on npm`);
    }
  }
  return problems;
}

async function main(argv) {
  const config = loadConfig();
  let version;
  let tsc = true;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--version") version = argv[++i];
    else if (argv[i] === "--skip-tsc") tsc = false;
    else throw new Error(`unknown argument ${argv[i]}`);
  }
  for (const v of version ? [version] : config.packages.map((p) => versionOf(config, p))) if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(v ?? "")) throw new Error(`not a version: ${v}`);
  if (tsc) {
    const order = ["shared", ...config.packages.filter((p) => p.stage !== "workspace").map((p) => p.workspace)];
    // The private repository has an incremental build script; the public copy builds each workspace with tsc.
    // Published packages build with TypeScript 5, the compiler of the image, whatever the shell exports.
    if (existsSync(join(ROOT, "scripts/ci/build.sh"))) execFileSync("bash", [join(ROOT, "scripts/ci/build.sh"), "--only", order.join(",")], { stdio: "inherit", cwd: ROOT, env: { ...process.env, OVERTABLE_TSC: "5" } });
    else for (const ws of order) execFileSync(join(ROOT, "node_modules/.bin/tsc"), ["-p", join("packages", ws, "tsconfig.json")], { stdio: "inherit", cwd: ROOT });
  }
  // A package staged from its workspace ships what its own build script writes (esbuild for the plugins, the
  // n8n node and the voice recipes, tsc for the people check): run it every time, --skip-tsc or not, so a
  // stale dist/ never ships. Seconds each. The Hermes plugin has no build: its Python files ship as they are.
  for (const pkg of config.packages.filter((p) => p.stage === "workspace" && workspaceManifest(p.workspace).scripts?.build))
    execFileSync("npm", ["run", "build", "--silent", "--workspace", workspaceManifest(pkg.workspace).name], { stdio: "inherit", cwd: ROOT, env: Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^npm_/i.test(k))) });
  rmSync(OUT, { recursive: true, force: true });
  let failed = false;
  for (const pkg of config.packages) {
    const dir = join(OUT, pkg.workspace);
    const v = version ?? versionOf(config, pkg);
    const manifest = pkg.stage === "workspace" ? stageWorkspace(config, pkg, v, dir) : await bundle(config, pkg, v, dir);
    stageCarried(pkg, dir);
    const problems = [...checkStaged(dir, manifest), ...carriedProblems(pkg, dir, config)];
    if (problems.length) {
      failed = true;
      console.error(`FAIL ${pkg.name}@${v}:\n  ${problems.join("\n  ")}`);
    } else {
      console.log(`staged ${pkg.name}@${v} in ${relative(ROOT, dir)}`);
    }
  }
  if (failed) process.exit(1);
}

const isMain = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) await main(process.argv.slice(2));
