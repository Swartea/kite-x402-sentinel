import { createPublicClient, http, isAddress, type Address, type PublicClient } from 'viem';

export type KiteNetworkId = 'eip155:2368' | 'eip155:2366';

export interface KiteAssetConfig {
  symbol: string;
  address: Address;
  decimals: number;
  eip712Name: string;
  eip712Version: string;
}

export interface KiteNetworkConfig {
  id: KiteNetworkId;
  chainId: number;
  name: string;
  isTestnet: boolean;
  rpcUrl: string;
  explorerUrl: string;
  facilitatorUrl: string;
  settlementAsset: KiteAssetConfig;
}

export const DEFAULT_FACILITATOR_URL = 'https://facilitator.pieverse.io/v2';

export const KITE_NETWORKS: Readonly<Record<KiteNetworkId, KiteNetworkConfig>> = Object.freeze({
  'eip155:2368': Object.freeze({
    id: 'eip155:2368',
    chainId: 2368,
    name: 'KiteAI Testnet',
    isTestnet: true,
    rpcUrl: 'https://rpc-testnet.gokite.ai/',
    explorerUrl: 'https://testnet.kitescan.ai',
    facilitatorUrl: DEFAULT_FACILITATOR_URL,
    settlementAsset: Object.freeze({
      symbol: 'pieUSD',
      address: '0x38129cf4CE5E183eFF248F42A7D345Bb1B47621A' as Address,
      decimals: 18,
      eip712Name: 'pieUSD',
      eip712Version: '1',
    }),
  }),
  'eip155:2366': Object.freeze({
    id: 'eip155:2366',
    chainId: 2366,
    name: 'KiteAI Mainnet',
    isTestnet: false,
    rpcUrl: 'https://rpc.gokite.ai/',
    explorerUrl: 'https://kitescan.ai',
    facilitatorUrl: DEFAULT_FACILITATOR_URL,
    settlementAsset: Object.freeze({
      symbol: 'USDC',
      address: '0x7aB6f3ed87C42eF0aDb67Ed95090f8bF5240149e' as Address,
      decimals: 6,
      eip712Name: 'USD Coin',
      eip712Version: '2',
    }),
  }),
});

export const NETWORK_ALIASES: Readonly<Record<string, KiteNetworkId>> = Object.freeze({
  'eip155:2368': 'eip155:2368',
  'kite-testnet': 'eip155:2368',
  '2368': 'eip155:2368',
  'eip155:2366': 'eip155:2366',
  'kite-mainnet': 'eip155:2366',
  '2366': 'eip155:2366',
});

export function normalizeKiteNetwork(input: string): KiteNetworkId | null {
  const key = input.trim().toLowerCase();
  if (!Object.prototype.hasOwnProperty.call(NETWORK_ALIASES, key)) {
    return null;
  }
  return NETWORK_ALIASES[key] ?? null;
}

export function getKiteNetworkConfig(network: string): KiteNetworkConfig {
  const normalized = normalizeKiteNetwork(network);
  if (!normalized) {
    throw new Error(
      `Unsupported Kite network "${network}". Expected eip155:2368 (KiteAI Testnet) or eip155:2366 (KiteAI Mainnet).`,
    );
  }
  return KITE_NETWORKS[normalized];
}

/**
 * Converts a decimal USD string or number (e.g. "0.005" or 0.01) into exact BigInt atomic units
 * without floating-point rounding drift.
 */
export function usdToAtomicUnits(usd: string | number, decimals: number): bigint {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 36) {
    throw new Error(`Invalid token decimals: ${decimals}`);
  }
  const raw = typeof usd === 'number' ? usd.toString() : usd.trim();
  if (!/^\d+(?:\.\d+)?$/.test(raw)) {
    throw new Error(`Invalid USD amount: "${raw}"`);
  }
  const [wholePart = '0', fracPart = ''] = raw.split('.');
  if (fracPart.length > decimals) {
    throw new Error(
      `USD amount "${raw}" has ${fracPart.length} fractional digits, exceeding token decimals (${decimals})`,
    );
  }
  const paddedFrac = fracPart.padEnd(decimals, '0');
  const combined = `${wholePart}${paddedFrac}`.replace(/^0+(?=\d)/, '');
  return BigInt(combined || '0');
}

/**
 * Formats exact BigInt atomic units into a trimmed decimal string.
 */
export function atomicUnitsToUsdString(atomic: bigint, decimals: number): string {
  if (atomic < 0n) {
    throw new Error('Atomic amount cannot be negative');
  }
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 36) {
    throw new Error(`Invalid token decimals: ${decimals}`);
  }
  if (decimals === 0) return atomic.toString();
  const str = atomic.toString().padStart(decimals + 1, '0');
  const whole = str.slice(0, -decimals);
  const frac = str.slice(-decimals).replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : whole;
}

const ERC20_METADATA_ABI = [
  {
    name: 'name',
    type: 'function',
    stateMutability: 'view',
    inputs: [],
    outputs: [{ type: 'string' }],
  },
  {
    name: 'decimals',
    type: 'function',
    stateMutability: 'view',
    inputs: [],
    outputs: [{ type: 'uint8' }],
  },
  {
    name: 'balanceOf',
    type: 'function',
    stateMutability: 'view',
    inputs: [{ name: 'account', type: 'address' }],
    outputs: [{ type: 'uint256' }],
  },
] as const;

export interface KiteRpcInspectionResult {
  network: KiteNetworkId;
  rpcUrl: string;
  expectedChainId: number;
  observedChainId: number;
  chainIdMatches: boolean;
  blockNumber: string;
  settlementAsset: {
    address: Address;
    expectedDecimals: number;
    observedDecimals?: number;
    observedName?: string;
    decimalsMatch?: boolean;
  };
  accountBalance?: {
    address: Address;
    atomic: string;
    formatted: string;
  };
  latencyMs: number;
  warnings: string[];
}

export interface InspectKiteRpcOptions {
  network: KiteNetworkId;
  rpcUrl?: string;
  accountAddress?: string;
  timeoutMs?: number;
  client?: PublicClient;
}

/**
 * Performs read-only JSON-RPC checks against KiteAI Testnet/Mainnet using viem:
 * verifies eth_chainId, latest block number, settlement token decimals/name, and optional balanceOf.
 */
export async function inspectKiteRpc(options: InspectKiteRpcOptions): Promise<KiteRpcInspectionResult> {
  const config = KITE_NETWORKS[options.network];
  const rpcUrl = options.rpcUrl ?? config.rpcUrl;
  const warnings: string[] = [];

  if (options.accountAddress && !isAddress(options.accountAddress)) {
    throw new Error(`Invalid EVM account address: "${options.accountAddress}"`);
  }

  const client =
    options.client ??
    createPublicClient({
      transport: http(rpcUrl, {
        timeout: options.timeoutMs ?? 10_000,
        retryCount: 0,
      }),
    });

  const startedAt = Date.now();
  const [observedChainId, blockNumber] = await Promise.all([
    client.getChainId(),
    client.getBlockNumber(),
  ]);

  let observedDecimals: number | undefined;
  let observedName: string | undefined;
  try {
    const [decimalsResult, nameResult] = await Promise.all([
      client.readContract({
        address: config.settlementAsset.address,
        abi: ERC20_METADATA_ABI,
        functionName: 'decimals',
      }),
      client.readContract({
        address: config.settlementAsset.address,
        abi: ERC20_METADATA_ABI,
        functionName: 'name',
      }),
    ]);
    observedDecimals = Number(decimalsResult);
    observedName = String(nameResult);
  } catch (error) {
    warnings.push(
      `Could not read ERC-20 metadata from ${config.settlementAsset.address}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }

  let accountBalance: KiteRpcInspectionResult['accountBalance'];
  if (options.accountAddress) {
    try {
      const bal = await client.readContract({
        address: config.settlementAsset.address,
        abi: ERC20_METADATA_ABI,
        functionName: 'balanceOf',
        args: [options.accountAddress as Address],
      });
      const decimals = observedDecimals ?? config.settlementAsset.decimals;
      accountBalance = {
        address: options.accountAddress as Address,
        atomic: bal.toString(),
        formatted: atomicUnitsToUsdString(bal, decimals),
      };
    } catch (error) {
      warnings.push(
        `Could not read balanceOf(${options.accountAddress}): ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  const chainIdMatches = observedChainId === config.chainId;
  if (!chainIdMatches) {
    warnings.push(
      `RPC chainId mismatch: expected ${config.chainId} (${config.name}), observed ${observedChainId}`,
    );
  }

  const decimalsMatch =
    observedDecimals !== undefined ? observedDecimals === config.settlementAsset.decimals : undefined;
  if (decimalsMatch === false) {
    warnings.push(
      `Settlement token decimals mismatch: expected ${config.settlementAsset.decimals}, observed ${observedDecimals}`,
    );
  }

  return {
    network: config.id,
    rpcUrl,
    expectedChainId: config.chainId,
    observedChainId,
    chainIdMatches,
    blockNumber: blockNumber.toString(),
    settlementAsset: {
      address: config.settlementAsset.address,
      expectedDecimals: config.settlementAsset.decimals,
      observedDecimals,
      observedName,
      decimalsMatch,
    },
    accountBalance,
    latencyMs: Date.now() - startedAt,
    warnings,
  };
}
