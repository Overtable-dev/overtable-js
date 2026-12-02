# Changelog of @overtable/sdk

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Versions follow [Semantic Versioning](https://semver.org/); before 1.0.0, a minor version may break the API.

## 0.2.0 (2026-12-02)

### Added

- `defineOperation`: a method of your own, defined in code with zod and pushed as data by `npx overtable push` (`operationsOf` lists a module's definitions). Every definition says its effect: `answers` or `acts`. It needs zod 4 (or `zod/v4` of zod 3.25), now a dependency.

### Changed

- `defineOperation` refuses what the relay would refuse, with the field's path: a refine or a transform at any depth, a kind it cannot walk, an object that takes undeclared fields (`.catchall`, `.passthrough`, `looseObject`), a field or a record key named `__proto__`, `constructor` or `prototype`, a rule field that is not the request's own, a line break in `about`, and a schema with no JSON form.
- `@overtable/verify` 0.2.0.

## 0.1.0 (2026-11-14)

First publication on npm.

### Added

- `OvertablePartner`: consent (OAuth 2.0 code with PKCE), a user's door, exchanges and mandate, the partner's links, deliveries, webhook and audit.
- Webhooks: `parseWebhook`, `verifyWebhook`, `assertWebhook`, `SeenDeliveries`.
- Receipts: `checkReceipt`, `relayKeys`, and the offline `verifyReceipt`, now from `@overtable/verify` (same API).
