import { readFileSync } from "node:fs";
import type { Server } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { FetchLike } from "../../people-check/src/client.js";
import { createGuard, type GuardLogLine, type StateStore } from "../../people-check/src/guard.js";
import type { ToolMarks } from "../../people-check/src/marks.js";
import { fileStateStore, loadAgentKey, loadMarks, overtableHome, stateFileName } from "../../people-check/src/node.js";
import { loadKeyFile } from "./files.js";
import { forward, forwardUrl, serve } from "./http.js";
import { RETELL_SIGNATURE_HEADER, retellFunction, retellInbound } from "./retell.js";

export { loadKeyFile } from "./files.js";

/**
 * The Retell recipe as a small server the builder runs next to their own function endpoint:
 *
 * - `POST /retell/inbound`: Retell's inbound call webhook (set on the phone number).
 * - `POST /retell/function`: every custom function's URL. When the check lets the call run, the
 *   request goes on, unchanged, to the builder's own endpoint (`forward`), which verifies Retell's
 *   signature as it did before; its answer goes back to Retell.
 *
 * Everything it reads is in the Overtable folder (`~/.overtable`, or OVERTABLE_HOME), as for the
 * plugins: the agent key (`agent-key`, or OVERTABLE_AGENT_KEY), the marks (`tools.json`), the
 * Retell API key with the webhook badge (`retell-api-key`, readable by its owner only) and the
 * settings (`retell.json`). No new environment variable.
 */

export const RETELL_SETTINGS_FILE = "retell.json";
export const RETELL_KEY_FILE = "retell-api-key";
/** Retell's own default for a custom function is 120 s; the forward waits a little less. */
const FORWARD_TIMEOUT_MS = 110_000;

export interface RetellSettings {
  /** The builder's own function endpoint. HTTPS, or http on this machine. */
  forward: string;
  /** Default 8787. */
  port: number;
  /** Default 127.0.0.1: put it behind the builder's HTTPS proxy. */
  host: string;
  /** Overtable's address. Default https://app.overtable.dev. */
  url: string;
  answerOperation?: string;
}

/** Reads `retell.json`. Throws with the place of the first problem, never a value. */
export function parseRetellSettings(json: unknown): RetellSettings {
  if (json === null || typeof json !== "object" || Array.isArray(json)) throw new Error(`${RETELL_SETTINGS_FILE}: an object`);
  const s = json as Record<string, unknown>;
  for (const k of Object.keys(s)) if (!["forward", "port", "host", "url", "answerOperation"].includes(k)) throw new Error(`${RETELL_SETTINGS_FILE}: ${k} is not a known setting`);
  if (typeof s.forward !== "string") throw new Error(`${RETELL_SETTINGS_FILE}: forward, your function endpoint, is needed`);
  const port = s.port ?? 8787;
  if (typeof port !== "number" || !Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`${RETELL_SETTINGS_FILE}: port is a port number`);
  const host = s.host ?? "127.0.0.1";
  if (typeof host !== "string" || host === "") throw new Error(`${RETELL_SETTINGS_FILE}: host is an address to listen on`);
  const url = s.url ?? "https://app.overtable.dev";
  if (typeof url !== "string") throw new Error(`${RETELL_SETTINGS_FILE}: url is Overtable's address`);
  if (s.answerOperation !== undefined && typeof s.answerOperation !== "string") throw new Error(`${RETELL_SETTINGS_FILE}: answerOperation is an operation name`);
  return { forward: forwardUrl(s.forward), port, host, url, ...(typeof s.answerOperation === "string" ? { answerOperation: s.answerOperation } : {}) };
}

export interface RetellServerOptions {
  settings: RetellSettings;
  agentKey: string;
  retellApiKey: string;
  marks: ToolMarks;
  stateStore?: StateStore;
  /** For tests: a stub relay. */
  fetch?: FetchLike;
  now?: () => number;
  log?: (line: string) => void;
}

export function createRetellServer(o: RetellServerOptions): Server {
  const log = o.log ?? ((line: string) => console.log(line));
  const guard = createGuard({
    url: o.settings.url,
    agentKey: o.agentKey,
    marks: o.marks,
    ...(o.stateStore ? { stateStore: o.stateStore } : {}),
    ...(o.fetch ? { fetch: o.fetch } : {}),
    ...(o.now ? { now: o.now } : {}),
    // One line per decision: names and outcomes, never the caller's number.
    log: (l: GuardLogLine) => log(JSON.stringify(l)),
    notice: (text) => log(text),
  });
  const opts = { guard, apiKey: o.retellApiKey, ...(o.now ? { now: o.now } : {}), ...(o.settings.answerOperation ? { answerOperation: o.settings.answerOperation } : {}) };
  return serve(
    {
      "/retell/inbound": (req) => retellInbound(req, opts),
      "/retell/function": (req) => retellFunction(req, opts, (r) => forward(o.settings.forward, r, [RETELL_SIGNATURE_HEADER], FORWARD_TIMEOUT_MS)),
    },
    log,
  );
}

/** `node dist/retell-server.mjs`: reads the Overtable folder and listens. */
export function main(env: NodeJS.ProcessEnv = process.env): Server {
  const home = overtableHome(env);
  const settingsPath = join(home, RETELL_SETTINGS_FILE);
  let text: string;
  try {
    text = readFileSync(settingsPath, "utf8");
  } catch {
    throw new Error(`No Retell settings: write ${settingsPath} with {"forward": "https://your-function-endpoint"}.`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    throw new Error(`${settingsPath} is not valid JSON.`);
  }
  const settings = parseRetellSettings(parsed);
  const { key } = loadAgentKey(env);
  const server = createRetellServer({
    settings,
    agentKey: key,
    retellApiKey: loadKeyFile(join(home, RETELL_KEY_FILE)),
    marks: loadMarks(join(home, "tools.json")),
    stateStore: fileStateStore(join(home, stateFileName(settings.url, key))),
  });
  server.listen(settings.port, settings.host, () => {
    const a = server.address();
    console.log(`Overtable for Retell listens on ${settings.host}:${a !== null && typeof a === "object" ? a.port : settings.port}`);
  });
  return server;
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    main();
  } catch (e) {
    console.error(e instanceof Error ? e.message : "Overtable for Retell could not start.");
    process.exit(1);
  }
}
