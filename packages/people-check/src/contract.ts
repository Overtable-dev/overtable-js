/**
 * The relay's contract of the check, as a plugin sees it: a copy of what the plugin sends and reads,
 * from the relay's own contract. This package depends on nothing, so the copy is kept honest by a
 * test that parses every request built here with the relay's own schema and compares the lists
 * below with the relay's.
 */

export const PEOPLE_CHECK_PATH = "/v1/people/check";
/**
 * `GET /v1/people/mode`: the agent's people mode, read only (relay #638). The guard asks it before a
 * call it cannot put into a check. It never registers and never writes: an agent with no mode reads
 * enforcing. Only `npx overtable connect` registers a plugin (`POST /v1/people/plugin`), never the
 * guard (round-4 review: asking the register route could make an agent observe).
 */
export const PEOPLE_MODE_PATH = "/v1/people/mode";
/**
 * `POST /v1/people/check/result`: after an allowed check, the tool's result (relay people/result.ts): done
 * with what the tool answered, or failed with nothing. Once per check, within the relay's window.
 */
export const PEOPLE_RESULT_PATH = "/v1/people/check/result";
/**
 * `POST /v1/people/verify` and `POST /v1/people/verify/confirm`: the identity check by code (relay
 * people/verify.ts), behind the plugin's one tool, `confirm_identity` (confirm.ts). The relay mails the
 * code to the address on file; its answers never hold an address, nor say whether a code left.
 */
export const PEOPLE_VERIFY_PATH = "/v1/people/verify";
export const PEOPLE_VERIFY_CONFIRM_PATH = "/v1/people/verify/confirm";

/** The channels anyone can write a sender on: there a code confirms one exact call, named by its check. */
export const CLAIMED_CHANNELS: ReadonlySet<string> = new Set(["imessage", "phone", "sms", "mail"]);
/** The channels the relay recognises a sender on. A channel outside the list cannot be checked. */
export const PEOPLE_CHANNELS = ["telegram", "whatsapp", "signal", "discord", "slack", "imessage", "phone", "sms", "mail"] as const;
export type PeopleChannel = (typeof PEOPLE_CHANNELS)[number];

export function isPeopleChannel(v: string): v is PeopleChannel {
  return (PEOPLE_CHANNELS as readonly string[]).includes(v);
}

/** The relay's limits on a request, mirrored so a request it would refuse is never sent. */
export const LIMITS = {
  sender: 128,
  operation: 64,
  fieldName: 40,
  fieldText: 200,
  fields: 20,
  /** The relay reads an amount and its currency as text only. */
  textFields: ["amount", "currency"] as readonly string[],
} as const;

/** A sender id the relay accepts: one line, no angle brackets. */
export const SENDER = /^[^\r\n\t<>]+$/;

export type FieldValue = string | number | boolean;

export interface PeopleCheckRequest {
  who: { channel: PeopleChannel; sender: string | null; owner: boolean };
  what: { operation: string; fields: Record<string, FieldValue> };
  key: string | null;
  digest: string;
}

export type Outcome = "allow" | "deny" | "escalate";

/** The part of the relay's PeopleCheckResult a plugin reads. Anything else in the answer is ignored. */
export interface PeopleCheckAnswer {
  check: string;
  outcome: Outcome;
  say: string;
  /**
   * With escalate: who decides (`owner` when the ask went to the owner, `other` for a role or a
   * member) and until when, as an ISO 8601 time this package wrote back itself.
   */
  waits: { for: "owner" | "other"; until: string } | null;
  /**
   * True only when Overtable confirmed the sender as the owner: the harness's word and an account
   * of the person marked as the owner (relay, lane P4 pull request 4a). A missing field reads false.
   */
  owner: boolean;
  /**
   * This agent's people mode is observing (relay, lane P4 pull request 4a): the tool runs whatever
   * the outcome, which Overtable records as what would have happened. A missing field reads false.
   */
  observing: boolean;
}
