import { toJSONSchema, type ZodObject, type ZodRawShape, type ZodType } from "zod/v4";

/**
 * Methods of your own (Overtable console, "Methods of your own"). You define one in your repo with
 * `defineOperation`, then `npx overtable push` sends its definition: two JSON Schemas, the fields a
 * rule may read, a civil title and one sentence. Overtable never receives, hosts or runs your code:
 * this file is evaluated on your machine or in your CI, and only data leaves it.
 *
 * ```ts
 * // overtable/operations.ts
 * import { defineOperation } from "@overtable/sdk";
 * import { z } from "zod"; // zod 4, or "zod/v4" with zod 3.25
 *
 * export const filesRead = defineOperation({
 *   name: "files.read",
 *   title: "File access",
 *   about: "One file of a project.",
 *   direction: "inbound",
 *   effect: "answers",
 *   request: z.object({ project: z.string().max(64), path: z.string().max(200), purpose: z.enum(["review", "audit"]) }),
 *   response: z.object({ url: z.string().url(), sha256: z.string().length(64), expiresAt: z.string().datetime() }),
 *   ruleFields: ["project", "purpose"],
 *   answeredBy: "agent",
 * });
 * ```
 *
 * Another owner's agent then asks it with `exchange_ask` (`pair: "files.read"`, to your @name);
 * your agent receives it through `pending_events` and answers with `exchange_answer`. Your rules
 * decide it first; until you write one, it waits for you.
 */

export interface OperationSpec<Req extends ZodRawShape = ZodRawShape, Res extends ZodRawShape = ZodRawShape> {
  /** Two or three lower-case words joined by dots: "files.read". Not a name of the base set. */
  name: string;
  /** The civil name the console shows: two or three plain words, sentence case, no dot, at most 32 characters. */
  title: string;
  /** One sentence: what the other agent reads, and the line of the method in the console. */
  about: string;
  /** inbound: other owners' agents ask it of yours. */
  direction: "inbound";
  /**
   * Required. answers: it gives information back (the console words an allow "Answered");
   * acts: it makes something happen (the console words an allow "Done", once the tool reported success).
   */
  effect: "answers" | "acts";
  request: ZodObject<Req>;
  response: ZodObject<Res>;
  /** The request fields a rule may read: enums, numbers, booleans, short strings. Never free text. */
  ruleFields?: ReadonlyArray<keyof Req & string>;
  /** agent: your agent answers it. */
  answeredBy?: "agent";
}

/** What `overtable push` sends for one method: data only. */
export interface OperationDefinition {
  name: string;
  title: string;
  about: string;
  direction: "inbound";
  effect: "answers" | "acts";
  request: Record<string, unknown>;
  response: Record<string, unknown>;
  ruleFields: string[];
  answeredBy: "agent";
}

/** The mark the CLI looks for among a module's exports. */
export const OPERATION_MARK = "overtable.operation.v1" as const;
export type DefinedOperation = OperationDefinition & { readonly kind: typeof OPERATION_MARK };

export class OperationDefinitionError extends Error {
  constructor(readonly operation: string, readonly problems: string[]) {
    super(`${operation}: ${problems.join("; ")}`);
    this.name = "OperationDefinitionError";
  }
}

const NAME = /^[a-z][a-z0-9_]{0,23}(\.[a-z][a-z0-9_]{0,23}){1,2}$/;
const TITLE = /^[A-Z][a-z0-9'’-]*( [A-Za-z0-9'’-]+){1,2}$/;
const BASE = new Set(["calendar.freebusy", "offers.list", "rate.range", "scope.ask", "contact.channel", "recommendation.ask", "preferences.ask", "overtable.ping"]);

type ZodDef = {
  type?: string;
  checks?: Array<{ _zod?: { def?: { check?: string } } }>;
  shape?: Record<string, ZodType>;
  innerType?: ZodType;
  element?: ZodType;
  options?: ZodType[];
  left?: ZodType;
  right?: ZodType;
  keyType?: ZodType;
  valueType?: ZodType;
  items?: ZodType[];
  rest?: ZodType | null;
  catchall?: ZodType;
  entries?: Record<string, string | number>;
  values?: unknown[];
};

/** Leaves JSON Schema says whole: nothing inside them to walk. */
const LEAVES = new Set(["string", "number", "int", "boolean", "enum", "literal", "null", "bigint", "date", "template_literal", "nan"]);
/** Names every JavaScript object already has: never a field of a request or a response. */
const RESERVED_KEYS = new Set(["__proto__", "constructor", "prototype"]);
/** Wrappers whose inner schema is walked. */
const WRAPPERS = new Set(["optional", "nullable", "default", "prefault", "nonoptional", "readonly", "catch"]);

/** The names a record's key schema lists: the values of an enum or a literal, through unions and wrappers. */
function keyNames(schema: ZodType): string[] {
  const def = (schema as unknown as { _zod?: { def?: ZodDef } })._zod?.def;
  if (!def) return [];
  if (def.type === "enum") return Object.values(def.entries ?? {}).map(String);
  if (def.type === "literal") return (def.values ?? []).map(String);
  if (def.type === "union") return (def.options ?? []).flatMap(keyNames);
  if (WRAPPERS.has(def.type ?? "") && def.innerType) return keyNames(def.innerType);
  return [];
}

/**
 * Refinements JSON Schema cannot say (a .refine, a .superRefine, a .transform) are refused here, with
 * the field, at any depth: inside objects, arrays, unions, intersections, records, tuples and
 * wrappers. A loose object (a catchall) is refused at any depth. A type this walk does not know (a
 * lazy or recursive schema, a function) is refused too, so the author's code is never stricter than
 * what the relay enforces.
 */
function refinements(schema: ZodType, path: string, out: string[]): void {
  const def = (schema as unknown as { _zod?: { def?: ZodDef } })._zod?.def;
  if (!def) {
    out.push(`${path}: not a zod 4 schema (use zod 4, or import from "zod/v4" with zod 3.25)`);
    return;
  }
  const where = path || "the object";
  if (def.type === "pipe" || def.type === "transform") {
    out.push(`${where}: a transform cannot be said in JSON Schema; use an enum, a length or a format`);
    return;
  }
  if ((def.checks ?? []).some((c) => c._zod?.def?.check === "custom")) out.push(`${where}: a refine cannot be said in JSON Schema; use an enum, a length or a format`);
  const type = def.type ?? "";
  if (type === "object") {
    // A loose object (.catchall, .passthrough, z.looseObject) takes keys nobody declared: refused at any depth,
    // so what a rule and the relay see is only what the definition says.
    const extra = (def.catchall as unknown as { _zod?: { def?: ZodDef } } | undefined)?._zod?.def?.type;
    if (extra !== undefined && extra !== "never") out.push(`${where}: an object takes only the fields it declares; remove .catchall, .passthrough or looseObject`);
    for (const [key, child] of Object.entries(def.shape ?? {})) {
      if (RESERVED_KEYS.has(key)) out.push(`${path}.${key}: ${key} is not a field name (it names a property of every object)`);
      refinements(child, `${path}.${key}`, out);
    }
  }
  else if (WRAPPERS.has(type) && def.innerType) refinements(def.innerType, path, out);
  else if (type === "array" && def.element) refinements(def.element, `${path}[]`, out);
  else if (type === "union") (def.options ?? []).forEach((o, i) => refinements(o, `${path}|${i}`, out));
  else if (type === "intersection") {
    if (def.left) refinements(def.left, path, out);
    if (def.right) refinements(def.right, path, out);
  } else if (type === "record") {
    if (def.keyType) {
      // The keys a record lists (an enum, literals, a union of them) become property names too (review of #607, low 1).
      for (const key of keyNames(def.keyType)) if (RESERVED_KEYS.has(key)) out.push(`${path}{key}: ${key} is not a field name (it names a property of every object)`);
      refinements(def.keyType, `${path}{key}`, out);
    }
    if (def.valueType) refinements(def.valueType, `${path}{}`, out);
  } else if (type === "tuple") {
    (def.items ?? []).forEach((item, i) => refinements(item, `${path}[${i}]`, out));
    if (def.rest) refinements(def.rest, `${path}[]`, out);
  } else if (!LEAVES.has(type)) out.push(`${where}: a ${type || "schema"} of this kind cannot be said in JSON Schema here; use objects, arrays, unions and plain values`);
}

function toJsonSchema(schema: ZodObject): Record<string, unknown> {
  const { $schema: _s, ...json } = toJSONSchema(schema.strict(), { target: "draft-7", unrepresentable: "throw" }) as Record<string, unknown>;
  return json;
}

/**
 * Defines a method of your own. Checks what can be checked here (the name, the title, the fields a
 * rule reads, refinements JSON Schema cannot say) and makes both objects strict. The relay checks
 * the rest when you push, and refuses the definition with the line.
 */
export function defineOperation<Req extends ZodRawShape, Res extends ZodRawShape>(spec: OperationSpec<Req, Res>): DefinedOperation {
  const problems: string[] = [];
  if (!NAME.test(spec.name)) problems.push("name: two or three lower-case words joined by dots (files.read)");
  if (BASE.has(spec.name) || /^(request|accept|share)\./.test(spec.name)) problems.push(`name: ${spec.name} is a method of the base set`);
  if (!TITLE.test(spec.title) || spec.title.length > 32) problems.push('title: two or three plain words in sentence case, no dot, at most 32 characters ("File access")');
  if (!spec.about || spec.about.length > 200 || /[\r\n\u2028\u2029<>]/.test(spec.about)) problems.push("about: one sentence, at most 200 characters, one line");
  if (spec.direction !== "inbound") problems.push("direction: inbound (a method another owner offers is theirs to define)");
  if (spec.effect !== "answers" && spec.effect !== "acts") problems.push("effect: answers (it gives information back) or acts (it makes something happen)");
  const shape = spec.request.shape as Record<string, unknown>;
  for (const field of spec.ruleFields ?? []) if (!Object.hasOwn(shape, field) || RESERVED_KEYS.has(field)) problems.push(`ruleFields: ${field} is not a field of the request`);
  refinements(spec.request, "request", problems);
  refinements(spec.response, "response", problems);
  if (problems.length > 0) throw new OperationDefinitionError(spec.name, problems);
  let request: Record<string, unknown>;
  let response: Record<string, unknown>;
  try {
    request = toJsonSchema(spec.request);
    response = toJsonSchema(spec.response);
  } catch {
    throw new OperationDefinitionError(spec.name, ["a schema cannot be said in JSON Schema: use objects, arrays, unions, strings, numbers, booleans and enums (no date, bigint, map, set or symbol)"]);
  }
  return {
    kind: OPERATION_MARK,
    name: spec.name,
    title: spec.title,
    about: spec.about,
    direction: "inbound",
    effect: spec.effect,
    request,
    response,
    ruleFields: [...(spec.ruleFields ?? [])],
    answeredBy: "agent",
  };
}

/** The definitions among a module's exports, in their order: what `overtable push` sends. */
export function operationsOf(module: Record<string, unknown>): OperationDefinition[] {
  return Object.values(module)
    .filter((v): v is DefinedOperation => !!v && typeof v === "object" && (v as { kind?: unknown }).kind === OPERATION_MARK)
    .map(({ kind: _k, ...def }) => def);
}
