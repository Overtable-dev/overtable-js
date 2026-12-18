# Overtable for OpenClaw

Before a tool runs for someone who is not the owner, this plugin checks with Overtable at OpenClaw's
`before_tool_call` hook. Who asked comes from OpenClaw (`ctx.requester`: channel, sender id, whether
OpenClaw resolved the sender as the owner), never from the model or the message. The rules are the
owner's, in Overtable.

| Overtable's answer | What OpenClaw does | What the agent is told |
|---|---|---|
| allow | the tool runs | the tool's own result |
| deny | blocked | Overtable's sentence: "Refused. This cannot be done here." |
| escalate | blocked; the owner approves on Overtable's page | "Not done. The owner has been asked. Say so, and say nothing is confirmed." |
| 401, 403 or 423 (a refused key, a paused agent, a frozen account) | blocked, observing or not; on 401 or 403 the log says Overtable refused the agent's key | "Not done. This cannot be done here. ..." |
| any other 4xx but 429, or an answer that cannot be read | Overtable is asked for the agent's mode: blocked while enforcing; while observing the tool runs and the log says the check could not be read (`unread_observed`) | "Not done. This cannot be done here. ..." when blocked |
| no answer (timeout, connection, 429, 5xx) | blocked, except for the owner Overtable confirmed in the last day | "Not done. This cannot be done right now. ..." |

While the agent observes (Overtable says so in each answer), every tool runs whatever the outcome,
also when Overtable cannot be reached; Overtable records what would have happened.

After a tool ran on a check, the `after_tool_call` hook reports its result to Overtable: `failed` if
the tool ended with an error, else `done` with the short scalar fields of its answer (a boolean, a
number, or a text of at most 200 characters, at most 16 fields; nothing nested). The owner's record
then says "Done", and the same call asked again is told the truth. If Overtable refuses those
fields (400: they do not fit the method's answer, or hold who asked), the plugin reports once more
with no field. One call otherwise, never a retry.

The report is sent in the background, under a timeout of its own of at most 1.5 s, so the hook
returns at once; a report that timed out is not sent again.

## The model's one tool: confirm_identity

When Overtable says the person must be confirmed first, the agent calls `confirm_identity` once to
have a six-digit code mailed to the person's confirmed email on file, then again with the code the
person reads back. Its parameters are `person` (the name the person says they are, as they gave it)
and `code`. What the agent hears, word for word:

- after asking for a code: "If this person has a confirmed email on file, a code was sent there. Ask
  them to reply with it, and say that if nothing arrives in a few minutes, they can't be confirmed
  this way. Do not say which address." The same words whether a code left or not.
- "Confirmed. You can go on." or "That code didn't work. Ask the person to check it, or offer to send
  a new one."
- on imessage, phone, sms and mail, where anyone can write the sender, a code confirms one request,
  once: "Confirmed for this request only. Make the same call again, with nothing changed." The plugin names
  the check of the last operation when it asks for the code. On mail it adds: "Send the answer only to
  <sender>, never to a Reply-To or a Cc.", where <sender> is the confirmed address in lower case, or "the
  address you sent as sender" when what the mail gave is not a plain address.
- "This person can't be confirmed here. Say so kindly; nothing is done." only when the plugin knows
  it: Overtable answers 404 (people or identity checks off), there is no channel or sender, or
  nothing was checked yet in this conversation.
- "This person can't be confirmed here. Say so kindly. The call has already run: don't run it again, and
  don't say it was refused." when the last call ran because the agent observes, on every channel. No code
  is asked or read back then: made again, the call would run twice. When the code was for another call than
  the one that ran, the agent hears the sentence above instead. The same two sentences on an agent that
  enforces, when the very call a code is for (the tool and every parameter) ran since, because the owner
  approved it or a rule allowed it: the second one, or the one above when another call was refused since,
  when no result of the call came by a later turn, or when the code was asked with no refused call. A code
  for another call still confirms.
- Every other failure (busy, a rate limit, an outage): "This can't be done right now. Ask the person
  to try again in a little while; nothing has been done." The same words for each.

Give a `key` to every tool that must not run twice, in `~/.overtable/tools.json`, then restart OpenClaw: the
plugin reads that file when it starts. Once a call with that key has run, Overtable refuses any other call
with it for 7 days. This works once your rules are applied (`npx overtable enforce`). While the agent
observes, nothing is stopped. If the tool reports an error, the key is free again: check before you run it a
second time. With the order's id as the key of a refund, a second refund of the same order, a partial one for
example, is refused too during those 7 days. Without a key, a code can still lead to a second run when the
agent writes the call differently, when, after the call ran, it tries it again or asks for a new code, or
when, in a shared conversation, someone else who is not the owner makes the same call: the plugin cannot tell
these from a new request.

Who writes is the harness's, never the model's; the method named in the mail is the last operation
Overtable checked in the conversation; the agent key and the code's reference stay in the plugin,
and the address never reaches the model. Limits are the relay's (three codes a day per address and
per sender, three misses close a code). The plugin's own check lets this one tool through only under its exact name with exactly its two
arguments, handed back as the params that run; any other call by that name is checked like any tool.

## Install

```sh
npx overtable connect --harness openclaw
```

`connect` registers the agent with Overtable (a new agent starts observing: nothing is blocked),
writes the agent key and the marks file, then installs this plugin from the copy the `overtable`
package ships (`openclaw plugins install <folder> --force --accept-capabilities`, approving its one tool, `confirm_identity`) and sets its `url`. The same plugin is
this package, `@overtable/openclaw-plugin`.

By hand, from a checkout of the source repository:

```sh
npm run build -w @overtable/openclaw-plugin
openclaw plugins install ./packages/plugin-openclaw --accept-capabilities
openclaw plugins enable overtable
```

The key is a key for a plugin: `npx overtable connect --harness openclaw` gets it when you approve
the agent in Overtable, and writes it to `~/.overtable/agent-key` (readable by its owner only:
`chmod 600`); you never copy it. It only makes the plugin's calls, can turn the agent's rules on but
never off, and stops when you revoke it, make a new one or disconnect the agent.

The plugin reads the key from that file. Never put it in `openclaw.json`. The marks (which tool is which
operation) are in `~/.overtable/tools.json` unless `marksFile` says otherwise.

Settings, under `plugins.entries.overtable.config` in `openclaw.json`: `url`, `marksFile`,
`channelAliases`, `localDevices` (paired device ids that are the owner's own terminal; a run from
one of them, with no channel and no sender, is not checked), `timeoutMs` (500 to 10000, default 3000).

If the plugin cannot start (no key, a key file others can read, a bad marks file, a bad setting), it
logs why and refuses every request that is not local until it is fixed.

## What runs is what was checked

The plugin runs last of all `before_tool_call` handlers (priority -1000000). For a marked tool it
allows, it returns the very parameters it checked: in OpenClaw the last params returned win, so
another plugin's rewrite cannot change the amount or the order Overtable ruled on. An unmarked tool
gets no decision at all.

## Limits, as OpenClaw stands (28c88d31)

- **Another plugin's `requireApproval`** freezes the params at that point (src/plugins/hooks.ts,
  mergeResults); if that plugin also rewrote them, the frozen params are what run. Do not combine
  this plugin with another that rewrites params of marked tools.
- **A message steered into a running turn** (a second person writing in a group while the first
  person's turn runs) keeps the first sender's requester. The plugin cannot see it. Keep group
  chats with marked tools on one sender per turn.
- **A run with no requester** (a scheduled job) cannot be checked and is refused. OpenClaw's
  `ctx.trigger` is "metadata, not authorization" in its own docs, so it is not read.
- **The account** (`requester.accountId`) is not part of who asks: with two accounts on one channel,
  the same sender id is the same person.
- **Settings**: the manifest accepts any settings object, because OpenClaw does not load a plugin
  whose settings fail its schema, which would leave every tool open. The plugin checks them itself
  and, if they are wrong, blocks every request that is not local and logs why.
- **`channelAliases`** are the builder's: an alias that maps a channel anyone can claim (sms) onto
  one a platform vouches for (telegram) mixes their ids.
- The key is kept in the file. A key given in the environment (for CI) is removed from it once
  read, so a process a tool starts does not inherit it.
- It never uses OpenClaw's `requireApproval`: approval happens on Overtable's page.
