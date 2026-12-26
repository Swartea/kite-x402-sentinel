import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { generatePrivateKey } from 'viem/accounts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { discoverWellKnownX402 } from '../src/protocol/discovery.js';
import {
  buildPaymentRequiredHeader,
  createKiteX402Gatekeeper,
  startKiteMockServer,
  type KiteMockServerHandle,
} from '../src/server/gatekeeper.js';
import { KiteBudgetGuard } from '../src/wallet/budget-guard.js';
import { createKiteX402Fetch } from '../src/wallet/x402-fetch.js';

const ROOT_DIR = fileURLToPath(new URL('..', import.meta.url));
const SAMPLE_MANIFEST_PATH = path.join(ROOT_DIR, 'examples', 'sample-service.yaml');
const MERCHANT = '0x2222222222222222222222222222222222222222' as const;
const TX_HASH = ('0x' + 'ef'.repeat(32)) as `0x${string}`;

describe('createKiteX402Gatekeeper & startKiteMockServer full-lifecycle e2e (v1.0.0)', () => {
  let mockServer: KiteMockServerHandle;

  beforeAll(async () => {
    const manifestYaml = fs.readFileSync(SAMPLE_MANIFEST_PATH, 'utf8');
    mockServer = await startKiteMockServer({
      manifestYaml,
      payTo: MERCHANT,
      port: 0,
    });
  });

  afterAll(async () => {
    await mockServer?.close();
  });

  it('serves compliant /healthz and /.well-known/x402 discovery from sample-service.yaml', async () => {
    const healthRes = await fetch(`${mockServer.baseUrl}/healthz`);
    expect(healthRes.status).toBe(200);
    expect(healthRes.headers.get('cache-control')).toBe('no-store');
    const healthJson = (await healthRes.json()) as { status: string; network: string };
    expect(healthJson.status).toBe('ok');
    expect(healthJson.network).toBe('eip155:2368');

    const discovery = await discoverWellKnownX402(mockServer.baseUrl, {
      expectedNetwork: 'eip155:2368',
    });
    expect(discovery.valid).toBe(true);
    expect(discovery.document?.service).toBe('kite-weather-oracle');
  });

  it('completes full Agent <-> Gatekeeper x402 EIP-3009 payment handshake and blocks nonce replay', async () => {
    const guard = new KiteBudgetGuard({
      allowedNetworks: ['eip155:2368'],
      maxPerRequestUsd: '0.05',
      maxDailyUsd: '0.50',
      allowedPayTo: [MERCHANT],
    });

    const agentFetch = createKiteX402Fetch({
      budgetGuard: guard,
      expectedNetwork: 'eip155:2368',
      privateKey: generatePrivateKey(),
      dryRun: false,
      verifyPaymentResponse: true,
    });

    const endpoint = mockServer.manifest.endpoints[0]!;
    const targetUrl = `${mockServer.baseUrl}${endpoint.path}`;
    const result = await agentFetch(targetUrl, {
      method: endpoint.method,
      headers: { 'Content-Type': 'application/json' },
      body: endpoint.method !== 'GET' ? JSON.stringify({ city: 'Shanghai' }) : undefined,
    });

    expect(result.paymentAttempted).toBe(true);
    expect(result.response.status).toBe(200);
    expect(result.paymentResponseAudit?.valid).toBe(true);
    expect(result.paymentResponseAudit?.receipt?.status).toBe('accepted');

    const payload = (await result.response.json()) as {
      ok: boolean;
      payer: string;
      paidUsd: string;
    };
    expect(payload.ok).toBe(true);
    expect(payload.payer.toLowerCase()).toBe(result.authorization?.from.toLowerCase());
    expect(payload.paidUsd).toBe(String(endpoint.price_usd));

    // Replaying the exact same PAYMENT-SIGNATURE header is rejected with 402 REPLAYED_NONCE
    const replayRes = await fetch(targetUrl, {
      method: endpoint.method,
      headers: {
        'Content-Type': 'application/json',
        'PAYMENT-SIGNATURE': result.authorization!.paymentSignatureHeader,
      },
      body: endpoint.method !== 'GET' ? JSON.stringify({ city: 'Shanghai' }) : undefined,
    });
    expect(replayRes.status).toBe(402);
    const replayBody = (await replayRes.json()) as { issues: Array<{ code: string }> };
    expect(replayBody.issues.some((i) => i.code === 'REPLAYED_NONCE')).toBe(true);
  });

  it('supports Web-Standard Request -> Response gatekeeper with custom facilitator settlement hooks', async () => {
    const gatekeeper = createKiteX402Gatekeeper(
      {
        network: 'eip155:2366',
        payTo: MERCHANT,
        priceUsd: '0.01',
        settlePayment: async () => ({
          status: 'settled',
          txHash: TX_HASH,
        }),
      },
      async (_req, ctx) =>
        new Response(
          JSON.stringify({
            settledTx: ctx.settlement.txHash,
            signer: ctx.recoveredSigner,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
    );

    // 1. Unauthenticated request receives HTTP 402 + PAYMENT-REQUIRED
    const first = await gatekeeper(new Request('https://worker.kite.example/v1/infer'));
    expect(first.status).toBe(402);
    expect(first.headers.get('payment-required')).toBe(
      buildPaymentRequiredHeader({
        network: 'eip155:2366',
        payTo: MERCHANT,
        priceUsd: '0.01',
      }),
    );

    // 2. Oversized PAYMENT-SIGNATURE returns HTTP 400
    const oversized = await gatekeeper(
      new Request('https://worker.kite.example/v1/infer', {
        headers: { 'PAYMENT-SIGNATURE': 'A'.repeat(20_000) },
      }),
    );
    expect(oversized.status).toBe(400);

    // 3. Agent signs valid Mainnet USDC authorization and receives settled txHash in PAYMENT-RESPONSE
    const guard = new KiteBudgetGuard({
      allowedNetworks: ['eip155:2366'],
      maxPerRequestUsd: '0.05',
      maxDailyUsd: '1.00',
    });
    const agentFetch = createKiteX402Fetch({
      budgetGuard: guard,
      expectedNetwork: 'eip155:2366',
      privateKey: generatePrivateKey(),
      dryRun: false,
      verifyPaymentResponse: true,
      requireSettlementTxHash: true,
      fetchImpl: (input, init) => gatekeeper(new Request(input, init)),
    });

    const paid = await agentFetch('https://worker.kite.example/v1/infer');
    expect(paid.response.status).toBe(200);
    expect(paid.paymentResponseAudit?.receipt?.settled).toBe(true);
    expect(paid.paymentResponseAudit?.receipt?.txHash).toBe(TX_HASH);
    expect(paid.paymentResponseAudit?.receipt?.explorerUrl).toBe(`https://kitescan.ai/tx/${TX_HASH}`);
  });
});
