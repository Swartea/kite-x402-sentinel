import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Hex } from 'viem';
import { KITE_NETWORKS } from '../src/kite/networks.js';
import type { X402AcceptOption } from '../src/protocol/challenge.js';
import { BudgetPolicyError, KiteBudgetGuard } from '../src/wallet/budget-guard.js';
import { FileSpendStore } from '../src/wallet/spend-store.js';

const PAY_TO = '0x3333333333333333333333333333333333333333' as const;

function makeOption(amountAtomic: bigint): X402AcceptOption {
  const cfg = KITE_NETWORKS['eip155:2368'];
  return {
    scheme: 'exact',
    network: 'eip155:2368',
    asset: cfg.settlementAsset.address,
    amountAtomic,
    amountUsd: (Number(amountAtomic) / 1e18).toString(),
    payTo: PAY_TO,
    maxTimeoutSeconds: 120,
    extra: { name: cfg.settlementAsset.eip712Name, version: cfg.settlementAsset.eip712Version },
  };
}

describe('FileSpendStore persistent budget & nonce tracking', () => {
  it('persists rolling 24h spend and used nonces across separate KiteBudgetGuard instances', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kite-sentinel-store-'));
    const stateFile = path.join(tmpDir, 'budget-state.json');

    try {
      const now = 1_750_000_000_000;
      const fixedNonce = `0x${'cd'.repeat(32)}` as Hex;

      const guardA = new KiteBudgetGuard(
        { allowedNetworks: ['eip155:2368'], maxPerRequestUsd: '0.05', maxDailyUsd: '0.07' },
        () => now,
        new FileSpendStore(stateFile),
      );
      await guardA.authorizePayment(makeOption(50_000_000_000_000_000n), { nonce: fixedNonce });

      // Simulate a brand-new process reading the same state file
      const guardB = new KiteBudgetGuard(
        { allowedNetworks: ['eip155:2368'], maxPerRequestUsd: '0.05', maxDailyUsd: '0.07' },
        () => now + 60_000,
        new FileSpendStore(stateFile),
      );

      expect(guardB.getRollingDailySpendAtomic('eip155:2368')).toBe(50_000_000_000_000_000n);

      // Replaying the persisted nonce fails
      await expect(
        guardB.authorizePayment(makeOption(10_000_000_000_000_000n), { nonce: fixedNonce }),
      ).rejects.toMatchObject({ code: 'REPLAYED_NONCE' });

      // Exceeding persisted daily cap (0.05 + 0.03 > 0.07) fails
      await expect(guardB.authorizePayment(makeOption(30_000_000_000_000_000n))).rejects.toBeInstanceOf(
        BudgetPolicyError,
      );

      // Remaining budget (0.02 <= 0.07 - 0.05) succeeds
      const ok = await guardB.authorizePayment(makeOption(20_000_000_000_000_000n));
      expect(ok.signatureVerifiedLocally).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('rejects corrupted state files explicitly instead of silently resetting caps', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kite-sentinel-corrupt-'));
    const stateFile = path.join(tmpDir, 'corrupt.json');
    try {
      fs.writeFileSync(stateFile, '{not-valid-json', 'utf8');
      const store = new FileSpendStore(stateFile);
      expect(() => store.getRecords(0)).toThrow(/Corrupted spend state file/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
