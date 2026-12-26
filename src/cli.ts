#!/usr/bin/env node
import fs from 'node:fs';
import { Command } from 'commander';
import { isAddress, type Address, type Hex } from 'viem';
import {
  getKiteNetworkConfig,
  inspectKiteRpc,
  normalizeKiteNetwork,
  type KiteNetworkId,
} from './kite/networks.js';
import { validateManifestDirectory } from './manifest/directory.js';
import { auditRemoteKiteRegistry, DEFAULT_KITE_REGISTRY_REPO } from './manifest/registry.js';
import { validateManifestYaml } from './manifest/validator.js';
import { parseAndAuditChallenge } from './protocol/challenge.js';
import { discoverWellKnownX402 } from './protocol/discovery.js';
import { auditService } from './protocol/probe.js';
import {
  parseAndAuditPaymentResponse,
  verifySettlementOnKiteRpc,
} from './protocol/settlement-receipt.js';
import { verifyPaymentSignature } from './protocol/signature-verifier.js';
import { formatAuditReport, type OutputFormat } from './report/formatter.js';
import { startKiteMockServer } from './server/gatekeeper.js';
import { BudgetPolicyError, KiteBudgetGuard } from './wallet/budget-guard.js';
import { FileSpendStore, MemorySpendStore } from './wallet/spend-store.js';

function parseOutputFormat(value: string): OutputFormat {
  if (value === 'text' || value === 'json' || value === 'markdown' || value === 'sarif') {
    return value;
  }
  throw new Error(`Invalid output format "${value}". Expected text, json, markdown, or sarif.`);
}

export function createCli(): Command {
  const program = new Command();
  program
    .name('kite-x402-sentinel')
    .description('Compliance auditor, x402 verifier, and EIP-3009 budget guard for KiteAI')
    .version('1.0.0');

  program
    .command('validate')
    .description('Validate a Kite x402 service.yaml manifest offline')
    .argument('<manifestPath>', 'Path to service.yaml')
    .option('-f, --format <format>', 'Output format (text|json)', 'text')
    .option('--strict', 'Exit with non-zero status on warnings as well as errors', false)
    .action((manifestPath: string, opts: { format: string; strict: boolean }) => {
      const rawYaml = fs.readFileSync(manifestPath, 'utf8');
      const result = validateManifestYaml(rawYaml);
      const hasWarnings = result.issues.some((i) => i.severity === 'warning');

      if (opts.format === 'json') {
        console.log(JSON.stringify(result, null, 2));
      } else {
        if (result.valid) {
          console.log(
            `[PASS] Valid Kite x402 manifest: ${result.manifest?.name} (${result.manifest?.normalizedNetwork}, ${result.manifest?.endpoints.length} endpoints)`,
          );
        } else {
          console.log('[FAIL] Manifest validation failed:');
        }
        for (const issue of result.issues) {
          console.log(`  [${issue.severity.toUpperCase()}] ${issue.path}: ${issue.message}`);
        }
      }

      if (!result.valid || (opts.strict && hasWarnings)) {
        process.exitCode = 1;
      }
    });

  program
    .command('validate-dir')
    .description('Recursively validate all service.yaml manifests in a directory and detect name collisions')
    .argument('<directoryPath>', 'Root directory containing service.yaml files (e.g. services/)')
    .option('-f, --format <format>', 'Output format (text|json)', 'text')
    .option('--strict', 'Exit with non-zero status on warnings as well as errors', false)
    .action((directoryPath: string, opts: { format: string; strict: boolean }) => {
      const report = validateManifestDirectory(directoryPath);
      const hasWarnings =
        report.crossManifestIssues.some((i) => i.severity === 'warning') ||
        report.entries.some((e) => e.result.issues.some((i) => i.severity === 'warning'));

      if (opts.format === 'json') {
        console.log(JSON.stringify(report, null, 2));
      } else {
        console.log(
          `${report.valid ? '[PASS]' : '[FAIL]'} Scanned ${report.scannedFiles} manifest(s): ${report.validCount} valid, ${report.invalidCount} invalid`,
        );
        for (const entry of report.entries) {
          const status = entry.result.valid ? 'PASS' : 'FAIL';
          console.log(`  [${status}] ${entry.relativePath}`);
          for (const issue of entry.result.issues) {
            console.log(`    [${issue.severity.toUpperCase()}] ${issue.path}: ${issue.message}`);
          }
        }
        for (const issue of report.crossManifestIssues) {
          console.log(`  [${issue.severity.toUpperCase()}] ${issue.path}: ${issue.message}`);
        }
      }

      if (!report.valid || (opts.strict && hasWarnings)) {
        process.exitCode = 1;
      }
    });

  program
    .command('audit-registry')
    .description('Fetch and validate official KiteAI services/*/service.yaml manifests directly from GitHub')
    .option('-r, --repo <owner/repo>', 'GitHub registry repository', DEFAULT_KITE_REGISTRY_REPO)
    .option('--ref <branchOrSha>', 'Git branch, tag, or 40-char commit SHA', 'main')
    .option('-f, --format <format>', 'Output format (text|json)', 'text')
    .action(async (opts: { repo: string; ref: string; format: string }) => {
      const report = await auditRemoteKiteRegistry({
        repo: opts.repo,
        ref: opts.ref,
        githubToken: process.env.GITHUB_TOKEN,
      });
      if (opts.format === 'json') {
        console.log(JSON.stringify(report, null, 2));
      } else {
        console.log(
          `${report.valid ? '[PASS]' : '[FAIL]'} ${report.repo}@${report.ref}: scanned ${report.scannedFiles} manifest(s) (${report.validCount} valid, ${report.invalidCount} invalid)`,
        );
        for (const entry of report.entries) {
          console.log(`  [${entry.result.valid ? 'PASS' : 'FAIL'}] ${entry.path}`);
          for (const issue of entry.result.issues) {
            console.log(`    [${issue.severity.toUpperCase()}] ${issue.path}: ${issue.message}`);
          }
        }
        for (const issue of report.crossManifestIssues) {
          console.log(`  [${issue.severity.toUpperCase()}] ${issue.path}: ${issue.message}`);
        }
      }
      if (!report.valid) process.exitCode = 1;
    });

  program
    .command('audit')
    .description('Run HTTP 402, /healthz, Facilitator, and optional Kite RPC compliance audit')
    .argument('<manifestPath>', 'Path to service.yaml')
    .option('-e, --endpoint <path>', 'Audit only a specific endpoint path (e.g. /v1/weather)')
    .option('--facilitator <url>', 'Override Pieverse Facilitator base URL')
    .option('--rpc', 'Include read-only Kite Chain JSON-RPC verification via viem', false)
    .option('--rpc-url <url>', 'Override Kite RPC URL')
    .option('-f, --format <format>', 'Output format (text|json|markdown|sarif)', 'text')
    .option('--strict', 'Exit non-zero on warnings in addition to failures', false)
    .action(
      async (
        manifestPath: string,
        opts: {
          endpoint?: string;
          facilitator?: string;
          rpc: boolean;
          rpcUrl?: string;
          format: string;
          strict: boolean;
        },
      ) => {
        const format = parseOutputFormat(opts.format);
        const manifestYaml = fs.readFileSync(manifestPath, 'utf8');
        const report = await auditService({
          manifestYaml,
          endpointPath: opts.endpoint,
          facilitatorUrl: opts.facilitator,
          includeRpc: opts.rpc,
          rpcUrl: opts.rpcUrl,
        });
        console.log(formatAuditReport(report, format, { manifestPath }));
        if (
          report.summary.overallStatus === 'fail' ||
          (opts.strict && report.summary.overallStatus === 'warn')
        ) {
          process.exitCode = 1;
        }
      },
    );

  program
    .command('discover')
    .description('Fetch and audit <baseUrl>/.well-known/x402 payment discovery metadata for KiteAI')
    .argument('<baseUrl>', 'Service base URL (e.g. https://api.example.com)')
    .option('-n, --network <network>', 'Expected Kite network (eip155:2368 or eip155:2366)')
    .option('-f, --format <format>', 'Output format (text|json)', 'text')
    .action(async (baseUrl: string, opts: { network?: string; format: string }) => {
      let expectedNetwork: KiteNetworkId | undefined;
      if (opts.network) {
        const normalized = normalizeKiteNetwork(opts.network);
        if (!normalized) throw new Error(`Unsupported Kite network: ${opts.network}`);
        expectedNetwork = normalized;
      }
      const result = await discoverWellKnownX402(baseUrl, { expectedNetwork });
      if (opts.format === 'json') {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.log(
          `${result.valid ? '[PASS]' : '[FAIL]'} ${result.discoveryUrl}` +
            (result.document
              ? ` (${result.document.service}, ${result.document.network}, ${result.document.endpoints.length} endpoints)`
              : ''),
        );
        for (const issue of result.issues) {
          console.log(`  [${issue.severity.toUpperCase()}] ${issue.code}: ${issue.message}`);
        }
      }
      if (!result.valid) process.exitCode = 1;
    });

  program
    .command('inspect-challenge')
    .description('Decode and audit a Base64-encoded x402 PAYMENT-REQUIRED header')
    .argument('<base64Header>', 'Base64 PAYMENT-REQUIRED header value')
    .option('-n, --network <network>', 'Expected Kite network (eip155:2368 or eip155:2366)')
    .option('-p, --price-usd <amount>', 'Expected USD price to cross-check')
    .option('-f, --format <format>', 'Output format (text|json)', 'text')
    .action(
      (
        base64Header: string,
        opts: { network?: string; priceUsd?: string; format: string },
      ) => {
        let expectedNetwork: KiteNetworkId | undefined;
        if (opts.network) {
          const normalized = normalizeKiteNetwork(opts.network);
          if (!normalized) {
            throw new Error(`Unsupported Kite network: ${opts.network}`);
          }
          expectedNetwork = normalized;
        }
        const audit = parseAndAuditChallenge(base64Header, {
          expectedNetwork,
          expectedPriceUsd: opts.priceUsd,
        });

        if (opts.format === 'json') {
          console.log(
            JSON.stringify(
              audit,
              (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v),
              2,
            ),
          );
        } else {
          console.log(audit.valid ? '[PASS] Valid Kite x402 challenge' : '[FAIL] Invalid x402 challenge');
          for (const opt of audit.challenge?.accepts ?? []) {
            console.log(
              `  - ${opt.scheme} | ${opt.network} | ${opt.amountUsd} USD (${opt.amountAtomic} atomic) -> ${opt.payTo}`,
            );
          }
          for (const issue of audit.issues) {
            console.log(`  [${issue.severity.toUpperCase()}] ${issue.code}: ${issue.message}`);
          }
        }
        if (!audit.valid) process.exitCode = 1;
      },
    );

  program
    .command('verify-signature')
    .description(
      'Cryptographically verify a Base64-encoded x402 PAYMENT-SIGNATURE header against Kite Chain EIP-3009 domain & merchant rules',
    )
    .argument('<base64Header>', 'Base64 PAYMENT-SIGNATURE header value')
    .option('-n, --network <network>', 'Expected Kite network (eip155:2368 or eip155:2366)')
    .option('--pay-to <address>', 'Expected recipient EVM address')
    .option('-p, --price-usd <amount>', 'Expected USD payment amount')
    .option('--now <unixSeconds>', 'Override current UNIX timestamp in seconds')
    .option('-f, --format <format>', 'Output format (text|json)', 'text')
    .action(
      async (
        base64Header: string,
        opts: {
          network?: string;
          payTo?: string;
          priceUsd?: string;
          now?: string;
          format: string;
        },
      ) => {
        let expectedNetwork: KiteNetworkId | undefined;
        if (opts.network) {
          const normalized = normalizeKiteNetwork(opts.network);
          if (!normalized) {
            throw new Error(`Unsupported Kite network: ${opts.network}`);
          }
          expectedNetwork = normalized;
        }
        if (opts.payTo && !isAddress(opts.payTo)) {
          throw new Error(`Invalid --pay-to address: ${opts.payTo}`);
        }
        let nowSeconds: number | undefined;
        if (opts.now !== undefined) {
          if (!/^\d+$/.test(opts.now.trim())) {
            throw new Error(`Invalid --now UNIX timestamp: ${opts.now}`);
          }
          nowSeconds = Number(opts.now.trim());
        }

        const result = await verifyPaymentSignature(base64Header, {
          expectedNetwork,
          expectedPayTo: opts.payTo as Address | undefined,
          expectedPriceUsd: opts.priceUsd,
          nowSeconds,
        });

        if (opts.format === 'json') {
          console.log(
            JSON.stringify(
              result,
              (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v),
              2,
            ),
          );
        } else {
          console.log(
            result.valid
              ? `[PASS] Verified Kite x402 PAYMENT-SIGNATURE from ${result.recoveredSigner}`
              : '[FAIL] Invalid PAYMENT-SIGNATURE header',
          );
          if (result.parsed) {
            const auth = result.parsed.authorization;
            console.log(
              `  - ${result.parsed.network} | ${auth.valueUsd} USD (${auth.valueAtomic} atomic) | ${auth.from} -> ${auth.to}`,
            );
          }
          for (const issue of result.issues) {
            console.log(`  [${issue.severity.toUpperCase()}] ${issue.code}: ${issue.message}`);
          }
        }
        if (!result.valid) process.exitCode = 1;
      },
    );

  program
    .command('inspect-receipt')
    .description(
      'Decode and audit an x402 PAYMENT-RESPONSE settlement header, with optional Kite Chain ERC-20 Transfer RPC verification',
    )
    .argument('<base64Header>', 'Base64 PAYMENT-RESPONSE header value')
    .option('-n, --network <network>', 'Expected Kite network (eip155:2368 or eip155:2366)')
    .option('--payer <address>', 'Expected payer EVM address')
    .option('--pay-to <address>', 'Expected recipient EVM address')
    .option('-p, --price-usd <amount>', 'Expected USD settlement amount (used with --rpc)')
    .option('--require-tx-hash', 'Require a 32-byte settlement transaction hash in PAYMENT-RESPONSE', false)
    .option('--rpc', 'Verify the settlement transaction receipt and ERC-20 Transfer log on Kite RPC', false)
    .option('--rpc-url <url>', 'Override Kite RPC URL')
    .option('-f, --format <format>', 'Output format (text|json)', 'text')
    .action(
      async (
        base64Header: string,
        opts: {
          network?: string;
          payer?: string;
          payTo?: string;
          priceUsd?: string;
          requireTxHash: boolean;
          rpc: boolean;
          rpcUrl?: string;
          format: string;
        },
      ) => {
        let expectedNetwork: KiteNetworkId | undefined;
        if (opts.network) {
          const normalized = normalizeKiteNetwork(opts.network);
          if (!normalized) throw new Error(`Unsupported Kite network: ${opts.network}`);
          expectedNetwork = normalized;
        }
        if (opts.payer && !isAddress(opts.payer)) {
          throw new Error(`Invalid --payer address: ${opts.payer}`);
        }
        if (opts.payTo && !isAddress(opts.payTo)) {
          throw new Error(`Invalid --pay-to address: ${opts.payTo}`);
        }

        const audit = parseAndAuditPaymentResponse(base64Header, {
          expectedNetwork,
          expectedPayer: opts.payer as Address | undefined,
          expectedPayTo: opts.payTo as Address | undefined,
          requireTxHash: opts.requireTxHash || opts.rpc,
        });

        const rpcVerification =
          opts.rpc && audit.valid && audit.receipt?.txHash
            ? await verifySettlementOnKiteRpc({
                network: audit.receipt.network,
                txHash: audit.receipt.txHash,
                rpcUrl: opts.rpcUrl,
                expectedPayer: (opts.payer as Address | undefined) ?? audit.receipt.payer,
                expectedPayTo: (opts.payTo as Address | undefined) ?? audit.receipt.payTo,
                expectedPriceUsd: opts.priceUsd,
              })
            : undefined;

        const overallValid = audit.valid && (!opts.rpc || rpcVerification?.verified === true);

        if (opts.format === 'json') {
          console.log(JSON.stringify({ valid: overallValid, audit, rpcVerification }, null, 2));
        } else {
          console.log(
            overallValid
              ? `[PASS] Valid Kite x402 PAYMENT-RESPONSE (${audit.receipt?.status} on ${audit.receipt?.network})`
              : '[FAIL] Invalid or unverified PAYMENT-RESPONSE receipt',
          );
          if (audit.receipt?.txHash) {
            console.log(`  - txHash: ${audit.receipt.txHash} (${audit.receipt.explorerUrl})`);
          }
          for (const issue of audit.issues) {
            console.log(`  [${issue.severity.toUpperCase()}] ${issue.code}: ${issue.message}`);
          }
          if (rpcVerification) {
            if (rpcVerification.matchedTransfer) {
              const t = rpcVerification.matchedTransfer;
              console.log(
                `  [RPC] Verified ${t.tokenSymbol} Transfer: ${t.valueUsd} USD (${t.valueAtomic} atomic) ${t.from} -> ${t.to} (block #${rpcVerification.blockNumber})`,
              );
            }
            for (const issue of rpcVerification.issues) {
              console.log(`  [RPC ${issue.severity.toUpperCase()}] ${issue.code}: ${issue.message}`);
            }
          }
        }

        if (!overallValid) process.exitCode = 1;
      },
    );

  program
    .command('dry-run-pay')
    .description(
      'Evaluate a PAYMENT-REQUIRED challenge against budget guardrails and sign an offline EIP-3009 authorization',
    )
    .requiredOption('-c, --challenge <base64>', 'Base64 PAYMENT-REQUIRED header')
    .option('--max-usd <amount>', 'Max USD per request', '0.10')
    .option('--max-daily-usd <amount>', 'Max rolling 24h USD budget', '1.00')
    .option('-n, --network <network>', 'Permitted Kite network', 'eip155:2368')
    .option('--allow-pay-to <address>', 'Optional permitted recipient EVM address')
    .option('--state-file <path>', 'Optional JSON file path to persist rolling 24h spend & nonces across runs')
    .action(
      async (opts: {
        challenge: string;
        maxUsd: string;
        maxDailyUsd: string;
        network: string;
        allowPayTo?: string;
        stateFile?: string;
      }) => {
        const networkCfg = getKiteNetworkConfig(opts.network);
        const audit = parseAndAuditChallenge(opts.challenge, { expectedNetwork: networkCfg.id });
        if (!audit.valid || !audit.challenge?.accepts[0]) {
          console.error('[FAIL] Challenge failed Kite compliance audit:');
          for (const issue of audit.issues) {
            console.error(`  [${issue.code}] ${issue.message}`);
          }
          process.exitCode = 1;
          return;
        }

        const allowedPayTo: Address[] | undefined = opts.allowPayTo
          ? [opts.allowPayTo as Address]
          : undefined;
        if (opts.allowPayTo && !isAddress(opts.allowPayTo)) {
          throw new Error(`Invalid --allow-pay-to address: ${opts.allowPayTo}`);
        }

        const envKey = process.env.KITE_SANDBOX_PRIVATE_KEY?.trim();
        const privateKey = envKey && /^0x[0-9a-fA-F]{64}$/.test(envKey) ? (envKey as Hex) : undefined;

        const store = opts.stateFile ? new FileSpendStore(opts.stateFile) : new MemorySpendStore();
        const guard = new KiteBudgetGuard(
          {
            allowedNetworks: [networkCfg.id],
            maxPerRequestUsd: opts.maxUsd,
            maxDailyUsd: opts.maxDailyUsd,
            allowedPayTo,
          },
          () => Date.now(),
          store,
        );

        try {
          const signed = await guard.authorizePayment(audit.challenge.accepts[0], {
            privateKey,
            dryRun: true,
          });
          // Redact raw signature material in stdout summary; mark clearly as offline dry-run
          console.log(
            JSON.stringify(
              {
                mode: signed.mode,
                note: 'Offline EIP-3009 signature verification only; no on-chain settlement occurred.',
                network: signed.network,
                chainId: signed.chainId,
                from: signed.from,
                to: signed.to,
                asset: signed.asset,
                valueUsd: signed.valueUsd,
                valueAtomic: signed.valueAtomic,
                validAfter: signed.validAfter,
                validBefore: signed.validBefore,
                nonce: signed.nonce,
                signatureVerifiedLocally: signed.signatureVerifiedLocally,
                paymentSignatureHeaderPreview: `${signed.paymentSignatureHeader.slice(0, 24)}...(${signed.paymentSignatureHeader.length} chars)`,
              },
              null,
              2,
            ),
          );
        } catch (error) {
          if (error instanceof BudgetPolicyError) {
            console.error(`[BLOCKED] ${error.code}: ${error.message}`);
            process.exitCode = 2;
            return;
          }
          throw error;
        }
      },
    );

  program
    .command('rpc-check')
    .description('Run read-only Kite Chain JSON-RPC & settlement token checks via viem')
    .option('-n, --network <network>', 'Kite network (eip155:2368 or eip155:2366)', 'eip155:2368')
    .option('--rpc-url <url>', 'Override RPC URL')
    .option('-a, --address <evmAddress>', 'Optional EVM address to query settlement token balanceOf')
    .action(async (opts: { network: string; rpcUrl?: string; address?: string }) => {
      const cfg = getKiteNetworkConfig(opts.network);
      const result = await inspectKiteRpc({
        network: cfg.id,
        rpcUrl: opts.rpcUrl,
        accountAddress: opts.address,
      });
      console.log(JSON.stringify(result, null, 2));
      if (!result.chainIdMatches || result.settlementAsset.decimalsMatch === false) {
        process.exitCode = 1;
      }
    });

  program
    .command('serve-mock')
    .description(
      'Start a local spec-compliant Kite x402 sandbox server from a service.yaml manifest (/healthz, /.well-known/x402, and EIP-3009 gated routes)',
    )
    .argument('<manifestPath>', 'Path to service.yaml')
    .option('-p, --port <port>', 'TCP port to listen on (0 for ephemeral)', '4020')
    .option(
      '--pay-to <address>',
      'Merchant EVM address to challenge and verify against',
      '0x2222222222222222222222222222222222222222',
    )
    .action(async (manifestPath: string, opts: { port: string; payTo: string }) => {
      if (!isAddress(opts.payTo)) {
        throw new Error(`Invalid --pay-to address: ${opts.payTo}`);
      }
      const port = Number(opts.port);
      if (!Number.isInteger(port) || port < 0 || port > 65535) {
        throw new Error(`Invalid --port value: ${opts.port}`);
      }
      const manifestYaml = fs.readFileSync(manifestPath, 'utf8');
      const handle = await startKiteMockServer({
        manifestYaml,
        payTo: opts.payTo as Address,
        port,
      });
      console.log(
        `[Kite x402 Sandbox] Serving ${handle.manifest.name} (${handle.manifest.normalizedNetwork}) at ${handle.baseUrl}`,
      );
      console.log(`  - Healthcheck: ${handle.baseUrl}/healthz`);
      console.log(`  - Discovery:   ${handle.baseUrl}/.well-known/x402`);
      for (const ep of handle.manifest.endpoints) {
        console.log(`  - Protected:   ${ep.method} ${handle.baseUrl}${ep.path} (${ep.price_usd} USD)`);
      }

      const shutdown = () => {
        void handle.close().finally(() => process.exit(0));
      };
      process.once('SIGINT', shutdown);
      process.once('SIGTERM', shutdown);
    });

  return program;
}

const isDirectExecution =
  process.argv[1] &&
  (process.argv[1].endsWith('cli.js') || process.argv[1].endsWith('cli.ts'));

if (isDirectExecution) {
  createCli()
    .parseAsync(process.argv)
    .catch((error: unknown) => {
      console.error(`[ERROR] ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    });
}
