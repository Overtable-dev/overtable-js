/**
 * The eight starter rules (the people plan, section 1, "The eight ready rules"; lane P4):
 * what `overtable connect` leaves beside the marks file for a builder to read, edit and push.
 *
 * Two files, in the shapes `overtable push` already reads (src/rules/commands.ts):
 * - `overtable/rules.yaml`: the rules, in the console's rule format, every one with `mode: enforce`;
 *   the agent's own mode holds them back while it observes (Founder Mode, F2).
 * - `overtable/operations.mjs`: the methods those rules name, as data, to rename.
 *
 * Each rule has a civil name and one sentence, then its lines. Approvals (lane P2) and identity
 * checks (lane P3) have shipped, so the rules that use them are lines. A rule that needs something
 * no plugin does yet (report a tool's result, check a message as it arrives) is in the file but off:
 * its lines are commented, under one line that says what turns it on. Two of the eight are not lines of this file at all
 * (a method's `effect`, a mark's `key`); the file says where they live.
 *
 * Safe by construction: an own method no rule answers waits for the owner (`default.<name>`), an
 * amount is in the format `amount` (decimal text such as "38.00"), so any other text is refused
 * before a rule on every path, an amount left out turns every refusal that reads one into a wait
 * for the owner (#866), and the most restrictive rule wins. So removing or commenting a line here never lets more through than the line did.
 */

export const STARTER_DIR = "overtable";
export const STARTER_RULES_FILE = "rules.yaml";
export const STARTER_OPERATIONS_FILE = "operations.mjs";
/** The names `overtable push` looks for, in its order (src/rules/commands.ts, OPERATION_FILES). */
export const OPERATION_FILE_NAMES = ["operations.ts", "operations.mts", "operations.mjs", "operations.js"] as const;

/** What a rule that is off waits for. */
export type StarterNeed = "the plugin";

export const STARTER_TURNS_ON: Readonly<Record<StarterNeed, string>> = {
  // What the plugin must do differs per rule: each such block carries its own line (`turnsOn`).
  "the plugin": "Off for now: it needs the plugin.",
};

/** A group of rule lines. `needs`: the group is in the file, commented, until that exists. */
export interface StarterBlock {
  needs?: StarterNeed;
  /** The one line that says what turns it on; default: `STARTER_TURNS_ON[needs]`. */
  turnsOn?: string;
  /** What stands in for the block while it is off, in one sentence. */
  meanwhile?: string;
  /** The YAML of the rule lines, as a builder reads them, with no indent. */
  yaml: readonly string[];
}

export interface StarterRule {
  n: number;
  /** The civil name. */
  name: string;
  /** One plain sentence. */
  sentence: string;
  /** Where the rule lives when it is not a line of rules.yaml. */
  where?: string;
  /** on: every line decides once enforced. part: some lines are off. off: all of it waits for `needs`. */
  state: "on" | "part" | "off";
  blocks: readonly StarterBlock[];
}

export const STARTER_RULES: readonly StarterRule[] = [
  {
    n: 1,
    name: "A person takes over",
    sentence: "A complaint, an emergency, a question about money or \"a person, please\" goes to you, and your agent says so.",
    state: "on",
    blocks: [
      {
        yaml: [
          "- id: handover_to_a_person",
          "  title: A person takes over",
          "  operation: handover.ask",
          "  fields:",
          "    - { path: reason, op: in, value: [money, complaint, emergency, asked_for_a_person] }",
          "  outcome: escalate",
          "  escalate: { to: owner, ttlMinutes: 15 }",
          "  mode: enforce",
        ],
      },
    ],
  },
  {
    n: 2,
    name: "Money has limits",
    sentence: "People you know get a small refund right away; a large one is refused, and one with no clear amount waits for you.",
    where: "The limit is for one refund, not a total: once enforced, the same person can ask for a small refund again, so keep the small limit low.",
    state: "on",
    blocks: [
      {
        yaml: [
          "- id: refund_small_done",
          "  title: Small refunds are done",
          "  operation: money.refund",
          "  who: { tiers: [trusted, contacts] }",
          "  fields:",
          "    - { path: amount, op: lte, value: 50 }",
          "    - { path: currency, op: eq, value: EUR }",
          "  outcome: allow",
          "  mode: enforce",
          "- id: refund_over_limit",
          "  title: Large refunds are refused",
          "  operation: money.refund",
          "  fields:",
          "    - { path: amount, op: gt, value: 200 }",
          "    - { path: currency, op: eq, value: EUR }",
          "  outcome: deny",
          "  mode: enforce",
          "- id: refund_strangers_refused",
          "  title: Strangers get no refund",
          "  operation: money.refund",
          "  who: { tiers: [unknown] }",
          "  outcome: deny",
          "  mode: enforce",
        ],
      },
      {
        yaml: [
          "- id: refund_between_limits",
          "  title: Refunds in between wait for you",
          "  operation: money.refund",
          "  fields:",
          "    - { path: amount, op: gt, value: 50 }",
          "    - { path: currency, op: eq, value: EUR }",
          "  outcome: escalate",
          "  escalate: { to: owner, ttlMinutes: 60 }",
          "  mode: enforce",
        ],
      },
    ],
  },
  {
    n: 3,
    name: "Nothing is confirmed early",
    sentence: "Your agent says \"done\" only after its tool reported success.",
    where: "Not a line of this file: it is for every operation marked effect: \"acts\" in operations.mjs.",
    state: "off",
    blocks: [
      {
        needs: "the plugin",
        turnsOn: "Off for now: it needs the plugin to tell your agent \"Allowed, not done yet\" and to report each tool's result. When the plugin does both, it starts by itself.",
        meanwhile: "Until then nothing keeps your agent from saying \"done\" early: say it in your agent's own instructions.",
        yaml: [],
      },
    ],
  },
  {
    n: 4,
    name: "Private details need a known person",
    sentence: "Private details go to people you know; a stranger gets none until they have proved who they are.",
    state: "on",
    blocks: [
      {
        yaml: [
          "- id: private_details_strangers",
          "  title: Strangers get no private details",
          "  operation: record.read",
          "  who: { tiers: [unknown] }",
          "  outcome: deny",
          "  mode: enforce",
          "- id: private_details_known",
          "  title: People you know get their details",
          "  operation: record.read",
          "  who: { tiers: [trusted, contacts] }",
          "  outcome: allow",
          "  mode: enforce",
        ],
      },
      {
        yaml: [
          "- id: private_details_verified",
          "  title: A confirmed identity gets details",
          "  operation: record.read",
          "  who: { tiers: [verified] }",
          "  outcome: allow",
          "  mode: enforce",
        ],
      },
    ],
  },
  {
    n: 5,
    name: "Each contact has a level",
    sentence: "What someone may ask depends on their level: people you trust, contacts, verified, strangers.",
    where: "For one person only, add a line with who: { contact: \"Their name\" }, once that person is in your contacts.",
    state: "on",
    blocks: [
      {
        yaml: [
          "- id: booking_trusted",
          "  title: People you trust change bookings",
          "  operation: booking.change",
          "  who: { tiers: [trusted] }",
          "  outcome: allow",
          "  mode: enforce",
          "- id: booking_contacts_move",
          "  title: Contacts move a booking",
          "  operation: booking.change",
          "  who: { tiers: [contacts] }",
          "  fields:",
          "    - { path: action, op: eq, value: move }",
          "  outcome: allow",
          "  mode: enforce",
          "- id: booking_strangers",
          "  title: Strangers change no booking",
          "  operation: booking.change",
          "  who: { tiers: [unknown] }",
          "  outcome: deny",
          "  mode: enforce",
        ],
      },
    ],
  },
  {
    n: 6,
    name: "An approval covers one request",
    sentence: "When a discount waits for you, your approval covers that exact discount for 30 minutes, and nothing else.",
    state: "on",
    blocks: [
      {
        yaml: [
          "- id: discount_needs_approval",
          "  title: Discounts wait for your approval",
          "  operation: money.discount",
          "  outcome: escalate",
          "  escalate: { to: owner, ttlMinutes: 30 }",
          "  mode: enforce",
        ],
      },
    ],
  },
  {
    n: 7,
    name: "One action runs once",
    sentence: "The same refund for the same order runs once in 7 days, even if your agent asks twice.",
    where: "Not a line of this file: it is the \"key\" of a tool's mark in ../tools.json, the fields that name the action, such as \"key\": [\"order_id\"]. This works once your rules are applied (`npx overtable enforce`). While the agent observes, nothing is stopped. If the tool reports an error, the key can be used again: check before you run it a second time.",
    state: "on",
    blocks: [],
  },
  {
    n: 8,
    name: "Unknown senders are refused",
    sentence: "A message from a sender you do not know is refused before your agent reads it.",
    state: "off",
    blocks: [
      {
        needs: "the plugin",
        turnsOn: "Off for now: it needs the plugin to check each message as it arrives. When the plugin does, remove the \"# \" in front of the lines below and push.",
        meanwhile: "Until then this rule would stop no one, even enforced. What stops a stranger is elsewhere: on a chat channel, your harness's own allowlist says who may write; another owner's agent cannot write to yours until you accept it as a contact; and the rules above refuse what a stranger asks your agent to do.",
        yaml: [
          "- id: unknown_senders_refused",
          "  title: Unknown senders are refused",
          "  operation: message",
          "  who: { tiers: [unknown] }",
          "  outcome: deny",
          "  mode: enforce",
        ],
      },
    ],
  },
];

/**
 * The file's own tests, run by `overtable test` once the methods are pushed. Only cases the
 * console's evaluation and the check for people decide alike: an amount that is missing waits for
 * the owner (#866), and that case is tested in this repository against the check itself; an amount that is not decimal text is
 * refused before any rule, everywhere.
 */
export const STARTER_TESTS: readonly string[] = [
  "- { name: \"a contact gets a refund of 50\", given: { operation: money.refund, from: contacts, params: { amount: \"50.00\", currency: EUR } }, expect: allow, by: refund_small_done }",
  "- { name: \"199 waits for you\", given: { operation: money.refund, from: contacts, params: { amount: \"199.00\", currency: EUR } }, expect: escalate }",
  "- { name: \"200 waits for you\", given: { operation: money.refund, from: contacts, params: { amount: \"200.00\", currency: EUR } }, expect: escalate }",
  "- { name: \"201 is refused\", given: { operation: money.refund, from: contacts, params: { amount: \"201.00\", currency: EUR } }, expect: deny, by: refund_over_limit }",
  "- { name: \"a stranger gets no refund\", given: { operation: money.refund, from: unknown, params: { amount: \"20.00\", currency: EUR } }, expect: deny, by: refund_strangers_refused }",
  "- { name: \"a stranger gets no private details\", given: { operation: record.read, from: unknown, params: { kind: order } }, expect: deny, by: private_details_strangers }",
  "- { name: \"a contact gets their details\", given: { operation: record.read, from: contacts, params: { kind: order } }, expect: allow, by: private_details_known }",
  "- { name: \"someone you trust cancels a booking\", given: { operation: booking.change, from: trusted, params: { action: cancel } }, expect: allow, by: booking_trusted }",
  "- { name: \"a contact moves a booking\", given: { operation: booking.change, from: contacts, params: { action: move } }, expect: allow, by: booking_contacts_move }",
  "- { name: \"a contact who cancels waits for you\", given: { operation: booking.change, from: contacts, params: { action: cancel } }, expect: escalate }",
  "- { name: \"a stranger changes no booking\", given: { operation: booking.change, from: unknown, params: { action: move } }, expect: deny, by: booking_strangers }",
];

const HEADER: readonly string[] = [
  "Overtable starter rules: eight rules for an agent that people can write to.",
  "",
  "Read them, change the numbers, keep what fits. A rule says who asks, what they",
  "ask for, and what happens:",
  "  allow     it goes through (Done, or Answered for a question)",
  "  deny      it is refused (Refused)",
  "  escalate  it needs your approval (Waits for you)",
  "",
  "Every rule here is written to enforce. While your agent observes, nothing is",
  "blocked: the audit trail shows what each rule would have done. Once your agent",
  "enforces (`npx overtable enforce`), these rules decide, a request no rule",
  "answers waits for you, and the strictest matching rule wins, so a gap never",
  "lets anything through. A rule that lets something through waits for your",
  "confirmation in the console after a push.",
  "",
  "The operations these rules name (money.refund and the others) are in",
  "operations.mjs, beside this file. Rename them to yours, and say which of your",
  "agent's tools is which operation in ../tools.json.",
  "",
  "From the folder above this one, with OVERTABLE_TOKEN set to a console token:",
  "  npx overtable push    sends the operations, then these rules",
  "  npx overtable test    runs the tests at the end of this file",
  "If your account already has rules, pull them first (`npx overtable pull` in a",
  "project of your own) and copy in the rules you want from here: the file you",
  "push is your whole set of rules.",
  "",
  "A rule that is off has \"# \" in front of its lines. It says what it needs.",
];

/** The one line of a block that is off: what it needs, and what turns it on. */
export const starterTurnsOn = (block: StarterBlock): string => block.turnsOn ?? (block.needs ? STARTER_TURNS_ON[block.needs] : "");

const comment = (text: string, pad: string): string => (text === "" ? `${pad}#` : `${pad}# ${text}`);

/** Wraps one sentence at about 76 columns, for a comment. */
function wrap(text: string, width: number): string[] {
  const out: string[] = [];
  let line = "";
  for (const word of text.split(" ")) {
    if (line !== "" && line.length + 1 + word.length > width) {
      out.push(line);
      line = word;
    } else line = line === "" ? word : `${line} ${word}`;
  }
  if (line !== "") out.push(line);
  return out;
}

/**
 * `overtable/rules.yaml`. `all`: the rules that are off are written as lines too, as a builder has
 * them after removing every "# " (what the tests validate).
 */
export function starterRulesYaml(options: { all?: boolean } = {}): string {
  const lines: string[] = HEADER.map((l) => comment(l, ""));
  lines.push("", "base: r_0000", "rules:");
  for (const rule of STARTER_RULES) {
    lines.push("");
    lines.push(`  # ${rule.n}. ${rule.name}`);
    for (const l of wrap(rule.sentence, 70)) lines.push(`  #    ${l}`);
    if (rule.where) for (const l of wrap(rule.where, 70)) lines.push(`  #    ${l}`);
    for (const block of rule.blocks) {
      const off = block.needs !== undefined && options.all !== true;
      if (block.needs !== undefined) {
        for (const l of wrap(`${starterTurnsOn(block)}${block.meanwhile ? ` ${block.meanwhile}` : ""}`, 70)) lines.push(`  #    ${l}`);
      }
      for (const l of block.yaml) lines.push(off ? `  # ${l}` : `  ${l}`);
    }
  }
  lines.push("", "tests:");
  for (const t of STARTER_TESTS) lines.push(`  ${t}`);
  return `${lines.join("\n")}\n`;
}

/** What a builder does to turn on every rule that is off: remove the "# " in front of its lines. */
export function uncommentStarter(yaml: string): string {
  return yaml.replace(/^ {2}# (?=- id: | {2}[a-z]+:| {4}- \{)/gm, "  ");
}

const OPERATION_MARK = "overtable.operation.v1";

export interface StarterOperation {
  /** The export's name in operations.mjs. */
  export: string;
  /** One line above it, for the builder. */
  note: string;
  definition: {
    name: string;
    title: string;
    about: string;
    direction: "inbound";
    effect: "answers" | "acts";
    request: Record<string, unknown>;
    response: Record<string, unknown>;
    ruleFields: string[];
    answeredBy: "agent";
  };
}

const text = (maxLength: number) => ({ type: "string", maxLength });
const choice = (...values: string[]) => ({ type: "string", enum: values });
const shape = (properties: Record<string, unknown>) => ({ type: "object", properties, additionalProperties: false });
/**
 * An amount is decimal text ("38.00"), read exactly, with its currency beside it. The format
 * `amount` refuses "-5", "1e3" or "5,00" before any rule (item 110): a rule compares a number only
 * with a number, or with an amount in this format.
 */
const money = { amount: { type: "string", format: "amount", maxLength: 14 }, currency: { type: "string", minLength: 3, maxLength: 3 } };
const DONE = shape({ done: { type: "boolean" } });

export const STARTER_OPERATIONS: readonly StarterOperation[] = [
  {
    export: "handover",
    note: "Rule 1: your agent asks for a person, with one reason from the list.",
    definition: {
      name: "handover.ask",
      title: "Handover request",
      about: "Your agent passes the conversation to a person.",
      direction: "inbound",
      effect: "acts",
      request: shape({ reason: choice("money", "complaint", "emergency", "asked_for_a_person", "other") }),
      response: DONE,
      ruleFields: ["reason"],
      answeredBy: "agent",
    },
  },
  {
    export: "refund",
    note: "Rule 2 reads amount and currency. The amount is text, such as \"38.00\".",
    definition: { name: "money.refund", title: "Order refund", about: "Money sent back for an order.", direction: "inbound", effect: "acts", request: shape({ ...money, order: text(40) }), response: DONE, ruleFields: ["amount", "currency"], answeredBy: "agent" },
  },
  {
    export: "discount",
    note: "Rule 6: a discount waits for your approval.",
    definition: { name: "money.discount", title: "Price discount", about: "A price lowered for one person.", direction: "inbound", effect: "acts", request: shape({ ...money, order: text(40) }), response: DONE, ruleFields: ["amount", "currency"], answeredBy: "agent" },
  },
  {
    export: "privateDetails",
    note: "Rule 4: something on file about a person. It answers, so an allow reads Answered.",
    definition: {
      name: "record.read",
      title: "Private details",
      about: "Something on file about a person.",
      direction: "inbound",
      effect: "answers",
      request: shape({ kind: choice("order", "booking", "account", "contact") }),
      response: shape({ found: { type: "boolean" } }),
      ruleFields: ["kind"],
      answeredBy: "agent",
    },
  },
  {
    export: "bookingChange",
    note: "Rule 5: a booked time moved or cancelled.",
    definition: {
      name: "booking.change",
      title: "Appointment change",
      about: "A booked time moved or cancelled.",
      direction: "inbound",
      effect: "acts",
      request: shape({ action: choice("move", "cancel") }),
      response: DONE,
      ruleFields: ["action"],
      answeredBy: "agent",
    },
  },
];

/** A value as a JavaScript literal on one line: `{ type: "string", maxLength: 16 }`. */
function literal(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(literal).join(", ")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>);
    return entries.length === 0 ? "{}" : `{ ${entries.map(([k, v]) => `${/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) ? k : JSON.stringify(k)}: ${literal(v)}`).join(", ")} }`;
  }
  return JSON.stringify(value);
}

/** `overtable/operations.mjs`: data only. `overtable push` sends the definitions, never code. */
export function starterOperationsModule(): string {
  const lines: string[] = [
    "// The operations your starter rules name. Rename them to yours: an operation is",
    "// one thing your agent does for someone, and a mark in ../tools.json says which",
    "// of your agent's tools it is.",
    "//",
    "// `npx overtable push` sends these definitions and nothing else: the shape of a",
    "// request, the fields a rule may read (ruleFields), a name and a sentence.",
    "//",
    "// effect says what an allowed request reads as:",
    "//   \"acts\"     something changes (money moves, a time is booked). It reads Done.",
    "//   \"answers\"  the asker only gets information back. It reads Answered.",
  ];
  for (const op of STARTER_OPERATIONS) {
    lines.push("", `// ${op.note}`);
    lines.push(`export const ${op.export} = {`);
    for (const [key, value] of Object.entries({ kind: OPERATION_MARK, ...op.definition })) lines.push(`  ${key}: ${literal(value)},`);
    lines.push("};");
  }
  return `${lines.join("\n")}\n`;
}
