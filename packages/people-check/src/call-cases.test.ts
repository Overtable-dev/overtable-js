import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { exactCallId } from "./digest.js";

/**
 * The shared cases of the very call (cases/call-cases.json): the id must be the same here and in the
 * Hermes plugin's Python port, which replays the same file (packages/plugin-hermes/tests/test_call_cases.py).
 */
const { cases } = JSON.parse(readFileSync(new URL("../cases/call-cases.json", import.meta.url), "utf8")) as { cases: Array<{ name: string; tool: string; params: Array<Record<string, unknown>>; id: string }> };

describe("people-check: the very call, the shared cases", () => {
  for (const c of cases) {
    it(c.name, () => {
      for (const params of c.params) expect(exactCallId(c.tool, params)).toBe(c.id);
    });
  }

  it("two cases are never the same call", () => {
    expect(new Set(cases.map((c) => c.id)).size).toBe(cases.length);
  });
});
