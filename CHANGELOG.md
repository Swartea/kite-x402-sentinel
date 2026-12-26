# Changelog

All notable changes to `kite-x402-sentinel` are documented in this file.

## [1.0.0] - 2026-12-26

### Added
- Web-Standard (`Request -> Response`) Kite x402 Payment Gatekeeper (`createKiteX402Gatekeeper`, `buildPaymentRequiredHeader`, `buildPaymentResponseHeader` in `src/server/gatekeeper.ts`) supporting Cloudflare Workers, Hono, Next.js, and Node.js with cryptographic EIP-3009 verification, nonce replay blocking, `Cache-Control: no-store`, and custom facilitator settlement hooks.
- Manifest-driven local sandbox server (`startKiteMockServer` / `kite-x402-sentinel serve-mock <manifestPath>`) serving `/healthz`, `/.well-known/x402`, and EIP-3009-gated endpoints directly from `service.yaml`.
- Full-lifecycle Agent (`createKiteX402Fetch`) <-> Gatekeeper (`createKiteX402Gatekeeper`) <-> Discovery (`discoverWellKnownX402`) end-to-end test suite in `tests/gatekeeper-e2e.test.ts`.
- Updated `docs/ARCHITECTURE.md`, `docs/CLI_AND_SDK.md`, and `docs/TESTING_AND_DEPLOY.md` for the `v1.0.0` release.

## [0.9.0] - 2026-12-25

### Added
- `PAYMENT-RESPONSE` settlement receipt auditor & on-chain Kite Chain ERC-20 `Transfer` log verifier (`parseAndAuditPaymentResponse` and `verifySettlementOnKiteRpc` in `src/protocol/settlement-receipt.ts`) plus `kite-x402-sentinel inspect-receipt <base64Header>` CLI subcommand (`--rpc` optional on-chain verification).
- Automatic `paymentResponseAudit` decoding and optional strict `verifyPaymentResponse` / `X402PaymentResponseError` enforcement in `createKiteX402Fetch`.
- Unit, mocked `viem` receipt log verification, HTTP fetch wrapper, and CLI subprocess tests in `tests/settlement-receipt.test.ts`.

## [0.8.0] - 2026-12-24

### Added
- Server/facilitator-side `PAYMENT-SIGNATURE` cryptographic verifier (`verifyPaymentSignature` in `src/protocol/signature-verifier.ts`) and `kite-x402-sentinel verify-signature <base64Header>` CLI command, validating header bounds, x402 envelope, `validAfter`/`validBefore` windows, `payTo` & exact atomic amounts, scoped nonce replay protection, and EIP-712 `TransferWithAuthorization` signer recovery on Kite Testnet (`pieUSD`) and Mainnet (`USDC`).
- Unit, tamper/replay, and CLI subprocess integration tests in `tests/signature-verifier.test.ts`.

## [0.7.0] - 2026-12-23

### Added
- `/.well-known/x402` payment discovery generator and auditor (`buildWellKnownX402Document`, `validateWellKnownX402Document`, `discoverWellKnownX402` in `src/protocol/discovery.ts`) plus `kite-x402-sentinel discover <baseUrl>` CLI command.
- End-to-end HTTP discovery round-trip and validation tests in `tests/discovery.test.ts`.

## [0.6.0] - 2026-12-22

### Added
- Remote official KiteAI registry auditor (`auditRemoteKiteRegistry` / `kite-x402-sentinel audit-registry`) fetching and validating `services/*/service.yaml` directly from `gokite-ai/kite-x402-services` (or a custom GitHub repo/ref).
- Mocked unit tests in `tests/registry-audit.test.ts` covering remote manifest validation and cross-service duplicate name detection.

## [0.5.0] - 2026-12-21

### Added
- `createKiteX402Fetch` and `X402ChallengeError` (`src/wallet/x402-fetch.ts`): drop-in x402 HTTP client wrapper for KiteAI Agents that audits HTTP `402` challenges, enforces `KiteBudgetGuard`, signs EIP-3009 authorizations, and retries with `PAYMENT-SIGNATURE` (with `dryRun` safety mode).
- End-to-end HTTP integration suite `tests/x402-fetch.test.ts`.

## [0.4.0] - 2026-12-20

### Added
- Recursive batch manifest directory validator (`validateManifestDirectory` / `kite-x402-sentinel validate-dir <dir>`) to audit entire `services/` registry trees and detect cross-file duplicate service names.
- Unit tests in `tests/directory-validator.test.ts` covering nested valid directories, duplicate name collisions, and empty directories.

## [0.3.0] - 2026-12-19

### Added
- SARIF 2.1.0 report output (`audit --format sarif`) in `formatAuditReport` for direct integration with GitHub Code Scanning and CI security workflows.
- Unit test suite `tests/sarif-report.test.ts` verifying SARIF 2.1.0 structure, rule descriptors, and error/warning finding mapping.

## [0.2.0] - 2026-12-18

### Added
- `SpendStore` abstraction with `MemorySpendStore` and atomic `FileSpendStore` (`0o600` permissions, temp-file rename) for cross-process 24h spend and replay-safe nonce persistence.
- `--state-file <path>` flag on `kite-x402-sentinel dry-run-pay` to enforce rolling daily budgets across separate CLI invocations.
- Persistent store unit tests (`tests/spend-store.test.ts`) and real CLI subprocess integration tests (`tests/cli.test.ts`).

## [0.1.0] - 2026-12-17

### Added
- Kite Chain (`eip155:2368` Testnet and `eip155:2366` Mainnet) network config, exact BigInt USD/atomic unit conversion, and read-only `viem` RPC inspector (`inspectKiteRpc` / `rpc-check`).
- Offline `service.yaml` YAML 1.2 schema and Kite semantic validator (`validateManifestYaml` / `validate`).
- x402 `PAYMENT-REQUIRED` Base64 header parser and Kite compliance auditor (`parseAndAuditChallenge` / `inspect-challenge`).
- End-to-end HTTP compliance auditor (`auditService` / `audit`) covering `/healthz`, Pieverse Facilitator `/v2/supported`, HTTP 402 challenges, and optional Kite RPC checks with `text`, `json`, and `markdown` report formatters.
- Agent-side `KiteBudgetGuard` and EIP-3009 `TransferWithAuthorization` signer with local `recoverTypedDataAddress` verification, per-request/daily caps, recipient allowlists, and replay-safe nonce tracking (`dry-run-pay`).
- Comprehensive Vitest unit and local HTTP end-to-end test suite, GitHub Actions CI, and full Markdown documentation.
