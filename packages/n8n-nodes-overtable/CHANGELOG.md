# Changelog of @overtable/n8n-nodes-overtable

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Versions follow [Semantic Versioning](https://semver.org/); before 1.0.0, a minor version may break the API.

## Unreleased

### Changed

- The README and the Channel field say that a sender on iMessage is a Stranger until a code confirms them, as on Phone, SMS and Mail: Apple Messages also receives SMS and RCS.
- The README and the Run-Once Key field say how long a key lasts: "Once your rules are applied and a call with that key has run, Overtable refuses any other call with it for 7 days. While the agent observes, nothing is stopped." They said that a second item with the same key runs nothing.

## 0.1.0 (2026-12-06)

First publication on npm.

### Added

- The Overtable node for self-hosted n8n: it checks who asks and what, then routes the item to Run, Refused or Waits; its credential, and an example workflow.
