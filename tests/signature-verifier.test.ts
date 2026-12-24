import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { generatePrivateKey } from 'viem/accounts';
import { describe, expect, it } from 'vitest';
import { KITE_NETWORKS } from '../src/kite/networks.js';
import type { X402AcceptOption } from '../src/protocol/challenge.js';
import { verifyPaymentSignature } from '../src/protocol/signature-verifier.js';
import { KiteBudgetGuard } from '../src/wallet/budget-guard.js';

const ROOT_DIR = fileURLToPath(new URL('..', import.meta.url));
const TSX_BIN = path.join(ROOT_DIR, 'node_modules', '.bin', 'tsx');
const CLI_ENTRY = path.join(ROOT_DIR, 'src', 'cli.ts');

const PAY_TO = '0x2222222222222222222222222222222222222222' as const;
const OTHER_PAY_TO = '0x3333333333333333333333333333333333333333' as const;
const FIXED_NOW_MS = 1_766_560_000_000;
const FIXED_NOW_SEC = Math.floor(FIXED_NOW_MS / 1000);

function makeOption(network: 'eip155:2368' | 'eip155:2366' = 'eip155:2368'): X402AcceptOption {
  const cfg = KITE_NETWORKS[network];
  const amountAtomic = network === 'eip155:2368' ? 5_000_000_000_000_000n : 5_000n; // 0.005 USD
  return {
    scheme: 'exact',
    network,
    asset: cfg.settlementAsset.address,
    amountAtomic,
    amountUsd: '0.005',
    payTo: PAY_TO,
    maxTimeoutSeconds: 120,
    extra: {
      name: cfg.settlementAsset.eip712Name,
      version: cfg.settlementAsset.eip712Version,
    },
  };
}

describe('verifyPaymentSignature cryptographic & policy verification', () => {
  it('verifies a valid EIP-3009 TransferWithAuthorization header on Kite Testnet and Mainnet', async () => {
    for (const network of ['eip155:2368', 'eip155:2366'] as const) {
      const guard = new KiteBudgetGuard(
        {
          allowedNetworks: [network],
          maxPerRequestUsd: '0.05',
          maxDailyUsd: '1.00',
        },
        () => FIXED_NOW_MS,
      );
      const signed = await guard.authorizePayment(makeOption(network), {
        privateKey: generatePrivateKey(),
      });

      const verified = await verifyPaymentSignature(signed.paymentSignatureHeader, {
        expectedNetwork: network,
        expectedPayTo: PAY_TO,
        expectedPriceUsd: '0.005',
        nowSeconds: FIXED_NOW_SEC + 10,
      });

      expect(verified.valid).toBe(true);
      expect(verified.issues).toEqual([]);
      expect(verified.recoveredSigner?.toLowerCase()).toBe(signed.from.toLowerCase());
      expect(verified.parsed?.authorization.valueUsd).toBe('0.005');
      expect(verified.parsed?.network).toBe(network);
    }
  });

  it('detects forged/tampered authorization fields via EIP-712 signer recovery mismatch', async () => {
    const guard = new KiteBudgetGuard(
      {
        allowedNetworks: ['eip155:2368'],
        maxPerRequestUsd: '0.05',
        maxDailyUsd: '1.00',
      },
      () => FIXED_NOW_MS,
    );
    const signed = await guard.authorizePayment(makeOption('eip155:2368'));
    const decoded = JSON.parse(
      Buffer.from(signed.paymentSignatureHeader, 'base64').toString('utf8'),
    );
    // Attacker inflates authorized value without re-signing
    decoded.payload.authorization.value = '50000000000000000';
    const tamperedHeader = Buffer.from(JSON.stringify(decoded), 'utf8').toString('base64');

    const verified = await verifyPaymentSignature(tamperedHeader, {
      expectedNetwork: 'eip155:2368',
      nowSeconds: FIXED_NOW_SEC + 10,
    });

    expect(verified.valid).toBe(false);
    expect(verified.issues.some((i) => i.code === 'SIGNER_MISMATCH')).toBe(true);
  });

  it('rejects expired, not-yet-valid, wrong-recipient, wrong-amount, and replayed authorizations', async () => {
    const guard = new KiteBudgetGuard(
      {
        allowedNetworks: ['eip155:2368'],
        maxPerRequestUsd: '0.05',
        maxDailyUsd: '1.00',
      },
      () => FIXED_NOW_MS,
    );
    const signed = await guard.authorizePayment(makeOption('eip155:2368'));

    // 1. Expired (validBefore is FIXED_NOW_SEC + 120)
    const expired = await verifyPaymentSignature(signed.paymentSignatureHeader, {
      expectedNetwork: 'eip155:2368',
      nowSeconds: FIXED_NOW_SEC + 121,
    });
    expect(expired.valid).toBe(false);
    expect(expired.issues.some((i) => i.code === 'AUTHORIZATION_EXPIRED')).toBe(true);

    // 2. Not yet valid (validAfter is FIXED_NOW_SEC - 5)
    const tooEarly = await verifyPaymentSignature(signed.paymentSignatureHeader, {
      expectedNetwork: 'eip155:2368',
      nowSeconds: FIXED_NOW_SEC - 10,
    });
    expect(tooEarly.valid).toBe(false);
    expect(tooEarly.issues.some((i) => i.code === 'AUTHORIZATION_NOT_YET_VALID')).toBe(true);

    // 3. Recipient & amount mismatch (and ensure failed checks do NOT burn nonce in seenNonces!)
    const seenNonces = new Set<string>();
    const mismatched = await verifyPaymentSignature(signed.paymentSignatureHeader, {
      expectedNetwork: 'eip155:2368',
      expectedPayTo: OTHER_PAY_TO,
      expectedPriceUsd: '0.01',
      nowSeconds: FIXED_NOW_SEC + 5,
      seenNonces,
    });
    expect(mismatched.valid).toBe(false);
    expect(mismatched.issues.map((i) => i.code)).toEqual(
      expect.arrayContaining(['PAY_TO_MISMATCH', 'AMOUNT_MISMATCH']),
    );
    expect(seenNonces.size).toBe(0);

    // 4. First valid verification records nonce; replay with same nonce is rejected
    const firstValid = await verifyPaymentSignature(signed.paymentSignatureHeader, {
      expectedNetwork: 'eip155:2368',
      expectedPayTo: PAY_TO,
      expectedPriceUsd: '0.005',
      nowSeconds: FIXED_NOW_SEC + 5,
      seenNonces,
    });
    expect(firstValid.valid).toBe(true);
    expect(seenNonces.size).toBe(1);

    const replayed = await verifyPaymentSignature(signed.paymentSignatureHeader, {
      expectedNetwork: 'eip155:2368',
      expectedPayTo: PAY_TO,
      expectedPriceUsd: '0.005',
      nowSeconds: FIXED_NOW_SEC + 6,
      seenNonces,
    });
    expect(replayed.valid).toBe(false);
    expect(replayed.issues.some((i) => i.code === 'REPLAYED_NONCE')).toBe(true);
  });

  it('rejects empty, oversized, and malformed Base64 PAYMENT-SIGNATURE headers safely', async () => {
    const empty = await verifyPaymentSignature('   ');
    expect(empty.valid).toBe(false);
    expect(empty.issues[0]?.code).toBe('EMPTY_HEADER');

    const oversized = await verifyPaymentSignature('A'.repeat(20_000));
    expect(oversized.valid).toBe(false);
    expect(oversized.issues[0]?.code).toBe('HEADER_TOO_LARGE');

    const badBase64 = await verifyPaymentSignature('%%%not-base64%%%');
    expect(badBase64.valid).toBe(false);
    expect(badBase64.issues[0]?.code).toBe('INVALID_BASE64_JSON');
  });

  it('verifies PAYMENT-SIGNATURE via the verify-signature CLI subcommand', async () => {
    const guard = new KiteBudgetGuard(
      {
        allowedNetworks: ['eip155:2368'],
        maxPerRequestUsd: '0.05',
        maxDailyUsd: '1.00',
      },
      () => FIXED_NOW_MS,
    );
    const signed = await guard.authorizePayment(makeOption('eip155:2368'));

    const okRun = spawnSync(
      TSX_BIN,
      [
        CLI_ENTRY,
        'verify-signature',
        signed.paymentSignatureHeader,
        '--network',
        'eip155:2368',
        '--pay-to',
        PAY_TO,
        '--price-usd',
        '0.005',
        '--now',
        String(FIXED_NOW_SEC + 10),
        '--format',
        'json',
      ],
      { cwd: ROOT_DIR, encoding: 'utf8', timeout: 15_000 },
    );
    expect(okRun.status).toBe(0);
    const parsed = JSON.parse(okRun.stdout);
    expect(parsed.valid).toBe(true);
    expect(parsed.recoveredSigner.toLowerCase()).toBe(signed.from.toLowerCase());

    const failRun = spawnSync(
      TSX_BIN,
      [
        CLI_ENTRY,
        'verify-signature',
        signed.paymentSignatureHeader,
        '--network',
        'eip155:2368',
        '--price-usd',
        '0.99',
        '--now',
        String(FIXED_NOW_SEC + 10),
      ],
      { cwd: ROOT_DIR, encoding: 'utf8', timeout: 15_000 },
    );
    expect(failRun.status).toBe(1);
    expect(failRun.stdout).toMatch(/AMOUNT_MISMATCH/);
  });
});
