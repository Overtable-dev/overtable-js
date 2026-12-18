# Changelog of @overtable/voice-recipes

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Versions follow [Semantic Versioning](https://semver.org/); before 1.0.0, a minor version may break the API.

## Unreleased

### Changed

- The README says how long a run-once key lasts: "Once your rules are applied and a call with that key has run, Overtable refuses any other call with it for 7 days. While the agent observes, nothing is stopped." It said that a second call is answered as done already and that nothing runs again.

## 0.1.0 (2026-12-06)

First publication on npm.

### Added

- Two small servers that check a caller's request with Overtable: before a Retell custom function runs (`dist/retell-server.mjs`), and before a Vapi tool runs (`dist/vapi-server.mjs`).
