# Overtable for voice agents

Small servers that check with Overtable before a voice agent's function (Retell) or tool (Vapi) runs
for a caller. The check
is the one the OpenClaw and Hermes plugins make (`@overtable/people-check`, bundled), with the same
fail-closed rules. A caller's number can be faked, so on the `phone` channel a caller is a
**Stranger until a code confirms them**, whatever number they
call from. The number is sent only so that a rule on one person on file (a blocked number) can apply.

## Retell

**Not yet checked on a real Retell call.** Tested on the payloads Retell documents, signed as Retell
documents, against a stub relay. What a real call must confirm is under "Before relying on it".

```
caller ──ring──▶ Retell ──call_inbound──▶ /retell/inbound ──check calls.answer──▶ Overtable
                                         ◀── reject, or answer with overtable_caller
caller ──asks──▶ Retell agent ──function──▶ /retell/function ──check the operation──▶ Overtable
                                         ◀── refused / waiting sentence, or the builder's own answer
```

1. **The inbound call webhook.** Retell posts `from_number` before the call is answered, and a reply
   of `{"call_inbound": {"reject": true}}` hangs up "before any agent or voice setup. No call object
   is created." (https://docs.retellai.com/features/inbound-call-webhook). The recipe checks the
   operation `calls.answer` (or `answerOperation`) and rejects the call only when Overtable itself
   refuses it. A call that waits, an outage, or an agent that observes is answered: answering does
   nothing by itself, and every function is checked on its own. The answer sets the dynamic variable
   `overtable_caller` to the number.
2. **The custom function.** Retell posts `name`, `args` and `call`
   (https://docs.retellai.com/build/single-multi-prompt/custom-function). The documented `call`
   shows no `from_number`, so the caller is `call.retell_llm_dynamic_variables.overtable_caller`,
   the number step 1 set. The function is checked as the operation its mark names (`tools.json`,
   the same marks as the plugins). Then:

   | Overtable | The function | Retell's agent receives |
   |---|---|---|
   | allow, or the agent observes | forwarded unchanged to your endpoint (`forward`) | your endpoint's answer |
   | deny, no answer, an answer that refuses | does not run | `{"status": "refused", "say": "..."}` |
   | escalate | does not run | `{"status": "waiting", "say": "Not done. The owner has been asked. Say so, and say nothing is confirmed.", "until": "..."}` |

   The request is forwarded byte for byte with its `x-retell-signature`, so your endpoint verifies
   Retell's signature as it did before.

Both endpoints check Retell's signature first: the header `v={timestamp},d={hex}`, where `d` is
`HMAC-SHA256(raw_body + timestamp, api_key)` and the timestamp is "within 5 minutes of the current
time", with the API key "that has a webhook badge next to it"
(https://docs.retellai.com/features/secure-webhook). An unsigned request is a 401 and nothing is
checked or run.

### Set up

In the Overtable folder (`~/.overtable`, or `OVERTABLE_HOME`), as for the plugins:

| File | What |
|---|---|
| `agent-key` | Your agent's key, scope `relais:send` (`chmod 600`). Or `OVERTABLE_AGENT_KEY`. |
| `retell-api-key` | Retell's API key with the webhook badge (`chmod 600`). |
| `tools.json` | The marks: `{"move_appointment": {"operation": "appointments.move", "fields": {"appointment": "appointment", "to": "to"}, "key": ["appointment", "to"]}}` |
| `retell.json` | `{"forward": "https://your-function-endpoint"}`; also `port` (8787), `host` (127.0.0.1), `url` (https://app.overtable.dev), `answerOperation` (calls.answer) |

Register the agent once, as `npx overtable connect` does for the plugins: a new agent starts
observing, so nothing is blocked until you turn enforcement on.

```sh
curl -sS -X POST https://app.overtable.dev/v1/people/plugin \
  -H "authorization: Bearer $(cat ~/.overtable/agent-key)" -H "content-type: application/json" -d '{}'
```

Then build and run the server, behind your own HTTPS proxy. The server listens on 127.0.0.1 and
gives a request 10 s for its headers and 15 s in all; the proxy terminates TLS and keeps its own
limits. Your endpoint's answer is read up to 256 KB; a larger one is a 502 and the agent is told the
function failed.

```sh
npm install @overtable/voice-recipes
node node_modules/@overtable/voice-recipes/dist/retell-server.mjs
```

In Retell:

- On the phone number, set the inbound webhook URL to `https://<your host>/retell/inbound`.
- On each custom function, set the URL to `https://<your host>/retell/function`, method POST, and
  leave "Payload: args only" **off**: without `call`, the recipe cannot tell who is calling, and
  answers 400.
- Do not name a function's response variable `overtable_caller`, and do not let any step of your
  flow write it, such as an "extract dynamic variable" step: a number the caller speaks would then
  become the number checked. The caller stays a Stranger either way, but a rule on one person would
  see that number.
- Give every function that must not happen twice a run-once key in its mark (`"key": [...]`).
  Retell's signature holds for 5 minutes, so a captured request can be sent again inside that
  window: the check runs again, and only the run-once key stops the same action from running twice.

### Before relying on it (owner steps)

Each needs one real call; none was made.

1. Retell's custom function page says the request carries `X-Retell-Signature`, "an HMAC-SHA256
   signature of the request body", without the `v=...,d=...` format the webhook page gives. The
   recipe verifies the webhook format on both; if a real function call is signed otherwise, every
   function call is refused (401), never run.
2. That a dynamic variable set by the inbound webhook reaches `call.retell_llm_dynamic_variables` of a
   custom function call on the same call.
3. That `from_number` is in international form (`+1...`), as the relay reads a phone number.

### Limits (Retell)

- The recipe takes the inbound webhook of the number: a webhook you already use there (to choose an
  agent) has to move behind it. Not done here.
- The function's result is not reported to Overtable (`POST /v1/people/check/result`), as the
  plugins do not yet.
- A caller is a Stranger until a code confirms them.

## Vapi

**Not yet checked on a real Vapi call. Every Vapi step below needs that check before it is
promised**: the caller's number must be checked on a real call before anything relies on it. Tested on the payloads Vapi documents, with the credential
Vapi documents, against a stub relay.

**Every caller is a Stranger.** The documented `tool-calls` and `assistant-request` payloads show the
call, not the caller's number (https://docs.vapi.ai/tools/custom-tools,
https://docs.vapi.ai/server-url/events), so the recipe never reads one: each check goes out on the
`phone` channel with no sender. Rules for Strangers decide every call until a code confirms the
caller.

1. **Tool calls** (`POST /vapi/tools`, the server URL of each custom tool). Vapi posts
   `message.type: "tool-calls"` with `toolCallList`, each with `id`, `function.name` and
   `function.arguments`. Each call is checked as the operation its mark names (`tools.json`). The
   calls that may run go to your endpoint (`forward`) with Vapi's `authorization` header: the
   original request when all may run, else the same message with only those calls. The answer is
   HTTP 200 and `{"results": [...]}`, one per call, in Vapi's order: your endpoint's results, and for
   the others the sentence in Vapi's `error` field ("Use this field instead of `result` when the tool
   call fails"), so the model never reads a call that did not run as done: "Refused. This cannot be
   done here.", or "Not done. The owner has been asked. Say so, and say nothing is confirmed. (until
   ...)". A call your endpoint did not answer gets `"error": "The tool did not answer. Nothing is
   confirmed."`. The checks run side by side, and the forward gets what is left of 17 seconds, so the
   whole answer arrives inside Vapi's 20-second wait.
   A request in which two tool calls share an id is answered 400 and nothing is checked or forwarded:
   results are matched by id, so a refused call could otherwise ride with an allowed one. Vapi
   ignores any status but 200, so the agent hears that no result came back.
2. **The assistant request** (`POST /vapi/assistant`, the phone number's server URL; served only
   with `assistantId` set). When a call comes in, the recipe checks `calls.answer` for a Stranger.
   When Overtable refuses, it answers `{"error": "Sorry, this line cannot take your call."}`, which
   Vapi speaks before the call ends ("the call ends with the `assistant-request-returned-error`"
   reason). Otherwise it answers `{"assistantId": "<yours>"}`. Vapi allows "7.5 seconds end-to-end"
   for this answer; the check's 3 s timeout fits inside it.

Both endpoints check Vapi's credential first: a Bearer Token credential, sent as
"`Authorization: Bearer your-token`" (https://docs.vapi.ai/server-url/server-authentication). A
request without it is a 401 and nothing is checked or run.

### Set up

In the Overtable folder, beside `agent-key` and `tools.json`:

| File | What |
|---|---|
| `vapi-secret` | The token of your Vapi Bearer Token credential (`chmod 600`). |
| `vapi.json` | `{"forward": "https://your-tool-endpoint"}`; also `assistantId`, `port` (8788), `host` (127.0.0.1), `url`, `answerOperation` (calls.answer) |

Register the agent once (the same `curl` as for Retell), then, behind your HTTPS proxy as for
Retell (the same request timeouts and the same 256 KB cap on your endpoint's answer):

```sh
npm install @overtable/voice-recipes
node node_modules/@overtable/voice-recipes/dist/vapi-server.mjs
```

In Vapi, create a Bearer Token credential with the same token, and set it on the tools' and the
number's server. Vapi sends no credential when "the server URL comes from the API request itself"
(organisations created from late September 2026): set the server URL on the tool or the number, not in
the API call, or every request is a 401.

A Bearer token does not bind a request to a time: a captured request can be sent again. Give every
tool that must not happen twice a run-once key in its mark (`"key": [...]`). Once your rules are applied and a
call with that key has run, Overtable refuses any other call with it for 7 days. While the agent observes,
nothing is stopped. After those 7 days, the same request sent again is checked as a new one, and can run.

### Before relying on it (owner steps)

None was done; each needs a real Vapi call.

1. One real tool call and one real assistant request, end to end, through the recipe.
2. Whether a real call carries `call.customer.number`. Even if it does, the recipe keeps every
   caller a Stranger: a number is claimed, never proof.
3. That the spoken `error` of the assistant request ends the call as the events page says.
4. That your endpoint accepts a message filtered to the calls that may run. With an HMAC
   credential on your endpoint, a filtered message no longer matches Vapi's signature: use a Bearer
   credential.
