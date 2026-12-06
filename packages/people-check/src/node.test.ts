import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readState, stateBinding } from "./guard.js";
import { AgentKeyError, fileStateStore, loadAgentKey, loadMarks, overtableHome, stateFileName } from "./node.js";

const KEY = "ot_agent_key_secret_value_123";
const dirs: string[] = [];
const dir = () => {
  const d = mkdtempSync(join(tmpdir(), "people-check-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("people-check on the builder's machine", () => {
  it("the agent key: the environment first, else the 0600 file; a readable file is refused, the key never in a message", () => {
    const home = dir();
    expect(loadAgentKey({ OVERTABLE_AGENT_KEY: ` ${KEY} `, OVERTABLE_HOME: home })).toEqual({ key: KEY, source: "env", path: null });
    expect(() => loadAgentKey({ OVERTABLE_HOME: home })).toThrow(AgentKeyError);
    const file = join(home, "agent-key");
    writeFileSync(file, `${KEY}\n`, { mode: 0o600 });
    chmodSync(file, 0o600);
    expect(loadAgentKey({ OVERTABLE_HOME: home })).toEqual({ key: KEY, source: "file", path: file });
    for (const mode of [0o640, 0o604, 0o644]) {
      chmodSync(file, mode);
      let message = "";
      try {
        loadAgentKey({ OVERTABLE_HOME: home });
      } catch (e) {
        message = (e as Error).message;
      }
      expect(message).toContain("chmod 600");
      expect(message).not.toContain(KEY);
      expect(message).not.toContain(KEY.slice(-6));
    }
  });

  it("OVERTABLE_HOME must be absolute: a relative one is refused, so the plugin and the CLI read the same folder", () => {
    expect(() => overtableHome({ OVERTABLE_HOME: "relative/.overtable" })).toThrow("OVERTABLE_HOME must be an absolute path");
    expect(() => loadAgentKey({ OVERTABLE_HOME: "./x" })).toThrow("OVERTABLE_HOME must be an absolute path");
    expect(overtableHome({ OVERTABLE_HOME: " /srv/ot " })).toBe("/srv/ot");
    expect(overtableHome({ HOME: "/home/a" })).toBe("/home/a/.overtable");
  });

  it("the marks file: missing is none, a bad file throws", () => {
    const d = dir();
    expect(loadMarks(join(d, "tools.json"))).toEqual({});
    writeFileSync(join(d, "tools.json"), JSON.stringify({ refund_order: { operation: "money.refund", fields: { amount: "amount" }, key: ["order"] } }));
    expect(loadMarks(join(d, "tools.json")).refund_order).toEqual({ operation: "money.refund", fields: { amount: "amount" }, key: ["order"] });
    writeFileSync(join(d, "tools.json"), "{");
    expect(() => loadMarks(join(d, "tools.json"))).toThrow(/not valid JSON/);
    writeFileSync(join(d, "tools.json"), JSON.stringify({ x: { operation: "a", extra: 1 } }));
    expect(() => loadMarks(join(d, "tools.json"))).toThrow(/not a known key/);
  });

  it("the state file is 0600, written whole, one per relay and key, and an unreadable one is no state", () => {
    const d = dir();
    const name = stateFileName("https://relay.example", "ot_key_one");
    expect(name).toMatch(/^people-state-[0-9a-f]{16}\.json$/);
    expect(stateFileName("https://relay.example", "ot_key_two")).not.toBe(name);
    expect(name).not.toContain("ot_key_one");
    const path = join(d, name);
    const store = fileStateStore(path);
    expect(store.load()).toBeNull();
    const bind = stateBinding("https://relay.example", "ot_key_one");
    const state = { bind, observing: 5, owners: { ["a".repeat(64)]: 7 }, missed: 2 };
    store.save(state);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(store.load()).toEqual(state);
    expect(readState(store.load(), bind)).toEqual(state);
    // Another key reads nothing from it.
    expect(readState(store.load(), stateBinding("https://relay.example", "ot_key_two"))).toEqual({ bind: stateBinding("https://relay.example", "ot_key_two"), observing: null, owners: {}, missed: 0 });
    writeFileSync(path, "garbage");
    expect(store.load()).toBeNull();
    writeFileSync(path, JSON.stringify({ bind, observing: "yes", owners: { "48213377": 1 }, missed: -3 }));
    expect(readState(store.load(), bind)).toEqual({ bind, observing: null, owners: {}, missed: 0 });
    store.clear?.();
    expect(existsSync(path)).toBe(false);
    expect(readdirSync(d).filter((n) => n.endsWith(".tmp"))).toEqual([]);
  });
});
