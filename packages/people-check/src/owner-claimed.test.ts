import { describe, expect, it } from "vitest";
import type { FetchLike } from "./client.js";
import { createGuard, memoryStateStore } from "./guard.js";

/**
 * Attack review of #918, F1. Before iMessage was a claimed channel, Overtable could confirm the owner there, and
 * the guard keeps that for a day. The relay of after never confirms an owner on a claimed channel: what was kept
 * must not run a call unchecked. The same three tests are in packages/plugin-hermes/tests/test_plugin.py.
 */
const OWNER = "+4915550177";
const answer = (owner: boolean) => ({ check: "pc_1", outcome: owner ? "allow" : "deny", rule: { id: "r1", version: "1", title: null }, say: "x", waits: null, effect: "acts", asker: {}, enforced: [], owner, observing: false });

function play(after: "down" | "up") {
  let n = 0;
  const fetch: FetchLike = (url) => {
    const ok = (body: unknown) => Promise.resolve({ status: 200, text: () => Promise.resolve(JSON.stringify(body)) });
    if (++n === 1) return ok(answer(true));
    if (after === "down") return Promise.reject(new Error("down"));
    return ok(url.endsWith("/mode") ? { mode: "enforcing" } : answer(false));
  };
  return createGuard({ url: "https://relay.example", agentKey: "k_123456789", marks: { refund: { operation: "money.refund", fields: { amount: "amount" } } }, fetch, stateStore: memoryStateStore() });
}

describe("an owner kept on a claimed channel never runs a call unchecked", () => {
  for (const channel of ["imessage", "phone", "sms"]) {
    const who = { channel, sender: OWNER, owner: true };
    it(`${channel}, A: kept from before, then an outage`, async () => {
      const g = play("down");
      await g.decide({ who, tool: "refund", params: { amount: 1 } });
      expect(await g.decide({ who, tool: "refund", params: { amount: 999 } })).toMatchObject({ action: "refuse" });
    });
    it(`${channel}, B: kept from before, then a call that cannot be put into a check`, async () => {
      const g = play("up");
      await g.decide({ who, tool: "refund", params: { amount: 1 } });
      expect(await g.decide({ who, tool: "refund", params: { amount: { v: 999 } } })).toMatchObject({ action: "refuse" });
    });
    it(`${channel}, C: one checked answer ends it`, async () => {
      const g = play("up");
      await g.decide({ who, tool: "refund", params: { amount: 1 } });
      await g.decide({ who, tool: "refund", params: { amount: 2 } });
      expect(await g.decide({ who, tool: "refund", params: { amount: { v: 999 } } })).toMatchObject({ action: "refuse" });
    });
  }

  it("on a channel the platform vouches for, the confirmed owner still runs in an outage", async () => {
    const g = play("down");
    const who = { channel: "whatsapp", sender: OWNER, owner: true };
    await g.decide({ who, tool: "refund", params: { amount: 1 } });
    expect(await g.decide({ who, tool: "refund", params: { amount: 2 } })).toMatchObject({ action: "run", basis: "owner_unchecked" });
  });
});
