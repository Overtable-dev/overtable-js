import { receiptHashOf, verifyReceipt, type ReceiptCheck, type ReceiptSignature, type VerifyReceiptOptions } from "./receipts.js";

/**
 * Sealed receipts of an exchange between several owners (overtable-receipt-v2), checked offline:
 * the same shape rules as the relay, and each party's disclosure, the fields it was entitled to,
 * opened against the salted digests the receipt signs.
 * The tests of @overtable/verify run both on the same receipts.
 */

export const RECEIPT_FORMAT_V2 = "overtable-receipt-v2" as const;
export const DISCLOSURE_FORMAT = "overtable-disclosure-v1" as const;

/**
 * How the resource owner's rules settled one operation. `allow` and `deny`: the rules (or the
 * owner's agent within them) settled it. `escalate`: the rules sent it on, and `escalation` says to
 * whom and how it ended. `unanswered`: nothing settled it before the exchange was sealed.
 */
export type OperationOutcome = "allow" | "deny" | "escalate" | "unanswered";
export const OPERATION_OUTCOMES: readonly OperationOutcome[] = ["allow", "deny", "escalate", "unanswered"];

/** Where an escalation goes. The relay sends to the owner today; the others are reserved by the format. */
export type EscalationTarget = "owner" | "role" | "agent" | "rule";
export const ESCALATION_TARGETS: readonly EscalationTarget[] = ["owner", "role", "agent", "rule"];

export type EscalationResult = "allow" | "deny" | "unresolved";
const ESCALATION_RESULTS: readonly EscalationResult[] = ["allow", "deny", "unresolved"];

/** Who settled an operation: the owner's rules, the owner's agent (a refusal within the rules), the owner after an escalation. */
export type OperationDecider = "rules" | "agent" | "owner";
const DECIDERS: readonly OperationDecider[] = ["rules", "agent", "owner"];

export interface SealedOperation {
  /** 1, 2, 3... in the order the operations entered the exchange. */
  seq: number;
  /** The relay's exchange this operation is. */
  exchangeId: string;
  /** The party who asked (its botId). */
  from: string;
  /** The party whose resource it is, whose rules evaluated it (its botId). */
  to: string;
  /** The typed operation: a pair name (`calendar.freebusy`, `rate.range`, `slot`...). */
  operation: string;
  outcome: OperationOutcome;
  /** Null while nothing settled it: unanswered, or an escalation still unresolved. */
  decidedBy: OperationDecider | null;
  /**
   * Present exactly when the outcome is `escalate`: where it went (`to`), the party it went to
   * (for `owner`, the party whose owner decides: usually `to`, the asker's when the asker's own
   * rules held the answer), and how it ended.
   */
  escalation?: { to: EscalationTarget; party: string; result: EscalationResult };
  askedAt: string;
  settledAt: string | null;
  /** SHA-256 of the canonical, sorted list of field digests: one line to compare. */
  fieldsHash: string;
  /** One salted digest per typed field (fieldDigest), sorted. */
  fieldDigests: string[];
  /**
   * Present only when the operation was asked under a delegation: the delegation's id, its
   * grantor's botId, and the hash of the signed delegation record. An operation without one is
   * signed exactly as before.
   */
  delegation?: { id: string; from: string; hash: string };
}

/** The version of an owner's rules: a digest of the rules, and when they last changed. */
export interface PartyRules {
  hash: string;
  setAt: string | null;
  /** Set when the owner changed their rules while the exchange was open: when, last. */
  changedAt?: string;
}

export interface SealedParty {
  botId: string;
  botName: string;
  handle?: string | null;
  ownerHumanId: string | null;
  ownerName: string | null;
  /** The rules this owner applied to every operation addressed to them, pinned when the exchange opened. */
  rules: PartyRules;
  /** False when an operation addressed to this party was still unanswered at the seal. */
  answered: boolean;
}

export type SealReason = "closed" | "time_limit";

export interface ReceiptSubjectSealed {
  kind: "exchange_sealed";
  /** The multi-party exchange's id. */
  exchangeId: string;
  openedAt: string;
  /** The time limit set at opening. */
  closesAt: string;
  sealedAt: string;
  /** `closed`: a party closed it. `time_limit`: the limit passed first. */
  sealedBy: SealReason;
  /** SHA-256 of the canonical operations list. */
  contentHash: string;
}

export interface ReceiptPayloadV2 {
  format: typeof RECEIPT_FORMAT_V2;
  id: string;
  subject: ReceiptSubjectSealed;
  parties: SealedParty[];
  operations: SealedOperation[];
  createdAt: string;
  prevReceiptHash: string | null;
}

export interface SignedReceiptV2 {
  payload: ReceiptPayloadV2;
  receiptHash: string;
  signature: ReceiptSignature;
}

/** One opened field: which operation, which field, its salt and its value. */
export interface FieldOpening {
  seq: number;
  /** `ask.<name>` for the question's fields, `answer.<name>` for the answer's. */
  path: string;
  salt: string;
  value: unknown;
}

/** What one party holds beside the receipt: the fields it was entitled to, opened. Unsigned: each opening is checked against the signed digests. */
export interface ReceiptDisclosure {
  format: typeof DISCLOSURE_FORMAT;
  receiptId: string;
  receiptHash: string;
  /** The party this disclosure is for. */
  botId: string;
  openings: FieldOpening[];
}

/** The salted digest of one typed field. The salt keeps a short value (a yes, a date) from being guessed from its digest. */
export function fieldDigest(path: string, salt: string, value: unknown): string {
  return receiptHashOf({ path, salt, value: value === undefined ? null : value });
}

/** The one-line hash of an operation's field digests. */
export function fieldsHashOf(digests: readonly string[]): string {
  return receiptHashOf([...digests].sort());
}

export function operationsHashOf(operations: readonly SealedOperation[]): string {
  return receiptHashOf(operations);
}

/** The fields of an operation, by path: the question's top-level fields, then the answer's. */
export function operationFields(ask: Record<string, unknown>, answer: Record<string, unknown> | null): Array<{ path: string; value: unknown }> {
  const out: Array<{ path: string; value: unknown }> = [];
  for (const [k, v] of Object.entries(ask)) if (v !== undefined) out.push({ path: `ask.${k}`, value: v });
  for (const [k, v] of Object.entries(answer ?? {})) if (v !== undefined) out.push({ path: `answer.${k}`, value: v });
  return out;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

const isDigest = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
const isTime = (value: unknown): value is string => typeof value === "string" && !Number.isNaN(Date.parse(value));

/** What is wrong with a sealed payload's shape, or null when it holds. The relay and @overtable/verify say the same. */
export function sealedPayloadProblem(payload: Record<string, unknown>): string | null {
  const subject = payload.subject;
  if (!isRecord(subject) || subject.kind !== "exchange_sealed") return "subject must be exchange_sealed";
  if (typeof subject.exchangeId !== "string") return "exchangeId missing";
  if (!isTime(subject.openedAt) || !isTime(subject.closesAt) || !isTime(subject.sealedAt)) return "openedAt, closesAt and sealedAt are required";
  if (subject.sealedBy !== "closed" && subject.sealedBy !== "time_limit") return "sealedBy must be closed or time_limit";
  if (!Array.isArray(payload.parties) || payload.parties.length < 2) return "a sealed receipt names at least two parties";
  const ids = new Set<string>();
  for (const p of payload.parties) {
    if (!isRecord(p) || typeof p.botId !== "string" || typeof p.botName !== "string") return "each party needs botId and botName";
    if (ids.has(p.botId)) return "a party is listed twice";
    ids.add(p.botId);
    if (!isRecord(p.rules) || !isDigest(p.rules.hash)) return "each party names the hash of its rules";
    if (p.rules.setAt !== null && !isTime(p.rules.setAt)) return "rules.setAt must be a timestamp or null";
    if (p.rules.changedAt !== undefined && !isTime(p.rules.changedAt)) return "rules.changedAt must be a timestamp";
    if (typeof p.answered !== "boolean") return "each party says whether it answered";
  }
  if (!Array.isArray(payload.operations)) return "operations missing";
  const unansweredTo = new Set<string>();
  let seq = 0;
  for (const op of payload.operations) {
    seq += 1;
    if (!isRecord(op) || op.seq !== seq) return `operation ${seq} is missing or out of order`;
    if (typeof op.exchangeId !== "string" || typeof op.operation !== "string") return `operation ${seq} needs exchangeId and operation`;
    if (typeof op.from !== "string" || typeof op.to !== "string" || !ids.has(op.from) || !ids.has(op.to) || op.from === op.to) {
      return `operation ${seq} must go from one party to another`;
    }
    if (!(OPERATION_OUTCOMES as readonly unknown[]).includes(op.outcome)) return `operation ${seq} has an unknown outcome`;
    const open = op.outcome === "unanswered" || (op.outcome === "escalate" && isRecord(op.escalation) && op.escalation.result === "unresolved");
    if (open ? op.decidedBy !== null : !(DECIDERS as readonly unknown[]).includes(op.decidedBy)) return `operation ${seq} has an unknown decider`;
    if (op.outcome === "escalate") {
      const e = op.escalation;
      if (!isRecord(e) || !(ESCALATION_TARGETS as readonly unknown[]).includes(e.to) || !(ESCALATION_RESULTS as readonly unknown[]).includes(e.result)) {
        return `operation ${seq} escalates without a target and a result`;
      }
      if (typeof e.party !== "string" || !ids.has(e.party)) return `operation ${seq} escalates to someone who is not a party`;
    } else if (op.escalation !== undefined) {
      return `operation ${seq} names an escalation it did not have`;
    }
    if (!isTime(op.askedAt) || (op.settledAt !== null && !isTime(op.settledAt))) return `operation ${seq} needs askedAt and settledAt`;
    const digests = op.fieldDigests;
    if (!Array.isArray(digests) || !digests.every(isDigest)) return `operation ${seq} must list SHA-256 field digests`;
    const sorted = [...digests].sort();
    if (sorted.some((d, i) => d !== digests[i] || (i > 0 && d === sorted[i - 1]))) return `operation ${seq} field digests must be sorted and distinct`;
    if (op.fieldsHash !== fieldsHashOf(digests)) return `operation ${seq} fieldsHash does not match its digests`;
    if (op.delegation !== undefined) {
      const d = op.delegation;
      const keys = isRecord(d) ? Object.keys(d).sort().join(",") : "";
      if (!isRecord(d) || keys !== "from,hash,id" || typeof d.id !== "string" || !/^dlg_[0-9a-f]{32}$/.test(d.id) || typeof d.from !== "string" || d.from.length === 0 || !isDigest(d.hash)) {
        return `operation ${seq} names a delegation without its id, grantor and hash`;
      }
    }
    if (open) unansweredTo.add(op.outcome === "escalate" && isRecord(op.escalation) ? String(op.escalation.party) : op.to);
  }
  if (subject.contentHash !== operationsHashOf(payload.operations as SealedOperation[])) return "contentHash does not match the operations";
  for (const p of payload.parties as Array<{ botId: string; answered: boolean }>) {
    if (p.answered === unansweredTo.has(p.botId)) return "a party's answered flag does not match its operations";
  }
  return null;
}

export interface DisclosureCheck {
  ok: boolean;
  code?: "bad_disclosure";
  message?: string;
  /** The fields this disclosure opened, checked against the receipt. */
  fields?: Array<{ seq: number; path: string; value: unknown }>;
}

/**
 * Checks one party's disclosure against a sealed receipt that already verified: the same receipt
 * (id and hash), a party of it, and every opening equal to a digest of its operation. A field
 * opened by nobody stays a digest; that is how a party is shown only what it was entitled to.
 */
export function verifyDisclosureAgainst(receipt: SignedReceiptV2, raw: unknown): DisclosureCheck {
  const fail = (message: string): DisclosureCheck => ({ ok: false, code: "bad_disclosure", message });
  if (!isRecord(raw) || raw.format !== DISCLOSURE_FORMAT) return fail(`Not an ${DISCLOSURE_FORMAT} object.`);
  if (raw.receiptId !== receipt.payload.id || raw.receiptHash !== receipt.receiptHash) return fail("The disclosure is for another receipt.");
  if (!receipt.payload.parties.some((p) => p.botId === raw.botId)) return fail("The disclosure is for someone who is not a party.");
  if (!Array.isArray(raw.openings)) return fail("openings missing");
  const fields: Array<{ seq: number; path: string; value: unknown }> = [];
  for (const o of raw.openings) {
    if (!isRecord(o) || typeof o.seq !== "number" || typeof o.path !== "string" || typeof o.salt !== "string") return fail("Each opening needs seq, path and salt.");
    const op = receipt.payload.operations.find((x) => x.seq === o.seq);
    if (!op) return fail(`Operation ${o.seq} is not in the receipt.`);
    if (!op.fieldDigests.includes(fieldDigest(o.path, o.salt, o.value))) return fail(`Field ${o.path} of operation ${o.seq} does not match the receipt.`);
    fields.push({ seq: o.seq, path: o.path, value: o.value });
  }
  return { ok: true, fields };
}

/**
 * One party's check, offline: the sealed receipt itself (format, hash, signature, shape), then the
 * party's disclosure against it. `receipt` and `disclosure` are objects or their JSON text.
 */
export function verifyDisclosure(receipt: unknown, disclosure: unknown, options: VerifyReceiptOptions = {}): DisclosureCheck | ReceiptCheck {
  const parse = (v: unknown): unknown => {
    if (typeof v !== "string") return v;
    try {
      return JSON.parse(v) as unknown;
    } catch {
      return null;
    }
  };
  const r = parse(receipt);
  const check = verifyReceipt(r, options);
  if (!check.ok) return check;
  if ((r as SignedReceiptV2).payload.format !== RECEIPT_FORMAT_V2) return { ok: false, code: "bad_disclosure", message: "Only a sealed receipt (overtable-receipt-v2) has disclosures." };
  return verifyDisclosureAgainst(r as SignedReceiptV2, parse(disclosure));
}
