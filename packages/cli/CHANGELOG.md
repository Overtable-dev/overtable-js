# Changelog of overtable

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Versions follow [Semantic Versioning](https://semver.org/); before 1.0.0, a minor version may break the API.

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
