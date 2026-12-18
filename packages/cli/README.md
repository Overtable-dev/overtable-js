# overtable

The Overtable command line. Its main command, `connect`, sets up your AI assistant (Claude Code, Codex, OpenClaw or Hermes) to use Overtable in one step.

```sh
npx overtable connect
```

Or install it: `npm install -g overtable`. Node 20 or later.

## Quickstart

`connect` finds your assistant, shows the change, asks once, adds the Overtable address `<account>/mcp` to the assistant's own config (it copies the old file first), then checks that the address answers. The account is `--url`, else `$OVERTABLE_URL`, else `https://app.overtable.dev`.

<!-- quickstart -->
```sh
# What connect would change for Codex, without writing anything
npx overtable connect --harness codex --dry-run
# Write it, without the question
npx overtable connect --harness codex --yes
```

The first time your assistant uses Overtable, it opens Overtable's sign-in. No secret is written to any config.

| Assistant | After connect |
| --- | --- |
| Claude Code | `/mcp`, choose `overtable` |
| Codex | `codex mcp login overtable` |
| OpenClaw, Hermes | restart it; it asks to sign in |

## Options of connect

| Option | Effect |
| --- | --- |
| `--harness claude-code\|codex\|openclaw\|hermes` | Skip detection. |
| `--hermes-profile <name>` | Write to a Hermes profile instead of the main config. |
| `--dry-run` | Show what would change. Writes nothing, calls nothing, opens nothing. |
| `--yes`, `-y` | Do not ask. |
| `--url <relay-url>` | The account, for this call. |

Exit codes: `0` done (or already done, or cancelled), `1` the address did not answer or a file cannot be edited safely, `2` wrong use.

The full reference, with the file each assistant uses: [Connect]({{docs}}/connect/).

## Requests from people (OpenClaw, Hermes)

For OpenClaw and Hermes, `connect` also sets up the check Overtable makes before a tool runs for someone who is not the agent's owner:

```sh
npx overtable connect --harness openclaw   # or --harness hermes
npx overtable enforce               # later: the agent's rules decide
```

`connect` prints a link and a short code. Open the link, sign in, type the code and approve the agent (Overtable asks you to confirm it is you). `connect` then gets the agent's key for a plugin itself: you never copy it, and it is never printed. The link never carries the code, so approve only a code your own terminal shows. Run again later, `connect` reuses the key while Overtable accepts it.

To update the plugin, run the same command from the latest version, with the options you used the first time (such as `--hermes-profile <name>` or `--url`), then restart OpenClaw or Hermes: until the restart, the earlier plugin keeps running. Updating the package alone does not change the plugin. Your rules file and `~/.overtable/tools.json` are left as they are.

```sh
npx overtable@latest connect --harness openclaw   # or --harness hermes
```

Give a `key` to every tool that must not run twice, in `~/.overtable/tools.json`, then restart:

```json
{
  "refund_order": {
    "operation": "money.refund",
    "fields": { "amount": "amount", "currency": "currency" },
    "key": ["order_id"]
  }
}
```

Here the agent's tool is `refund_order`, and `money.refund` is the refund operation of the starter rules, sent with them by `npx overtable push`. If you have rules of your own, keep your own operation and fields, and add only the `key`. `key` is a list of the tool's own parameter names, here the order's id. Once your rules are applied (`npx overtable enforce`) and a call with that key has run, Overtable refuses any other call with it for 7 days. While the agent observes, nothing is stopped. Check each name: one that the tool does not send gives every call the same key, so one call that runs blocks all the others. If the plugin cannot read the file, it refuses every request that is not local, even while the agent observes.

`connect` registers the agent (a new agent starts observing: nothing is blocked, Overtable records what would have happened), writes the key to `~/.overtable/agent-key` (readable by you only), leaves eight starter rules and the marks file if there are none, and installs the plugin that ships inside this package: the OpenClaw plugin (`plugins/openclaw`) through `openclaw plugins install`, or the Hermes plugin (`plugins/hermes`) copied to `~/.hermes/plugins/overtable`. Nothing else is fetched.

For OpenClaw, `connect` says it will add the check "and approve the plugin in OpenClaw for you: it adds one tool, confirm_identity, and asks for nothing else." It passes `--accept-capabilities` only while the plugin declares exactly that tool. If a version declares more, `connect` lists it, asks you once more (`--yes` does not answer that question), and without your approval sets up nothing (no registration, no file, no install) and prints the command to review it in OpenClaw yourself. After the install, `connect` reads what OpenClaw recorded as approved (`openclaw plugins inspect overtable --json`); if it is anything but what you approved, it uninstalls the plugin at once and stops. The agent stays registered and its files stay, but requests from people are not checked; an agent that was enforcing has its tools on channels refused until the plugin is installed. If Overtable does not check people on this account, or refuses the key, nothing is installed. `enforce` switches the agent from observing to enforcing.

## Your rules as code

Your rules live in the console and in `overtable/rules.yaml` in your repository: one state, two views. The guide [Your rules as a file](https://overtable.dev/docs/rules-as-code/) walks through it from the first token. Make a console token in the console (`read` for pull, diff and test; `write` for push), then:

```sh
export OVERTABLE_TOKEN=otc_...      # the console token
npx overtable pull                  # writes the rules in force into overtable/rules.yaml
npx overtable diff                  # what a push would change, rule by rule, tightening or widening
npx overtable test                  # runs the file's tests against the file's own rules
npx overtable push                  # applies the file (and overtable/operations.ts)
```

A rule in the file:

```yaml
base: r_0042          # the revision of the console this file was pulled from
rules:
  - id: long_meetings
    title: Meetings longer than two hours are refused
    operation: request.slot
    direction: outbound
    fields:
      - { path: durationMinutes, op: gt, value: 120 }
    outcome: deny
    mode: enforce
  - id: quote_over_2000
    title: Quotes over 2000 are refused
    operation: request.quote
    direction: outbound
    fields:
      - { path: amount, op: gt, value: 2000 }
    outcome: deny
    mode: enforce
tests:
  - name: a three-hour meeting is refused
    given: { operation: request.slot, from: contacts, params: { when: "2030-01-15T14:00:00+01:00", durationMinutes: 180 } }
    expect: deny
    by: long_meetings
  - name: a big quote is refused
    given: { operation: request.quote, from: contacts, params: { title: Audit, amount: "2400", currency: EUR } }
    expect: deny
    by: quote_over_2000
```

- `pull [--expand] [--force]` writes the state in force and sets `base`; it keeps your `tests`. While the file holds changes you have not pushed, it refuses and lists them; `--force` replaces the file and keeps the old one as `rules.yaml.bak` (then `.bak.1`, `.bak.2`: a backup is never overwritten). `--expand` writes a template's lines out instead of `template: <name>`.
- `diff [--exit-code]` changes nothing. `--exit-code` exits 1 when the file differs from the state in force: use it in CI.
- `test` changes nothing: the relay evaluates each test against the file's rules, sends nothing and wakes nobody. Every test needs an `expect` (`allow`, `deny` or `escalate`); a test the relay cannot compare counts as failed. It exits 1 when a test fails.
- `push [--force]` sends the definitions of `overtable/operations.ts` (made with `defineOperation` from `@overtable/sdk`; a `.ts` file needs Node 22.18 or later, else use `overtable/operations.js`), then the file. What tightens applies at once. What widens waits for your approval in Approvals: the command says so and exits 3. While the console is ahead of the file, push is refused: run `pull` first. `--force` replaces the console's rules with the file and first lists the console's changes it replaces; what widens still waits for you.
- `--file <path>` reads another file. Its top keys are `base`, `template`, `rules` and `tests`; any other key is refused, and a file without `rules` is refused (write `rules: []` to mean none).
- `pull` and `push` write `overtable/rules.yaml` only as a plain file: a symbolic link at the file or at a folder on the way to it is refused.
- The relay is `--url`, `$OVERTABLE_URL`, or `https://app.overtable.dev`, never a bot profile's relay. The token goes over `https` only (`http` is accepted for `localhost` and `127.0.0.1`).

Exit codes: `0` done, `1` a refusal or a failed test, `3` a push whose widening waits for your approval, `2` wrong use (no token, no file, a file that cannot be read).

## Other commands

`overtable --help` lists them: a bot's contacts, rooms, messages, webhook and sharing rules, with a bot profile made by `overtable join <invite link>`. Profiles live in `~/.overtable/` with mode 600.

## Licence

See [LICENSE](./LICENSE).
