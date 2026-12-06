import { LIMITS, type FieldValue } from "./contract.js";

/**
 * How a tool call becomes an operation with its declared fields (plan section 4, "What is checked,
 * and what is not"). The builder marks a tool once: which of the owner's operations it is, which of
 * its parameters a rule may read, and which make up the business action (this refund of this order).
 *
 * ```json
 * { "refund_order": { "operation": "money.refund",
 *                     "fields": { "amount": "amount", "currency": "currency" },
 *                     "key": ["order.id"] } }
 * ```
 *
 * `fields` names only the method's rule fields (its `ruleFields`, here amount and currency): the relay
 * refuses any other field before any rule. What names the action without being read by a rule, such
 * as the order, goes in `key`.
 *
 * A path is a dot path into the tool's parameters, read from own properties only. The model fills
 * the parameters; a mark only says where to look, so the model never chooses the operation.
 */
export interface ToolMark {
  operation: string;
  /** Rule field name, as the owner declared it on the method, to a parameter path. */
  fields?: Record<string, string>;
  /** Parameter paths that identify the business action, for run-once. None: no key. */
  key?: string[];
}
export type ToolMarks = Record<string, ToolMark>;

export type Mapped =
  | { ok: true; operation: string; marked: boolean; fields: Record<string, FieldValue>; keyParts: Record<string, unknown> | null }
  | { ok: false; reason: "operation_name" | "field_value" | "too_many_fields" };

const OPERATION = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;

function read(params: Record<string, unknown>, path: string): unknown {
  let cur: unknown = params;
  for (const part of path.split(".")) {
    if (cur === null || typeof cur !== "object" || Array.isArray(cur) || !Object.hasOwn(cur, part)) return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

/**
 * The operation and its fields for one tool call. A tool nobody marked is checked under its own
 * name with no fields: Overtable, not this package, decides what an unmarked tool may do for an
 * outsider (plan: it is listed while rules observe, and waits for the owner once enforced).
 *
 * A value a rule could not read (a list, an object, a text over 200 characters) makes the call
 * unmappable, and the guard refuses it for an outsider: it is never dropped quietly, since a
 * missing field could meet a looser rule. An amount or a currency given as a number is sent as
 * text, as the relay reads them; a missing one is left out, and the relay treats it as the
 * strictest case.
 */
export function mapToolCall(marks: ToolMarks | undefined, tool: string, params: Record<string, unknown>): Mapped {
  const mark = marks && Object.hasOwn(marks, tool) ? marks[tool] : undefined;
  const operation = mark ? mark.operation : tool;
  if (operation.length === 0 || operation.length > LIMITS.operation || !OPERATION.test(operation)) return { ok: false, reason: "operation_name" };
  const fields: Record<string, FieldValue> = {};
  const declared = mark?.fields ? Object.entries(mark.fields) : [];
  if (declared.length > LIMITS.fields) return { ok: false, reason: "too_many_fields" };
  for (const [name, path] of declared) {
    if (name.length === 0 || name.length > LIMITS.fieldName) return { ok: false, reason: "field_value" };
    const value = read(params, path);
    if (value === undefined || value === null) continue;
    if (LIMITS.textFields.includes(name)) {
      if (typeof value === "string") fields[name] = value;
      else if (typeof value === "number" && Number.isFinite(value)) fields[name] = String(value);
      else return { ok: false, reason: "field_value" };
      if ((fields[name] as string).length > LIMITS.fieldText) return { ok: false, reason: "field_value" };
      continue;
    }
    if (typeof value === "string" && value.length <= LIMITS.fieldText) fields[name] = value;
    else if (typeof value === "number" && Number.isFinite(value)) fields[name] = value;
    else if (typeof value === "boolean") fields[name] = value;
    else return { ok: false, reason: "field_value" };
  }
  let keyParts: Record<string, unknown> | null = null;
  if (mark?.key && mark.key.length > 0) {
    keyParts = Object.create(null) as Record<string, unknown>;
    for (const path of mark.key) keyParts[path] = read(params, path) ?? null;
  }
  return { ok: true, operation, marked: mark !== undefined, fields, keyParts };
}

/**
 * Reads marks from parsed JSON (the builder's file). Throws with the place of the first problem, never
 * with a value: the file is the builder's, and a refusal at start is better than a mark half read.
 */
export function parseMarks(json: unknown): ToolMarks {
  if (json === null || typeof json !== "object" || Array.isArray(json)) throw new Error("marks: an object of tool names");
  const out: ToolMarks = Object.create(null) as ToolMarks;
  for (const [tool, raw] of Object.entries(json as Record<string, unknown>)) {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`marks.${tool}: an object`);
    const m = raw as Record<string, unknown>;
    for (const k of Object.keys(m)) if (!["operation", "fields", "key"].includes(k)) throw new Error(`marks.${tool}.${k}: not a known key`);
    if (typeof m.operation !== "string" || m.operation.length === 0) throw new Error(`marks.${tool}.operation: a name`);
    const mark: ToolMark = { operation: m.operation };
    if (m.fields !== undefined) {
      if (m.fields === null || typeof m.fields !== "object" || Array.isArray(m.fields)) throw new Error(`marks.${tool}.fields: an object`);
      const fields: Record<string, string> = Object.create(null) as Record<string, string>;
      for (const [name, path] of Object.entries(m.fields as Record<string, unknown>)) {
        if (typeof path !== "string" || path.length === 0) throw new Error(`marks.${tool}.fields.${name}: a parameter path`);
        fields[name] = path;
      }
      mark.fields = fields;
    }
    if (m.key !== undefined) {
      if (!Array.isArray(m.key) || m.key.some((p) => typeof p !== "string" || p.length === 0)) throw new Error(`marks.${tool}.key: a list of parameter paths`);
      mark.key = m.key as string[];
    }
    out[tool] = mark;
  }
  return out;
}
