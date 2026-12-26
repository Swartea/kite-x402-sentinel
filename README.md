# kite-x402-sentinel

> **Compliance auditor, x402 protocol verifier, and EIP-3009 budget-guarded SDK/CLI for the KiteAI agentic payment ecosystem.**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js >= 20](https://img.shields.io/badge/Node.js-%3E%3D20-339933.svg)](https://nodejs.org/)
[![Kite Chain](https://img.shields.io/badge/Kite%20Chain-eip155%3A2368%20%2F%202366-0284c7.svg)](https://gokite.ai)

`kite-x402-sentinel` helps KiteAI x402 service providers and AI Agent developers verify `service.yaml` manifests, audit live HTTP `402 Payment Required` challenges against Kite Chain & Pieverse Facilitator requirements, and enforce Agent-side spending guardrails before signing EIP-3009 `TransferWithAuthorization` payloads.

---

## KiteAI Ecosystem Technical Integration

| Integration Point | Implementation Location | Dependencies & Protocol | Reproducible Verification |
| --- | --- | --- | --- |
| Kite Chain (`eip155:2368` Testnet & `eip155:2366` Mainnet) config, settlement assets (`pieUSD` / `USDC`), exact BigInt atomic math, and read-only JSON-RPC checks | `src/kite/networks.ts` | `viem` (`createPublicClient`, `http`, `readContract`) against `https://rpc-testnet.gokite.ai/` & `https://rpc.gokite.ai/` | `npx tsx src/cli.ts rpc-check --network eip155:2368` |
| `kite-x402-services` `service.yaml` YAML 1.2 schema & Kite semantic validation | `src/manifest/validator.ts` | `js-yaml` (`CORE_SCHEMA`), `zod` | `npx tsx src/cli.ts validate examples/sample-service.yaml` |
| x402 `PAYMENT-REQUIRED` header decoding & Kite asset/EIP-712 domain/price cross-check | `src/protocol/challenge.ts` | `viem` (`isAddress`), Kite EIP-712 domain parameters | `npm test -- tests/challenge.test.ts` |
| Live `/healthz`, Pieverse Facilitator (`/v2/supported`), HTTP 402 & optional Kite RPC compliance audit | `src/protocol/probe.ts` | `fetch`, Pieverse Facilitator `https://facilitator.pieverse.io/v2/supported`, `inspectKiteRpc` | `npm test -- tests/audit-e2e.test.ts` |
| Agent-side `KiteBudgetGuard` & EIP-3009 `TransferWithAuthorization` signing + local signature recovery | `src/wallet/budget-guard.ts` | `viem` (`privateKeyToAccount`, `signTypedData`, `recoverTypedDataAddress`) | `npm test -- tests/budget-guard.test.ts` |
| Merchant/Gateway `PAYMENT-SIGNATURE` cryptographic EIP-3009 verifier & replay/window gatekeeper | `src/protocol/signature-verifier.ts` | `viem` (`recoverTypedDataAddress`, `isAddress`), Kite `pieUSD`/`USDC` EIP-712 domains | `npm test -- tests/signature-verifier.test.ts` |
| `PAYMENT-RESPONSE` settlement receipt auditor & on-chain Kite ERC-20 `Transfer` log verifier | `src/protocol/settlement-receipt.ts` | `viem` (`getTransactionReceipt`, `parseEventLogs`) on KiteScan / Kite RPC | `npm test -- tests/settlement-receipt.test.ts` |
| Web-Standard x402 Gatekeeper (`Request -> Response`) & `service.yaml` local sandbox server | `src/server/gatekeeper.ts` | `verifyPaymentSignature`, Kite `PAYMENT-REQUIRED` / `PAYMENT-RESPONSE` builders | `npm test -- tests/gatekeeper-e2e.test.ts` |

---

## Core Features

1. **Offline `service.yaml` Manifest & Directory Validation (`validate`, `validate-dir`)**: Validates single manifests or recursively audits entire `services/` registry trees (detecting cross-file duplicate service names), checking YAML 1.2 structure, kebab-case naming, HTTPS transport, Kite network IDs (`eip155:2368` / `eip155:2366`), non-monetized `/healthz`, duplicate route detection, and exact token decimal representability (18 decimals for Testnet `pieUSD`, 6 decimals for Mainnet `USDC`).
2. **End-to-End x402 Compliance Audit (`audit`)**: Probes `/healthz`, queries Pieverse Facilitator `/v2/supported`, requests monetized endpoints without `PAYMENT-SIGNATURE` to verify HTTP `402` + `PAYMENT-REQUIRED` alignment with manifest prices, and optionally runs read-only Kite Chain RPC checks (`--rpc`). Outputs `text`, `json`, `markdown`, or **SARIF 2.1.0** (`sarif`) reports with CI-friendly `--strict` exit codes.
3. **x402 Challenge Inspector (`inspect-challenge`)**: Decodes Base64 UTF-8 `PAYMENT-REQUIRED` headers and checks `x402Version`, `scheme`, Kite network, settlement token address, `payTo` address, atomic amount, and EIP-712 `extra.name`/`extra.version`.
4. **Budget-Guarded EIP-3009 Signer & `createKiteX402Fetch` SDK (`dry-run-pay`)**: Enforces per-request USD caps, rolling 24-hour spend limits, `payTo` allowlists, network locks, and replay-safe 32-byte nonces before signing EIP-3009 typed data and locally verifying the recovered signer via `viem`; includes a drop-in `createKiteX402Fetch` wrapper that automatically handles HTTP `402` -> challenge audit -> budget-guarded signing -> `PAYMENT-SIGNATURE` retry.
5. **Server-Side `PAYMENT-SIGNATURE` Verifier (`verify-signature`)**: Decodes incoming Base64 `PAYMENT-SIGNATURE` headers, enforces header size limits, validates `validAfter`/`validBefore` windows, recipient `payTo`, exact atomic amounts, and nonce replay sets, and cryptographically recovers the EIP-712 `TransferWithAuthorization` signer against Kite Testnet (`pieUSD`) or Mainnet (`USDC`) domain parameters.
6. **`PAYMENT-RESPONSE` Settlement Receipt Inspector (`inspect-receipt`)**: Decodes and audits x402 `PAYMENT-RESPONSE` headers (`status`/`success`, Kite network, 32-byte `txHash`, KiteScan URL, `payer`/`payTo` alignment), integrates optional strict receipt verification into `createKiteX402Fetch`, and supports read-only Kite RPC `eth_getTransactionReceipt` + ERC-20 `Transfer` event verification (`--rpc`).
7. **Read-Only Kite RPC Inspector (`rpc-check`)**: Queries `eth_chainId`, latest block number, settlement ERC-20 `name`/`decimals`, and optional `balanceOf(address)` on Kite Testnet or Mainnet.
8. **Web-Standard x402 Payment Gatekeeper & Sandbox Server (`createKiteX402Gatekeeper`, `serve-mock`)**: Framework-agnostic `Request -> Response` middleware for Cloudflare Workers, Hono, Next.js, and Node.js that challenges unpaid requests with Kite `PAYMENT-REQUIRED`, verifies EIP-3009 `PAYMENT-SIGNATURE` headers with nonce replay protection, invokes optional Pieverse Facilitator settlement hooks, and emits `PAYMENT-RESPONSE`; plus a one-command `serve-mock <service.yaml>` local sandbox server.

---

## Prerequisites

- **Node.js** `>= 20.0.0`
- **npm** `>= 10.0.0`

---

## Installation & Quick Start

```bash
git clone https://github.com/Swartea/kite-x402-sentinel.git
cd kite-x402-sentinel
npm ci
npm run check
```

### Validate the bundled sample manifest (offline)

```bash
node dist/cli.js validate examples/sample-service.yaml
```

### Run a read-only KiteAI Testnet RPC check (requires internet access)

```bash
node dist/cli.js rpc-check --network eip155:2368
```

### Inspect a `PAYMENT-REQUIRED` header & run an offline budget-guarded EIP-3009 dry-run

```bash
CHALLENGE=$(node -e 'console.log(Buffer.from(JSON.stringify({x402Version:2,accepts:[{scheme:"exact",network:"eip155:2368",asset:"0x38129cf4CE5E183eFF248F42A7D345Bb1B47621A",maxAmountRequired:"5000000000000000",payTo:"0x2222222222222222222222222222222222222222",maxTimeoutSeconds:120,extra:{name:"pieUSD",version:"1"}}]})).toString("base64"))')

node dist/cli.js inspect-challenge "$CHALLENGE" --network eip155:2368 --price-usd 0.005
node dist/cli.js dry-run-pay --challenge "$CHALLENGE" --max-usd 0.05 --allow-pay-to 0x2222222222222222222222222222222222222222
```

---

## Configuration

Copy `.env.example` to `.env` if you want to override defaults (never commit `.env` or real private keys):

```bash
cp .env.example .env
```

See [`.env.example`](.env.example) for all supported variables (`KITE_NETWORK`, `KITE_RPC_URL`, `KITE_FACILITATOR_URL`, `KITE_SANDBOX_PRIVATE_KEY`, `KITE_MAX_REQUEST_USD`, `KITE_MAX_DAILY_USD`).

---

## Documentation

- [Architecture & Development Guide](docs/ARCHITECTURE.md)
- [CLI & TypeScript SDK Reference](docs/CLI_AND_SDK.md)
- [Testing, CI & Troubleshooting](docs/TESTING_AND_DEPLOY.md)
- [Contributing](CONTRIBUTING.md)
- [Changelog](CHANGELOG.md)

---

## Known Limitations & Boundaries

- **`dry-run-pay` does not broadcast or settle on-chain**: It constructs and cryptographically verifies an EIP-3009 `TransferWithAuthorization` signature locally using an ephemeral key (or `KITE_SANDBOX_PRIVATE_KEY`). Output explicitly records `mode: "dry-run"` and never claims on-chain settlement.
- **`rpc-check` is strictly read-only**: It only executes `eth_chainId`, `eth_blockNumber`, and ERC-20 view calls (`name`, `decimals`, `balanceOf`).
- **Persistent or in-memory budget state**: `KiteBudgetGuard` defaults to in-memory tracking (`MemorySpendStore`) and supports durable single-host JSON persistence via `FileSpendStore` / `--state-file <path>`; distributed multi-host locking is not yet implemented.

---

## License

MIT — see [LICENSE](LICENSE).
