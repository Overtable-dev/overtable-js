import { checkUrl, type CallFailure, type FetchLike } from "./client.js";
import { CLAIMED_CHANNELS, PEOPLE_VERIFY_CONFIRM_PATH, PEOPLE_VERIFY_PATH, SENDER, isPeopleChannel, type PeopleChannel } from "./contract.js";

/**
 * The one tool a plugin gives the model (Founder Mode, F5): `confirm_identity`. When Overtable says a
 * person must be confirmed first, the agent calls it once to send a code to the email on file, then
 * again with the code the person gives back.
 *
 * - The model gives only what the person said: the name they say they are, and later the code. Who
 *   writes (channel and sender) is the harness's, never the model's, exactly as for the check.
 * - The agent key stays in the plugin, and the address never reaches the model: the relay mails the
 *   code to the address on file, and its answer holds no address.
 * - The method named in the mail is the last operation Overtable checked in this conversation, as
 *   the plugin saw it; the model cannot choose it.
 * - On imessage, phone, sms and mail, anyone can write the sender, so the code confirms one exact call, once: the
 *   plugin names that operation's check (`pc_...`), and the agent is told to make the same call again.
 *   With no check to name, nothing is sent, and a code is not read back either.
 * - On every channel, when the last call ran because the agent observes (`ranObserving`), no code is asked
 *   or read back: the agent would make that call again, and it would run twice. The same when the very call
 *   a code is for ran since on Overtable's word (approved, allowed by a rule): the plugin passes `ran: true`.
 * - The reference of the code (`pv_...`) stays in the plugin, by conversation and sender, so a code
 *   read back is confirmed against the request it answers.
 * - Rate limits are the relay's (three codes a day per address and per sender, three misses close
 *   a code). The plugin makes one call per use of the tool, never a retry.
 *
 * What the agent is told is one of the sentences below, word for word (Founder Mode, F5). "Can't be
 * confirmed here" only where the plugin knows it: Overtable answers 404 (people or identity checks
 * off), or the plugin has no channel, no sender or no checked operation to name. Every other failure
 * (busy, a rate limit, an outage, a refused key) gets one and the same sentence, so nothing about the
 * relay's state differs between them; a failure is never told as a code that left, nor as a person who
 * is not on file.
 */

export const CONFIRM_TOOL = "confirm_identity";

export const CONFIRM_DESCRIPTION =
  "Confirms who is writing. Use it when Overtable says the person must be confirmed first. Call it once to send a code to the email on file, then call it again with the code the person gives you.";

export const CONFIRM_PARAMS = {
  person: "the name the person says they are, as they gave it",
  code: "the code the person gives you",
} as const;

/** The tool's parameters, as JSON Schema: both optional, text only. */
export const CONFIRM_SCHEMA = {
  type: "object",
  properties: {
    person: { type: "string", description: CONFIRM_PARAMS.person },
    code: { type: "string", description: CONFIRM_PARAMS.code },
  },
  additionalProperties: false,
} as const;

/**
 * The tool's own arguments, exactly: `person` and `code`, text (a code may be a whole number), nothing
 * else. Null for any other shape. A plugin lets a call named `confirm_identity` through its check only
 * with this shape (attack review of #686): a call that carries anything else is checked like any tool.
 */
export function ownToolArgs(params: unknown): { person?: string; code?: string | number } | null {
  if (params === null || typeof params !== "object" || Array.isArray(params)) return null;
  const out: { person?: string; code?: string | number } = {};
  for (const [k, v] of Object.entries(params as Record<string, unknown>)) {
    if (k === "person" && typeof v === "string" && v.length <= 1_000) out.person = v;
    else if (k === "code" && ((typeof v === "string" && v.length <= 64) || (typeof v === "number" && Number.isInteger(v) && v >= 0 && v < 1e12))) out.code = v;
    else return null;
  }
  return out;
}

export const CONFIRM_SAY = {
  sent: "If this person has a confirmed email on file, a code was sent there. Ask them to reply with it, and say that if nothing arrives in a few minutes, they can't be confirmed this way. Do not say which address.",
  cannot: "This person can't be confirmed here. Say so kindly; nothing is done.",
  /** The last call ran because the agent observes, or the call the code is for ran since: "nothing is done" would not be true. */
  cannotRan: "This person can't be confirmed here. Say so kindly. The call has already run: don't run it again, and don't say it was refused.",
  confirmed: "Confirmed. You can go on.",
  confirmedOnce: "Confirmed for this request only. Make the same call again, with nothing changed.",
  wrong: "That code didn't work. Ask the person to check it, or offer to send a new one.",
  unavailable: "This can't be done right now. Ask the person to try again in a little while; nothing has been done.",
} as const;

export type ConfirmSay = keyof typeof CONFIRM_SAY;

/** What a use of the tool came to, for the builder's log: names and statuses only, never a name, a code or an id. */
export interface ConfirmLogLine {
  event: "confirm";
  step: "send" | "code";
  said: ConfirmSay;
  failure: CallFailure | "no_channel" | "no_sender" | "no_operation" | "no_request" | null;
}

/** The reference of a code request, kept by the plugin: never shown to the model. */
const VERIFICATION = /^pv_[A-Za-z0-9_-]{1,64}$/;

/**
 * On mail, what follows a confirmation (Founder Mode): the answer to the confirmed request goes to the
 * address that was confirmed, never to one the writer put in a Reply-To or a Cc. An allowed call gives the
 * agent no text of its own, so it is said here, just before the one call the confirmation is for.
 */
export const MAIL_ANSWER_SAY = { before: " Send the answer only to ", unnamed: "the address you sent as sender", after: ", never to a Reply-To or a Cc." } as const;

/** A plain address, ASCII only: no display name, quote, space or line break can be part of it. */
const PLAIN_ADDRESS = /^[A-Za-z0-9_+-]+(?:\.[A-Za-z0-9_+-]+)*@(?:[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\.)+[A-Za-z]{2,24}$/;

/**
 * The sentence on mail. Whoever sent the mail wrote its sender, and the agent reads this: the address is
 * named only when it is a plain one, in lower case, as the relay reads it; anything else is never repeated.
 */
export function mailAnswerSay(sender: string): string {
  const plain = sender.length <= 254 && sender.indexOf("@") <= 64 && PLAIN_ADDRESS.test(sender);
  return MAIL_ANSWER_SAY.before + (plain ? sender.toLowerCase() : MAIL_ANSWER_SAY.unnamed) + MAIL_ANSWER_SAY.after;
}

/** The reference of a check, as the relay reads it. */
const CHECK = /^pc_[A-Za-z0-9_-]{1,64}$/;

/** The name as the person gave it, made fit to send: one line, no angle brackets, at most 80 characters. Empty: none. */
export function personName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const one = raw
    .normalize("NFKC")
    .replace(/[\p{Cc}\p{Cf}\p{Co}\p{Cn}\p{Cs}\p{Zl}\p{Zp}<>]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (one === "") return null;
  return cut(one, 80).trim() || null;
}

/** At most `max` UTF-16 units, as the relay counts them, never splitting a character. */
function cut(s: string, max: number): string {
  let out = "";
  for (const ch of s) {
    if (out.length + ch.length > max) break;
    out += ch;
  }
  return out;
}

/** The code as the person gave it: at most 32 characters, as the relay reads it. Empty: none. */
export function codeText(raw: unknown): string | null {
  if (typeof raw === "number" && Number.isInteger(raw) && raw >= 0) return String(raw);
  if (typeof raw !== "string") return null;
  const t = raw.trim();
  return t === "" ? null : cut(t, 32);
}

export function verifyUrl(base: string): string {
  return new URL(PEOPLE_VERIFY_PATH, new URL(checkUrl(base)).origin).toString();
}

export function verifyConfirmUrl(base: string): string {
  return new URL(PEOPLE_VERIFY_CONFIRM_PATH, new URL(checkUrl(base)).origin).toString();
}

type Posted = { ok: true; body: unknown } | { ok: false; failure: CallFailure };

async function post(o: { url: string; agentKey: string; body: unknown; timeoutMs: number; fetch: FetchLike }): Promise<Posted> {
  const timer = new AbortController();
  const timeout = setTimeout(() => timer.abort(), o.timeoutMs);
  try {
    const res = await o.fetch(o.url, {
      method: "POST",
      headers: { authorization: `Bearer ${o.agentKey}`, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(o.body),
      signal: timer.signal,
      redirect: "manual",
    });
    if (res.status !== 200) {
      void res.body?.cancel?.().catch(() => {});
      return { ok: false, failure: `http_${res.status}` };
    }
    const text = await res.text();
    if (text.length > 4096) return { ok: false, failure: "malformed" };
    try {
      return { ok: true, body: JSON.parse(text) as unknown };
    } catch {
      return { ok: false, failure: "malformed" };
    }
  } catch {
    return { ok: false, failure: timer.signal.aborted ? "timeout" : "network" };
  } finally {
    clearTimeout(timeout);
  }
}

/** Who writes, as the harness gives it, for the tool: a channel the check knows and a sender. */
export interface ConfirmWho {
  channel: PeopleChannel | null;
  sender: string | null;
}

export interface ConfirmCall {
  url: string;
  agentKey: string;
  who: ConfirmWho;
  /** The tool's arguments, from the model. */
  args: unknown;
  /** The last operation Overtable checked in this conversation, or null. */
  operation: string | null;
  /** That operation's check (`pc_...`), or null: what a code is for on imessage, phone, sms and mail, when it is asked and when it is read back. Absent: none. */
  check?: string | null;
  /**
   * True when the last call ran because the agent observes (`ranObserving`), or the very call the code is for ran
   * since on Overtable's word: there is then no call left to confirm, on any channel. "other" when the code is for another call than the one that ran: refused the
   * same, but the agent is not told that the call has run.
   */
  ran?: boolean | "other";
  /** The reference of the code this conversation's sender last asked for, kept by the plugin, or null. */
  verification: string | null;
  timeoutMs: number;
  fetch: FetchLike;
}

export interface ConfirmOutcome {
  /** The sentence for the agent. */
  say: string;
  /** What the plugin keeps for this conversation and sender afterwards: a new reference, null to forget it, or undefined to keep what it had. */
  verification: string | null | undefined;
  log: ConfirmLogLine;
}

const failed = (failure: CallFailure): ConfirmSay => (failure === "http_404" ? "cannot" : "unavailable");

/** One use of the tool. Never throws. */
export async function confirmIdentity(c: ConfirmCall): Promise<ConfirmOutcome> {
  const args = c.args !== null && typeof c.args === "object" && !Array.isArray(c.args) ? (c.args as Record<string, unknown>) : {};
  const code = codeText(args.code);
  const step: ConfirmLogLine["step"] = code === null ? "send" : "code";
  const out = (said: ConfirmSay, failure: ConfirmLogLine["failure"], verification: string | null | undefined = undefined): ConfirmOutcome => ({ say: CONFIRM_SAY[said], verification, log: { event: "confirm", step, said, failure } });
  try {
    // Before anything else, on every channel: after "You can go on." the agent would make the call that ran again.
    if (c.ran === true || c.ran === "other") return out(c.ran === "other" ? "cannot" : "cannotRan", "no_operation");
    if (c.who.channel === null || !isPeopleChannel(c.who.channel)) return out("cannot", "no_channel");
    const sender = typeof c.who.sender === "string" ? c.who.sender.trim() : "";
    if (sender === "" || sender.length > 128 || !SENDER.test(sender)) return out("cannot", "no_sender");
    const who = { channel: c.who.channel, sender };
    const claimed = CLAIMED_CHANNELS.has(who.channel);
    // On those channels a code is for one call, to be made again once: with none left to make, nothing is asked or read back.
    const noCall = claimed && !(typeof c.check === "string" && CHECK.test(c.check));

    if (code !== null) {
      // A code with no request of this sender's in this conversation: it cannot match anything.
      if (c.verification === null || !VERIFICATION.test(c.verification)) return out("wrong", "no_request");
      if (noCall) return out("cannot", "no_operation");
      const res = await post({ url: verifyConfirmUrl(c.url), agentKey: c.agentKey, body: { verification: c.verification, who, code }, timeoutMs: c.timeoutMs, fetch: c.fetch });
      if (!res.ok) return out(failed(res.failure), res.failure);
      const confirmed = res.body !== null && typeof res.body === "object" && (res.body as { confirmed?: unknown }).confirmed === true;
      if (!confirmed) return out("wrong", null);
      const done = out(claimed ? "confirmedOnce" : "confirmed", null, null);
      return who.channel === "mail" ? { ...done, say: done.say + mailAnswerSay(who.sender) } : done;
    }

    if (c.operation === null || noCall) return out("cannot", "no_operation");
    const person = personName(args.person);
    // The check is sent only where the relay needs it, so a relay that does not know the field answers the other channels as before.
    const body = { who, ...(person !== null ? { person } : {}), what: { operation: c.operation }, ...(claimed ? { check: c.check } : {}) };
    const res = await post({ url: verifyUrl(c.url), agentKey: c.agentKey, body, timeoutMs: c.timeoutMs, fetch: c.fetch });
    if (!res.ok) return out(failed(res.failure), res.failure);
    const ref = res.body !== null && typeof res.body === "object" ? (res.body as { verification?: unknown }).verification : undefined;
    if (typeof ref !== "string" || !VERIFICATION.test(ref)) return out("unavailable", "malformed");
    return out("sent", null, ref);
  } catch {
    return out("unavailable", "network");
  }
}
