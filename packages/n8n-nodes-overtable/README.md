# Overtable for n8n

It is not a verified n8n node. **Not yet checked on a running n8n**: the node is tested
against n8n's interfaces (n8n-workflow 3.4.1) and a stub relay, not inside n8n.

Put the Overtable node in front of an action that a person who is not the owner can set off: a
refund, a cancellation, a booking, a reply that shares something. It checks with Overtable who asks
and what, then sends the item to one of three outputs:

| Output | When | What the item carries under `overtable` |
|---|---|---|
| Run | Overtable allows, or the agent observes | `input`: the very parameters that were checked. Build the action from `{{ $json.overtable.input }}`, so what runs is what was checked. |
| Refused | Overtable refuses, Overtable cannot be reached, or the item cannot be checked | `say`: the sentence for the agent, e.g. "Refused. This cannot be done here." |
| Waits | The owner decides on Overtable's page | `say`: "Not done. The owner has been asked. Say so, and say nothing is confirmed."; `until`: until when |

Every item also carries `action`, `basis` (why: `checked`, `observed`, `unreachable`, `rejected`,
`unreadable`...) and `check` (the check's reference in Overtable's trace, when Overtable answered).
The rest of the item is kept, so a reply can go back to the same chat.

**Run alone is not proof that an item was checked.** n8n's "Always Output Data" puts an empty item
on the first output when nothing was allowed, and a node wired by hand can skip the check. The first
node after Run must test that `overtable.action` is `"run"` (an If node, as in the example), and the
action must be built from `overtable.input`, never from the rest of the item.

The node never throws, so n8n's "On Error" setting never sends an item past it unchecked: a credential
that cannot be read refuses every item, and a parameter whose expression fails refuses its item, with
a line in n8n's log that holds no value.

`say` is written for an agent (it tells the agent what to say). In a workflow with no model in it,
write the reply to the person yourself on the Refused and Waits branches.

## Who asks

The node's **Sender** is the sender's id as the trigger gives it: for Telegram,
`{{ $json.message.from.id }}`. Take it from the trigger, never from a model's output. An empty sender
is a Stranger. **Sender Says They Are the Owner** is off by default; when an expression sets it,
Overtable still decides, and believes it only for an account of the person marked as the owner.

A phone number or an e-mail address can be faked: on the **iMessage**, **Phone**, **SMS** and **Mail** channels a
sender is a Stranger until a code confirms them (the people plan, section 3).

## The same rules as the OpenClaw and Hermes plugins

The node runs the same guard (`packages/people-check`):

- One call to `POST /v1/people/check`, 3 seconds, no retry, no redirect followed.
- A readable answer decides. While the agent **observes**, every item goes to Run whatever the
  rules said, and Overtable records what would have happened.
- A timeout, a failed connection, a 429 or a 5xx: Refused, then 5 seconds without a call. Two
  exceptions, as in the plugins: the sender Overtable confirmed as the owner in the last day, and an
  agent Overtable said observes in the last day (those items run and are counted; the count goes to
  n8n's log at the next answer).
- A 401, 403 or 423: Refused, observing or not. On a 401 or 403 n8n's log says Overtable refused
  the agent's key, never the key.
- Any other answer that is not a readable 200 (another 4xx but 429, a redirect): Overtable is asked
  at once whether the agent observes. Enforcing: Refused. Observing: the item goes to Run, and the
  log says the check could not be read.
- An item that cannot be put into a check (no channel, an input that is not a JSON object, a value no
  rule can read such as a list): Refused, unless Overtable says, when asked at that moment, that the
  agent observes.

What the guard keeps between items (whether the agent observes, a digest of the confirmed owner) is
kept in the n8n process's memory only. After a restart, or on another worker in queue mode, it starts
empty, which is the stricter case.

## Settings

| Parameter | What it is |
|---|---|
| Channel | Telegram, WhatsApp, Signal, Discord, Slack, iMessage, Phone, SMS or Mail |
| Sender | The trigger's sender id |
| Sender Says They Are the Owner | Off by default |
| Operation | The operation as your Overtable rules name it, e.g. `orders.cancel` |
| Input | The action's parameters as JSON, exactly as the action will run |
| Rule Fields | Name and path into the input of each field a rule may read, only the method's rule fields (`amount`: `amount`, `currency`: `currency`); another field is refused before any rule |
| Run-Once Key | Paths into the input, comma separated, that name the business action (`order.id`). Once your rules are applied and a call with that key has run, Overtable refuses any other call with it for 7 days. While the agent observes, nothing is stopped. |

The credential **Overtable API** holds the address (`https://app.overtable.dev`) and the agent key
(scope `relais:send`). **Saving the credential registers the plugin for the agent**
(`POST /v1/people/plugin`, as `npx overtable connect` does for OpenClaw and Hermes): a new agent starts
observing, so nothing is blocked until the owner turns enforcement on. An agent already enforcing
stays enforcing. The node itself never registers; it only checks. The address must start with
`https://`: n8n's credential test has no check of its own, so for any other address the test goes to
a name under `.invalid`, which never resolves, and fails before the key is sent.

## Install on a self-hosted n8n

```sh
mkdir -p ~/.n8n/nodes && cd ~/.n8n/nodes
npm install @overtable/n8n-nodes-overtable
```

Then restart n8n. This is n8n's manual install ("`mkdir ~/.n8n/nodes`, `cd ~/.n8n/nodes`,
`npm i n8n-nodes-nodeName`, Then restart n8n.",
https://docs.n8n.io/integrations/community-nodes/installation-and-management/manual-installation.md).
`examples/cancel-order.workflow.json` is a workflow to import: a Telegram trigger, the node, an If
node that lets only `overtable.action` = `run` through to the action, and the other two outputs.

## What n8n Cloud would need

"Unverified community nodes aren't available on n8n cloud and require self-hosting"
(https://docs.n8n.io/integrations/community-nodes/installation-and-management.md). To be verified,
from n8n's pages
(https://docs.n8n.io/connect/create-nodes/deploy-your-node/submit-community-nodes.md and
https://docs.n8n.io/connect/create-nodes/build-your-node/reference/verification-guidelines.md):

- Already met: the name starts with `@<scope>/n8n-nodes-`; the keyword `n8n-community-node-package`;
  the `n8n` attribute lists the node and the credential; no run-time dependency (the guard is bundled);
  the code reads no environment variable and no file ("The code must not interact with environment
  variables or attempt to read/write files"); English only.
- Not met, each an owner's decision: "Make sure your package license is MIT" (this package is
  Apache-2.0, as the repository); published to npm "using GitHub Actions with a provenance statement"
  (provenance needs a public repository); `@n8n/node-cli` 0.23.0 or later as a dev
  dependency and its lint, and "`npx @n8n/scan-community-package n8n-nodes-PACKAGE` passes", neither
  run here (both need the package on npm or the CLI installed).
- A risk to weigh first: "n8n isn't accepting Logic or Flow control nodes at the moment". This node
  routes items to three outputs, which a reviewer may read as flow control.
- "Reviews can take up to four weeks."

Nothing was submitted or applied for.

## Limits

- Not run inside n8n yet. The parameter names, the three outputs and the credential follow n8n's
  interfaces; the first real run is an owner step.
- The node does not report the action's result to Overtable (`POST /v1/people/check/result`), as
  the plugins do not yet: a Run reads Answered or Done only once a result is reported.
- An n8n AI Agent's tool is not wrapped: put the node in front of the action in the workflow. A
  model's output must not be the sender.
