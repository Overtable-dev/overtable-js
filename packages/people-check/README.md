# @overtable/people-check

The check a harness plugin makes before a tool runs for someone who is not the agent's owner. No
harness inside: the OpenClaw and Hermes plugins call it at their hook. The model never calls it and
never decides.

```sh
npm install @overtable/people-check
```

```ts
import { createGuard } from "@overtable/people-check";

const guard = createGuard({
  url: "https://app.overtable.dev",
  agentKey, // the owner's agent key, scope relais:send
  // fields: only the method's rule fields (money.refund reads amount and currency); the order names the action in `key`.
  marks: { refund_order: { operation: "money.refund", fields: { amount: "amount", currency: "currency" }, key: ["order.id"] } },
});

const d = await guard.decide({ who: { channel: "telegram", sender: "48213377", owner: false }, tool: "refund_order", params });
// d.action: "run" | "refuse" (with d.say) | "wait" (with d.say and d.until)
```

What it does:

1. Builds the request of `POST /v1/people/check`: the channel, the sender's id as the harness gives
   it, the operation and the fields the builder marked, a run-once key and a digest of the whole call.
2. Calls Overtable once, with a 3 s timeout. Never a retry; after a failure, 5 s without a call.
3. Turns the answer into run, refuse with a sentence for the agent, or wait for the owner.

After the tool ran on a check, `guard.report(check, { failed, result })` sends its result (short
scalar fields only), at most 1.5 s, never twice after a timeout. `guard.confirm(...)` is one use of
the model's tool `confirm_identity` (src/confirm.ts; the words and the shared cases in
cases/confirm-cases.json), and `guard.operationOf(tool, params)` the operation a call is checked as. `ranObserving(decision)` is
true when the tool ran because the agent observes: do not keep that call's check for `guard.confirm`,
pass `ran: true` instead (`"other"` when the code is for another call), or the agent is told to make a call that already ran.

What counts as an answer (the owner's decision of 2 December):

- A readable 200: Overtable's outcome. When the agent observes (`observing`), the tool runs whatever
  the outcome; Overtable records what would have happened.
- A 401, 403 or 423 (a refused key, a paused agent, a frozen account): refused, observing or not,
  and everything kept is forgotten. A 401 or 403 also tells the builder on the machine that Overtable
  refused the agent's key (never the key).
- Any other 4xx but 429, a redirect (never followed), or a 200 that cannot be read: the check could
  not be read. Overtable is asked for the agent's mode at once (a cached word never decides): while
  enforcing, refused; while observing, the tool runs and the log line says the check could not be
  read (basis `unread_observed`, with the failure). While observing nothing blocks; fail closed only
  when enforcing. Overtable's audit trail shows such a request as "Could not be checked".
- Only a timeout, a connection failure, a 429 or a 5xx is an outage, followed by 5 s without a call.
  Then nothing runs except for a sender Overtable itself confirmed as the owner in the last day
  (kept as a digest, never the id). An agent Overtable said observes, in the last day, stays
  observing: nothing is blocked, and the requests that ran unchecked are reported at the next answer.

A call that cannot be put into a check (no channel, a channel the check does not know, a value no
rule can read, parameters too large) never reaches Overtable, so a cached "observing" alone never
lets it run: with nothing cached it is refused; with "observing" cached, the guard asks Overtable for
the agent's mode first (`GET /v1/people/mode`, read only, never following a redirect) and runs it only on a
fresh "observing". The owner Overtable confirmed in the last day runs it, after the same question, so
a paused agent, a frozen account or a refused key still stops it; in an outage the owner runs.

While the agent observes, Overtable answers with the rules' own outcome and the tool runs: an
"escalate" then comes with nothing waiting, and is read as a run.

What remains, by the owner's outage rule: once the owner switches an agent to enforcing, and until
an answer from Overtable reaches the guard, a 429 or an outage still runs a call on the cached
"observing", for up to a day after the last "observing" answer in a long outage. Any answer from
Overtable ends it. `npx overtable enforce` clears the cached "observing" at once, from the CLI;
it is not in this package.

A run with no channel and no sender runs unchecked only when the harness positively says it is local
(the owner at the terminal). A run with no requester and no such word is a Stranger, and cannot be
checked: refused.

On the builder's machine (`src/node.ts`): the agent key comes from the environment (for CI), else from
`~/.overtable/agent-key` (or `$OVERTABLE_HOME/agent-key`), which must be readable by its owner only;
never from the harness's own config. The marks are the builder's `overtable/tools.json`. The state
(whether the agent observes, owner digests, a count) is kept in a 0600 file named after a digest of
the relay and the key (`stateFileName`); a state written under another key is ignored.

The digest binds who asked (channel and sender), the tool, the operation and every parameter. What
Overtable sends back is cleaned before the agent sees it: the sentence is one line of at most 300
characters with no hidden characters, the check reference is a token, the time is rewritten as ISO
8601, and an answer over 64 KB is not read.

The sender's id goes to Overtable and nowhere else: not to the log, not into an error, not into a
sentence. The agent key goes in the `authorization` header of an HTTPS request, and a redirect is
never followed.
