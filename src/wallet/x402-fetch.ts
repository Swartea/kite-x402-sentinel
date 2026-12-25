import type { Hex } from 'viem';
import type { KiteNetworkId } from '../kite/networks.js';
import { parseAndAuditChallenge, type ChallengeAuditResult } from '../protocol/challenge.js';
import {
  parseAndAuditPaymentResponse,
  type PaymentResponseAuditResult,
} from '../protocol/settlement-receipt.js';
import type { KiteBudgetGuard, SignedAuthorizationResult } from './budget-guard.js';

export class X402ChallengeError extends Error {
  constructor(
    public readonly audit: ChallengeAuditResult,
    message: string,
  ) {
    super(message);
    this.name = 'X402ChallengeError';
  }
}

export class X402PaymentResponseError extends Error {
  constructor(
    public readonly audit: PaymentResponseAuditResult,
    message: string,
  ) {
    super(message);
    this.name = 'X402PaymentResponseError';
  }
}

export interface KiteX402FetchOptions {
  budgetGuard: KiteBudgetGuard;
  expectedNetwork?: KiteNetworkId;
  privateKey?: Hex;
  /**
   * When true, validates the HTTP 402 challenge and signs/verifies EIP-3009 locally,
   * then returns the initial 402 response without sending a paid retry request.
   */
  dryRun?: boolean;
  /**
   * When true, requires any paid 2xx retry response to include a valid PAYMENT-RESPONSE
   * header aligned with the authorized network, payer, and recipient.
   */
  verifyPaymentResponse?: boolean;
  requireSettlementTxHash?: boolean;
  fetchImpl?: typeof fetch;
  onPaymentAuthorized?: (authorization: SignedAuthorizationResult) => void;
}

export interface KiteX402FetchResult {
  response: Response;
  paymentAttempted: boolean;
  authorization?: SignedAuthorizationResult;
  paymentResponseHeader?: string;
  paymentResponseAudit?: PaymentResponseAuditResult;
}

/**
 * Creates an x402-aware HTTP client for KiteAI Agents.
 * On HTTP 402, it audits PAYMENT-REQUIRED against Kite rules, enforces KiteBudgetGuard,
 * signs EIP-3009 TransferWithAuthorization, and (unless dryRun is true) retries with PAYMENT-SIGNATURE.
 */
export function createKiteX402Fetch(options: KiteX402FetchOptions) {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;

  return async function kiteX402Fetch(
    input: string | URL,
    init?: RequestInit,
  ): Promise<KiteX402FetchResult> {
    const initialResponse = await fetchImpl(input, init);
    if (initialResponse.status !== 402) {
      return {
        response: initialResponse,
        paymentAttempted: false,
      };
    }

    const challengeHeader = initialResponse.headers.get('payment-required') ?? '';
    const audit = parseAndAuditChallenge(challengeHeader, {
      expectedNetwork: options.expectedNetwork,
    });
    if (!audit.valid || !audit.challenge?.accepts[0]) {
      const details = audit.issues.map((i) => `[${i.code}] ${i.message}`).join('; ');
      throw new X402ChallengeError(
        audit,
        `Refused to sign invalid Kite x402 challenge: ${details}`,
      );
    }

    const dryRun = options.dryRun ?? !options.privateKey;
    const authorization = await options.budgetGuard.authorizePayment(audit.challenge.accepts[0], {
      privateKey: options.privateKey,
      dryRun,
    });
    options.onPaymentAuthorized?.(authorization);

    if (dryRun) {
      return {
        response: initialResponse,
        paymentAttempted: true,
        authorization,
      };
    }

    const retryHeaders = new Headers(init?.headers);
    retryHeaders.set('PAYMENT-SIGNATURE', authorization.paymentSignatureHeader);
    const paidResponse = await fetchImpl(input, {
      ...init,
      headers: retryHeaders,
    });
    const paymentResponseHeader = paidResponse.headers.get('payment-response') ?? undefined;
    const paymentResponseAudit =
      paymentResponseHeader !== undefined || options.verifyPaymentResponse
        ? parseAndAuditPaymentResponse(paymentResponseHeader ?? '', {
            expectedNetwork: authorization.network,
            expectedPayer: authorization.from,
            expectedPayTo: authorization.to,
            requireTxHash: options.requireSettlementTxHash,
          })
        : undefined;

    if (options.verifyPaymentResponse && paidResponse.ok && (!paymentResponseAudit || !paymentResponseAudit.valid)) {
      const details =
        paymentResponseAudit?.issues.map((i) => `[${i.code}] ${i.message}`).join('; ') ??
        'Missing PAYMENT-RESPONSE header';
      throw new X402PaymentResponseError(
        paymentResponseAudit ?? { valid: false, issues: [] },
        `Invalid or missing Kite x402 PAYMENT-RESPONSE receipt: ${details}`,
      );
    }

    return {
      response: paidResponse,
      paymentAttempted: true,
      authorization,
      paymentResponseHeader,
      paymentResponseAudit,
    };
  };
}
