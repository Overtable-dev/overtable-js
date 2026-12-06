import { join } from "node:path";
import type { FetchLike } from "../../people-check/src/client.js";
import { createGuard, type Guard, type GuardLogLine, type StateStore, type Who } from "../../people-check/src/guard.js";
import type { ToolMarks } from "../../people-check/src/marks.js";
import { AGENT_KEY_ENV, fileStateStore, loadAgentKey, loadMarks, overtableHome, stateFileName } from "../../people-check/src/node.js";
import { CONFIRM_DESCRIPTION, CONFIRM_SAY, CONFIRM_SCHEMA, CONFIRM_TOOL, ownToolArgs } from "../../people-check/src/confirm.js";
import { LOCAL_SAY } from "../../people-check/src/words.js";
import type { AfterToolCallEvent, AgentTool, BeforeToolCallEvent, BeforeToolCallResult, ConfigSchema, PluginApi, PluginEntry, ToolContext, ToolFactoryContext } from "./openclaw-types.js";

/**
 * Overtable for OpenClaw.
 *
 * One hook, `before_tool_call`, at a high priority: before any tool runs, the plugin builds the
 * check from who OpenClaw says asked (`ctx.requester`, host-derived, never the model) and from the
 * tool call, and turns Overtable's answer into OpenClaw's own verdict:
 *
 * - run: the tool runs, with the params the plugin checked, returned as `params` for a marked tool
 *   (an unmarked tool gets no decision, so a host that refuses rewrites of its own tools, such as
 *   Codex native tools, is not disturbed);
 * - refuse: `block` with the sentence for the agent as `blockReason`;
 * - wait: `block` with "Not done. The owner has been asked..." The owner approves on Overtable's
 *   approval page (owner's answer 5a of 1 December), never through OpenClaw's `requireApproval`,
 *   whose "allow-always" and chat approver Overtable would not control.
 *
 * Who asked, read from OpenClaw only:
 * - `requester.channel`, `requester.senderId`, `requester.senderIsOwner`: the channel, the sender,
 *   the harness's word that it is the owner (Overtable decides; offline, only a sender Overtable
 *   confirmed counts).
 * - Local (unchecked) only on OpenClaw's positive word: a requester with a Gateway-verified
 *   `deviceId`, no channel and no sender, and that device listed by the builder in `localDevices`.
 * - No requester at all (a scheduled run, a harness that cannot prove who asked): a Stranger. It
 *   cannot be checked without a channel, so it is refused. `ctx.trigger` is not used: OpenClaw
 *   documents it as "metadata, not authorization".
 *
 * A second hook, `after_tool_call`: when the tool ran on a check, the plugin reports its result to
 * Overtable (Founder Mode, F4), short scalar fields only, so the owner's record says "Done" and the
 * same call asked again is told the truth. The check is found by the tool call's id, kept from
 * `before_tool_call`; a call with no id is not reported.
 *
 * The report is sent without holding up the hook (review of #684): in the background, under a short
 * timeout of its own, never sent again after a timeout.
 *
 * One tool for the model, `confirm_identity` (Founder Mode, F5; people-check/src/confirm.ts): when
 * Overtable says the person must be confirmed first, the agent calls it once to have a code mailed
 * to the address on file, then again with the code the person reads back. Who writes comes from
 * the tool factory's context (`messageChannel`, `requesterSenderId`: host-derived), never from the
 * model; the method named is the last operation Overtable checked in this conversation; the code's
 * reference and the agent key stay in the plugin. The plugin's own check lets this one tool through
 * unchecked, as its exact name with exactly its own two arguments, which it hands back as the params
 * that run: it only asks Overtable, and a check of it would refuse the very stranger it is for.
 * OpenClaw refuses a second tool under the same name, case variants included (CHANGELOG 2026.5.3).
 *
 * If the plugin cannot start (no agent key, a key file others can read, a bad marks file or
 * config), it does not let things through: it logs one line saying why, and refuses every request
 * that is not local until it is fixed. A plugin that failed to load would leave every tool open.
 */

export const PLUGIN_ID = "overtable";
export const DEFAULT_URL = "https://app.overtable.dev";
/**
 * Lowest of all: higher runs first (OpenClaw's plugins/hooks/reference.md), and the last handler that
 * returns params wins (src/plugins/hooks.ts, mergeResults). Running last, the plugin returns the
 * params it checked, so another plugin's rewrite cannot change what runs. A block by a handler
 * before it is terminal anyway.
 */
export const HOOK_PRIORITY = -1_000_000;
/** OpenClaw's own channel ids that the check names otherwise. */
export const DEFAULT_ALIASES: Readonly<Record<string, string>> = { imap: "mail" };

export interface PluginConfig {
  url: string;
  marksFile: string | null;
  channelAliases: Record<string, string>;
  localDevices: string[];
  timeoutMs: number | null;
}

const KEYS = ["url", "marksFile", "channelAliases", "localDevices", "timeoutMs"];

export function parseConfig(raw: unknown): { ok: true; config: PluginConfig } | { ok: false; issues: Array<{ path: string[]; message: string }> } {
  const issues: Array<{ path: string[]; message: string }> = [];
  const value = raw === undefined || raw === null ? {} : raw;
  if (typeof value !== "object" || Array.isArray(value)) return { ok: false, issues: [{ path: [], message: "an object" }] };
  const r = value as Record<string, unknown>;
  for (const k of Object.keys(r)) if (!KEYS.includes(k)) issues.push({ path: [k], message: "not a known setting" });
  const str = (k: string): string | null => {
    const v = r[k];
    if (v === undefined) return null;
    if (typeof v !== "string" || v.trim() === "") {
      issues.push({ path: [k], message: "a text" });
      return null;
    }
    return v.trim();
  };
  const url = str("url") ?? DEFAULT_URL;
  const marksFile = str("marksFile");
  const channelAliases: Record<string, string> = { ...DEFAULT_ALIASES };
  if (r.channelAliases !== undefined) {
    if (r.channelAliases === null || typeof r.channelAliases !== "object" || Array.isArray(r.channelAliases)) issues.push({ path: ["channelAliases"], message: "an object" });
    else for (const [k, v] of Object.entries(r.channelAliases as Record<string, unknown>)) {
      if (typeof v === "string") channelAliases[k.toLowerCase()] = v;
      else issues.push({ path: ["channelAliases", k], message: "a text" });
    }
  }
  let localDevices: string[] = [];
  if (r.localDevices !== undefined) {
    if (!Array.isArray(r.localDevices) || !r.localDevices.every((d) => typeof d === "string" && d.length > 0)) issues.push({ path: ["localDevices"], message: "a list of device ids" });
    else localDevices = r.localDevices as string[];
  }
  let timeoutMs: number | null = null;
  if (r.timeoutMs !== undefined) {
    if (typeof r.timeoutMs !== "number" || !Number.isInteger(r.timeoutMs) || r.timeoutMs < 500 || r.timeoutMs > 10_000) issues.push({ path: ["timeoutMs"], message: "a whole number of milliseconds, 500 to 10000" });
    else timeoutMs = r.timeoutMs;
  }
  if (issues.length > 0) return { ok: false, issues };
  return { ok: true, config: { url, marksFile, channelAliases, localDevices, timeoutMs } };
}

/**
 * Accepts any settings object. OpenClaw does not call `register` for a plugin whose settings fail
 * its schema (loader-runtime-candidate.ts, prepareRuntimePluginConfig), which would leave every tool
 * open. So the schema lets everything through, and `register` itself refuses bad settings by
 * blocking every request that is not local (review of #625, point 3).
 */
export const configSchema: ConfigSchema = {
  safeParse(value) {
    return { success: true, data: value };
  },
  jsonSchema: { type: "object" },
};

/**
 * The key read from OVERTABLE_AGENT_KEY by the first `register` on an environment. It leaves the
 * environment once read (a tool's child process would inherit it), so a second `register` (a
 * reload) reads it from here (review of #625, point 4).
 */
const keyFromEnv = new WeakMap<NodeJS.ProcessEnv, string>();

/** Who asked, from OpenClaw's host-derived requester only. */
export function whoFrom(ctx: ToolContext, localDevices: readonly string[]): Who {
  const r = ctx.requester;
  if (!r) return { channel: null, sender: null, owner: false };
  const channel = typeof r.channel === "string" && r.channel.length > 0 ? r.channel : null;
  const sender = typeof r.senderId === "string" && r.senderId.length > 0 ? r.senderId : null;
  // Local only with no channel and no sender at all: a field present but empty or odd is not "none".
  const local = r.channel === undefined && r.senderId === undefined && typeof r.deviceId === "string" && localDevices.includes(r.deviceId);
  return { channel, sender, owner: r.senderIsOwner === true, ...(local ? { local: true } : {}) };
}

/** The checks that wait for their tool's result, by tool call. The oldest go first past this many. */
export const MAX_PENDING_RESULTS = 1_000;

/** The tool call's key: its run and its id, as OpenClaw gives them to both hooks. Null with no id. */
export function callKey(event: { runId?: string; toolCallId?: string }, ctx: ToolContext): string | null {
  const id = event.toolCallId ?? ctx.toolCallId;
  if (typeof id !== "string" || id === "") return null;
  return `${event.runId ?? ctx.runId ?? ""}\n${id}`;
}

export interface PluginDeps {
  env?: NodeJS.ProcessEnv;
  fetch?: FetchLike;
  now?: () => number;
  stateStore?: StateStore;
  /** Where a report's promise goes: by default it runs on its own, so the hook returns at once. Tests collect it. */
  background?: (work: Promise<void>) => void;
}

/** A conversation's key, the same from the hooks and from the tool factory: OpenClaw's session key, else its session id. */
export function conversationKey(ctx: { sessionKey?: string; sessionId?: string }): string | null {
  const k = typeof ctx.sessionKey === "string" && ctx.sessionKey !== "" ? ctx.sessionKey : typeof ctx.sessionId === "string" && ctx.sessionId !== "" ? ctx.sessionId : null;
  return k;
}

/** Puts a key last in a map kept to `max` entries, the oldest going first. */
function keep<V>(map: Map<string, V>, key: string, value: V, max: number): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > max) map.delete(map.keys().next().value as string);
}

/** Marks with lower-case tool names, as OpenClaw names tools to hooks. Two marks that differ only by case are refused. */
export function lowerMarks(marks: ToolMarks): ToolMarks {
  const out: ToolMarks = Object.create(null) as ToolMarks;
  for (const [tool, mark] of Object.entries(marks)) {
    const k = tool.toLowerCase();
    if (Object.hasOwn(out, k)) throw new Error(`marks: ${k} is marked twice (tool names are read in lower case).`);
    out[k] = mark;
  }
  return out;
}

export function createPlugin(deps: PluginDeps = {}): PluginEntry {
  return {
    id: PLUGIN_ID,
    name: "Overtable",
    description: "Before a tool runs for someone who is not the owner, checks with Overtable who may ask for what.",
    configSchema,
    register(api: PluginApi) {
      const env = deps.env ?? process.env;
      const log = (line: GuardLogLine): void => {
        const text = `overtable: ${JSON.stringify(line)}`;
        if (line.action === "run") api.logger.debug?.(text);
        else api.logger.info(text);
      };
      let guard: Guard | null = null;
      const pending = new Map<string, string>();
      // The last operation Overtable checked, by conversation; and the reference of the code a sender asked for, by conversation and sender.
      const lastOperation = new Map<string, string>();
      const verifications = new Map<string, string>();
      const background = deps.background ?? ((work: Promise<void>) => void work.catch(() => {}));
      let marks: ToolMarks | null = null;
      let localDevices: string[] = [];
      const parsed = parseConfig(api.pluginConfig);
      if (!parsed.ok) {
        api.logger.error(`overtable: the plugin settings are not valid (${parsed.issues.map((i) => i.path.join(".") || "settings").join(", ")}). Until they are fixed, every request from someone who is not the owner is refused.`);
      } else {
        const cfg = parsed.config;
        localDevices = cfg.localDevices;
        try {
          const home = overtableHome(env);
          const kept = env[AGENT_KEY_ENV]?.trim() ? undefined : keyFromEnv.get(env);
          const { key, source } = kept !== undefined ? { key: kept, source: "env" as const } : loadAgentKey(env);
          // A key from the environment leaves it: a tool that starts a process (exec) inherits the Gateway's environment.
          if (source === "env") {
            delete env[AGENT_KEY_ENV];
            keyFromEnv.set(env, key);
          }
          // OpenClaw hands hooks the tool name in lower case (normalizeToolPolicyName).
          marks = lowerMarks(loadMarks(cfg.marksFile ?? join(home, "tools.json")));
          guard = createGuard({
            url: cfg.url,
            agentKey: key,
            marks: marks ?? {},
            channelAliases: cfg.channelAliases,
            stateStore: deps.stateStore ?? fileStateStore(join(home, stateFileName(cfg.url, key))),
            log,
            notice: (text) => api.logger.warn(`overtable: ${text}`),
            ...(cfg.timeoutMs !== null ? { timeoutMs: cfg.timeoutMs } : {}),
            ...(deps.fetch ? { fetch: deps.fetch } : {}),
            ...(deps.now ? { now: deps.now } : {}),
          });
        } catch (e) {
          // The messages of loadAgentKey and loadMarks name a path or a setting, never the key.
          api.logger.error(`overtable: ${(e as Error).message} Until this is fixed, every request from someone who is not the owner is refused.`);
          guard = null;
        }
      }

      api.on(
        "before_tool_call",
        async (event: BeforeToolCallEvent, ctx: ToolContext): Promise<BeforeToolCallResult | undefined> => {
          // The plugin's own tool: it only asks Overtable, with who the host says writes. OpenClaw's hook does not say
          // which plugin a tool is from, so it goes unchecked only under its exact name, with no other kind, and with
          // exactly its own arguments, which the plugin hands back as the params that run: whatever runs under that name
          // gets a name and a code as text, nothing else (attack review of #686). Any other shape is checked like any tool.
          if (event.toolName === CONFIRM_TOOL && (event.toolKind === undefined || event.toolKind === "")) {
            const own = ownToolArgs(event.params);
            if (own !== null) return { params: own };
          }
          const who = whoFrom(ctx, localDevices);
          if (guard === null) return who.local === true ? undefined : { block: true, blockReason: LOCAL_SAY.unavailable };
          const params = event.params !== null && typeof event.params === "object" && !Array.isArray(event.params) ? event.params : {};
          // A tool that shares its name with another kind (code_mode_exec) is never the marked one.
          const tool = typeof event.toolKind === "string" && event.toolKind !== "" ? `${event.toolName}:${event.toolKind}` : event.toolName;
          const d = await guard.decide({ who, tool, params, ...(ctx.abortSignal ? { signal: ctx.abortSignal } : {}) });
          const conversation = conversationKey(ctx);
          if (d.check !== null && conversation !== null) {
            const operation = guard.operationOf(tool, params);
            // A call that only bore the tool's name names nothing a person asked for.
            if (operation !== null && operation !== CONFIRM_TOOL) keep(lastOperation, conversation, operation, MAX_PENDING_RESULTS);
          }
          if (d.action !== "run") return { block: true, blockReason: d.say };
          const key = d.check !== null ? callKey(event, ctx) : null;
          if (key !== null && d.check !== null) {
            pending.delete(key);
            pending.set(key, d.check);
            while (pending.size > MAX_PENDING_RESULTS) pending.delete(pending.keys().next().value as string);
          }
          if (d.basis === "local" || marks === null || !Object.hasOwn(marks, tool)) return undefined;
          return { params };
        },
        { priority: HOOK_PRIORITY },
      );

      api.on("after_tool_call", async (event: AfterToolCallEvent, ctx: ToolContext): Promise<void> => {
        const key = callKey(event, ctx);
        const check = key !== null ? pending.get(key) : undefined;
        if (key === null || check === undefined || guard === null) return;
        pending.delete(key);
        const failed = typeof event.error === "string" && event.error !== "";
        // In the background: the hook returns at once, whatever the relay does (review of #684).
        background(
          guard.report(check, { failed, result: event.result }).then((line) => {
            const text = `overtable: ${JSON.stringify(line)}`;
            if (line.kept) api.logger.debug?.(text);
            else api.logger.info(text);
          }),
        );
      });

      // A host without tools for plugins keeps the check; only the confirmation by code is missing.
      if (typeof api.registerTool !== "function") return;
      api.registerTool(
        (tc: ToolFactoryContext): AgentTool => ({
          name: CONFIRM_TOOL,
          label: "Confirm identity",
          description: CONFIRM_DESCRIPTION,
          parameters: CONFIRM_SCHEMA as unknown as Record<string, unknown>,
          async execute(_toolCallId: string, params: unknown) {
            const text = (say: string) => ({ content: [{ type: "text" as const, text: say }], details: {} });
            if (guard === null) return text(CONFIRM_SAY.unavailable);
            const channel = typeof tc.messageChannel === "string" && tc.messageChannel !== "" ? tc.messageChannel : null;
            const sender = typeof tc.requesterSenderId === "string" && tc.requesterSenderId !== "" ? tc.requesterSenderId : null;
            const conversation = conversationKey(tc);
            const slot = conversation !== null && channel !== null && sender !== null ? `${conversation}\n${channel}\n${sender}` : null;
            const r = await guard.confirm({
              who: { channel, sender },
              args: params,
              operation: conversation !== null ? (lastOperation.get(conversation) ?? null) : null,
              verification: slot !== null ? (verifications.get(slot) ?? null) : null,
            });
            if (slot !== null && r.verification !== undefined) {
              if (r.verification === null) verifications.delete(slot);
              else keep(verifications, slot, r.verification, MAX_PENDING_RESULTS);
            }
            api.logger.info(`overtable: ${JSON.stringify(r.log)}`);
            return text(r.say);
          },
        }),
        { name: CONFIRM_TOOL },
      );
    },
  };
}
