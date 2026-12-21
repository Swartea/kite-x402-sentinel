import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { generatePrivateKey } from 'viem/accounts';
import { KITE_NETWORKS } from '../src/kite/networks.js';
import { BudgetPolicyError, KiteBudgetGuard } from '../src/wallet/budget-guard.js';
import { createKiteX402Fetch, X402ChallengeError } from '../src/wallet/x402-fetch.js';

describe('createKiteX402Fetch end-to-end client wrapper', () => {
  let server: http.Server;
  let baseUrl = '';
  let paidRequestsSeen = 0;
  const asset = KITE_NETWORKS['eip155:2368'].settlementAsset;
  const payTo = '0x6666666666666666666666666666666666666666' as const;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      if (req.url === '/free') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      if (req.url === '/bad-challenge') {
        res.writeHead(402, {
          'Content-Type': 'application/json',
          'PAYMENT-REQUIRED': 'not-valid-base64!!!',
        });
        res.end(JSON.stringify({ error: 'Payment Required' }));
        return;
      }

      if (req.url === '/paid') {
        const sig = req.headers['payment-signature'];
        if (!sig || Array.isArray(sig)) {
          const challenge = Buffer.from(
            JSON.stringify({
              x402Version: 2,
              accepts: [
                {
                  scheme: 'exact',
                  network: 'eip155:2368',
                  asset: asset.address,
                  maxAmountRequired: '5000000000000000',
                  payTo,
                  maxTimeoutSeconds: 120,
                  extra: { name: asset.eip712Name, version: asset.eip712Version },
                },
              ],
            }),
            'utf8',
          ).toString('base64');
          res.writeHead(402, {
            'Content-Type': 'application/json',
            'PAYMENT-REQUIRED': challenge,
          });
          res.end(JSON.stringify({ error: 'Payment Required' }));
          return;
        }

        paidRequestsSeen++;
        const decoded = JSON.parse(Buffer.from(sig, 'base64').toString('utf8'));
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'PAYMENT-RESPONSE': Buffer.from(JSON.stringify({ status: 'accepted', network: 'eip155:2368' })).toString('base64'),
        });
        res.end(JSON.stringify({ delivered: true, payer: decoded.payload.authorization.from }));
        return;
      }

      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        if (addr && typeof addr !== 'string') baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('passes through non-402 responses without signing', async () => {
    const guard = new KiteBudgetGuard({
      allowedNetworks: ['eip155:2368'],
      maxPerRequestUsd: '0.05',
      maxDailyUsd: '0.50',
    });
    const x402Fetch = createKiteX402Fetch({ budgetGuard: guard });
    const result = await x402Fetch(`${baseUrl}/free`);

    expect(result.paymentAttempted).toBe(false);
    expect(result.response.status).toBe(200);
    expect(await result.response.json()).toEqual({ ok: true });
  });

  it('completes 402 -> EIP-3009 sign -> retry with PAYMENT-SIGNATURE -> 200', async () => {
    const guard = new KiteBudgetGuard({
      allowedNetworks: ['eip155:2368'],
      maxPerRequestUsd: '0.05',
      maxDailyUsd: '0.50',
      allowedPayTo: [payTo],
    });
    const x402Fetch = createKiteX402Fetch({
      budgetGuard: guard,
      expectedNetwork: 'eip155:2368',
      privateKey: generatePrivateKey(),
      dryRun: false,
    });

    const result = await x402Fetch(`${baseUrl}/paid`);
    expect(result.paymentAttempted).toBe(true);
    expect(result.authorization?.signatureVerifiedLocally).toBe(true);
    expect(result.response.status).toBe(200);
    expect(result.paymentResponseHeader).toBeTruthy();
    const body = (await result.response.json()) as { delivered: boolean; payer: string };
    expect(body.delivered).toBe(true);
    expect(body.payer.toLowerCase()).toBe(result.authorization?.from.toLowerCase());
  });

  it('stops before retrying when dryRun is true', async () => {
    const before = paidRequestsSeen;
    const guard = new KiteBudgetGuard({
      allowedNetworks: ['eip155:2368'],
      maxPerRequestUsd: '0.05',
      maxDailyUsd: '0.50',
    });
    const x402Fetch = createKiteX402Fetch({
      budgetGuard: guard,
      dryRun: true,
    });

    const result = await x402Fetch(`${baseUrl}/paid`);
    expect(result.paymentAttempted).toBe(true);
    expect(result.authorization?.mode).toBe('dry-run');
    expect(result.response.status).toBe(402);
    expect(paidRequestsSeen).toBe(before);
  });

  it('blocks over-budget challenges and invalid PAYMENT-REQUIRED headers before signing', async () => {
    const tightGuard = new KiteBudgetGuard({
      allowedNetworks: ['eip155:2368'],
      maxPerRequestUsd: '0.001',
      maxDailyUsd: '0.01',
    });
    const x402Fetch = createKiteX402Fetch({
      budgetGuard: tightGuard,
      privateKey: generatePrivateKey(),
      dryRun: false,
    });

    await expect(x402Fetch(`${baseUrl}/paid`)).rejects.toBeInstanceOf(BudgetPolicyError);
    await expect(x402Fetch(`${baseUrl}/bad-challenge`)).rejects.toBeInstanceOf(X402ChallengeError);
  });
});
