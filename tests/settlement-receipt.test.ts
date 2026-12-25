import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodeAbiParameters, encodeEventTopics, parseAbi, type PublicClient } from 'viem';
import { generatePrivateKey } from 'viem/accounts';
import { describe, expect, it } from 'vitest';
import { KITE_NETWORKS } from '../src/kite/networks.js';
import {
  parseAndAuditPaymentResponse,
  verifySettlementOnKiteRpc,
} from '../src/protocol/settlement-receipt.js';
import { KiteBudgetGuard } from '../src/wallet/budget-guard.js';
import { createKiteX402Fetch, X402PaymentResponseError } from '../src/wallet/x402-fetch.js';

const ROOT_DIR = fileURLToPath(new URL('..', import.meta.url));
const TSX_BIN = path.join(ROOT_DIR, 'node_modules', '.bin', 'tsx');
const CLI_ENTRY = path.join(ROOT_DIR, 'src', 'cli.ts');

const PAYER = '0x1111111111111111111111111111111111111111' as const;
const PAY_TO = '0x2222222222222222222222222222222222222222' as const;
const TX_HASH = ('0x' + 'ab'.repeat(32)) as `0x${string}`;
const TRANSFER_ABI = parseAbi([
  'event Transfer(address indexed from, address indexed to, uint256 value)',
]);

function encodeReceiptHeader(payload: unknown): string {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
}

describe('PAYMENT-RESPONSE settlement receipt auditor & Kite RPC verifier', () => {
  it('parses valid settled PAYMENT-RESPONSE headers and derives KiteScan explorer URLs', () => {
    const header = encodeReceiptHeader({
      success: true,
      network: 'kite-testnet',
      transaction: TX_HASH,
      payer: PAYER,
      payTo: PAY_TO,
    });

    const result = parseAndAuditPaymentResponse(header, {
      expectedNetwork: 'eip155:2368',
      expectedPayer: PAYER,
      expectedPayTo: PAY_TO,
      requireTxHash: true,
    });

    expect(result.valid).toBe(true);
    expect(result.issues).toEqual([]);
    expect(result.receipt?.settled).toBe(true);
    expect(result.receipt?.network).toBe('eip155:2368');
    expect(result.receipt?.txHash).toBe(TX_HASH);
    expect(result.receipt?.explorerUrl).toBe(`https://testnet.kitescan.ai/tx/${TX_HASH}`);
  });

  it('flags failed settlements, network/participant mismatches, and malformed transaction hashes', () => {
    const failedHeader = encodeReceiptHeader({
      success: false,
      network: 'eip155:2366',
      transaction: '0x1234',
      payer: PAYER,
      errorReason: 'Insufficient USDC allowance',
    });

    const audit = parseAndAuditPaymentResponse(failedHeader, {
      expectedNetwork: 'eip155:2368',
      expectedPayer: PAY_TO,
      requireTxHash: true,
    });

    expect(audit.valid).toBe(false);
    expect(audit.issues.map((i) => i.code)).toEqual(
      expect.arrayContaining([
        'NETWORK_MISMATCH',
        'SETTLEMENT_FAILED',
        'INVALID_TX_HASH',
        'PAYER_MISMATCH',
      ]),
    );
  });

  it('verifies on-chain pieUSD ERC-20 Transfer logs via read-only Kite PublicClient', async () => {
    const asset = KITE_NETWORKS['eip155:2368'].settlementAsset;
    const amountAtomic = 5_000_000_000_000_000n; // 0.005 pieUSD
    const topics = encodeEventTopics({
      abi: TRANSFER_ABI,
      eventName: 'Transfer',
      args: { from: PAYER, to: PAY_TO },
    });
    const data = encodeAbiParameters([{ type: 'uint256' }], [amountAtomic]);

    const mockClient = {
      getChainId: async () => 2368,
      getTransactionReceipt: async () => ({
        status: 'success',
        blockNumber: 22_100_000n,
        logs: [
          {
            address: asset.address,
            topics,
            data,
            blockNumber: 22_100_000n,
            transactionHash: TX_HASH,
            transactionIndex: 0,
            blockHash: ('0x' + 'cd'.repeat(32)) as `0x${string}`,
            logIndex: 0,
            removed: false,
          },
        ],
      }),
    } as unknown as PublicClient;

    const okResult = await verifySettlementOnKiteRpc({
      network: 'eip155:2368',
      txHash: TX_HASH,
      expectedPayer: PAYER,
      expectedPayTo: PAY_TO,
      expectedPriceUsd: '0.005',
      client: mockClient,
    });

    expect(okResult.verified).toBe(true);
    expect(okResult.matchedTransfer?.valueUsd).toBe('0.005');
    expect(okResult.matchedTransfer?.tokenSymbol).toBe('pieUSD');

    // Wrong expected price fails SETTLEMENT_TRANSFER_NOT_FOUND
    const wrongAmount = await verifySettlementOnKiteRpc({
      network: 'eip155:2368',
      txHash: TX_HASH,
      expectedPayer: PAYER,
      expectedPayTo: PAY_TO,
      expectedPriceUsd: '0.50',
      client: mockClient,
    });
    expect(wrongAmount.verified).toBe(false);
    expect(wrongAmount.issues.some((i) => i.code === 'SETTLEMENT_TRANSFER_NOT_FOUND')).toBe(true);
  });

  it('enforces verifyPaymentResponse in createKiteX402Fetch against spoofed settlement headers', async () => {
    const asset = KITE_NETWORKS['eip155:2368'].settlementAsset;
    const challenge = Buffer.from(
      JSON.stringify({
        x402Version: 2,
        accepts: [
          {
            scheme: 'exact',
            network: 'eip155:2368',
            asset: asset.address,
            maxAmountRequired: '5000000000000000',
            payTo: PAY_TO,
            maxTimeoutSeconds: 120,
            extra: { name: asset.eip712Name, version: asset.eip712Version },
          },
        ],
      }),
      'utf8',
    ).toString('base64');

    const guard = new KiteBudgetGuard({
      allowedNetworks: ['eip155:2368'],
      maxPerRequestUsd: '0.05',
      maxDailyUsd: '0.50',
    });

    // Server returns 200 OK after payment retry, but spoofs a failed PAYMENT-RESPONSE header
    const spoofedFetch: typeof fetch = async (_input, init) => {
      const headers = new Headers(init?.headers);
      if (!headers.get('PAYMENT-SIGNATURE')) {
        return new Response('Payment Required', {
          status: 402,
          headers: { 'PAYMENT-REQUIRED': challenge },
        });
      }
      return new Response(JSON.stringify({ data: 'result' }), {
        status: 200,
        headers: {
          'PAYMENT-RESPONSE': encodeReceiptHeader({
            success: false,
            network: 'eip155:2368',
            errorReason: 'Facilitator rejected signature',
          }),
        },
      });
    };

    const strictClient = createKiteX402Fetch({
      budgetGuard: guard,
      privateKey: generatePrivateKey(),
      dryRun: false,
      verifyPaymentResponse: true,
      fetchImpl: spoofedFetch,
    });

    await expect(strictClient('https://example.kite.service/v1/query')).rejects.toBeInstanceOf(
      X402PaymentResponseError,
    );
  });

  it('audits PAYMENT-RESPONSE headers via the inspect-receipt CLI subcommand', () => {
    const validHeader = encodeReceiptHeader({
      success: true,
      network: 'eip155:2366',
      transaction: TX_HASH,
      payer: PAYER,
      payTo: PAY_TO,
    });

    const okRun = spawnSync(
      TSX_BIN,
      [
        CLI_ENTRY,
        'inspect-receipt',
        validHeader,
        '--network',
        'eip155:2366',
        '--payer',
        PAYER,
        '--pay-to',
        PAY_TO,
        '--require-tx-hash',
        '--format',
        'json',
      ],
      { cwd: ROOT_DIR, encoding: 'utf8', timeout: 15_000 },
    );

    expect(okRun.status).toBe(0);
    const parsed = JSON.parse(okRun.stdout);
    expect(parsed.valid).toBe(true);
    expect(parsed.audit.receipt.explorerUrl).toBe(`https://kitescan.ai/tx/${TX_HASH}`);
  });
});
