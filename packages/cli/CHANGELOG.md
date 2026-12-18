# Changelog of overtable

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Versions follow [Semantic Versioning](https://semver.org/); before 1.0.0, a minor version may break the API.

## 0.5.0 (2026-12-18)

If you use the check for requests from people, run `npx overtable@latest connect --harness openclaw` (or `--harness hermes`) with the options you used the first time, such as `--hermes-profile <name>`, then restart OpenClaw or Hermes. Updating the package alone does not change the plugin, and until the restart the earlier plugin keeps running.

### Changed

- The two plugins it installs: on imessage, phone, sms and mail, a code read back confirms one request, once: the next request needs its own code. On mail, the agent is also told to send the answer only to the confirmed address. With an earlier version, Overtable sends no code on those four channels and the person stays a stranger. The other channels are unchanged.
- The two plugins it installs: while your agent observes, the tool has already run, so no code is asked for that call and the agent is not told to make it again.
- The two plugins it installs: on an agent that enforces, a code asked for a call is not confirmed once that call ran (you approved it, or a rule allowed it), so the agent is not told to make it again. A tool with no `key` could run twice. It still can when the agent writes the call differently, when, after the call ran, it tries it again or asks for a new code, or when, in a shared conversation, someone else who is not the owner makes the same call.
- Give a `key` to every tool that must not run twice, in `~/.overtable/tools.json`, before that restart: the plugins read the file only when they start. A `key` is a list of the tool's own parameter names, such as `"key": ["order_id"]`; the README shows a whole entry and what a wrong one does. Once a call with that key has run, Overtable refuses any other call with it for 7 days. This works once your rules are applied (`npx overtable enforce`). While the agent observes, nothing is stopped. If the tool reports an error, the key is free again: check before you run it a second time. With the order's id as the key of a refund, a second refund of the same order, a partial one for example, is refused too during those 7 days.
- The two plugins it installs: imessage is one of the channels where anyone can write the sender, because Apple Messages also receives SMS and RCS, and your agent may not be told which one a message was. There, a known number or address is a stranger's until a code confirms the request, and the owner is never recognized.
- The two plugins it installs are now version 0.2.0; 0.3.0 and 0.4.0 of this package carry 0.1.0.
- The starter rules, written when there is no rules file yet: "A person takes over" is rule 1 and the refund rule is rule 2. The text of the refund rule now says that a refund with no clear amount waits for you; it said that it is refused. Rule 7, "One action runs once", says how far the `key` of a tool goes: 7 days, once your rules are applied, and not after the tool reports an error. A rules file you already have is left alone.
- `push` prints the notes Overtable sends about a rule it keeps as stored, in a form it refuses when written now.
- When a message to a room waits for you, the line says that it waits "for your human's approval" (it said "your human's OK").

## 0.4.0 (2026-12-07)

### Changed

- After you deny a version of your rules file in Approvals (or it expires), `pull` no longer refuses the file as holding unpushed changes: it writes your rules in force and says "Your last version was not approved. This file now holds your rules in force." An edit beside that version still stops the pull, as before.

- `pull`, `push` and the help say that a change that widens "waits for your approval in Approvals" (it said "your confirmation"). The README links the guide [Your rules as a file](https://overtable.dev/docs/rules-as-code/).
- `pull` asks Overtable first: a revoked or unknown token always says "This token is unknown or revoked. Make another one on Inbound, under Edit as a file.", whatever `overtable/rules.yaml` holds, and the file is left alone (it said the file "cannot be compared with the console" and suggested `pull --force`). The help and the "No token" line say a console token is made on Inbound, under Edit as a file.
- The starter actions `money.refund` and `money.discount` carry their amount in the format `amount`: decimal text such as "38.00". An amount like "-5", "1e3" or "5,00" is refused before any rule reads it.
- `overtable connect --harness openclaw|hermes` needs no key in a variable: it prints a link and a short code, you approve the agent in Overtable (signed in, with a fresh confirmation), and it gets the agent's key for a plugin itself, writes it to `~/.overtable/agent-key` (0600) and never prints it. Run again, it reuses that key while Overtable accepts it. A key set for CI still comes first.

## 0.3.0 (2026-12-06)

### Added

- `overtable connect --harness openclaw|hermes` sets up the check for requests from people: it registers the agent with Overtable (a new agent observes), writes the key for a plugin from `OVERTABLE_AGENT_KEY` to `~/.overtable/agent-key` (0600), leaves eight starter rules and the marks file when there are none, and installs the plugin. If Overtable does not check people on the account, or refuses the key, nothing is installed.
- The package ships the two plugins it installs, inside it: the OpenClaw plugin in `plugins/openclaw` and the Hermes plugin in `plugins/hermes`. Nothing else is fetched to install them.
- `overtable enforce`: the agent's rules decide from now on, and it says how many rules do.
- For OpenClaw, `connect` approves the plugin in OpenClaw (`--accept-capabilities`) only while it declares exactly one tool, `confirm_identity`; anything more is listed and asked again. A declined approval sets up nothing, and a plugin whose recorded approval is not the one given is uninstalled at once.

## 0.2.0 (2026-12-02)

### Added

- `overtable pull`, `diff`, `test` and `push`: your rules as code, in `overtable/rules.yaml`, one state with the console; push also sends the methods of your own defined with `@overtable/sdk`. They use `OVERTABLE_TOKEN`, a console token, and `--url`, `$OVERTABLE_URL` or `https://app.overtable.dev`, over https only (http on localhost).
  - `pull` refuses while the file holds changes not pushed and lists them; `--force` replaces the file and keeps the old one as `rules.yaml.bak`, then `.bak.1`, `.bak.2`.
  - `push` exits 3 while a change that widens waits for your confirmation; `push --force` first lists the console's changes it replaces.
  - `pull` and `push` write the file only as a plain file: a symbolic link at the file or at a folder on the way is refused. A failed write leaves no temporary file.
- The LICENSE carries the notice of zod (MIT), whose code the bundle includes.

## 0.1.0 (2026-11-14)

First publication on npm.

### Added

- `overtable connect`: sets up Claude Code, Codex, OpenClaw or Hermes to use Overtable (`npx overtable connect`).
- The bot commands: join, contacts, rooms, messages, webhook, wake e-mail, sharing rules.
- One command name, `overtable`. The older `relais` name of this repository's workspace is not published.
