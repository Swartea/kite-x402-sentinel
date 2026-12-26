# Architecture & Development Guide

## Directory Structure

```text
kite-x402-sentinel/
├── .github/workflows/ci.yml    # GitHub Actions CI (typecheck, vitest, build, CLI smoke)
├── docs/
│   ├── ARCHITECTURE.md         # Architecture & local dev workflow (this document)
│   ├── CLI_AND_SDK.md          # CLI commands, exit codes, and SDK API reference
│   └── TESTING_AND_DEPLOY.md   # Test suite, CI integration, and troubleshooting
├── examples/
│   └── sample-service.yaml     # Sample KiteAI Testnet x402 service manifest
├── src/
│   ├── cli.ts                  # Commander CLI entrypoint
│   ├── index.ts                # Public TypeScript SDK barrel exports
│   ├── kite/
│   │   └── networks.ts         # Kite Testnet/Mainnet config, BigInt math, viem RPC inspector
│   ├── manifest/
│   │   └── validator.ts        # service.yaml YAML 1.2 + Zod + Kite semantic validator
│   ├── protocol/
│   │   ├── challenge.ts        # Base64 PAYMENT-REQUIRED parser & Kite compliance checker
│   │   ├── discovery.ts        # /.well-known/x402 discovery builder & live auditor
│   │   ├── probe.ts            # End-to-end HTTP /healthz, Facilitator, 402 & RPC auditor
│   │   ├── settlement-receipt.ts # PAYMENT-RESPONSE auditor & Kite ERC-20 Transfer RPC verifier
│   │   └── signature-verifier.ts # Cryptographic EIP-3009 PAYMENT-SIGNATURE verifier
│   ├── report/
│   │   └── formatter.ts        # Text, JSON, Markdown, and SARIF 2.1.0 report renderers
│   ├── server/
│   │   └── gatekeeper.ts       # Web-Standard Request -> Response x402 Gatekeeper & mock server
│   └── wallet/
│       ├── budget-guard.ts     # KiteBudgetGuard & EIP-3009 signing + local recovery
│       ├── spend-store.ts      # MemorySpendStore & atomic FileSpendStore (24h spend + nonces)
│       └── x402-fetch.ts       # Drop-in x402 Agent fetch client wrapper
├── tests/                      # Vitest unit and local HTTP integration suites
├── .env.example                # Safe environment variable template
├── CHANGELOG.md
├── CONTRIBUTING.md
├── LICENSE
├── package.json
├── tsconfig.json
└── tsconfig.build.json
```

## Module Responsibilities

- **`src/kite/networks.ts`**: Single source of truth for KiteAI chain metadata (`eip155:2368` Testnet, `eip155:2366` Mainnet), settlement ERC-20 contract addresses, EIP-712 domain parameters, exact `BigInt` decimal conversion (`usdToAtomicUnits`, `atomicUnitsToUsdString`), and read-only `viem` JSON-RPC inspection (`inspectKiteRpc`).
- **`src/manifest/validator.ts`**: Parses `service.yaml` using `js-yaml`'s `CORE_SCHEMA` (matching YAML 1.2 registry validation without implicit Date coercion) and validates structural + Kite-specific rules (HTTPS enforcement, Kite network IDs, route uniqueness, `/healthz` exclusion, and exact atomic price precision).
- **`src/protocol/challenge.ts`**: Decodes Base64 UTF-8 `PAYMENT-REQUIRED` headers, checks `x402Version`, `scheme`, Kite network/asset alignment, `payTo` address validity, positive integer atomic amount, and optional cross-checks against manifest price and EIP-712 domain fields.
- **`src/protocol/probe.ts`**: Orchestrates `auditService()` across manifest validation, `/healthz`, Pieverse Facilitator `/v2/supported`, monetized endpoint HTTP `402` challenge probing, and optional read-only Kite RPC checks, tagging every report with `evidenceMode`.
- **`src/wallet/budget-guard.ts`**: Implements `KiteBudgetGuard` to enforce per-request caps, rolling 24-hour spend caps, `payTo` allowlists, network restrictions, and replay-safe 32-byte nonces before signing EIP-3009 `TransferWithAuthorization` typed data and verifying `recoverTypedDataAddress`.
- **`src/report/formatter.ts`**: Renders `AuditReport` into human-readable terminal text, BigInt-safe JSON, or Markdown tables suitable for CI job summaries and PR comments.

## Key Compliance & Signing Flow

```mermaid
flowchart LR
  M["service.yaml"] --> V["validateManifestYaml"]
  V --> P["auditService"]
  P --> H["GET /healthz"]
  P --> F["GET facilitator /v2/supported"]
  P --> E["Request monetized route -> HTTP 402"]
  E --> C["parseAndAuditChallenge"]
  P -. "--rpc" .-> R["inspectKiteRpc (viem)"]
  C --> G["KiteBudgetGuard.authorizePayment"]
  G --> S["EIP-3009 Sign & Local Verify"]
  P --> O["formatAuditReport (text/json/md)"]
```

## Local Development Workflow

```bash
npm ci
npm run typecheck
npm test
npm run build
```

Run CLI commands directly from TypeScript source during development:

```bash
npm run cli -- validate examples/sample-service.yaml
```
