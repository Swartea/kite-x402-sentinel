import { describe, expect, it } from 'vitest';
import type { Hex } from 'viem';
import { KITE_NETWORKS } from '../src/kite/networks.js';
import type { X402AcceptOption } from '../src/protocol/challenge.js';
import { BudgetPolicyError, KiteBudgetGuard } from '../src/wallet/budget-guard.js';

const PAY_TO = '0x3333333333333333333333333333333333333333' as const;
const OTHER_PAY_TO = '0x4444444444444444444444444444444444444444' as const;

function makeOption(amountAtomic: bigint, payTo: `0x${string}` = PAY_TO): X402AcceptOption {
  const cfg = KITE_NETWORKS['eip155:2368'];
  return {
    scheme: 'exact',
    network: 'eip155:2368',
    asset: cfg.settlementAsset.address,
    amountAtomic,
    amountUsd: (Number(amountAtomic) / 1e18).toString(),
    payTo,
    maxTimeoutSeconds: 120,
    extra: { name: cfg.settlementAsset.eip712Name, version: cfg.settlementAsset.eip712Version },
  };
}

describe('KiteBudgetGuard & EIP-3009 authorization', () => {
  it('signs and locally verifies an EIP-3009 TransferWithAuthorization payload', async () => {
    const guard = new KiteBudgetGuard({
      allowedNetworks: ['eip155:2368'],
      maxPerRequestUsd: '0.05',
      maxDailyUsd: '0.10',
      allowedPayTo: [PAY_TO],
    });

    const signed = await guard.authorizePayment(makeOption(10_000_000_000_000_000n), { dryRun: true });
    expect(signed.mode).toBe('dry-run');
    expect(signed.chainId).toBe(2368);
    expect(signed.signatureVerifiedLocally).toBe(true);
    expect(signed.recoveredSigner.toLowerCase()).toBe(signed.from.toLowerCase());

    const decodedHeader = JSON.parse(
      Buffer.from(signed.paymentSignatureHeader, 'base64').toString('utf8'),
    );
    expect(decodedHeader.x402Version).toBe(2);
    expect(decodedHeader.network).toBe('eip155:2368');
    expect(decodedHeader.payload.authorization.to).toBe(PAY_TO);
  });

  it('enforces per-request cap, rolling 24h cap, recipient allowlist, and nonce replay', async () => {
    let fakeNow = 1_700_000_000_000;
    const guard = new KiteBudgetGuard(
      {
        allowedNetworks: ['eip155:2368'],
        maxPerRequestUsd: '0.05',
        maxDailyUsd: '0.08',
        allowedPayTo: [PAY_TO],
      },
      () => fakeNow,
    );

    // Exceeds per-request cap (0.06 > 0.05)
    await expect(guard.authorizePayment(makeOption(60_000_000_000_000_000n))).rejects.toMatchObject({
      name: 'BudgetPolicyError',
      code: 'EXCEEDS_PER_REQUEST_CAP',
    });

    // Recipient not in allowlist
    await expect(
      guard.authorizePayment(makeOption(10_000_000_000_000_000n, OTHER_PAY_TO)),
    ).rejects.toMatchObject({
      code: 'RECIPIENT_NOT_ALLOWED',
    });

    // First valid authorization (0.05 USD) with fixed nonce
    const fixedNonce = `0x${'ab'.repeat(32)}` as Hex;
    await guard.authorizePayment(makeOption(50_000_000_000_000_000n), { nonce: fixedNonce });

    // Replaying the same nonce is rejected
    await expect(
      guard.authorizePayment(makeOption(10_000_000_000_000_000n), { nonce: fixedNonce }),
    ).rejects.toBeInstanceOf(BudgetPolicyError);

    // Second authorization (0.04 USD) would exceed daily cap (0.05 + 0.04 > 0.08)
    await expect(guard.authorizePayment(makeOption(40_000_000_000_000_000n))).rejects.toMatchObject({
      code: 'EXCEEDS_DAILY_CAP',
    });

    // Advance clock > 24h -> rolling window resets, 0.04 USD succeeds
    fakeNow += 24 * 60 * 60 * 1000 + 1000;
    const afterReset = await guard.authorizePayment(makeOption(40_000_000_000_000_000n));
    expect(afterReset.signatureVerifiedLocally).toBe(true);
  });
});
