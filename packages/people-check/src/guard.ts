import { callCheck, callMode, checkUrl, modeUrl as modeUrlOf, type CallFailure, type FetchLike } from "./client.js";
import { CLAIMED_CHANNELS, isPeopleChannel, LIMITS, SENDER, type Outcome, type PeopleChannel, type PeopleCheckAnswer, type PeopleCheckRequest } from "./contract.js";
import { actionId, actionKey, callDigest, exactCallId, NotCanonical, sha256Hex } from "./digest.js";
import { mapToolCall, type ToolMarks } from "./marks.js";
import { confirmIdentity, type ConfirmOutcome } from "./confirm.js";
import { reportResult, type ResultLogLine } from "./result.js";
import { cleanSay, LOCAL_SAY } from "./words.js";

/**
 * The guard: what a harness plugin calls at its hook, before a tool runs. It never asks the model
 * anything. It builds the check from who the harness says asked and from the tool call, calls
 * Overtable once, and turns the answer into one of three actions:
 *
 * - `run`: the tool runs.
 * - `refuse`: the tool does not run; `say` is the sentence for the agent.
 * - `wait`: the tool does not run; the owner decides on Overtable's approval page, and `say`
 *   tells the agent to say so and that nothing is confirmed.
 *
 * What counts as an answer (the owner's decision of 2 December, replacing choice (b)):
 *
 * - 200 with a readable result: Overtable's outcome. If the agent observes (`observing`), the tool
 *   runs whatever the outcome: an observing agent never stops anything.
 * - 401, 403 and 423 (a refused key, a kill switch of the owner's): refused, whatever the mode, and
 *   everything the guard kept is forgotten. A 401 or 403 also tells the builder on the machine
 *   ("Overtable refused this agent's key; nothing was run"), never the key.
 * - Any other 4xx but 429, and a 200 that cannot be read: the check could not be read. Overtable is
 *   asked for the agent's mode at once (never a cached word, attack re-review of #621, B1): an agent
 *   that observes runs the tool, and the log line says the check could not be read (`unread_observed`,
 *   with the failure); an agent that enforces is refused. While observing, nothing blocks (Founder
 *   Mode, F1(b), 6 December); fail closed only when enforcing.
 * - Overtable's "people checks are off here" answer (a 404 with `peopleOff: true`; Founder Mode,
 *   switching off, (c)): the agent's mode in that answer decides at once. "observing" runs, unchecked
 *   (`off_observed`; the relay notes it in the owner's audit trail); anything else is enforcing and
 *   refuses (`people_off`). A bare 404 is not that answer, and refuses as below.
 * - Only a timeout, a failed connection, 429 or 5xx is an outage. Then nothing runs for anyone but
 *   a sender Overtable itself last confirmed as the owner within the last day, whatever a rule said
 *   before. One exception: an agent Overtable last said observes, within the last day, stays
 *   observing (nothing is blocked); each such request is counted and reported at the next answer.
 *
 * What the guard keeps between calls is bound to the address and the agent key: a state written
 * under another key or relay is ignored.
 *
 * The sender's id goes to Overtable in the request and nowhere else: never to `log`, never into an
 * error, never into a sentence. The guard's own memory of the owner holds a digest of it only.
 */

export interface Who {
  /** The channel as the harness names it ("telegram", "whatsapp"...). Null: no channel. */
  channel: string | null;
  /** The sender's id exactly as the harness gives it. Null or missing: unknown, a Stranger. */
  sender: string | number | null | undefined;
  /** The harness's own word that the sender is the owner (OpenClaw `senderIsOwner`). Overtable decides. */
  owner: boolean;
  /**
   * The adapter's word that the harness positively says this run is local (the owner at the
   * terminal), never inferred from a missing requester and never from the message. Only with no
   * channel and no sender. A run with no requester and no such word is a Stranger.
   */
  local?: boolean;
}

export interface ToolCall {
  who: Who;
  tool: string;
  params: Record<string, unknown>;
  /** Aborts the check when the harness cancels the tool call. */
  signal?: AbortSignal;
}

/** Why the guard decided as it did. Safe to log: it never holds an id, a value or a key. */
export type Basis =
  /** Overtable answered, and the agent enforces. */
  | "checked"
  /** Overtable answered, and the agent observes: the tool runs, whatever the outcome. */
  | "observed"
  /** The harness says the run is local. Not a request from a person. */
  | "local"
  /** Overtable refused the request itself (a 4xx but 429), or answered something unreadable, and the agent enforces (or the key or a kill switch refused it). */
  | "rejected"
  /** Overtable refused the request itself, or answered something unreadable, and the agent observes: the tool runs; the check could not be read. */
  | "unread_observed"
  /** People checks are off on Overtable and the relay says the agent observes: the tool runs, unchecked. */
  | "off_observed"
  /** People checks are off on Overtable and the agent enforces (or its mode is unknown): refused. */
  | "people_off"
  /** Outage; the sender is the owner Overtable last confirmed. */
  | "owner_unchecked"
  /** Outage; Overtable last said this agent observes: nothing is blocked, the request is counted. */
  | "observing_unchecked"
  /** Outage; refused. */
  | "unreachable"
  /** The call could not be put into a check: no channel, a channel or a value the check cannot carry. */
  | "unreadable";

export type Decision =
  | { action: "run"; basis: Basis; check: string | null }
  | { action: "refuse"; basis: Basis; check: string | null; say: string }
  | { action: "wait"; basis: "checked"; check: string; say: string; until: string };

const OBSERVING: ReadonlySet<Basis> = new Set(["observed", "unread_observed", "off_observed", "observing_unchecked"]);

/**
 * The tool ran because the agent observes, whatever the rules say. A code must never lead to that call
 * being made again, so a plugin forgets the check it kept for `confirm_identity` (see confirm.ts).
 */
export function ranObserving(d: Decision): boolean {
  return d.action === "run" && OBSERVING.has(d.basis);
}

/** One line per decision, for the builder's log. Names and outcomes only. */
export interface GuardLogLine {
  event: "decision";
  tool: string;
  operation: string | null;
  action: Decision["action"];
  basis: Basis;
  check: string | null;
  /** Overtable's outcome when the agent observes and the tool ran anyway; null otherwise. */
  would: Outcome | null;
  /** Why Overtable gave no answer; `cooldown`: Overtable failed a moment ago, so no call was made. */
  failure: CallFailure | "cooldown" | null;
  ms: number;
}

/**
 * What the guard remembers from Overtable's answers, to decide alone during an outage. Digests and
 * times only, never an id.
 */
export interface GuardState {
  /** `stateBinding(url, agentKey)`: a state written under another key or relay is ignored. */
  bind: string;
  /** When Overtable last said this agent observes (ms since the epoch); null when it last said enforcing. */
  observing: number | null;
  /** Digest of channel and sender (`ownerDigest`) to when Overtable last confirmed that sender as the owner. */
  owners: Record<string, number>;
  /** Requests that ran unchecked while observing and Overtable could not be reached, not reported yet. */
  missed: number;
}

/** Where the state is kept between restarts. The default keeps it in memory. */
export interface StateStore {
  load(): unknown;
  save(state: GuardState): void;
  /** Removes what is kept: used when a save fails, so an older state is never read back. */
  clear?(): void;
}

export interface GuardOptions {
  /** The relay's address, https://app.overtable.dev. */
  url: string;
  /** The owner's agent key (scope relais:send). Kept in this object only. */
  agentKey: string;
  marks?: ToolMarks;
  /**
   * The harness's channel names that differ from the check's, e.g. `{ bluebubbles: "imessage",
   * email: "mail" }`. A name that is neither a check channel nor here cannot be checked.
   */
  channelAliases?: Record<string, string>;
  /** One attempt, then the guard decides alone. Default 3 s: well inside every harness's own hook timeout. */
  timeoutMs?: number;
  /**
   * After Overtable fails to answer (timeout, connection, 429 or 5xx), the next calls in this window
   * decide alone without calling. Default 5 s. A refusal of the request (another 4xx) or a call the
   * harness cancelled starts no window.
   */
  cooldownMs?: number;
  /** How long Overtable's word that the agent observes, and each confirmation of the owner, is trusted. Default 24 hours. */
  stateMaxAgeMs?: number;
  stateStore?: StateStore;
  fetch?: FetchLike;
  now?: () => number;
  log?: (line: GuardLogLine) => void;
  /** One plain sentence for the builder on the machine (the key refused, requests that ran unchecked). Never a key, an id or a value. */
  notice?: (text: string) => void;
}

export const GUARD_DEFAULTS = { timeoutMs: 3_000, cooldownMs: 5_000, stateMaxAgeMs: 24 * 60 * 60 * 1000 } as const;

export const GUARD_NOTICE = {
  keyRefused: "Overtable refused this agent's key; nothing was run. Check the key, or run npx overtable connect again.",
  missed: (n: number) => `${n} ${n === 1 ? "request" : "requests"} ran while Overtable could not be reached; your agent observes, so ${n === 1 ? "it was" : "they were"} not checked.`,
} as const;

export function memoryStateStore(): StateStore {
  let state: GuardState | null = null;
  return {
    load: () => state,
    save: (s) => {
      state = { bind: s.bind, observing: s.observing, owners: { ...s.owners }, missed: s.missed };
    },
    clear: () => {
      state = null;
    },
  };
}

/** What binds a kept state to one relay and one agent key: a digest, never the key. */
export function stateBinding(url: string, agentKey: string): string {
  return sha256Hex(`overtable-state\n${checkUrl(url)}\n${agentKey.trim()}`);
}

/** The sender as the check carries it: a one-line id the relay accepts, or null (a Stranger). */
export function senderId(raw: Who["sender"]): string | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "number") return Number.isSafeInteger(raw) && raw >= 0 ? String(raw) : null;
  if (typeof raw !== "string") return null;
  const s = raw.trim();
  if (s.length === 0 || s.length > LIMITS.sender || !SENDER.test(s)) return null;
  return s;
}

/** How the guard remembers a sender Overtable confirmed as the owner: a digest, never the id. */
export function ownerDigest(channel: PeopleChannel, sender: string): string {
  return sha256Hex(`overtable-owner\n${channel}\n${sender}`);
}

/** Overtable is down or overloaded: an outage. Anything else that is not a 200 is an answer, and refuses. */
function isOutage(f: CallFailure): boolean {
  if (f === "timeout" || f === "network") return true;
  if (f.startsWith("http_")) {
    const status = Number(f.slice(5));
    return status === 429 || status >= 500;
  }
  return false;
}

/** The owner's kill switches and a refused key: what the guard kept is no longer to be trusted. */
function forgets(f: CallFailure): boolean {
  return f === "http_401" || f === "http_403" || f === "http_423";
}

const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** A state read from a store, checked field by field: anything odd, or another binding, is no state (the stricter case). */
export function readState(raw: unknown, bind: string): GuardState {
  const empty: GuardState = { bind, observing: null, owners: {}, missed: 0 };
  if (raw === null || typeof raw !== "object") return empty;
  const r = raw as Record<string, unknown>;
  if (r.bind !== bind) return empty;
  const owners: Record<string, number> = {};
  if (r.owners && typeof r.owners === "object" && !Array.isArray(r.owners)) {
    for (const [k, v] of Object.entries(r.owners as Record<string, unknown>)) if (/^[0-9a-f]{64}$/.test(k) && finite(v)) owners[k] = v;
  }
  return { bind, observing: finite(r.observing) ? r.observing : null, owners, missed: finite(r.missed) && r.missed >= 0 ? Math.floor(r.missed) : 0 };
}

export interface Guard {
  decide(call: ToolCall): Promise<Decision>;
  /**
   * After a tool ran on a decision that named a check: reports its result to Overtable (Founder Mode,
   * F4), short scalar fields only (result.ts). Never throws; the line says what came of it.
   */
  report(check: string, outcome: { failed: boolean; result?: unknown }): Promise<ResultLogLine>;
  /**
   * The operation a tool call is checked as (its mark's, else the tool's name), or null when it cannot be
   * one. Never throws. The plugins keep the last one Overtable checked in a conversation, for `confirm`.
   */
  operationOf(tool: string, params: Record<string, unknown>): string | null;
  /** What tells one action from another in the plugin's memory (digest.ts, actionId), or null when the call cannot be read. Never throws, never sent. */
  actionOf(tool: string, params: Record<string, unknown>): string | null;
  /** The very call, its tool and every parameter (digest.ts, exactCallId), or null when it cannot be read. Never throws, never sent. */
  callOf(tool: string, params: Record<string, unknown>): string | null;
  /**
   * One use of the model's tool `confirm_identity` (Founder Mode, F5; confirm.ts): who writes is the
   * harness's, the channel read through the same aliases as the check. Never throws.
   */
  confirm(call: { who: { channel: string | null; sender: string | null }; args: unknown; operation: string | null; check?: string | null; ran?: boolean | "other"; verification: string | null }): Promise<ConfirmOutcome>;
}

export function createGuard(options: GuardOptions): Guard {
  const url = checkUrl(options.url);
  const modeUrl = modeUrlOf(options.url);
  if (typeof options.agentKey !== "string" || options.agentKey.trim() === "") throw new Error("An agent key is needed");
  const agentKey = options.agentKey.trim();
  const bind = stateBinding(url, agentKey);
  const timeoutMs = options.timeoutMs ?? GUARD_DEFAULTS.timeoutMs;
  const cooldownMs = options.cooldownMs ?? GUARD_DEFAULTS.cooldownMs;
  const maxAge = options.stateMaxAgeMs ?? GUARD_DEFAULTS.stateMaxAgeMs;
  const store = options.stateStore ?? memoryStateStore();
  const doFetch: FetchLike = options.fetch ?? (globalThis.fetch as unknown as FetchLike);
  const now = options.now ?? Date.now;
  const log = options.log ?? (() => {});
  const notify = (text: string): void => {
    try {
      options.notice?.(text);
    } catch {
      // A notice that fails never changes a decision.
    }
  };
  const aliases = options.channelAliases ?? {};
  let quietUntil = 0;

  const channelOf = (name: string): PeopleChannel | null => {
    const n = name.trim().toLowerCase();
    if (isPeopleChannel(n)) return n;
    const alias = Object.hasOwn(aliases, n) ? aliases[n] : undefined;
    return alias !== undefined && isPeopleChannel(alias) ? alias : null;
  };

  const load = (): GuardState => {
    try {
      return readState(store.load(), bind);
    } catch {
      return readState(null, bind);
    }
  };
  const save = (state: GuardState): void => {
    try {
      store.save(state);
    } catch {
      // A state that cannot be written must not leave an older one to be read back.
      try {
        store.clear?.();
      } catch {
        // Nothing more can be done: the next load reads whatever is left, bound to this key.
      }
    }
  };
  /** Trusted: written from Overtable's answer less than `maxAge` ago, and not in the future (a clock moved back). */
  const fresh = (at: number): boolean => {
    const t = now();
    return t - at <= maxAge && at <= t + 60_000;
  };

  /** The harness says owner, and Overtable confirmed this very sender as the owner within the last day. */
  const confirmedOwner = (who: Who, channel: PeopleChannel | null, state: GuardState): boolean => {
    // On a channel anyone can claim, Overtable never confirms an owner: one kept from before is not believed (review of #918, F1).
    if (who.owner !== true || channel === null || CLAIMED_CHANNELS.has(channel)) return false;
    const sender = senderId(who.sender);
    if (sender === null) return false;
    const at = state.owners[ownerDigest(channel, sender)];
    return at !== undefined && fresh(at);
  };

  /**
   * No answer from Overtable, or no check possible: the confirmed owner runs; an agent Overtable
   * last said observes stays observing (counted); everything else is refused.
   */
  const alone = (who: Who, channel: PeopleChannel | null, refused: Decision): Decision => {
    const state = load();
    if (confirmedOwner(who, channel, state)) return { action: "run", basis: "owner_unchecked", check: null };
    if (state.observing !== null && fresh(state.observing)) {
      state.missed += 1;
      save(state);
      return { action: "run", basis: "observing_unchecked", check: null };
    }
    return refused;
  };
  const unreadable: Decision = { action: "refuse", basis: "unreadable", check: null, say: LOCAL_SAY.unreadable };
  const unreachable: Decision = { action: "refuse", basis: "unreachable", check: null, say: LOCAL_SAY.unavailable };

  /** Overtable answered: the requests counted while it could not be reached are reported, and its word on the mode replaces the cached one. */
  const rememberMode = (state: GuardState, observing: boolean, at: number): void => {
    if (state.missed > 0) notify(GUARD_NOTICE.missed(state.missed));
    state.missed = 0;
    state.observing = observing ? at : null;
  };

  const remember = (channel: PeopleChannel, sender: string | null, answer: PeopleCheckAnswer): void => {
    const state = load();
    const at = now();
    rememberMode(state, answer.observing, at);
    if (sender !== null) {
      const d = ownerDigest(channel, sender);
      if (answer.owner) state.owners[d] = at;
      else delete state.owners[d];
    }
    for (const [d, t] of Object.entries(state.owners)) if (!fresh(t)) delete state.owners[d];
    save(state);
  };

  type Inner = { d: Decision; operation: string | null; failure: GuardLogLine["failure"]; would: Outcome | null };

  /** An answer from Overtable that refuses (any 4xx but 429, a redirect, something unreadable): forgets on the kill switches, tells the builder of a refused key. */
  const refusedBy = (failure: CallFailure): Decision => {
    if (forgets(failure)) save(readState(null, bind));
    if (failure === "http_401" || failure === "http_403") notify(GUARD_NOTICE.keyRefused);
    return { action: "refuse", basis: "rejected", check: null, say: LOCAL_SAY.unreadable };
  };

  /**
   * Overtable refused the request itself (a 4xx but 401, 403, 423 and 429) or answered something that
   * cannot be read: while observing nothing blocks (Founder Mode, F1(b)). The mode is asked now, so an
   * owner who switched to enforcing is never bypassed by a cached word: observing runs, enforcing
   * refuses. If the mode cannot be asked (an outage), a fresh cached "observing" runs; anything else refuses.
   */
  const unread = async (failure: CallFailure, signal?: AbortSignal): Promise<Decision> => {
    if (forgets(failure) || failure === "cancelled") return refusedBy(failure);
    const observedRun: Decision = { action: "run", basis: "unread_observed", check: null };
    const res = await callMode({ url: modeUrl, agentKey, timeoutMs, fetch: doFetch, ...(signal ? { signal } : {}) });
    if (!res.ok) {
      if (isOutage(res.failure)) {
        quietUntil = now() + cooldownMs;
        const cached = load().observing;
        return cached !== null && fresh(cached) ? observedRun : refusedBy(failure);
      }
      return refusedBy(res.failure);
    }
    const fresher = load();
    rememberMode(fresher, res.observing, now());
    save(fresher);
    return res.observing ? observedRun : refusedBy(failure);
  };

  /**
   * A call that cannot be put into a check (no channel, a channel the check does not know, a value
   * no rule can read, parameters too large or too deep). Overtable is never told what it was, so its
   * answer to it is never known: a cached "observing" alone must not let it run, for the owner may
   * have switched to enforcing since (attack re-review of #621, B1).
   * - The owner Overtable confirmed in the last day: the mode is asked, so the kill switches reach it.
   * - Nothing cached says observing: refused, no call.
   * - Cached observing: Overtable is asked for the agent's mode now, and the call runs only on a
   *   fresh "observing". If Overtable cannot be reached, the owner's outage rule decides (observing
   *   stays observing, counted); any other answer refuses.
   */
  const cannotCheck = async (who: Who, channel: PeopleChannel | null, operation: string | null, signal?: AbortSignal): Promise<Inner> => {
    const plain = (d: Decision, failure: GuardLogLine["failure"] = null): Inner => ({ d, operation, failure, would: null });
    const state = load();
    // The confirmed owner's call is asked about too, so the kill switches reach it: a paused agent,
    // a frozen account or a refused key (401/403/423) refuses and forgets (round 3, the MEDIUM).
    // Any other answer runs it; an outage keeps the owner's outage rule (alone runs the owner).
    const owner = confirmedOwner(who, channel, state);
    if (!owner && (state.observing === null || !fresh(state.observing))) return plain(unreadable);
    if (now() < quietUntil) return plain(alone(who, channel, unreadable), "cooldown");
    const res = await callMode({ url: modeUrl, agentKey, timeoutMs, fetch: doFetch, ...(signal ? { signal } : {}) });
    if (!res.ok) {
      if (isOutage(res.failure)) {
        quietUntil = now() + cooldownMs;
        return plain(alone(who, channel, unreadable), res.failure);
      }
      // People checks off: an observing agent runs, unchecked (Founder Mode, switching off, (c)).
      if (res.failure === "people_off_observing") return plain({ action: "run", basis: "off_observed", check: null }, res.failure);
      return plain(refusedBy(res.failure), res.failure);
    }
    const fresher = load();
    rememberMode(fresher, res.observing, now());
    save(fresher);
    if (owner) return plain({ action: "run", basis: "owner_unchecked", check: null });
    return plain(res.observing ? { action: "run", basis: "observed", check: null } : unreadable);
  };

  const decideCall = async (call: ToolCall): Promise<Inner> => {
    const plain = (d: Decision, operation: string | null = null): Inner => ({ d, operation, failure: null, would: null });
    const who = call.who;
    if (who.channel === null) {
      // Local only on the harness's positive word, with no sender. Anything else is someone the check cannot place.
      if (who.local === true && senderId(who.sender) === null) return plain({ action: "run", basis: "local", check: null });
      return cannotCheck(who, null, null, call.signal);
    }

    const channel = channelOf(who.channel);
    const mapped = mapToolCall(options.marks, call.tool, call.params);
    const operation = mapped.ok ? mapped.operation : null;
    if (channel === null || !mapped.ok) return cannotCheck(who, channel, operation, call.signal);

    const sender = senderId(who.sender);
    let request: PeopleCheckRequest;
    try {
      request = {
        who: { channel, sender, owner: who.owner === true },
        what: { operation: mapped.operation, fields: mapped.fields },
        key: actionKey(mapped.operation, mapped.keyParts),
        digest: callDigest({ channel, sender, tool: call.tool, operation: mapped.operation, params: call.params }),
      };
    } catch (e) {
      if (!(e instanceof NotCanonical)) throw e;
      return cannotCheck(who, channel, operation, call.signal);
    }

    if (now() < quietUntil) return { d: alone(who, channel, unreachable), operation, failure: "cooldown", would: null };
    const res = await callCheck({ url, agentKey, request, timeoutMs, fetch: doFetch, ...(call.signal ? { signal: call.signal } : {}) });
    if (!res.ok) {
      if (isOutage(res.failure)) {
        quietUntil = now() + cooldownMs;
        return { d: alone(who, channel, unreachable), operation, failure: res.failure, would: null };
      }
      // People checks off (Founder Mode, switching off, (c)): the relay's word on the mode decides, at once.
      if (res.failure === "people_off_observing") return { d: { action: "run", basis: "off_observed", check: null }, operation, failure: res.failure, would: null };
      if (res.failure === "people_off") return { d: { action: "refuse", basis: "people_off", check: null, say: LOCAL_SAY.unreadable }, operation, failure: res.failure, would: null };
      // An answer that refuses: the key or a kill switch of the owner's refuses; the request itself runs while observing.
      return { d: await unread(res.failure, call.signal), operation, failure: res.failure, would: null };
    }
    const a = res.answer;
    remember(channel, sender, a);
    if (a.observing) return { d: { action: "run", basis: "observed", check: a.check }, operation, failure: null, would: a.outcome };
    if (a.outcome === "allow") return plain({ action: "run", basis: "checked", check: a.check }, operation);
    if (a.outcome === "deny") return plain({ action: "refuse", basis: "checked", check: a.check, say: cleanSay(a.say, LOCAL_SAY.unreadable) }, operation);
    // "The owner has been asked" only when the answer says the ask went to the owner (decision of 2 December).
    const say = a.waits?.for === "owner" ? LOCAL_SAY.asked : LOCAL_SAY.decides;
    return plain({ action: "wait", basis: "checked", check: a.check, say, until: a.waits?.until ?? "" }, operation);
  };

  return {
    async report(check, outcome) {
      try {
        return await reportResult({ url: options.url, agentKey, check, failed: outcome.failed, result: outcome.result, timeoutMs, fetch: doFetch });
      } catch {
        return { event: "result", check, status: outcome.failed ? "failed" : "done", fields: 0, kept: false, failure: "network", fallback: false };
      }
    },
    operationOf(tool, params) {
      try {
        const mapped = mapToolCall(options.marks, tool, params);
        return mapped.ok ? mapped.operation : null;
      } catch {
        return null;
      }
    },
    actionOf(tool, params) {
      try {
        const mapped = mapToolCall(options.marks, tool, params);
        return mapped.ok ? actionId(mapped.operation, mapped.keyParts, params) : null;
      } catch {
        return null;
      }
    },
    callOf(tool, params) {
      try {
        return exactCallId(tool, params);
      } catch {
        return null;
      }
    },
    async confirm(call) {
      const channel = typeof call.who.channel === "string" ? channelOf(call.who.channel) : null;
      return confirmIdentity({ url: options.url, agentKey, who: { channel, sender: call.who.sender }, args: call.args, operation: call.operation, check: call.check ?? null, ran: call.ran ?? false, verification: call.verification, timeoutMs, fetch: doFetch });
    },
    async decide(call) {
      const started = now();
      let r: Inner;
      try {
        r = await decideCall(call);
      } catch {
        // Nothing here is expected to throw; if something does, the call is one that cannot be checked.
        r = { d: unreadable, operation: null, failure: null, would: null };
      }
      try {
        log({ event: "decision", tool: call.tool, operation: r.operation, action: r.d.action, basis: r.d.basis, check: r.d.check, would: r.would, failure: r.failure, ms: Math.max(0, now() - started) });
      } catch {
        // A log that fails never changes a decision.
      }
      return r.d;
    },
  };
}
