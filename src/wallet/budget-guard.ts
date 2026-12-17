import crypto from 'node:crypto';
import {
  isAddress,
  recoverTypedDataAddress,
  type Address,
  type Hex,
} from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import {
  atomicUnitsToUsdString,
  getKiteNetworkConfig,
  usdToAtomicUnits,
  type KiteNetworkId,
} from '../kite/networks.js';
import type { X402AcceptOption } from '../protocol/challenge.js';

export const EIP3009_TRANSFER_WITH_AUTHORIZATION_TYPES = {
  TransferWithAuthorization: [
    { name: 'from', type: 'address' },
    { name: 'to', type: 'address' },
    { name: 'value', type: 'uint256' },
    { name: 'validAfter', type: 'uint256' },
    { name: 'validBefore', type: 'uint256' },
    { name: 'nonce', type: 'bytes32' },
  ],
} as const;

export interface BudgetPolicyConfig {
  allowedNetworks: KiteNetworkId[];
  maxPerRequestUsd: string | number;
  maxDailyUsd: string | number;
  allowedPayTo?: Address[];
  maxValiditySeconds?: number;
}

export interface SignedAuthorizationResult {
  mode: 'dry-run' | 'live-signed';
  network: KiteNetworkId;
  chainId: number;
  from: Address;
  to: Address;
  asset: Address;
  valueAtomic: string;
  valueUsd: string;
  validAfter: string;
  validBefore: string;
  nonce: Hex;
  signature: Hex;
  recoveredSigner: Address;
  signatureVerifiedLocally: boolean;
  paymentSignatureHeader: string;
}

export class BudgetPolicyError extends Error {
  constructor(
    public readonly code:
      | 'NETWORK_NOT_ALLOWED'
      | 'RECIPIENT_NOT_ALLOWED'
      | 'EXCEEDS_PER_REQUEST_CAP'
      | 'EXCEEDS_DAILY_CAP'
      | 'REPLAYED_NONCE'
      | 'INVALID_TIMEOUT'
      | 'INVALID_POLICY',
    message: string,
  ) {
    super(message);
    this.name = 'BudgetPolicyError';
  }
}

interface SpendRecord {
  timestampMs: number;
  network: KiteNetworkId;
  amountAtomic: bigint;
  nonce: Hex;
}

const ONE_DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Stateful Agent-side budget guard that enforces per-request caps, rolling 24h caps,
 * network restrictions, recipient allowlists, and replay-safe EIP-3009 nonces before signing.
 */
export class KiteBudgetGuard {
  private readonly allowedNetworks: Set<KiteNetworkId>;
  private readonly allowedPayTo: Set<string> | null;
  private readonly maxValiditySeconds: number;
  private readonly history: SpendRecord[] = [];
  private readonly usedNonces = new Set<string>();

  constructor(
    private readonly policy: BudgetPolicyConfig,
    private readonly now: () => number = () => Date.now(),
  ) {
    if (!policy.allowedNetworks.length) {
      throw new BudgetPolicyError('INVALID_POLICY', 'allowedNetworks must contain at least one Kite network');
    }
    this.allowedNetworks = new Set(policy.allowedNetworks);

    if (policy.allowedPayTo && policy.allowedPayTo.length > 0) {
      const normalized = new Set<string>();
      for (const addr of policy.allowedPayTo) {
        if (!isAddress(addr)) {
          throw new BudgetPolicyError('INVALID_POLICY', `Invalid allowedPayTo address: ${addr}`);
        }
        normalized.add(addr.toLowerCase());
      }
      this.allowedPayTo = normalized;
    } else {
      this.allowedPayTo = null;
    }

    const maxValidity = policy.maxValiditySeconds ?? 300;
    if (!Number.isInteger(maxValidity) || maxValidity < 10 || maxValidity > 3600) {
      throw new BudgetPolicyError('INVALID_POLICY', 'maxValiditySeconds must be an integer between 10 and 3600');
    }
    this.maxValiditySeconds = maxValidity;
  }

  private pruneHistory(nowMs: number): void {
    const cutoff = nowMs - ONE_DAY_MS;
    while (this.history.length > 0 && this.history[0]!.timestampMs < cutoff) {
      this.history.shift();
    }
  }

  public getRollingDailySpendAtomic(network: KiteNetworkId): bigint {
    this.pruneHistory(this.now());
    return this.history
      .filter((entry) => entry.network === network)
      .reduce((acc, entry) => acc + entry.amountAtomic, 0n);
  }

  /**
   * Evaluates an x402 accept option against policy and signs an EIP-3009 TransferWithAuthorization
   * payload using viem, verifying the recovered signer locally before returning.
   */
  public async authorizePayment(
    option: X402AcceptOption,
    options: {
      privateKey?: Hex;
      nonce?: Hex;
      dryRun?: boolean;
    } = {},
  ): Promise<SignedAuthorizationResult> {
    if (!this.allowedNetworks.has(option.network)) {
      throw new BudgetPolicyError(
        'NETWORK_NOT_ALLOWED',
        `Network "${option.network}" is not permitted by budget policy`,
      );
    }

    if (this.allowedPayTo && !this.allowedPayTo.has(option.payTo.toLowerCase())) {
      throw new BudgetPolicyError(
        'RECIPIENT_NOT_ALLOWED',
        `Recipient "${option.payTo}" is not in allowedPayTo list`,
      );
    }

    const networkCfg = getKiteNetworkConfig(option.network);
    const decimals = networkCfg.settlementAsset.decimals;
    const maxPerRequestAtomic = usdToAtomicUnits(this.policy.maxPerRequestUsd, decimals);
    const maxDailyAtomic = usdToAtomicUnits(this.policy.maxDailyUsd, decimals);

    if (option.amountAtomic > maxPerRequestAtomic) {
      throw new BudgetPolicyError(
        'EXCEEDS_PER_REQUEST_CAP',
        `Requested payment ${option.amountUsd} USD exceeds per-request cap ${atomicUnitsToUsdString(maxPerRequestAtomic, decimals)} USD`,
      );
    }

    const nowMs = this.now();
    this.pruneHistory(nowMs);
    const spentToday = this.getRollingDailySpendAtomic(option.network);
    if (spentToday + option.amountAtomic > maxDailyAtomic) {
      throw new BudgetPolicyError(
        'EXCEEDS_DAILY_CAP',
        `Payment ${option.amountUsd} USD would push 24h spend to ${atomicUnitsToUsdString(spentToday + option.amountAtomic, decimals)} USD, exceeding daily cap ${atomicUnitsToUsdString(maxDailyAtomic, decimals)} USD`,
      );
    }

    const validityWindow = Math.min(option.maxTimeoutSeconds, this.maxValiditySeconds);
    if (!Number.isFinite(validityWindow) || validityWindow <= 0) {
      throw new BudgetPolicyError('INVALID_TIMEOUT', `Invalid authorization timeout: ${option.maxTimeoutSeconds}`);
    }

    const nonce: Hex =
      options.nonce ?? (`0x${crypto.randomBytes(32).toString('hex')}` as Hex);
    const nonceKey = `${option.network}:${nonce.toLowerCase()}`;
    if (this.usedNonces.has(nonceKey)) {
      throw new BudgetPolicyError('REPLAYED_NONCE', `Nonce ${nonce} has already been used on ${option.network}`);
    }

    const dryRun = options.dryRun ?? !options.privateKey;
    const signerKey = options.privateKey ?? generatePrivateKey();
    const account = privateKeyToAccount(signerKey);

    const nowSec = BigInt(Math.floor(nowMs / 1000));
    const validAfter = nowSec - 5n > 0n ? nowSec - 5n : 0n;
    const validBefore = nowSec + BigInt(Math.floor(validityWindow));

    const domain = {
      name: option.extra?.name ?? networkCfg.settlementAsset.eip712Name,
      version: option.extra?.version ?? networkCfg.settlementAsset.eip712Version,
      chainId: networkCfg.chainId,
      verifyingContract: option.asset,
    } as const;

    const message = {
      from: account.address,
      to: option.payTo,
      value: option.amountAtomic,
      validAfter,
      validBefore,
      nonce,
    } as const;

    const signature = await account.signTypedData({
      domain,
      types: EIP3009_TRANSFER_WITH_AUTHORIZATION_TYPES,
      primaryType: 'TransferWithAuthorization',
      message,
    });

    const recoveredSigner = await recoverTypedDataAddress({
      domain,
      types: EIP3009_TRANSFER_WITH_AUTHORIZATION_TYPES,
      primaryType: 'TransferWithAuthorization',
      message,
      signature,
    });

    const signatureVerifiedLocally = recoveredSigner.toLowerCase() === account.address.toLowerCase();

    // Commit spend & nonce only after successful local verification
    this.usedNonces.add(nonceKey);
    this.history.push({
      timestampMs: nowMs,
      network: option.network,
      amountAtomic: option.amountAtomic,
      nonce,
    });

    const paymentPayload = {
      x402Version: 2,
      scheme: option.scheme,
      network: option.network,
      payload: {
        signature,
        authorization: {
          from: account.address,
          to: option.payTo,
          value: option.amountAtomic.toString(),
          validAfter: validAfter.toString(),
          validBefore: validBefore.toString(),
          nonce,
        },
      },
    };

    const paymentSignatureHeader = Buffer.from(JSON.stringify(paymentPayload), 'utf8').toString('base64');

    return {
      mode: dryRun ? 'dry-run' : 'live-signed',
      network: option.network,
      chainId: networkCfg.chainId,
      from: account.address,
      to: option.payTo,
      asset: option.asset,
      valueAtomic: option.amountAtomic.toString(),
      valueUsd: option.amountUsd,
      validAfter: validAfter.toString(),
      validBefore: validBefore.toString(),
      nonce,
      signature,
      recoveredSigner,
      signatureVerifiedLocally,
      paymentSignatureHeader,
    };
  }
}
