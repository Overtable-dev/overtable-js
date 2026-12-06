import { createHash } from "node:crypto";
import type { FetchLike } from "../../people-check/src/client.js";
import { PEOPLE_CHANNELS } from "../../people-check/src/contract.js";
import { createGuard, memoryStateStore, stateBinding, type Decision, type Guard, type GuardLogLine, type StateStore } from "../../people-check/src/guard.js";
import { parseMarks, type ToolMarks } from "../../people-check/src/marks.js";
import { LOCAL_SAY } from "../../people-check/src/words.js";

/**
 * What the Overtable node does with one item, apart from n8n. The node wraps an action in a workflow: before the
 * action runs for someone who is not the owner, it checks with Overtable through
 * @overtable/people-check and sends the item to one of three outputs:
 *
 * - Run: the action may run. The item carries `overtable.input`, the very parameters that were
 *   checked: build the action from them, so what runs is what was checked.
 * - Refused: the action must not run. `overtable.say` is the sentence for the agent or the reply.
 * - Waits: the owner decides on Overtable's page. `overtable.say` says so, `overtable.until` until when.
 *
 * The same rules as the plugins, because it is the same guard: a timeout, a failed connection, a 429
 * or a 5xx refuses, except for the owner Overtable confirmed in the last day and for an agent
 * Overtable said observes; any other answer that is not a readable 200 refuses. While the agent
 * observes, every item goes to Run whatever the rules said, and Overtable records what would have
 * happened. The sender is the one the workflow gives (a trigger's field), never the model's.
 *
 * Nothing here reads the environment or a file (n8n's verification guidelines): the address and the
 * key come from the node's credential, the marks from the node's parameters, and what the guard keeps
 * between items (whether the agent observes, the owner's digests) stays in this process's memory.
 */

export const OUTPUTS = ["Run", "Refused", "Waits"] as const;
export type Output = (typeof OUTPUTS)[number];

/** The node's settings for one item, as n8n gives them after expressions. */
export interface ItemSettings {
  channel: unknown;
  sender: unknown;
  senderIsOwner: unknown;
  operation: unknown;
  input: unknown;
  fields: unknown;
  key: unknown;
}

export interface Credential {
  url: unknown;
  agentKey: unknown;
}

/** What the node adds to an item, under `overtable`. Never the sender, never the key. */
export interface ItemResult {
  action: Decision["action"];
  /** Why, as the guard names it: `checked`, `observed`, `unreachable`... Safe to log. */
  basis: Decision["basis"];
  /** The check's reference in Overtable's trace, when Overtable answered. */
  check: string | null;
  /** For Refused and Waits: the sentence for the agent or the reply. Null for Run. */
  say: string | null;
  /** For Waits: until when the owner may decide (ISO 8601). */
  until: string | null;
  /** For Run: the parameters that were checked. Build the action from these. */
  input: Record<string, unknown> | null;
}

export interface Routed {
  output: Output;
  result: ItemResult;
}

/** An input or a setting that cannot become a check: refused, as the guard refuses a call it cannot read. */
export function unreadable(): Routed {
  return { output: "Refused", result: { action: "refuse", basis: "unreadable", check: null, say: LOCAL_SAY.unreadable, until: null, input: null } };
}

/** The action's parameters: an object, given as an object or as JSON text. Anything else cannot be checked. */
export function readInput(v: unknown): Record<string, unknown> | null {
  let value = v;
  if (typeof value === "string") {
    if (value.trim() === "") return {};
    try {
      value = JSON.parse(value) as unknown;
    } catch {
      return null;
    }
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

/**
 * The marks of one node, in the shape the plugins read from `tools.json`: the operation under its own
 * name, its rule fields (name to a path into the input) and its run-once key (paths, comma separated).
 * Throws on a mark the core would not accept.
 */
export function marksOf(operation: string, fields: unknown, key: unknown): ToolMarks {
  const mark: Record<string, unknown> = { operation };
  const rows = fields !== null && typeof fields === "object" && Array.isArray((fields as { field?: unknown }).field) ? ((fields as { field: unknown[] }).field) : [];
  if (rows.length > 0) {
    const named: Record<string, unknown> = {};
    for (const row of rows) {
      const r = (row ?? {}) as { name?: unknown; path?: unknown };
      if (typeof r.name !== "string" || r.name.trim() === "") throw new Error("a rule field needs a name");
      named[r.name.trim()] = typeof r.path === "string" ? r.path.trim() : r.path;
    }
    mark.fields = named;
  }
  if (typeof key === "string" && key.trim() !== "") mark.key = key.split(",").map((p) => p.trim()).filter((p) => p !== "");
  else if (key !== undefined && key !== null && key !== "") throw new Error("the run-once key is a list of paths");
  return parseMarks({ [operation]: mark });
}

/**
 * Guards are kept per credential and per mark, so the cool-down after a failure holds from one
 * execution to the next; what they keep about the agent is shared per credential. A kept guard writes
 * its log and its notices to the sink of the execution that calls it now, never to the first one's.
 */
const GUARDS_MAX = 64;
interface Kept {
  guard: Guard;
  sink: { log: GuardDeps["log"] | undefined; notice: GuardDeps["notice"] | undefined };
}
const guards = new Map<string, Kept>();
const stores = new Map<string, StateStore>();

/** Forgets every guard and what they kept. For tests. */
export function resetGuards(): void {
  guards.clear();
  stores.clear();
}

export interface GuardDeps {
  fetch?: FetchLike;
  now?: () => number;
  log?: (line: GuardLogLine) => void;
  notice?: (text: string) => void;
  timeoutMs?: number;
}

function guardFor(url: string, agentKey: string, marks: ToolMarks, deps: GuardDeps): Guard {
  const bind = stateBinding(url, agentKey);
  const id = createHash("sha256").update(`${bind}\n${JSON.stringify(marks)}\n${deps.timeoutMs ?? ""}`).digest("hex");
  const known = guards.get(id);
  if (known) {
    known.sink = { log: deps.log, notice: deps.notice };
    return known.guard;
  }
  let store = stores.get(bind);
  if (!store) {
    store = memoryStateStore();
    stores.set(bind, store);
  }
  const kept: Kept = { guard: undefined as unknown as Guard, sink: { log: deps.log, notice: deps.notice } };
  kept.guard = createGuard({
    url,
    agentKey,
    marks,
    stateStore: store,
    ...(deps.fetch ? { fetch: deps.fetch } : {}),
    ...(deps.now ? { now: deps.now } : {}),
    log: (line) => kept.sink.log?.(line),
    notice: (text) => kept.sink.notice?.(text),
    ...(deps.timeoutMs !== undefined ? { timeoutMs: deps.timeoutMs } : {}),
  });
  if (guards.size >= GUARDS_MAX) {
    const oldest = guards.keys().next().value;
    if (oldest !== undefined) guards.delete(oldest);
  }
  guards.set(id, kept);
  return kept.guard;
}

/** The sender as the workflow gives it: an id as text or a whole number; anything else is no sender (a Stranger). */
function senderOf(v: unknown): string | number | null {
  if (typeof v === "string" || typeof v === "number") return v;
  return null;
}

/**
 * One item: the check, then the output it goes to. Never throws: a setting, an input or a credential
 * that cannot become a check refuses the item (`basis: "unreadable"`), and `problem` tells the builder
 * which, in words that hold no value.
 */
export async function routeItem(credential: Credential, s: ItemSettings, deps: GuardDeps & { signal?: AbortSignal; problem?: (text: string) => void } = {}): Promise<Routed> {
  const problem = (text: string): Routed => {
    try {
      deps.problem?.(text);
    } catch {
      // A log that fails never changes a decision.
    }
    return unreadable();
  };
  if (typeof credential.url !== "string" || typeof credential.agentKey !== "string" || credential.agentKey.trim() === "") return problem("The Overtable credential needs an address and an agent key. The item was refused.");
  if (typeof s.operation !== "string" || s.operation.trim() === "") return problem("The Overtable node needs an operation. The item was refused.");
  const operation = s.operation.trim();
  const input = readInput(s.input);
  if (input === null) return problem("The Overtable node's input is not a JSON object. The item was refused.");
  let marks: ToolMarks;
  try {
    marks = marksOf(operation, s.fields, s.key);
  } catch {
    return problem("The Overtable node's rule fields or run-once key are not valid. The item was refused.");
  }
  let guard: Guard;
  try {
    guard = guardFor(credential.url, credential.agentKey, marks, deps);
  } catch {
    return problem("The Overtable address must start with https://. The item was refused.");
  }
  const channel = typeof s.channel === "string" && s.channel.trim() !== "" ? s.channel : null;
  const decision = await guard.decide({
    who: { channel, sender: senderOf(s.sender), owner: s.senderIsOwner === true },
    tool: operation,
    params: input,
    ...(deps.signal ? { signal: deps.signal } : {}),
  });
  if (decision.action === "run") return { output: "Run", result: { action: "run", basis: decision.basis, check: decision.check, say: null, until: null, input } };
  if (decision.action === "wait") return { output: "Waits", result: { action: "wait", basis: decision.basis, check: decision.check, say: decision.say, until: decision.until || null, input: null } };
  return { output: "Refused", result: { action: "refuse", basis: decision.basis, check: decision.check, say: decision.say, until: null, input: null } };
}

/** The channels the node offers, as the check names them. */
export const CHANNEL_OPTIONS: ReadonlyArray<{ name: string; value: string }> = PEOPLE_CHANNELS.map((c) => ({
  name: { telegram: "Telegram", whatsapp: "WhatsApp", signal: "Signal", discord: "Discord", slack: "Slack", imessage: "iMessage", phone: "Phone", sms: "SMS", mail: "Mail" }[c],
  value: c,
}));
