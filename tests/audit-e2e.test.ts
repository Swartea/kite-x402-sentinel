import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { KITE_NETWORKS } from '../src/kite/networks.js';
import { auditService } from '../src/protocol/probe.js';
import { formatAuditReport } from '../src/report/formatter.js';

describe('auditService end-to-end compliance flow', () => {
  let server: http.Server;
  let baseUrl = '';
  const asset = KITE_NETWORKS['eip155:2368'].settlementAsset;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      if (req.url === '/healthz') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok', network: 'eip155:2368', asset: asset.address }));
        return;
      }
      if (req.url === '/facilitator/v2/supported') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            kinds: [{ x402Version: 2, scheme: 'exact', network: 'eip155:2368' }],
          }),
        );
        return;
      }
      if (req.url === '/v1/quote' && req.method === 'GET') {
        const challenge = Buffer.from(
          JSON.stringify({
            x402Version: 2,
            accepts: [
              {
                scheme: 'exact',
                network: 'eip155:2368',
                asset: asset.address,
                maxAmountRequired: '5000000000000000',
                payTo: '0x5555555555555555555555555555555555555555',
                maxTimeoutSeconds: 90,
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
      if (req.url === '/v1/broken') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ leaked: true }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        if (addr && typeof addr !== 'string') {
          baseUrl = `http://127.0.0.1:${addr.port}`;
        }
        resolve();
      });
    });
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('passes /healthz, facilitator, and HTTP 402 challenge checks and formats reports', async () => {
    const manifestYaml = `
name: local-quote-api
display_name: Local Quote API
description: Local x402 compliance fixture
base_url: ${baseUrl}
network: eip155:2368
status: testnet
categories: [Data]
endpoints:
  - method: GET
    path: /v1/quote
    description: Fetch quote
    price_usd: "0.005"
`;
    const report = await auditService({
      manifestYaml,
      facilitatorUrl: `${baseUrl}/facilitator/v2`,
    });

    // Warning only because localhost uses http://
    expect(report.summary.failed).toBe(0);
    expect(report.summary.passed).toBe(3);
    expect(report.checks.find((c) => c.id === 'healthz')?.status).toBe('pass');
    expect(report.checks.find((c) => c.id === 'facilitator')?.status).toBe('pass');
    expect(report.checks.find((c) => c.id === 'x402:GET /v1/quote')?.status).toBe('pass');

    const md = formatAuditReport(report, 'markdown');
    expect(md).toContain('# Kite x402 Sentinel Compliance Report');
    expect(md).toContain('local-quote-api');
    const json = JSON.parse(formatAuditReport(report, 'json'));
    expect(json.serviceName).toBe('local-quote-api');
  });

  it('fails when a monetized endpoint returns HTTP 200 instead of HTTP 402', async () => {
    const manifestYaml = `
name: unguarded-api
display_name: Unguarded API
description: Should fail 402 check
base_url: ${baseUrl}
network: eip155:2368
status: testnet
categories: [Data]
endpoints:
  - method: GET
    path: /v1/broken
    description: Unprotected route
    price_usd: "0.01"
`;
    const report = await auditService({
      manifestYaml,
      facilitatorUrl: `${baseUrl}/facilitator/v2`,
    });

    expect(report.summary.overallStatus).toBe('fail');
    expect(report.checks.find((c) => c.id === 'x402:GET /v1/broken')?.status).toBe('fail');
  });
});
