# Testing, CI & Troubleshooting

## Running Checks Locally

```bash
# TypeScript strict type-checking
npm run typecheck

# Full Vitest test suite (unit + local HTTP end-to-end tests)
npm test

# Production TypeScript build (outputs ESM + .d.ts to dist/)
npm run build

# Run all checks together
npm run check
```

## Test Coverage Matrix

| Test File | Scope & Covered Scenarios |
| --- | --- |
| `tests/networks.test.ts` | Kite network alias normalization, prototype-safe lookups, exact BigInt USD <-> atomic conversion, precision overflow rejection, and mocked `viem` RPC `chainId`/ERC-20/`balanceOf` inspection |
| `tests/manifest.test.ts` | Valid `examples/sample-service.yaml`, non-Kite network rejection, non-HTTPS remote URL rejection, duplicate route detection, `/healthz` monetization rejection, and Mainnet 6-decimal precision guard |
| `tests/challenge.test.ts` | Valid Kite Testnet x402 v2 challenge parsing, wrong settlement asset detection, price mismatch, EIP-712 domain name mismatch, and invalid/empty Base64 rejection |
| `tests/budget-guard.test.ts` | Real EIP-3009 `TransferWithAuthorization` signing & `recoverTypedDataAddress` local verification, per-request cap, rolling 24h cap + window reset, `payTo` allowlist, and nonce replay prevention |
| `tests/audit-e2e.test.ts` | Real local Node HTTP server simulating `/healthz`, Facilitator `/v2/supported`, HTTP 402 + `PAYMENT-REQUIRED` endpoints, unguarded HTTP 200 failure detection, and JSON/Markdown report formatting |
| `tests/spend-store.test.ts` | Cross-instance `FileSpendStore` rolling 24h budget persistence, persisted nonce replay rejection, and corrupted state-file failure handling |
| `tests/cli.test.ts` | Real CLI subprocess tests for `validate --format json` and persistent `dry-run-pay --state-file` budget enforcement (exit code `2`) |
| `tests/sarif-report.test.ts` | SARIF 2.1.0 report schema, rule metadata, severity mapping (`error`/`warning`), and passing-check filtering |
| `tests/directory-validator.test.ts` | Recursive `validateManifestDirectory` scanning, cross-file duplicate service name detection, and empty-directory handling |
| `tests/x402-fetch.test.ts` | End-to-end `createKiteX402Fetch` tests against local HTTP 402 server (pass-through 200, 402 -> sign -> retry 200, `dryRun` stop, over-budget `BudgetPolicyError`, invalid challenge `X402ChallengeError`) |
| `tests/registry-audit.test.ts` | Mocked GitHub API tests for `auditRemoteKiteRegistry` (`gokite-ai/kite-x402-services`) manifest fetching, validation, and duplicate service detection |
| `tests/discovery.test.ts` | Round-trip `service.yaml` -> `/.well-known/x402` generation, live local HTTP discovery audit, and invalid asset/network/`/healthz` rejection |
| `tests/signature-verifier.test.ts` | Server-side `PAYMENT-SIGNATURE` EIP-3009 signer recovery (`pieUSD`/`USDC`), tamper detection, expiry/window checks, scoped nonce replay protection, and `verify-signature` CLI |
| `tests/settlement-receipt.test.ts` | `PAYMENT-RESPONSE` receipt auditing, mocked `viem` `eth_getTransactionReceipt` + ERC-20 `Transfer` log verification, strict `createKiteX402Fetch` receipt guard, and `inspect-receipt` CLI |
| `tests/gatekeeper-e2e.test.ts` | Full-lifecycle Agent (`createKiteX402Fetch`) <-> Gatekeeper (`createKiteX402Gatekeeper` / `startKiteMockServer`) <-> `/.well-known/x402` discovery handshake, nonce replay rejection, and facilitator settlement hooks |

## CI / GitHub Actions Integration

This repository ships with `.github/workflows/ci.yml`, which runs `npm ci`, `npm run typecheck`, `npm test`, `npm run build`, and CLI smoke tests on every push and pull request.

To use `kite-x402-sentinel` as a gate in your own Kite x402 service repository:

```yaml
- name: Validate Kite x402 service manifest
  run: npx kite-x402-sentinel validate ./service.yaml --strict
```

## Troubleshooting

- **`rpc-check` times out**: Verify outbound HTTPS access to `https://rpc-testnet.gokite.ai/` or pass `--rpc-url <custom-rpc>`.
- **`audit` fails on `base_url` with `http://localhost`**: `http://localhost` emits a `warning` (not an error) so local testing works; omit `--strict` during local development and switch to `https://` before submitting to `kite-x402-services`.
- **Node version error**: Ensure `node -v` reports `v20.0.0` or higher (`AbortSignal.timeout` and native `fetch` are required).
