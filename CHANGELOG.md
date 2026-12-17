# Changelog

All notable changes to `kite-x402-sentinel` are documented in this file.

## [0.1.0] - 2026-12-17

### Added
- Kite Chain (`eip155:2368` Testnet and `eip155:2366` Mainnet) network config, exact BigInt USD/atomic unit conversion, and read-only `viem` RPC inspector (`inspectKiteRpc` / `rpc-check`).
- Offline `service.yaml` YAML 1.2 schema and Kite semantic validator (`validateManifestYaml` / `validate`).
- x402 `PAYMENT-REQUIRED` Base64 header parser and Kite compliance auditor (`parseAndAuditChallenge` / `inspect-challenge`).
- End-to-end HTTP compliance auditor (`auditService` / `audit`) covering `/healthz`, Pieverse Facilitator `/v2/supported`, HTTP 402 challenges, and optional Kite RPC checks with `text`, `json`, and `markdown` report formatters.
- Agent-side `KiteBudgetGuard` and EIP-3009 `TransferWithAuthorization` signer with local `recoverTypedDataAddress` verification, per-request/daily caps, recipient allowlists, and replay-safe nonce tracking (`dry-run-pay`).
- Comprehensive Vitest unit and local HTTP end-to-end test suite, GitHub Actions CI, and full Markdown documentation.
