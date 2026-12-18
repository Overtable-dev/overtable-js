import { createHash } from "node:crypto";

/**
 * The two digests of the check: made
 * here, on the builder's machine. Overtable sees only the 64 hex characters, never what they were
 * made from.
 *
 * - `digest`: the whole call, the operation and every parameter the tool received. An approval is
 *   bound to it: a changed parameter is another call (lane P2).
 * - `key`: the business action, the operation and the parameters the builder named as its key (this
 *   refund of this order). A second call with the same key runs nothing (lane P2).
 */

/** Thrown when a value cannot be written as canonical JSON: a cycle, a function, a symbol, a bigint, NaN. */
export class NotCanonical extends Error {}

/**
 * Canonical JSON: object keys sorted by code unit, no whitespace, `undefined` members dropped as
 * JSON.stringify drops them. Anything JSON cannot hold exactly throws, so two different calls can
 * never share a digest by losing a part on the way.
 */
export function canonicalJson(value: unknown): string {
  const seen = new Set<object>();
  const walk = (v: unknown): string => {
    if (v === null) return "null";
    switch (typeof v) {
      case "string":
        return JSON.stringify(v);
      case "boolean":
        return v ? "true" : "false";
      case "number":
        if (!Number.isFinite(v)) throw new NotCanonical("a number that is not finite");
        return JSON.stringify(v);
      case "object": {
        if (seen.has(v)) throw new NotCanonical("a cycle");
        seen.add(v);
        let out: string;
        if (Array.isArray(v)) {
          out = `[${v.map((x) => (x === undefined ? "null" : walk(x))).join(",")}]`;
        } else {
          const proto = Object.getPrototypeOf(v) as unknown;
          if (proto !== Object.prototype && proto !== null) throw new NotCanonical("an object that is not plain");
          const rec = v as Record<string, unknown>;
          const keys = Object.keys(rec)
            .filter((k) => rec[k] !== undefined)
            .sort();
          out = `{${keys.map((k) => `${JSON.stringify(k)}:${walk(rec[k])}`).join(",")}}`;
        }
        seen.delete(v);
        return out;
      }
      default:
        throw new NotCanonical(`a ${typeof v}`);
    }
  };
  return walk(value);
}

/** The largest call, as canonical JSON, the guard digests. A bigger one is not checked: refused for an outsider. */
export const MAX_CALL_JSON = 1_000_000;

/** canonicalJson, refusing a result over `max` characters. */
export function boundedCanonicalJson(value: unknown, max: number): string {
  const out = canonicalJson(value);
  if (out.length > max) throw new NotCanonical("too large");
  return out;
}

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * The digest of the whole call: who asked (channel and sender), the tool, the operation and every
 * parameter, so an approval of one person's call can never match another person's identical call.
 * Tagged, so it can never equal a key made from the same values.
 */
export function callDigest(call: { channel: string; sender: string | null; tool: string; operation: string; params: Record<string, unknown> }): string {
  return sha256Hex(boundedCanonicalJson({ v: 1, kind: "call", channel: call.channel, sender: call.sender, tool: call.tool, operation: call.operation, params: call.params }, MAX_CALL_JSON));
}

/**
 * What makes two calls the same action, for the plugin's own memory: the key the builder named (this refund
 * of this order), else the operation with every parameter. Never sent. Throws NotCanonical like canonicalJson.
 */
export function actionId(operation: string, parts: Record<string, unknown> | null, params: Record<string, unknown>): string {
  return actionKey(operation, parts) ?? sha256Hex(boundedCanonicalJson({ v: 1, kind: "action", operation, params }, MAX_CALL_JSON));
}

/**
 * What makes two calls the very same call, for the plugin's own memory: the tool and every parameter, the
 * key ignored (second attack review of #917, P5: the refund of another order, or of the same order with
 * another amount, is another call). Never sent. Throws NotCanonical like canonicalJson.
 */
export function exactCallId(tool: string, params: Record<string, unknown>): string {
  return sha256Hex(boundedCanonicalJson({ v: 1, kind: "exact", tool, params }, MAX_CALL_JSON));
}

/** The run-once key of a business action, or null when the builder named no key for the tool. */
export function actionKey(operation: string, parts: Record<string, unknown> | null): string | null {
  if (parts === null) return null;
  return sha256Hex(canonicalJson({ v: 1, kind: "key", operation, parts }));
}
