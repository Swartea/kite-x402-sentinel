import { describe, expect, it } from 'vitest';
import type { PublicClient } from 'viem';
import {
  KITE_NETWORKS,
  atomicUnitsToUsdString,
  getKiteNetworkConfig,
  inspectKiteRpc,
  normalizeKiteNetwork,
  usdToAtomicUnits,
} from '../src/kite/networks.js';

describe('Kite networks and exact atomic amount math', () => {
  it('normalizes Kite Testnet and Mainnet aliases', () => {
    expect(normalizeKiteNetwork('eip155:2368')).toBe('eip155:2368');
    expect(normalizeKiteNetwork('kite-testnet')).toBe('eip155:2368');
    expect(normalizeKiteNetwork('2366')).toBe('eip155:2366');
    expect(normalizeKiteNetwork('eip155:1')).toBeNull();
    expect(normalizeKiteNetwork('constructor')).toBeNull();
  });

  it('converts USD amounts to exact BigInt atomic units without floating drift', () => {
    expect(usdToAtomicUnits('0.005', 18)).toBe(5_000_000_000_000_000n);
    expect(usdToAtomicUnits('0.005', 6)).toBe(5_000n);
    expect(usdToAtomicUnits('1.25', 6)).toBe(1_250_000n);
    expect(atomicUnitsToUsdString(5_000_000_000_000_000n, 18)).toBe('0.005');
    expect(atomicUnitsToUsdString(1_000_000n, 6)).toBe('1');
  });

  it('rejects unrepresentable fractional precision or invalid inputs', () => {
    expect(() => usdToAtomicUnits('0.0000001', 6)).toThrow(/exceeding token decimals/);
    expect(() => usdToAtomicUnits('-1', 6)).toThrow(/Invalid USD amount/);
    expect(() => getKiteNetworkConfig('eip155:8453')).toThrow(/Unsupported Kite network/);
  });

  it('inspects Kite RPC chainId, settlement asset metadata, and optional balanceOf', async () => {
    const mockClient = {
      getChainId: async () => 2368,
      getBlockNumber: async () => 123456n,
      readContract: async ({ functionName }: { functionName: string }) => {
        if (functionName === 'decimals') return 18;
        if (functionName === 'name') return 'pieUSD';
        if (functionName === 'balanceOf') return 25_000_000_000_000_000_000n;
        throw new Error(`Unexpected function ${functionName}`);
      },
    } as unknown as PublicClient;

    const result = await inspectKiteRpc({
      network: 'eip155:2368',
      accountAddress: '0x1111111111111111111111111111111111111111',
      client: mockClient,
    });

    expect(result.chainIdMatches).toBe(true);
    expect(result.blockNumber).toBe('123456');
    expect(result.settlementAsset.address).toBe(KITE_NETWORKS['eip155:2368'].settlementAsset.address);
    expect(result.settlementAsset.decimalsMatch).toBe(true);
    expect(result.accountBalance?.formatted).toBe('25');
    expect(result.warnings).toHaveLength(0);
  });
});
