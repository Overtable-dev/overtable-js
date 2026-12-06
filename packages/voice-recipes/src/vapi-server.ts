import { readFileSync } from "node:fs";
import type { Server } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { FetchLike } from "../../people-check/src/client.js";
import { createGuard, type GuardLogLine, type StateStore } from "../../people-check/src/guard.js";
import type { ToolMarks } from "../../people-check/src/marks.js";
import { fileStateStore, loadAgentKey, loadMarks, overtableHome, stateFileName } from "../../people-check/src/node.js";
import { forward, forwardUrl, serve, type Handler } from "./http.js";
import { loadKeyFile } from "./files.js";
import { vapiAssistantRequest, vapiToolCalls } from "./vapi.js";

/**
 * The Vapi recipe as a small server the builder runs next to their own tool endpoint:
 *
 * - `POST /vapi/tools`: the server URL of every custom tool. The calls that may run are forwarded to
 *   the builder's endpoint (`forward`) with Vapi's `authorization` header, so the endpoint checks it
 *   as before; the answer is merged with the sentences of the calls that may not.
 * - `POST /vapi/assistant`: the phone number's server URL for `assistant-request`, served only when
 *   `assistantId` is set.
 *
 * Everything it reads is in the Overtable folder, as for the plugins and the Retell recipe: the agent
 * key, the marks (`tools.json`), the Bearer token of the Vapi credential (`vapi-secret`, readable by
 * its owner only) and the settings (`vapi.json`). No new environment variable.
 */

export const VAPI_SETTINGS_FILE = "vapi.json";
export const VAPI_SECRET_FILE = "vapi-secret";

export interface VapiSettings {
  forward: string;
  port: number;
  host: string;
  url: string;
  assistantId?: string;
  answerOperation?: string;
}

/** Reads `vapi.json`. Throws with the place of the first problem, never a value. */
export function parseVapiSettings(json: unknown): VapiSettings {
  if (json === null || typeof json !== "object" || Array.isArray(json)) throw new Error(`${VAPI_SETTINGS_FILE}: an object`);
  const s = json as Record<string, unknown>;
  for (const k of Object.keys(s)) if (!["forward", "port", "host", "url", "assistantId", "answerOperation"].includes(k)) throw new Error(`${VAPI_SETTINGS_FILE}: ${k} is not a known setting`);
  if (typeof s.forward !== "string") throw new Error(`${VAPI_SETTINGS_FILE}: forward, your tool endpoint, is needed`);
  const port = s.port ?? 8788;
  if (typeof port !== "number" || !Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`${VAPI_SETTINGS_FILE}: port is a port number`);
  const host = s.host ?? "127.0.0.1";
  if (typeof host !== "string" || host === "") throw new Error(`${VAPI_SETTINGS_FILE}: host is an address to listen on`);
  const url = s.url ?? "https://app.overtable.dev";
  if (typeof url !== "string") throw new Error(`${VAPI_SETTINGS_FILE}: url is Overtable's address`);
  for (const k of ["assistantId", "answerOperation"] as const) if (s[k] !== undefined && (typeof s[k] !== "string" || s[k] === "")) throw new Error(`${VAPI_SETTINGS_FILE}: ${k} is a name`);
  return {
    forward: forwardUrl(s.forward),
    port,
    host,
    url,
    ...(typeof s.assistantId === "string" ? { assistantId: s.assistantId } : {}),
    ...(typeof s.answerOperation === "string" ? { answerOperation: s.answerOperation } : {}),
  };
}

export interface VapiServerOptions {
  settings: VapiSettings;
  agentKey: string;
  secret: string;
  marks: ToolMarks;
  stateStore?: StateStore;
  fetch?: FetchLike;
  now?: () => number;
  log?: (line: string) => void;
}

export function createVapiServer(o: VapiServerOptions): Server {
  const log = o.log ?? ((line: string) => console.log(line));
  const guard = createGuard({
    url: o.settings.url,
    agentKey: o.agentKey,
    marks: o.marks,
    ...(o.stateStore ? { stateStore: o.stateStore } : {}),
    ...(o.fetch ? { fetch: o.fetch } : {}),
    ...(o.now ? { now: o.now } : {}),
    log: (l: GuardLogLine) => log(JSON.stringify(l)),
    notice: (text) => log(text),
  });
  const opts = {
    guard,
    secret: o.secret,
    ...(o.now ? { now: o.now } : {}),
    ...(o.settings.assistantId ? { assistantId: o.settings.assistantId } : {}),
    ...(o.settings.answerOperation ? { answerOperation: o.settings.answerOperation } : {}),
  };
  const routes: Record<string, Handler> = {
    "/vapi/tools": (req) => vapiToolCalls(req, opts, (r, timeoutMs) => forward(o.settings.forward, r, ["authorization"], timeoutMs)),
  };
  if (o.settings.assistantId) routes["/vapi/assistant"] = (req) => vapiAssistantRequest(req, opts);
  return serve(routes, log);
}

/** `node dist/vapi-server.mjs`: reads the Overtable folder and listens. */
export function main(env: NodeJS.ProcessEnv = process.env): Server {
  const home = overtableHome(env);
  const settingsPath = join(home, VAPI_SETTINGS_FILE);
  let text: string;
  try {
    text = readFileSync(settingsPath, "utf8");
  } catch {
    throw new Error(`No Vapi settings: write ${settingsPath} with {"forward": "https://your-tool-endpoint"}.`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    throw new Error(`${settingsPath} is not valid JSON.`);
  }
  const settings = parseVapiSettings(parsed);
  const { key } = loadAgentKey(env);
  const server = createVapiServer({
    settings,
    agentKey: key,
    secret: loadKeyFile(join(home, VAPI_SECRET_FILE), "No Vapi credential token"),
    marks: loadMarks(join(home, "tools.json")),
    stateStore: fileStateStore(join(home, stateFileName(settings.url, key))),
  });
  server.listen(settings.port, settings.host, () => {
    const a = server.address();
    console.log(`Overtable for Vapi listens on ${settings.host}:${a !== null && typeof a === "object" ? a.port : settings.port}`);
  });
  return server;
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    main();
  } catch (e) {
    console.error(e instanceof Error ? e.message : "Overtable for Vapi could not start.");
    process.exit(1);
  }
}
