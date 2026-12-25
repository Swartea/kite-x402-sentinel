import {
  createPublicClient,
  http,
  isAddress,
  parseAbi,
  parseEventLogs,
  type Address,
  type Hex,
  type PublicClient,
} from 'viem';
import {
  atomicUnitsToUsdString,
  getKiteNetworkConfig,
  KITE_NETWORKS,
  normalizeKiteNetwork,
  usdToAtomicUnits,
  type KiteNetworkId,
} from '../kite/networks.js';

export const DEFAULT_MAX_PAYMENT_RESPONSE_HEADER_LENGTH = 16_384;

const TX_HASH_REGEX = /^0x[0-9a-fA-F]{64}$/;
const ERC20_TRANSFER_ABI = parseAbi([
  'event Transfer(address indexed from, address indexed to, uint256 value)',
]);

export interface ParsedPaymentResponse {
  settled: boolean;
  status: 'settled' | 'accepted' | 'pending' | 'failed';
  network: KiteNetworkId;
  txHash?: Hex;
  explorerUrl?: string;
  payer?: Address;
  payTo?: Address;
  errorReason?: string;
}

export interface PaymentResponseIssue {
  severity: 'error' | 'warning';
  code: string;
  message: string;
}

export interface PaymentResponseAuditOptions {
  expectedNetwork?: KiteNetworkId;
  expectedPayer?: Address;
  expectedPayTo?: Address;
  requireTxHash?: boolean;
  maxHeaderLength?: number;
}

export interface PaymentResponseAuditResult {
  valid: boolean;
  receipt?: ParsedPaymentResponse;
  issues: PaymentResponseIssue[];
}

export interface VerifySettlementRpcOptions {
  network: KiteNetworkId;
  txHash: Hex;
  rpcUrl?: string;
  expectedPayer?: Address;
  expectedPayTo?: Address;
  expectedPriceUsd?: string | number;
  timeoutMs?: number;
  client?: PublicClient;
}

export interface OnChainSettlementVerification {
  verified: boolean;
  network: KiteNetworkId;
  txHash: Hex;
  explorerUrl: string;
  observedChainId: number;
  txStatus?: 'success' | 'reverted';
  blockNumber?: string;
  matchedTransfer?: {
    tokenAddress: Address;
    tokenSymbol: string;
    from: Address;
    to: Address;
    valueAtomic: string;
    valueUsd: string;
  };
  issues: PaymentResponseIssue[];
}

/**
 * Decodes and audits a Base64-encoded x402 PAYMENT-RESPONSE settlement header
 * against Kite Chain network, transaction hash, and participant rules.
 */
export function parseAndAuditPaymentResponse(
  headerValue: string,
  options: PaymentResponseAuditOptions = {},
): PaymentResponseAuditResult {
  if (options.expectedPayer !== undefined && !isAddress(options.expectedPayer)) {
    throw new Error(`Invalid expectedPayer address: "${options.expectedPayer}"`);
  }
  if (options.expectedPayTo !== undefined && !isAddress(options.expectedPayTo)) {
    throw new Error(`Invalid expectedPayTo address: "${options.expectedPayTo}"`);
  }

  const maxHeaderLength = options.maxHeaderLength ?? DEFAULT_MAX_PAYMENT_RESPONSE_HEADER_LENGTH;
  const trimmed = headerValue.trim();
  if (!trimmed) {
    return {
      valid: false,
      issues: [{ severity: 'error', code: 'EMPTY_HEADER', message: 'PAYMENT-RESPONSE header is empty' }],
    };
  }
  if (trimmed.length > maxHeaderLength) {
    return {
      valid: false,
      issues: [
        {
          severity: 'error',
          code: 'HEADER_TOO_LARGE',
          message: `PAYMENT-RESPONSE header length (${trimmed.length}) exceeds maximum ${maxHeaderLength} characters`,
        },
      ],
    };
  }

  let decodedJson: unknown;
  try {
    if (!/^[A-Za-z0-9+/=\s_-]+$/.test(trimmed)) {
      throw new Error('Header contains invalid base64 characters');
    }
    const rawBytes = Buffer.from(trimmed, 'base64');
    const utf8Text = new TextDecoder('utf-8', { fatal: true }).decode(rawBytes);
    decodedJson = JSON.parse(utf8Text);
  } catch (error) {
    return {
      valid: false,
      issues: [
        {
          severity: 'error',
          code: 'INVALID_BASE64_JSON',
          message: `Could not decode PAYMENT-RESPONSE header as Base64 UTF-8 JSON: ${
            error instanceof Error ? error.message : String(error)
          }`,
        },
      ],
    };
  }

  if (typeof decodedJson !== 'object' || decodedJson === null || Array.isArray(decodedJson)) {
    return {
      valid: false,
      issues: [
        {
          severity: 'error',
          code: 'INVALID_PAYLOAD',
          message: 'Decoded PAYMENT-RESPONSE payload must be a JSON object',
        },
      ],
    };
  }

  const obj = decodedJson as Record<string, unknown>;
  const issues: PaymentResponseIssue[] = [];

  const rawNetwork = typeof obj.network === 'string' ? obj.network : '';
  const normalizedNetwork = normalizeKiteNetwork(rawNetwork);
  if (!normalizedNetwork) {
    issues.push({
      severity: 'error',
      code: 'UNSUPPORTED_NETWORK',
      message: `PAYMENT-RESPONSE network "${rawNetwork}" is not a supported Kite network (eip155:2368 or eip155:2366)`,
    });
    return { valid: false, issues };
  }

  if (options.expectedNetwork && normalizedNetwork !== options.expectedNetwork) {
    issues.push({
      severity: 'error',
      code: 'NETWORK_MISMATCH',
      message: `PAYMENT-RESPONSE network "${normalizedNetwork}" does not match expected "${options.expectedNetwork}"`,
    });
  }

  const networkCfg = getKiteNetworkConfig(normalizedNetwork);

  // Determine settlement status from standard x402 fields (`success` boolean and/or `status` string)
  let status: ParsedPaymentResponse['status'] = 'settled';
  if (typeof obj.status === 'string') {
    const s = obj.status.trim().toLowerCase();
    if (s === 'settled' || s === 'confirmed') status = 'settled';
    else if (s === 'accepted') status = 'accepted';
    else if (s === 'pending') status = 'pending';
    else if (s === 'failed' || s === 'error' || s === 'rejected') status = 'failed';
    else {
      issues.push({
        severity: 'error',
        code: 'INVALID_STATUS',
        message: `Unsupported PAYMENT-RESPONSE status "${obj.status}"`,
      });
    }
  } else if (typeof obj.success === 'boolean') {
    status = obj.success ? 'settled' : 'failed';
  } else {
    issues.push({
      severity: 'error',
      code: 'MISSING_STATUS',
      message: 'PAYMENT-RESPONSE must include boolean "success" or string "status"',
    });
  }

  if (obj.success === false) {
    status = 'failed';
  }

  const errorReason =
    typeof obj.errorReason === 'string'
      ? obj.errorReason
      : typeof obj.error === 'string'
        ? obj.error
        : undefined;

  if (status === 'failed') {
    issues.push({
      severity: 'error',
      code: 'SETTLEMENT_FAILED',
      message: `Facilitator reported failed settlement${errorReason ? `: ${errorReason}` : ''}`,
    });
  }

  const rawTx =
    typeof obj.transaction === 'string'
      ? obj.transaction.trim()
      : typeof obj.txHash === 'string'
        ? obj.txHash.trim()
        : typeof obj.transactionHash === 'string'
          ? obj.transactionHash.trim()
          : '';

  let txHash: Hex | undefined;
  let explorerUrl: string | undefined;
  if (rawTx) {
    if (!TX_HASH_REGEX.test(rawTx)) {
      issues.push({
        severity: 'error',
        code: 'INVALID_TX_HASH',
        message: `Settlement transaction hash "${rawTx}" must be a 32-byte hex string (0x + 64 hex chars)`,
      });
    } else {
      txHash = rawTx as Hex;
      explorerUrl = `${networkCfg.explorerUrl.replace(/\/+$/, '')}/tx/${txHash}`;
    }
  } else if (options.requireTxHash) {
    issues.push({
      severity: 'error',
      code: 'MISSING_TX_HASH',
      message: 'PAYMENT-RESPONSE does not contain an on-chain settlement transaction hash',
    });
  } else if (status === 'settled') {
    issues.push({
      severity: 'warning',
      code: 'MISSING_TX_HASH',
      message: 'PAYMENT-RESPONSE reports settled status without a transaction hash',
    });
  }

  let payer: Address | undefined;
  if (obj.payer !== undefined) {
    const rawPayer = typeof obj.payer === 'string' ? obj.payer.trim() : '';
    if (!isAddress(rawPayer)) {
      issues.push({
        severity: 'error',
        code: 'INVALID_PAYER',
        message: `PAYMENT-RESPONSE payer "${String(obj.payer)}" is not a valid EVM address`,
      });
    } else {
      payer = rawPayer as Address;
      if (options.expectedPayer && payer.toLowerCase() !== options.expectedPayer.toLowerCase()) {
        issues.push({
          severity: 'error',
          code: 'PAYER_MISMATCH',
          message: `PAYMENT-RESPONSE payer "${payer}" does not match expected payer "${options.expectedPayer}"`,
        });
      }
    }
  }

  const rawPayToField = obj.payTo ?? obj.recipient;
  let payTo: Address | undefined;
  if (rawPayToField !== undefined) {
    const rawPayTo = typeof rawPayToField === 'string' ? rawPayToField.trim() : '';
    if (!isAddress(rawPayTo)) {
      issues.push({
        severity: 'error',
        code: 'INVALID_PAY_TO',
        message: `PAYMENT-RESPONSE recipient "${String(rawPayToField)}" is not a valid EVM address`,
      });
    } else {
      payTo = rawPayTo as Address;
      if (options.expectedPayTo && payTo.toLowerCase() !== options.expectedPayTo.toLowerCase()) {
        issues.push({
          severity: 'error',
          code: 'PAY_TO_MISMATCH',
          message: `PAYMENT-RESPONSE recipient "${payTo}" does not match expected "${options.expectedPayTo}"`,
        });
      }
    }
  }

  const hasErrors = issues.some((i) => i.severity === 'error');
  const receipt: ParsedPaymentResponse = {
    settled: status === 'settled' && Boolean(txHash),
    status,
    network: normalizedNetwork,
    txHash,
    explorerUrl,
    payer,
    payTo,
    errorReason,
  };

  return {
    valid: !hasErrors,
    receipt,
    issues,
  };
}

/**
 * Performs read-only Kite Chain JSON-RPC verification of an x402 settlement transaction hash:
 * checks chainId, transaction receipt status, and ERC-20 Transfer logs on pieUSD / USDC.
 */
export async function verifySettlementOnKiteRpc(
  options: VerifySettlementRpcOptions,
): Promise<OnChainSettlementVerification> {
  if (!TX_HASH_REGEX.test(options.txHash)) {
    throw new Error(`Invalid transaction hash: "${options.txHash}"`);
  }
  if (options.expectedPayer !== undefined && !isAddress(options.expectedPayer)) {
    throw new Error(`Invalid expectedPayer address: "${options.expectedPayer}"`);
  }
  if (options.expectedPayTo !== undefined && !isAddress(options.expectedPayTo)) {
    throw new Error(`Invalid expectedPayTo address: "${options.expectedPayTo}"`);
  }

  const networkCfg = KITE_NETWORKS[options.network];
  const rpcUrl = options.rpcUrl ?? networkCfg.rpcUrl;
  const explorerUrl = `${networkCfg.explorerUrl.replace(/\/+$/, '')}/tx/${options.txHash}`;
  const issues: PaymentResponseIssue[] = [];

  const client =
    options.client ??
    createPublicClient({
      transport: http(rpcUrl, {
        timeout: options.timeoutMs ?? 10_000,
        retryCount: 0,
      }),
    });

  const observedChainId = await client.getChainId();
  if (observedChainId !== networkCfg.chainId) {
    issues.push({
      severity: 'error',
      code: 'CHAIN_ID_MISMATCH',
      message: `RPC chainId ${observedChainId} does not match ${networkCfg.name} (${networkCfg.chainId})`,
    });
  }

  let receipt: Awaited<ReturnType<PublicClient['getTransactionReceipt']>>;
  try {
    receipt = await client.getTransactionReceipt({ hash: options.txHash });
  } catch (error) {
    issues.push({
      severity: 'error',
      code: 'RECEIPT_NOT_FOUND',
      message: `Could not fetch transaction receipt for ${options.txHash}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    });
    return {
      verified: false,
      network: options.network,
      txHash: options.txHash,
      explorerUrl,
      observedChainId,
      issues,
    };
  }

  const txStatus: 'success' | 'reverted' = receipt.status === 'success' ? 'success' : 'reverted';
  if (txStatus !== 'success') {
    issues.push({
      severity: 'error',
      code: 'TX_REVERTED',
      message: `Transaction ${options.txHash} reverted on-chain (block #${receipt.blockNumber})`,
    });
  }

  const asset = networkCfg.settlementAsset;
  const tokenLogs = receipt.logs.filter(
    (log) => log.address.toLowerCase() === asset.address.toLowerCase(),
  );
  const decodedTransfers = parseEventLogs({
    abi: ERC20_TRANSFER_ABI,
    eventName: 'Transfer',
    logs: tokenLogs,
  });

  const expectedAtomic =
    options.expectedPriceUsd !== undefined
      ? usdToAtomicUnits(options.expectedPriceUsd, asset.decimals)
      : undefined;

  const matchingLog = decodedTransfers.find((entry) => {
    const fromMatches =
      !options.expectedPayer || entry.args.from.toLowerCase() === options.expectedPayer.toLowerCase();
    const toMatches =
      !options.expectedPayTo || entry.args.to.toLowerCase() === options.expectedPayTo.toLowerCase();
    const amountMatches = expectedAtomic === undefined || entry.args.value === expectedAtomic;
    return fromMatches && toMatches && amountMatches;
  });

  if (!matchingLog) {
    issues.push({
      severity: 'error',
      code: 'SETTLEMENT_TRANSFER_NOT_FOUND',
      message: `No matching ${asset.symbol} (${asset.address}) ERC-20 Transfer log found in transaction ${options.txHash}`,
    });
  }

  const matchedTransfer = matchingLog
    ? {
        tokenAddress: asset.address,
        tokenSymbol: asset.symbol,
        from: matchingLog.args.from,
        to: matchingLog.args.to,
        valueAtomic: matchingLog.args.value.toString(),
        valueUsd: atomicUnitsToUsdString(matchingLog.args.value, asset.decimals),
      }
    : undefined;

  const hasErrors = issues.some((i) => i.severity === 'error');
  return {
    verified: !hasErrors,
    network: options.network,
    txHash: options.txHash,
    explorerUrl,
    observedChainId,
    txStatus,
    blockNumber: receipt.blockNumber.toString(),
    matchedTransfer,
    issues,
  };
}
