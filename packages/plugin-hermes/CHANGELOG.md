# Changelog of @overtable/hermes-plugin

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Versions follow [Semantic Versioning](https://semver.org/); before 1.0.0, a minor version may break the API.

## 0.1.0 (2026-12-06)

First publication on npm.

### Added

- The plugin for Hermes (`overtable/`, Python standard library only): the check at `pre_tool_call`, the result after the tool ran, and the model's one tool, `confirm_identity`.
- Installed by `npx overtable connect --harness hermes`, which copies `overtable/` to `~/.hermes/plugins/overtable`.
