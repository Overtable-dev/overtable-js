# Overtable for Hermes

Before a tool runs for someone who is not the owner, this plugin checks with Overtable at Hermes's
`pre_tool_call` hook. Who asked comes from Hermes, never from the model or the message. The rules
are the owner's, in Overtable.

`overtable/` is the plugin as Hermes loads it (`plugin.yaml`, `__init__.py`), Python standard
library only. `overtable/people_check.py` is a port of `@overtable/people-check`. Both replay the
same cases (`packages/people-check/cases/guard-cases.json`), request bodies and digests included.

## How the sender reaches the check

`pre_tool_call` carries no sender. `pre_llm_call` does, once per turn (`session_id`, `turn_id`,
`platform`, `sender_id`), so the plugin records platform and sender per (session, turn) and reads
them back when a tool of that turn runs. A tool call with no record (a delegated subagent, a turn
started before the plugin loaded) is a Stranger's, and cannot be checked without a channel: refused.

`pre_gateway_dispatch` sees every inbound message before auth, but its errors let the message
through, so it never stops anything here. It notices one case: a session shared by several people
(a group with `group_sessions_per_user: false`, or a thread while `thread_sessions_per_user` is false,
Hermes's default for threads). There Hermes's cached agent keeps the first sender's id, and queued
messages are merged under the first sender. Every turn in that session counts as a Stranger's; the
plugin finds the session by the gateway's own key and its session store. If the gateway does not
offer them, every turn on that platform counts as a Stranger's until Hermes restarts. Set
`group_sessions_per_user: true` (the default) and `thread_sessions_per_user: true` so that each
person in a group or thread has a session of their own.

| Overtable's answer | What Hermes does | What the agent is told |
|---|---|---|
| allow | the tool runs | the tool's own result |
| deny | blocked | Overtable's sentence: "Refused. This cannot be done here." |
| escalate | blocked; the owner approves on Overtable's page | "Not done. The owner has been asked. Say so, and say nothing is confirmed." |
| 401, 403 or 423 (a refused key, a paused agent, a frozen account) | blocked, observing or not; on 401 or 403 the log says Overtable refused the agent's key | "Not done. This cannot be done here. ..." |
| any other 4xx but 429, or an answer that cannot be read | Overtable is asked for the agent's mode: blocked while enforcing; while observing the tool runs and the log says the check could not be read (`unread_observed`) | "Not done. This cannot be done here. ..." when blocked |
| no answer (timeout, connection, 429, 5xx) | blocked, except for the owner Overtable confirmed in the last day | "Not done. This cannot be done right now. ..." |

While the agent observes (Overtable says so in each answer), every tool runs whatever the outcome,
also when Overtable cannot be reached; the requests that ran unchecked then are reported in the log
at the next answer. The state behind this is kept in `~/.overtable/people-state-<digest>.json`
(0600), one file per relay and agent key.

After a tool ran on a check, the `post_tool_call` hook reports its result to Overtable: `failed` when
Hermes says the tool ended with an error, else `done` with the short scalar fields of its answer (a
boolean, a number, or a text of at most 200 characters, at most 16 fields; nothing nested). The
owner's record then says "Done", and the same call asked again is told the truth. If Overtable
refuses those fields (400), the plugin reports once more with no field. One call otherwise.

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

Give a `key` to every tool that must not run twice, in `~/.overtable/tools.json`, then restart Hermes: the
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
per sender, three misses close a code). The plugin's own check lets this one tool through only when Hermes runs the plugin's own handler
under that name and the call carries exactly its two arguments; anything else is checked like any tool.

## Install

```sh
npx overtable connect --harness hermes
```

`connect` registers the agent with Overtable (a new agent starts observing: nothing is blocked),
writes the agent key and the marks file, then copies this plugin from the copy the `overtable`
package ships to `~/.hermes/plugins/overtable` (or the profile's plugins folder) and enables it. The
same plugin is this package, `@overtable/hermes-plugin`, in its `overtable/` folder.

By hand, from a checkout of the source repository:

```sh
cp -r packages/plugin-hermes/overtable ~/.hermes/plugins/overtable
hermes plugins enable overtable
```

The key is a key for a plugin: `npx overtable connect --harness hermes` gets it when you approve
the agent in Overtable, and writes it to `~/.overtable/agent-key` (readable by its owner only:
`chmod 600`); you never copy it. It only makes the plugin's calls, can turn the agent's rules on but
never off, and stops when you revoke it, make a new one or disconnect the agent.

The plugin reads the key from that file. Never put it in Hermes's
`config.yaml`. The marks are in `~/.overtable/tools.json`.

Settings, in `~/.overtable/hermes.json` (all optional): `url`, `marks_file`, `channel_aliases`
(defaults: `whatsapp_cloud` → `whatsapp`, `email` → `mail`, `bluebubbles` → `imessage`),
`owner_senders` (the owner's own accounts, `[{"channel": "telegram", "id": "11223344"}]`; Hermes
has no owner flag of its own, and Overtable still decides), `local_platforms` (default `cli`, `tui`,
`local`: a turn there with no sender is not checked), `timeout_ms` (500 to 10000, default 3000).

If the plugin cannot start (no key, a key file others can read, a bad marks or settings file), it
logs why and blocks every tool call that is not local until it is fixed. With a settings file it
cannot read, no platform counts as local.

## Limits

- Turns with no `pre_llm_call` record are a Stranger's, and refused because there is no channel:
  a delegated subagent's tools (`platform` `subagent`), cron jobs (`cron`), webhooks, the API
  server, and Hermes's own background agents (memory flush, review), which skip `pre_llm_call`.
  This includes the owner's own automation. Do not add `cron` to `local_platforms`: anyone who can
  ask the agent for a cron job could then run tools unchecked.
- A TUI over the dashboard with a signed-in user carries a sender, so it is not local. `tui` is
  not a people channel, so it is refused.
- `plugins.hook_callback_timeout` must stay above zero (default 30 s). The plugin gives up on
  Overtable at its own `timeout_ms`, whatever the network does.
- Hermes's safe-worker mode skips every plugin hook, this one included.
- A group session shared by several people (`group_sessions_per_user` or `thread_sessions_per_user`
  off, or a Slack group DM, which Hermes calls a DM) cannot say who wrote each turn: every request
  there is a stranger's. The plugin learns this when the first message arrives there and keeps it in
  memory only; turn both settings on for group chats with marked tools.
- Another plugin's `modify` directive can change a tool's arguments after this check.
- The plugin ignores `HTTPS_PROXY`. The key goes only to the Overtable address.

## Tests

`npm test -w @overtable/hermes-plugin` runs `python3 -m unittest` once (Python 3.10 or later):
`tests/test_cases.py` replays the shared cases, `tests/test_plugin.py` runs the plugin in a stub of
Hermes on the hooks' own arguments (`tests/fixtures/turns.json`, written from Hermes's source). No
Hermes process, no model, no network.
