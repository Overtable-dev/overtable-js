/**
 * What the agent is told when this package decides alone, with no answer from Overtable. Each is
 * an instruction to the agent, in the register of the relay's own sentences (its PEOPLE_SAY): the agent repeats the gist to the person, warmly and
 * simply. Never the rule, never the reason, never that Overtable could not be reached, never the
 * person's id.
 *
 * When Overtable refuses, its `say` is used instead (cleaned by `cleanSay`). When a request waits, the
 * sentence is one of the two below, chosen by who the answer says decides.
 */
export const LOCAL_SAY = {
  /** Overtable could not be reached (a timeout, a failed connection, a 429 or a 5xx). */
  unavailable: "Not done. This cannot be done right now. Say so kindly, say nothing is confirmed, and suggest trying again a little later.",
  /** The request waits, and Overtable's answer says the ask went to the owner. */
  asked: "Not done. The owner has been asked. Say so, and say nothing is confirmed.",
  /** The request waits for a decision that did not go to the owner by name (a role, a member). */
  decides: "Not done. The owner will decide. Say so, and say nothing is confirmed.",
  /** The call could not be put into a check (a value no rule can read, a channel the check does not know). */
  unreadable: "Not done. This cannot be done here. Say so kindly, and say nothing is confirmed.",
} as const;

/** The longest sentence passed to the agent. Overtable's sentences are one line; anything longer is cut. */
export const SAY_MAX = 300;

/**
 * Overtable's sentence, made safe to hand to the agent: one line, no control characters, at most
 * SAY_MAX characters. An empty result falls back to the local sentence of the same outcome.
 */
export function cleanSay(say: unknown, fallback: string): string {
  if (typeof say !== "string") return fallback;
  // Compatibility forms folded, then every control, format (zero width, bidi, tag characters),
  // private-use, unassigned and separator character turned into a space: nothing hidden reaches the agent.
  const one = say
    .normalize("NFKC")
    .replace(/[\p{Cc}\p{Cf}\p{Co}\p{Cn}\p{Cs}\p{Zl}\p{Zp}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (one.length === 0) return fallback;
  return one.length > SAY_MAX ? `${one.slice(0, SAY_MAX - 1)}\u2026` : one;
}
