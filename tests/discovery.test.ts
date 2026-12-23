import fs from 'node:fs';
import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { validateManifestYaml } from '../src/manifest/validator.js';
import {
  buildWellKnownX402Document,
  discoverWellKnownX402,
  validateWellKnownX402Document,
} from '../src/protocol/discovery.js';

const PAY_TO = '0x7777777777777777777777777777777777777777' as const;

describe('/.well-known/x402 discovery generator & auditor', () => {
  let server: http.Server;
  let baseUrl = '';
  let generatedJson = '';

  beforeAll(async () => {
    const raw = fs.readFileSync(new URL('../examples/sample-service.yaml', import.meta.url), 'utf8');
    const parsed = validateManifestYaml(raw);
    expect(parsed.valid).toBe(true);
    generatedJson = JSON.stringify(buildWellKnownX402Document(parsed.manifest!, PAY_TO));

    server = http.createServer((req, res) => {
      if (req.url === '/.well-known/x402') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(generatedJson);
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

  it('round-trips sample-service.yaml -> /.well-known/x402 -> live HTTP discovery audit', async () => {
    const result = await discoverWellKnownX402(baseUrl, { expectedNetwork: 'eip155:2368' });
    expect(result.valid).toBe(true);
    expect(result.httpStatus).toBe(200);
    expect(result.document?.service).toBe('kite-weather-oracle');
    expect(result.document?.endpoints).toHaveLength(2);
    expect(result.document?.endpoints[0]?.amount).toBe('5000000000000000');
  });

  it('rejects wrong settlement token, /healthz monetization, and network mismatch', () => {
    const bad = validateWellKnownX402Document(
      {
        x402Version: 2,
        service: 'broken-discovery',
        network: 'eip155:2368',
        endpoints: [
          {
            method: 'GET',
            path: '/healthz',
            scheme: 'exact',
            network: 'eip155:2368',
            asset: '0x9999999999999999999999999999999999999999',
            amount: '100',
            payTo: PAY_TO,
          },
        ],
      },
      'https://broken.example/.well-known/x402',
      'eip155:2366',
    );

    expect(bad.valid).toBe(false);
    const codes = bad.issues.map((i) => i.code);
    expect(codes).toContain('NETWORK_MISMATCH');
    expect(codes).toContain('MONETIZED_HEALTHZ');
    expect(codes).toContain('UNEXPECTED_ASSET');
  });
});
