# Changelog of @overtable/hermes-plugin

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Versions follow [Semantic Versioning](https://semver.org/); before 1.0.0, a minor version may break the API.

## 0.2.0 (2026-12-18)

### Changed

- On imessage, phone, sms and mail, a code read back confirms one request, once: `confirm_identity` names the check of the last operation when it asks for a code (`check` in `POST /v1/people/verify`), and then says "Confirmed for this request only. Make the same call again, with nothing changed." Earlier versions name no check: Overtable sends no code for those four channels, and the person stays a stranger. The other channels are unchanged.
- After a confirmation on mail, `confirm_identity` also says "Send the answer only to <sender>, never to a Reply-To or a Cc." It names the address only when it is a plain one.
- On every channel, a call that ran because the agent observes is never the one a code confirms, so the agent is not told to make it again: `confirm_identity` says "This person can't be confirmed here. Say so kindly. The call has already run: don't run it again, and don't say it was refused."
- A code asked or read back while calls of the same conversation are being checked waits for all of them, those that start meanwhile included, up to two times the time limit of a call plus one second.
- On an agent that enforces, a code asked for a call is not confirmed once that call ran (the owner approved it, or a rule allowed it): `confirm_identity` says "This person can't be confirmed here. Say so kindly. The call has already run: don't run it again, and don't say it was refused." It said "Confirmed. You can go on.", and a tool with no `key` could run twice. The call has to be the same one, its tool and every parameter, made for the same person or by the owner: a code for the refund of another order still confirms. A tool that ended with an error has run. When another call was refused since, when no result of the call came by a later turn, or when the code was asked with no refused call, it says "This person can't be confirmed here. Say so kindly; nothing is done."
- Three cases stay open, because the plugin cannot tell them from a new request: the agent writes the call differently the second time (the amount as text, an extra space, an added field); after the call ran, it tries it again or asks for a new code; or, in a shared conversation, someone else who is not the owner makes the same call. A code can then lead to a second run. Give the tool a `key` (the order's id, for a refund): once a call with that key has run, Overtable refuses any other call with it for 7 days. This works once your rules are applied (`npx overtable enforce`). While the agent observes, nothing is stopped. If the tool reports an error, the key is free again: check before you run it a second time.
- imessage is one of the channels where anyone can write the sender, because Apple Messages also receives SMS and RCS, and your agent may not be told which one a message was. There, a known number or address is a stranger's until a code confirms the request, and the owner is never recognized.

## 0.1.0 (2026-12-06)

First version, shipped inside the `overtable` package.

### Added

- The plugin for Hermes (`overtable/`, Python standard library only): the check at `pre_tool_call`, the result after the tool ran, and the model's one tool, `confirm_identity`.
- Installed by `npx overtable connect --harness hermes`, which copies `overtable/` to `~/.hermes/plugins/overtable`.
