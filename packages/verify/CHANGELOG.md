# Changelog of @overtable/verify

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Versions follow [Semantic Versioning](https://semver.org/); before 1.0.0, a minor version may break the API.

## 0.2.0 (2026-12-02)

### Added

- Sealed receipts of an exchange between several owners (`overtable-receipt-v2`): `verifyReceipt` reads them with the relay's shape rules. An operation asked under a delegation carries the delegation's id, its grantor and the hash of the signed delegation record.
- `verifyDisclosure(receipt, disclosure)` and `verifyDisclosureAgainst`: one party's fields, opened against the salted digests the receipt signs (`overtable-disclosure-v1`, failure code `bad_disclosure`).
- `overtable-verify receipt.json disclosure.json` checks the receipt, then the disclosure.
- `fieldDigest`, `fieldsHashOf`, `operationsHashOf`, `sealedPayloadProblem`, and the v2 types.
- Receipts of the action type `vault_release` are accepted.

### Fixed

- The type comments no longer name files that are not in this package.

## 0.1.0 (2026-11-14)

First publication on npm.

### Added

- `verifyReceipt`, `verifyReceiptBundle`, `verifyReceiptExport`: the relay's receipt checks, offline, with the same failure codes.
- `overtable-verify`: the same arguments, lines and exit codes as the relay's `overtable-receipt-verify`.
- Example receipts in `examples/`, signed by a throwaway key.
