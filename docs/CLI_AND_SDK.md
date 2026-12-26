# CLI & TypeScript SDK Reference

## CLI Commands

After `npm run build`, invoke via `node dist/cli.js <command>` (or `kite-x402-sentinel <command>` when installed globally / via `npx`).

### 1. `validate <manifestPath>`
Validates a Kite x402 `service.yaml` manifest offline.

- `--format <text|json>`: Output format (default: `text`).
- `--strict`: Exit with code `1` if warnings are present.
- **Exit codes**: `0` valid; `1` validation error (or warning in `--strict` mode).

```bash
node dist/cli.js validate examples/sample-service.yaml --format json
```

### 1b. `validate-dir <directoryPath>`
Recursively scans a directory (e.g., `kite-x402-services/services/`) for all `service.yaml` / `service.yml` files, validates each manifest, and detects cross-file duplicate service names.

- `--format <text|json>`: Output format (default: `text`).
- `--strict`: Exit with code `1` on warnings as well as errors.

```bash
node dist/cli.js validate-dir ./services --format json
```

### 1c. `audit-registry`
Fetches and validates all `services/*/service.yaml` manifests directly from `gokite-ai/kite-x402-services` (or a custom GitHub repo/ref).

- `-r, --repo <owner/repo>`: GitHub repository (default: `gokite-ai/kite-x402-services`).
- `--ref <branchOrSha>`: Branch, tag, or 40-char commit SHA (default: `main`).
- `-f, --format <text|json>`: Output format (default: `text`).

```bash
node dist/cli.js audit-registry --repo gokite-ai/kite-x402-services --ref main
```

### 1d. `discover <baseUrl>`
Fetches `<baseUrl>/.well-known/x402` and validates advertised endpoints, Kite network, settlement asset, `payTo`, and atomic amounts.

- `-n, --network <network>`: Expected Kite network (`eip155:2368` or `eip155:2366`).
- `-f, --format <text|json>`: Output format (default: `text`).

```bash
node dist/cli.js discover https://api.example.com --network eip155:2368
```

### 2. `audit <manifestPath>`
Runs an end-to-end compliance audit: manifest validation, `/healthz`, Pieverse Facilitator `/v2/supported`, HTTP `402` + `PAYMENT-REQUIRED` check on each endpoint, and optional Kite RPC check.

- `-e, --endpoint <path>`: Audit only a single endpoint path.
- `--facilitator <url>`: Override Pieverse Facilitator base URL (default: `https://facilitator.pieverse.io/v2`).
- `--rpc`: Also execute read-only Kite Chain JSON-RPC verification via `viem`.
- `--rpc-url <url>`: Override Kite RPC endpoint.
- `-f, --format <text|json|markdown|sarif>`: Report format (default: `text`; `sarif` emits SARIF 2.1.0 for GitHub Code Scanning).
- `--strict`: Exit `1` on warnings as well as failures.
- **Exit codes**: `0` pass; `1` failure (or warning in `--strict` mode).

```bash
node dist/cli.js audit examples/sample-service.yaml --format markdown --rpc
```

### 3. `inspect-challenge <base64Header>`
Decodes and audits a Base64-encoded x402 `PAYMENT-REQUIRED` header.

- `-n, --network <network>`: Expected Kite network (`eip155:2368` or `eip155:2366`).
- `-p, --price-usd <amount>`: Expected USD price to verify against atomic units.
- `-f, --format <text|json>`: Output format (default: `text`).

### 3b. `verify-signature <base64Header>`
Cryptographically verifies a Base64-encoded x402 `PAYMENT-SIGNATURE` header against Kite Chain EIP-3009 `TransferWithAuthorization` typed-data domain parameters and merchant expectations.

- `-n, --network <network>`: Expected Kite network (`eip155:2368` or `eip155:2366`).
- `--pay-to <address>`: Expected recipient EVM address.
- `-p, --price-usd <amount>`: Expected USD payment amount.
- `--now <unixSeconds>`: Override evaluation UNIX timestamp in seconds.
- `-f, --format <text|json>`: Output format (default: `text`).
- **Exit codes**: `0` valid & cryptographically verified; `1` invalid or mismatched authorization.

### 3c. `inspect-receipt <base64Header>`
Decodes and audits a Base64-encoded x402 `PAYMENT-RESPONSE` settlement receipt header, with optional read-only Kite Chain `eth_getTransactionReceipt` + ERC-20 `Transfer` log verification.

- `-n, --network <network>`: Expected Kite network (`eip155:2368` or `eip155:2366`).
- `--payer <address>`: Expected payer EVM address.
- `--pay-to <address>`: Expected recipient EVM address.
- `-p, --price-usd <amount>`: Expected USD amount when verifying ERC-20 `Transfer` logs with `--rpc`.
- `--require-tx-hash`: Fail if `PAYMENT-RESPONSE` omits a 32-byte settlement transaction hash.
- `--rpc`: Verify the settlement transaction receipt and `pieUSD`/`USDC` `Transfer` log on Kite RPC.
- `--rpc-url <url>`: Override Kite RPC endpoint.
- `-f, --format <text|json>`: Output format (default: `text`).

### 4. `dry-run-pay`
Evaluates a `PAYMENT-REQUIRED` challenge against `KiteBudgetGuard` and signs + locally verifies an offline EIP-3009 `TransferWithAuthorization` payload.

- `-c, --challenge <base64>` (required): Base64 `PAYMENT-REQUIRED` header.
- `--max-usd <amount>`: Per-request USD cap (default: `0.10`).
- `--max-daily-usd <amount>`: Rolling 24h USD cap (default: `1.00`).
- `-n, --network <network>`: Permitted Kite network (default: `eip155:2368`).
- `--allow-pay-to <address>`: Optional allowed recipient EVM address.
- `--state-file <path>`: Optional JSON file path (`FileSpendStore`) to persist rolling 24h spend and used nonces across CLI runs.
- **Exit codes**: `0` signed & verified locally; `1` invalid challenge; `2` blocked by `BudgetPolicyError`.

### 5. `rpc-check`
Performs read-only Kite Chain JSON-RPC checks (`eth_chainId`, `eth_blockNumber`, ERC-20 `name`/`decimals`, and optional `balanceOf`).

- `-n, --network <network>`: `eip155:2368` (default) or `eip155:2366`.
- `--rpc-url <url>`: Custom RPC URL.
- `-a, --address <evmAddress>`: Optional EVM address to query settlement token balance.

### 6. `serve-mock <manifestPath>`
Starts a local spec-compliant Kite x402 sandbox HTTP server directly from a `service.yaml` manifest, automatically serving `/healthz`, `/.well-known/x402`, and EIP-3009-protected routes.

- `-p, --port <port>`: Port to listen on (default: `4020`, `0` for random ephemeral port).
- `--pay-to <address>`: Merchant recipient EVM address to challenge and verify against.

```bash
node dist/cli.js serve-mock examples/sample-service.yaml --port 4020 --pay-to 0x2222222222222222222222222222222222222222
```

---

## TypeScript SDK Usage

```ts
import {
  KiteBudgetGuard,
  BudgetPolicyError,
  parseAndAuditChallenge,
  validateManifestYaml,
  auditService,
  inspectKiteRpc,
} from 'kite-x402-sentinel';

// 1. Validate a service.yaml manifest
const manifestResult = validateManifestYaml(rawYaml);

// 2. Audit an x402 PAYMENT-REQUIRED header
const challengeAudit = parseAndAuditChallenge(paymentRequiredHeader, {
  expectedNetwork: 'eip155:2368',
  expectedPriceUsd: '0.005',
});

// 3. Enforce Agent spending policy and sign EIP-3009 authorization
const guard = new KiteBudgetGuard({
  allowedNetworks: ['eip155:2368'],
  maxPerRequestUsd: '0.05',
  maxDailyUsd: '0.50',
  allowedPayTo: ['0x2222222222222222222222222222222222222222'],
});

if (challengeAudit.valid && challengeAudit.challenge?.accepts[0]) {
  try {
    const auth = await guard.authorizePayment(challengeAudit.challenge.accepts[0], {
      dryRun: true,
    });
    console.log('Verified locally:', auth.signatureVerifiedLocally, auth.from);
  } catch (err) {
    if (err instanceof BudgetPolicyError) {
      console.error('Blocked by budget policy:', err.code, err.message);
    }
  }
}
```

### Drop-in `createKiteX402Fetch` Wrapper

```ts
import { createKiteX402Fetch, KiteBudgetGuard, FileSpendStore } from 'kite-x402-sentinel';

const guard = new KiteBudgetGuard(
  {
    allowedNetworks: ['eip155:2368'],
    maxPerRequestUsd: '0.05',
    maxDailyUsd: '0.50',
  },
  () => Date.now(),
  new FileSpendStore('./.kite-budget-state.json'),
);

const x402Fetch = createKiteX402Fetch({
  budgetGuard: guard,
  expectedNetwork: 'eip155:2368',
  dryRun: true, // set dryRun: false with a funded testnet privateKey to retry with PAYMENT-SIGNATURE
});

const { response, authorization } = await x402Fetch('https://your-kite-api.example/v1/forecast');
```

### `BudgetPolicyError` Error Codes

| Code | Meaning |
| --- | --- |
| `NETWORK_NOT_ALLOWED` | Challenge network is not in `allowedNetworks` |
| `RECIPIENT_NOT_ALLOWED` | Challenge `payTo` is not in `allowedPayTo` |
| `EXCEEDS_PER_REQUEST_CAP` | Payment amount exceeds `maxPerRequestUsd` |
| `EXCEEDS_DAILY_CAP` | Cumulative rolling 24h spend would exceed `maxDailyUsd` |
| `REPLAYED_NONCE` | Supplied 32-byte nonce was already used on this network |
| `INVALID_TIMEOUT` | Challenge `maxTimeoutSeconds` is non-positive or non-finite |
| `INVALID_POLICY` | Constructor received invalid policy configuration |
