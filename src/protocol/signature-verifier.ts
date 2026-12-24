import {
  isAddress,
  recoverTypedDataAddress,
  type Address,
  type Hex,
} from 'viem';
import {
  atomicUnitsToUsdString,
  getKiteNetworkConfig,
  normalizeKiteNetwork,
  usdToAtomicUnits,
  type KiteNetworkId,
} from '../kite/networks.js';
import { EIP3009_TRANSFER_WITH_AUTHORIZATION_TYPES } from '../wallet/budget-guard.js';

export const DEFAULT_MAX_PAYMENT_SIGNATURE_HEADER_LENGTH = 16_384;

const UINT256_MAX = 2n ** 256n - 1n;
const BYTES32_REGEX = /^0x[0-9a-fA-F]{64}$/;
const ECDSA_SIGNATURE_REGEX = /^0x[0-9a-fA-F]{130}$/;
const ZERO_ADDRESS_REGEX = /^0x0{40}$/i;

export interface ParsedPaymentAuthorization {
  from: Address;
  to: Address;
  valueAtomic: bigint;
  valueUsd: string;
  validAfter: bigint;
  validBefore: bigint;
  nonce: Hex;
}

export interface ParsedPaymentSignature {
  x402Version: 1 | 2;
  scheme: 'exact';
  network: KiteNetworkId;
  asset: Address;
  signature: Hex;
  authorization: ParsedPaymentAuthorization;
}

export interface SignatureVerificationIssue {
  severity: 'error' | 'warning';
  code: string;
  message: string;
}

export interface VerifyPaymentSignatureOptions {
  expectedNetwork?: KiteNetworkId;
  expectedPayTo?: Address;
  expectedPriceUsd?: string | number;
  expectedAsset?: Address;
  eip712Name?: string;
  eip712Version?: string;
  nowSeconds?: number;
  maxHeaderLength?: number;
  seenNonces?: Set<string>;
  recordNonce?: boolean;
}

export interface PaymentSignatureVerificationResult {
  valid: boolean;
  recoveredSigner?: Address;
  parsed?: ParsedPaymentSignature;
  issues: SignatureVerificationIssue[];
}

function parseUint256String(raw: unknown): bigint | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!/^\d{1,78}$/.test(trimmed)) return null;
  const parsed = BigInt(trimmed);
  return parsed <= UINT256_MAX ? parsed : null;
}

/**
 * Decodes and cryptographically verifies a Base64-encoded x402 PAYMENT-SIGNATURE header
 * against Kite Chain EIP-3009 TransferWithAuthorization domain parameters and merchant constraints.
 */
export async function verifyPaymentSignature(
  headerValue: string,
  options: VerifyPaymentSignatureOptions = {},
): Promise<PaymentSignatureVerificationResult> {
  if (options.expectedPayTo !== undefined && !isAddress(options.expectedPayTo)) {
    throw new Error(`Invalid expectedPayTo address: "${options.expectedPayTo}"`);
  }
  if (options.expectedAsset !== undefined && !isAddress(options.expectedAsset)) {
    throw new Error(`Invalid expectedAsset address: "${options.expectedAsset}"`);
  }
  if (
    options.nowSeconds !== undefined &&
    (!Number.isSafeInteger(options.nowSeconds) || options.nowSeconds < 0)
  ) {
    throw new Error(`Invalid nowSeconds timestamp: "${String(options.nowSeconds)}"`);
  }

  const maxHeaderLength = options.maxHeaderLength ?? DEFAULT_MAX_PAYMENT_SIGNATURE_HEADER_LENGTH;
  const trimmed = headerValue.trim();
  if (!trimmed) {
    return {
      valid: false,
      issues: [{ severity: 'error', code: 'EMPTY_HEADER', message: 'PAYMENT-SIGNATURE header is empty' }],
    };
  }
  if (trimmed.length > maxHeaderLength) {
    return {
      valid: false,
      issues: [
        {
          severity: 'error',
          code: 'HEADER_TOO_LARGE',
          message: `PAYMENT-SIGNATURE header length (${trimmed.length}) exceeds maximum ${maxHeaderLength} characters`,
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
          message: `Could not decode PAYMENT-SIGNATURE header as Base64 UTF-8 JSON: ${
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
          message: 'Decoded PAYMENT-SIGNATURE envelope must be a JSON object',
        },
      ],
    };
  }

  const envelope = decodedJson as Record<string, unknown>;
  const issues: SignatureVerificationIssue[] = [];

  const x402Version = envelope.x402Version;
  if (x402Version !== 1 && x402Version !== 2) {
    issues.push({
      severity: 'error',
      code: 'UNSUPPORTED_VERSION',
      message: `Unsupported x402Version "${String(x402Version)}". Expected 1 or 2.`,
    });
  }

  const scheme = typeof envelope.scheme === 'string' ? envelope.scheme.trim() : '';
  if (scheme !== 'exact') {
    issues.push({
      severity: 'error',
      code: 'UNSUPPORTED_SCHEME',
      message: `Unsupported payment scheme "${scheme}". Expected "exact".`,
    });
  }

  const rawNetwork = typeof envelope.network === 'string' ? envelope.network : '';
  const normalizedNetwork = normalizeKiteNetwork(rawNetwork);
  if (!normalizedNetwork) {
    issues.push({
      severity: 'error',
      code: 'UNSUPPORTED_NETWORK',
      message: `Unsupported Kite network "${rawNetwork}". Expected eip155:2368 or eip155:2366.`,
    });
    return { valid: false, issues };
  }

  if (options.expectedNetwork && normalizedNetwork !== options.expectedNetwork) {
    issues.push({
      severity: 'error',
      code: 'NETWORK_MISMATCH',
      message: `Payment network "${normalizedNetwork}" does not match expected network "${options.expectedNetwork}"`,
    });
  }

  if (
    typeof envelope.payload !== 'object' ||
    envelope.payload === null ||
    Array.isArray(envelope.payload)
  ) {
    issues.push({
      severity: 'error',
      code: 'INVALID_PAYLOAD_BODY',
      message: 'PAYMENT-SIGNATURE must contain a "payload" object with signature and authorization',
    });
    return { valid: false, issues };
  }

  const payload = envelope.payload as Record<string, unknown>;
  const rawSignature = typeof payload.signature === 'string' ? payload.signature.trim() : '';
  if (!ECDSA_SIGNATURE_REGEX.test(rawSignature)) {
    issues.push({
      severity: 'error',
      code: 'INVALID_SIGNATURE_FORMAT',
      message: 'payload.signature must be a 65-byte hex ECDSA signature (0x + 130 hex chars)',
    });
  }

  if (
    typeof payload.authorization !== 'object' ||
    payload.authorization === null ||
    Array.isArray(payload.authorization)
  ) {
    issues.push({
      severity: 'error',
      code: 'INVALID_AUTHORIZATION',
      message: 'payload.authorization must be an EIP-3009 authorization object',
    });
    return { valid: false, issues };
  }

  const auth = payload.authorization as Record<string, unknown>;
  const rawFrom = typeof auth.from === 'string' ? auth.from.trim() : '';
  const rawTo = typeof auth.to === 'string' ? auth.to.trim() : '';
  const rawNonce = typeof auth.nonce === 'string' ? auth.nonce.trim() : '';

  if (!isAddress(rawFrom) || ZERO_ADDRESS_REGEX.test(rawFrom)) {
    issues.push({
      severity: 'error',
      code: 'INVALID_PAYER_ADDRESS',
      message: `authorization.from "${rawFrom}" must be a valid non-zero EVM address`,
    });
  }

  if (!isAddress(rawTo) || ZERO_ADDRESS_REGEX.test(rawTo)) {
    issues.push({
      severity: 'error',
      code: 'INVALID_PAY_TO_ADDRESS',
      message: `authorization.to "${rawTo}" must be a valid non-zero EVM address`,
    });
  }

  const valueAtomic = parseUint256String(auth.value);
  if (valueAtomic === null || valueAtomic <= 0n) {
    issues.push({
      severity: 'error',
      code: 'INVALID_VALUE',
      message: `authorization.value "${String(auth.value)}" must be a positive uint256 decimal string`,
    });
  }

  const validAfter = parseUint256String(auth.validAfter);
  const validBefore = parseUint256String(auth.validBefore);
  if (validAfter === null || validBefore === null || validBefore <= validAfter) {
    issues.push({
      severity: 'error',
      code: 'INVALID_VALIDITY_WINDOW',
      message: 'authorization.validAfter and validBefore must be uint256 decimal strings with validBefore > validAfter',
    });
  }

  if (!BYTES32_REGEX.test(rawNonce)) {
    issues.push({
      severity: 'error',
      code: 'INVALID_NONCE',
      message: `authorization.nonce "${rawNonce}" must be a 32-byte hex value (0x + 64 hex chars)`,
    });
  }

  if (
    !isAddress(rawFrom) ||
    ZERO_ADDRESS_REGEX.test(rawFrom) ||
    !isAddress(rawTo) ||
    ZERO_ADDRESS_REGEX.test(rawTo) ||
    valueAtomic === null ||
    valueAtomic <= 0n ||
    validAfter === null ||
    validBefore === null ||
    validBefore <= validAfter ||
    !BYTES32_REGEX.test(rawNonce) ||
    !ECDSA_SIGNATURE_REGEX.test(rawSignature)
  ) {
    return { valid: false, issues };
  }

  const networkCfg = getKiteNetworkConfig(normalizedNetwork);
  const assetAddress = options.expectedAsset ?? networkCfg.settlementAsset.address;
  const decimals = networkCfg.settlementAsset.decimals;
  const valueUsd = atomicUnitsToUsdString(valueAtomic, decimals);

  if (options.expectedPayTo && rawTo.toLowerCase() !== options.expectedPayTo.toLowerCase()) {
    issues.push({
      severity: 'error',
      code: 'PAY_TO_MISMATCH',
      message: `authorization.to "${rawTo}" does not match expected recipient "${options.expectedPayTo}"`,
    });
  }

  if (options.expectedPriceUsd !== undefined) {
    const expectedAtomic = usdToAtomicUnits(options.expectedPriceUsd, decimals);
    if (valueAtomic !== expectedAtomic) {
      issues.push({
        severity: 'error',
        code: 'AMOUNT_MISMATCH',
        message: `Authorized amount ${valueUsd} USD (${valueAtomic} atomic) does not match expected price ${options.expectedPriceUsd} USD (${expectedAtomic} atomic)`,
      });
    }
  }

  const nowSec = BigInt(options.nowSeconds ?? Math.floor(Date.now() / 1000));
  if (nowSec < validAfter) {
    issues.push({
      severity: 'error',
      code: 'AUTHORIZATION_NOT_YET_VALID',
      message: `Authorization validAfter (${validAfter}) is in the future relative to evaluation time (${nowSec})`,
    });
  }
  if (nowSec >= validBefore) {
    issues.push({
      severity: 'error',
      code: 'AUTHORIZATION_EXPIRED',
      message: `Authorization validBefore (${validBefore}) has expired at evaluation time (${nowSec})`,
    });
  }
  if (validBefore - validAfter > 3600n) {
    issues.push({
      severity: 'warning',
      code: 'LONG_VALIDITY_WINDOW',
      message: `Authorization validity window (${validBefore - validAfter}s) exceeds recommended 3600s maximum`,
    });
  }

  const domain = {
    name: options.eip712Name ?? networkCfg.settlementAsset.eip712Name,
    version: options.eip712Version ?? networkCfg.settlementAsset.eip712Version,
    chainId: networkCfg.chainId,
    verifyingContract: assetAddress,
  } as const;

  let recoveredSigner: Address | undefined;
  try {
    recoveredSigner = await recoverTypedDataAddress({
      domain,
      types: EIP3009_TRANSFER_WITH_AUTHORIZATION_TYPES,
      primaryType: 'TransferWithAuthorization',
      message: {
        from: rawFrom as Address,
        to: rawTo as Address,
        value: valueAtomic,
        validAfter,
        validBefore,
        nonce: rawNonce as Hex,
      },
      signature: rawSignature as Hex,
    });
  } catch (error) {
    issues.push({
      severity: 'error',
      code: 'SIGNATURE_RECOVERY_FAILED',
      message: `Failed to recover EIP-3009 typed data signer: ${
        error instanceof Error ? error.message : String(error)
      }`,
    });
  }

  if (recoveredSigner && recoveredSigner.toLowerCase() !== rawFrom.toLowerCase()) {
    issues.push({
      severity: 'error',
      code: 'SIGNER_MISMATCH',
      message: `Recovered EIP-3009 signer "${recoveredSigner}" does not match authorization.from "${rawFrom}"`,
    });
  }

  const nonceKey = `${normalizedNetwork}:${rawFrom.toLowerCase()}:${rawNonce.toLowerCase()}`;
  if (options.seenNonces?.has(nonceKey)) {
    issues.push({
      severity: 'error',
      code: 'REPLAYED_NONCE',
      message: `Authorization nonce ${rawNonce} has already been consumed for payer ${rawFrom} on ${normalizedNetwork}`,
    });
  }

  const hasErrors = issues.some((issue) => issue.severity === 'error');
  if (!hasErrors && options.seenNonces && options.recordNonce !== false) {
    options.seenNonces.add(nonceKey);
  }

  const parsed: ParsedPaymentSignature = {
    x402Version: x402Version === 1 ? 1 : 2,
    scheme: 'exact',
    network: normalizedNetwork,
    asset: assetAddress,
    signature: rawSignature as Hex,
    authorization: {
      from: rawFrom as Address,
      to: rawTo as Address,
      valueAtomic,
      valueUsd,
      validAfter,
      validBefore,
      nonce: rawNonce as Hex,
    },
  };

  return {
    valid: !hasErrors,
    recoveredSigner,
    parsed,
    issues,
  };
}
