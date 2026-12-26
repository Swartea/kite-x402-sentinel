import http from 'node:http';
import { isAddress, type Address, type Hex } from 'viem';
import {
  getKiteNetworkConfig,
  usdToAtomicUnits,
  type KiteNetworkId,
} from '../kite/networks.js';
import { validateManifestYaml, type ServiceManifest } from '../manifest/validator.js';
import { buildWellKnownX402Document } from '../protocol/discovery.js';
import {
  buildPaymentResponsePayload,
  type GatekeeperSettlementOutcome,
} from './settlement-types.js';
import {
  DEFAULT_MAX_PAYMENT_SIGNATURE_HEADER_LENGTH,
  verifyPaymentSignature,
  type ParsedPaymentSignature,
  type PaymentSignatureVerificationResult,
} from '../protocol/signature-verifier.js';

export type { GatekeeperSettlementOutcome } from './settlement-types.js';

export interface BuildPaymentRequiredOptions {
  network: KiteNetworkId;
  payTo: Address;
  priceUsd: string | number;
  maxTimeoutSeconds?: number;
  resource?: string;
  description?: string;
  x402Version?: 1 | 2;
}

/**
 * Builds a canonical Base64-encoded x402 PAYMENT-REQUIRED header value
 * using exact Kite Chain settlement token addresses, decimals, and EIP-712 domain metadata.
 */
export function buildPaymentRequiredHeader(options: BuildPaymentRequiredOptions): string {
  if (!isAddress(options.payTo) || /^0x0{40}$/i.test(options.payTo)) {
    throw new Error(`Invalid payTo address: "${options.payTo}"`);
  }
  const networkCfg = getKiteNetworkConfig(options.network);
  const amountAtomic = usdToAtomicUnits(options.priceUsd, networkCfg.settlementAsset.decimals);
  if (amountAtomic <= 0n) {
    throw new Error(`Payment priceUsd must be strictly positive, received "${String(options.priceUsd)}"`);
  }
  const maxTimeoutSeconds = options.maxTimeoutSeconds ?? 120;
  if (!Number.isInteger(maxTimeoutSeconds) || maxTimeoutSeconds <= 0 || maxTimeoutSeconds > 3600) {
    throw new Error('maxTimeoutSeconds must be an integer between 1 and 3600');
  }

  const version = options.x402Version ?? 2;
  const challenge = {
    x402Version: version,
    accepts: [
      {
        scheme: 'exact',
        network: networkCfg.id,
        asset: networkCfg.settlementAsset.address,
        maxAmountRequired: amountAtomic.toString(),
        payTo: options.payTo,
        maxTimeoutSeconds,
        ...(options.resource ? { resource: options.resource } : {}),
        ...(options.description ? { description: options.description } : {}),
        extra: {
          name: networkCfg.settlementAsset.eip712Name,
          version: networkCfg.settlementAsset.eip712Version,
        },
      },
    ],
  };

  return Buffer.from(JSON.stringify(challenge), 'utf8').toString('base64');
}

/**
 * Encodes a canonical Base64 x402 PAYMENT-RESPONSE settlement receipt header.
 */
export function buildPaymentResponseHeader(options: {
  network: KiteNetworkId;
  payer: Address;
  payTo: Address;
  status?: 'settled' | 'accepted' | 'pending' | 'failed';
  txHash?: Hex;
  errorReason?: string;
}): string {
  return Buffer.from(JSON.stringify(buildPaymentResponsePayload(options)), 'utf8').toString('base64');
}

export interface KiteGatekeeperPaymentContext {
  recoveredSigner: Address;
  payment: ParsedPaymentSignature;
  settlement: GatekeeperSettlementOutcome;
  paymentResponseHeader: string;
}

export interface KiteX402GatekeeperOptions {
  network: KiteNetworkId;
  payTo: Address;
  priceUsd: string | number;
  maxTimeoutSeconds?: number;
  resource?: string;
  description?: string;
  maxHeaderLength?: number;
  seenNonces?: Set<string>;
  nowSeconds?: () => number;
  /**
   * Optional custom settlement hook (e.g. forwarding to Pieverse Facilitator /v2/settle).
   * Defaults to local cryptographic acceptance (`status: "accepted"`).
   */
  settlePayment?: (
    payment: ParsedPaymentSignature,
    recoveredSigner: Address,
  ) => Promise<GatekeeperSettlementOutcome> | GatekeeperSettlementOutcome;
}

/**
 * Creates a WinterCG / Web-Standard (`Request` -> `Response`) x402 payment gatekeeper
 * for KiteAI endpoints (compatible with Cloudflare Workers, Hono, Next.js, Bun, Deno, and Node).
 */
export function createKiteX402Gatekeeper(
  options: KiteX402GatekeeperOptions,
  handler: (
    request: Request,
    context: KiteGatekeeperPaymentContext,
  ) => Promise<Response> | Response,
): (request: Request) => Promise<Response> {
  const seenNonces = options.seenNonces ?? new Set<string>();
  const maxHeaderLength = options.maxHeaderLength ?? DEFAULT_MAX_PAYMENT_SIGNATURE_HEADER_LENGTH;
  const challengeHeader = buildPaymentRequiredHeader({
    network: options.network,
    payTo: options.payTo,
    priceUsd: options.priceUsd,
    maxTimeoutSeconds: options.maxTimeoutSeconds,
    resource: options.resource,
    description: options.description,
  });

  return async function gatedFetchHandler(request: Request): Promise<Response> {
    const rawSignatureHeader = request.headers.get('payment-signature');
    if (rawSignatureHeader === null || rawSignatureHeader.trim() === '') {
      return new Response(
        JSON.stringify({
          error: 'Payment Required',
          network: options.network,
          priceUsd: String(options.priceUsd),
          payTo: options.payTo,
        }),
        {
          status: 402,
          headers: {
            'Content-Type': 'application/json',
            'Cache-Control': 'no-store',
            'PAYMENT-REQUIRED': challengeHeader,
          },
        },
      );
    }

    if (rawSignatureHeader.trim().length > maxHeaderLength) {
      return new Response(
        JSON.stringify({
          error: 'PAYMENT-SIGNATURE header exceeds maximum allowed size',
          code: 'HEADER_TOO_LARGE',
        }),
        {
          status: 400,
          headers: {
            'Content-Type': 'application/json',
            'Cache-Control': 'no-store',
          },
        },
      );
    }

    const verification: PaymentSignatureVerificationResult = await verifyPaymentSignature(
      rawSignatureHeader,
      {
        expectedNetwork: options.network,
        expectedPayTo: options.payTo,
        expectedPriceUsd: options.priceUsd,
        maxHeaderLength,
        nowSeconds: options.nowSeconds ? options.nowSeconds() : undefined,
        seenNonces,
      },
    );

    if (!verification.valid || !verification.parsed || !verification.recoveredSigner) {
      return new Response(
        JSON.stringify({
          error: 'Invalid or rejected PAYMENT-SIGNATURE authorization',
          issues: verification.issues,
        }),
        {
          status: 402,
          headers: {
            'Content-Type': 'application/json',
            'Cache-Control': 'no-store',
            'PAYMENT-REQUIRED': challengeHeader,
          },
        },
      );
    }

    const settlement: GatekeeperSettlementOutcome = options.settlePayment
      ? await options.settlePayment(verification.parsed, verification.recoveredSigner)
      : { status: 'accepted' };

    if (settlement.status === 'failed') {
      const failedReceiptHeader = buildPaymentResponseHeader({
        network: options.network,
        payer: verification.parsed.authorization.from,
        payTo: options.payTo,
        status: 'failed',
        errorReason: settlement.errorReason ?? 'Settlement rejected by facilitator',
      });
      return new Response(
        JSON.stringify({
          error: settlement.errorReason ?? 'Payment settlement failed',
          code: 'SETTLEMENT_FAILED',
        }),
        {
          status: 402,
          headers: {
            'Content-Type': 'application/json',
            'Cache-Control': 'no-store',
            'PAYMENT-REQUIRED': challengeHeader,
            'PAYMENT-RESPONSE': failedReceiptHeader,
          },
        },
      );
    }

    const paymentResponseHeader = buildPaymentResponseHeader({
      network: options.network,
      payer: verification.parsed.authorization.from,
      payTo: options.payTo,
      status: settlement.status,
      txHash: settlement.txHash,
    });

    const downstream = await handler(request, {
      recoveredSigner: verification.recoveredSigner,
      payment: verification.parsed,
      settlement,
      paymentResponseHeader,
    });

    const headers = new Headers(downstream.headers);
    headers.set('PAYMENT-RESPONSE', paymentResponseHeader);
    headers.set('Cache-Control', 'no-store');

    return new Response(downstream.body, {
      status: downstream.status,
      statusText: downstream.statusText,
      headers,
    });
  };
}

export interface KiteMockServerHandle {
  server: http.Server;
  port: number;
  baseUrl: string;
  manifest: ServiceManifest;
  close: () => Promise<void>;
}

export interface StartKiteMockServerOptions {
  manifestYaml: string;
  payTo: Address;
  port?: number;
  host?: string;
  nowSeconds?: () => number;
}

/**
 * Starts a local spec-compliant Kite x402 sandbox HTTP server directly from a `service.yaml` manifest,
 * serving `/healthz`, `/.well-known/x402`, and EIP-3009-gated routes for local Agent integration testing.
 */
export async function startKiteMockServer(
  options: StartKiteMockServerOptions,
): Promise<KiteMockServerHandle> {
  if (!isAddress(options.payTo) || /^0x0{40}$/i.test(options.payTo)) {
    throw new Error(`Invalid mock server payTo address: "${options.payTo}"`);
  }
  const validation = validateManifestYaml(options.manifestYaml);
  if (!validation.valid || !validation.manifest) {
    const msg = validation.issues.map((i) => `${i.path}: ${i.message}`).join('; ');
    throw new Error(`Cannot start mock server from invalid service.yaml: ${msg}`);
  }

  const manifest = validation.manifest;
  const networkCfg = getKiteNetworkConfig(manifest.normalizedNetwork);
  const seenNonces = new Set<string>();
  const wellKnownDoc = buildWellKnownX402Document(manifest, options.payTo);

  const routeHandlers = new Map<string, (request: Request) => Promise<Response>>();
  for (const ep of manifest.endpoints) {
    const routeKey = `${ep.method.toUpperCase()} ${ep.path}`;
    const gatekeeper = createKiteX402Gatekeeper(
      {
        network: manifest.normalizedNetwork,
        payTo: options.payTo,
        priceUsd: ep.price_usd,
        resource: ep.path,
        description: ep.description,
        seenNonces,
        nowSeconds: options.nowSeconds,
      },
      async (_req, ctx) =>
        new Response(
          JSON.stringify({
            ok: true,
            mode: 'sandbox-mock',
            service: manifest.name,
            endpoint: ep.path,
            method: ep.method,
            network: manifest.normalizedNetwork,
            payer: ctx.recoveredSigner,
            paidUsd: ctx.payment.authorization.valueUsd,
            nonce: ctx.payment.authorization.nonce,
          }),
          {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          },
        ),
    );
    routeHandlers.set(routeKey, gatekeeper);
  }

  const host = options.host ?? '127.0.0.1';
  const server = http.createServer(async (req, res) => {
    try {
      const method = (req.method ?? 'GET').toUpperCase();
      const parsedUrl = new URL(req.url ?? '/', `http://${host}`);

      if (method === 'GET' && parsedUrl.pathname === '/healthz') {
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store',
        });
        res.end(
          JSON.stringify({
            status: 'ok',
            service: manifest.name,
            network: manifest.normalizedNetwork,
            asset: networkCfg.settlementAsset.address,
          }),
        );
        return;
      }

      if (method === 'GET' && parsedUrl.pathname === '/.well-known/x402') {
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store',
        });
        res.end(JSON.stringify(wellKnownDoc, null, 2));
        return;
      }

      // Reject duplicate/array PAYMENT-SIGNATURE headers at Node HTTP boundary
      if (Array.isArray(req.headers['payment-signature'])) {
        res.writeHead(400, {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store',
        });
        res.end(JSON.stringify({ error: 'Duplicate PAYMENT-SIGNATURE headers are not allowed' }));
        return;
      }

      const routeKey = `${method} ${parsedUrl.pathname}`;
      const gatekeeper = routeHandlers.get(routeKey);
      if (!gatekeeper) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: `Route not found: ${routeKey}` }));
        return;
      }

      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const bodyBuffer = Buffer.concat(chunks);

      const webHeaders = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (typeof v === 'string') webHeaders.set(k, v);
        else if (Array.isArray(v) && v.length > 0) webHeaders.set(k, v.join(', '));
      }

      const webRequest = new Request(`http://${host}${req.url ?? '/'}`, {
        method,
        headers: webHeaders,
        body: method !== 'GET' && method !== 'HEAD' && bodyBuffer.length > 0 ? bodyBuffer : undefined,
      });

      const webResponse = await gatekeeper(webRequest);
      const outHeaders: Record<string, string> = {};
      webResponse.headers.forEach((val, key) => {
        outHeaders[key] = val;
      });
      res.writeHead(webResponse.status, outHeaders);
      const arrayBuf = await webResponse.arrayBuffer();
      res.end(Buffer.from(arrayBuf));
    } catch (error) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 0, host, () => resolve());
  });

  const addr = server.address();
  const actualPort = addr && typeof addr !== 'string' ? addr.port : options.port ?? 0;
  const baseUrl = `http://${host}:${actualPort}`;

  return {
    server,
    port: actualPort,
    baseUrl,
    manifest,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}
