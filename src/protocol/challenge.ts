import { isAddress, type Address } from 'viem';
import {
  atomicUnitsToUsdString,
  getKiteNetworkConfig,
  normalizeKiteNetwork,
  usdToAtomicUnits,
  type KiteNetworkId,
} from '../kite/networks.js';

export interface X402AcceptOption {
  scheme: string;
  network: KiteNetworkId;
  asset: Address;
  amountAtomic: bigint;
  amountUsd: string;
  payTo: Address;
  maxTimeoutSeconds: number;
  resource?: string;
  description?: string;
  extra?: {
    name?: string;
    version?: string;
  };
}

export interface ParsedX402Challenge {
  x402Version: number;
  accepts: X402AcceptOption[];
  error?: string;
}

export interface ChallengeAuditIssue {
  severity: 'error' | 'warning';
  code: string;
  message: string;
}

export interface ChallengeAuditResult {
  valid: boolean;
  challenge?: ParsedX402Challenge;
  issues: ChallengeAuditIssue[];
}

export interface ChallengeAuditOptions {
  expectedNetwork?: KiteNetworkId;
  expectedPriceUsd?: string | number;
}

/**
 * Decodes and validates a Base64-encoded x402 PAYMENT-REQUIRED header against KiteAI rules.
 */
export function parseAndAuditChallenge(
  headerValue: string,
  options: ChallengeAuditOptions = {},
): ChallengeAuditResult {
  const trimmed = headerValue.trim();
  if (!trimmed) {
    return {
      valid: false,
      issues: [{ severity: 'error', code: 'EMPTY_HEADER', message: 'PAYMENT-REQUIRED header is empty' }],
    };
  }

  let decodedJson: unknown;
  try {
    // Reject non-base64 characters before decoding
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
          message: `Could not decode PAYMENT-REQUIRED header as Base64 UTF-8 JSON: ${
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
        { severity: 'error', code: 'INVALID_PAYLOAD', message: 'Decoded x402 challenge must be a JSON object' },
      ],
    };
  }

  const obj = decodedJson as Record<string, unknown>;
  const issues: ChallengeAuditIssue[] = [];

  const version = obj.x402Version;
  if (version !== 1 && version !== 2) {
    issues.push({
      severity: 'error',
      code: 'UNSUPPORTED_VERSION',
      message: `Unsupported x402Version "${String(version)}". Expected 1 or 2.`,
    });
  }

  if (!Array.isArray(obj.accepts) || obj.accepts.length === 0) {
    issues.push({
      severity: 'error',
      code: 'EMPTY_ACCEPTS',
      message: 'x402 challenge must include a non-empty "accepts" array',
    });
    return { valid: false, issues };
  }

  const accepts: X402AcceptOption[] = [];

  obj.accepts.forEach((rawItem, idx) => {
    const prefix = `accepts[${idx}]`;
    if (typeof rawItem !== 'object' || rawItem === null || Array.isArray(rawItem)) {
      issues.push({
        severity: 'error',
        code: 'INVALID_ACCEPT_ENTRY',
        message: `${prefix} must be an object`,
      });
      return;
    }

    const item = rawItem as Record<string, unknown>;
    const scheme = typeof item.scheme === 'string' ? item.scheme.trim() : '';
    if (scheme !== 'exact') {
      issues.push({
        severity: 'error',
        code: 'UNSUPPORTED_SCHEME',
        message: `${prefix}.scheme "${scheme}" is not supported (expected "exact")`,
      });
    }

    const rawNetwork = typeof item.network === 'string' ? item.network : '';
    const normalizedNetwork = normalizeKiteNetwork(rawNetwork);
    if (!normalizedNetwork) {
      issues.push({
        severity: 'error',
        code: 'UNSUPPORTED_NETWORK',
        message: `${prefix}.network "${rawNetwork}" is not a supported KiteAI network (eip155:2368 or eip155:2366)`,
      });
      return;
    }

    if (options.expectedNetwork && normalizedNetwork !== options.expectedNetwork) {
      issues.push({
        severity: 'error',
        code: 'NETWORK_MISMATCH',
        message: `${prefix}.network "${normalizedNetwork}" does not match expected network "${options.expectedNetwork}"`,
      });
    }

    const networkCfg = getKiteNetworkConfig(normalizedNetwork);
    const rawAsset = typeof item.asset === 'string' ? item.asset.trim() : '';
    if (!isAddress(rawAsset)) {
      issues.push({
        severity: 'error',
        code: 'INVALID_ASSET',
        message: `${prefix}.asset "${rawAsset}" is not a valid EVM token address`,
      });
      return;
    }

    if (rawAsset.toLowerCase() !== networkCfg.settlementAsset.address.toLowerCase()) {
      issues.push({
        severity: 'error',
        code: 'UNEXPECTED_ASSET',
        message: `${prefix}.asset "${rawAsset}" does not match ${networkCfg.name} settlement token ${networkCfg.settlementAsset.symbol} (${networkCfg.settlementAsset.address})`,
      });
    }

    const rawPayTo = typeof item.payTo === 'string' ? item.payTo.trim() : '';
    if (!isAddress(rawPayTo)) {
      issues.push({
        severity: 'error',
        code: 'INVALID_PAY_TO',
        message: `${prefix}.payTo "${rawPayTo}" is not a valid EVM address`,
      });
      return;
    }

    const rawAmount =
      typeof item.maxAmountRequired === 'string'
        ? item.maxAmountRequired.trim()
        : typeof item.amount === 'string'
          ? item.amount.trim()
          : '';
    if (!/^\d+$/.test(rawAmount) || BigInt(rawAmount) <= 0n) {
      issues.push({
        severity: 'error',
        code: 'INVALID_AMOUNT',
        message: `${prefix}.maxAmountRequired/amount "${rawAmount}" must be a positive integer string in atomic units`,
      });
      return;
    }

    const amountAtomic = BigInt(rawAmount);
    const amountUsd = atomicUnitsToUsdString(amountAtomic, networkCfg.settlementAsset.decimals);

    if (options.expectedPriceUsd !== undefined) {
      const expectedAtomic = usdToAtomicUnits(options.expectedPriceUsd, networkCfg.settlementAsset.decimals);
      if (amountAtomic !== expectedAtomic) {
        issues.push({
          severity: 'error',
          code: 'PRICE_MISMATCH',
          message: `${prefix} charges ${amountUsd} USD (${amountAtomic} atomic), which differs from manifest price ${options.expectedPriceUsd} USD (${expectedAtomic} atomic)`,
        });
      }
    }

    const timeout = Number(item.maxTimeoutSeconds ?? 60);
    if (!Number.isFinite(timeout) || timeout <= 0 || timeout > 3600) {
      issues.push({
        severity: 'warning',
        code: 'UNUSUAL_TIMEOUT',
        message: `${prefix}.maxTimeoutSeconds (${String(item.maxTimeoutSeconds)}) is outside recommended 1–3600s range`,
      });
    }

    let extra: X402AcceptOption['extra'];
    if (item.extra !== undefined) {
      if (typeof item.extra !== 'object' || item.extra === null || Array.isArray(item.extra)) {
        issues.push({
          severity: 'error',
          code: 'INVALID_EXTRA',
          message: `${prefix}.extra must be an object when present`,
        });
      } else {
        const extraObj = item.extra as Record<string, unknown>;
        extra = {
          name: typeof extraObj.name === 'string' ? extraObj.name : undefined,
          version: typeof extraObj.version === 'string' ? extraObj.version : undefined,
        };
        if (extra.name && extra.name !== networkCfg.settlementAsset.eip712Name) {
          issues.push({
            severity: 'error',
            code: 'EIP712_NAME_MISMATCH',
            message: `${prefix}.extra.name "${extra.name}" does not match ${networkCfg.name} EIP-712 domain "${networkCfg.settlementAsset.eip712Name}"`,
          });
        }
        if (extra.version && extra.version !== networkCfg.settlementAsset.eip712Version) {
          issues.push({
            severity: 'error',
            code: 'EIP712_VERSION_MISMATCH',
            message: `${prefix}.extra.version "${extra.version}" does not match ${networkCfg.name} EIP-712 version "${networkCfg.settlementAsset.eip712Version}"`,
          });
        }
      }
    }

    accepts.push({
      scheme,
      network: normalizedNetwork,
      asset: rawAsset as Address,
      amountAtomic,
      amountUsd,
      payTo: rawPayTo as Address,
      maxTimeoutSeconds: Number.isFinite(timeout) ? timeout : 60,
      resource: typeof item.resource === 'string' ? item.resource : undefined,
      description: typeof item.description === 'string' ? item.description : undefined,
      extra,
    });
  });

  const hasErrors = issues.some((issue) => issue.severity === 'error');
  return {
    valid: !hasErrors && accepts.length > 0,
    challenge:
      accepts.length > 0
        ? {
            x402Version: Number(version),
            accepts,
            error: typeof obj.error === 'string' ? obj.error : undefined,
          }
        : undefined,
    issues,
  };
}
