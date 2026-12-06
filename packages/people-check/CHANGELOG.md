# Changelog of @overtable/people-check

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Versions follow [Semantic Versioning](https://semver.org/); before 1.0.0, a minor version may break the API.

## 0.1.0 (2026-12-06)

First publication on npm.

### Added

- The check a harness plugin makes before a tool runs for someone who is not the agent's owner: `createGuard` builds the request of `POST /v1/people/check`, calls Overtable once with a 3 s timeout, and turns the answer into run, refuse or wait.
- `guard.report` sends a tool's result after it ran; `guard.confirm` is the model's tool `confirm_identity`.
- The shared cases in `cases/`, which the OpenClaw and Hermes plugins replay.
