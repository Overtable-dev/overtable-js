# Changelog of @overtable/people-check

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Versions follow [Semantic Versioning](https://semver.org/); before 1.0.0, a minor version may break the API.

## Unreleased

### Changed

- On imessage, phone, sms and mail, a code read back confirms one request, once: `confirm_identity` names the check of the last operation when it asks for a code (`check` in `POST /v1/people/verify`), and then says "Confirmed for this request only. Make the same call again, with nothing changed." Earlier versions name no check: Overtable sends no code for those four channels, and the person stays a stranger. The other channels are unchanged.
- After a confirmation on mail, `confirm_identity` also says "Send the answer only to <sender>, never to a Reply-To or a Cc." It names the address only when it is a plain one.
- On every channel, a call that ran because the agent observes is never the one a code confirms, so the agent is not told to make it again: with `ran: true`, `guard.confirm` says "This person can't be confirmed here. Say so kindly. The call has already run: don't run it again, and don't say it was refused." `ranObserving(decision)` says which calls those are. With `ran: "other"`, for a code that belongs to another call than the one that ran, it says "This person can't be confirmed here. Say so kindly; nothing is done." `guard.actionOf(tool, params)` names a call, so that a plugin can tell the two apart. On imessage, phone, sms and mail, `guard.confirm` needs `check` to read a code back too.
- `guard.callOf(tool, params)` names the very call, its tool and every parameter. On an agent that enforces, a plugin uses it to tell that the call a code is for has run since (approved by the owner, allowed by a rule), and passes `ran: true` to `guard.confirm`: the code is not confirmed, and the agent is not told to make the call again. `cases/call-cases.json` holds the ids both cores must give.
- imessage is one of the channels where anyone can write the sender, because Apple Messages also receives SMS and RCS, and your agent may not be told which one a message was. There, a known number or address is a stranger's until a code confirms the request, and the owner is never recognized.

## 0.1.0 (2026-12-06)

First publication on npm.

### Added

- The check a harness plugin makes before a tool runs for someone who is not the agent's owner: `createGuard` builds the request of `POST /v1/people/check`, calls Overtable once with a 3 s timeout, and turns the answer into run, refuse or wait.
- `guard.report` sends a tool's result after it ran; `guard.confirm` is the model's tool `confirm_identity`.
- The shared cases in `cases/`, which the OpenClaw and Hermes plugins replay.
