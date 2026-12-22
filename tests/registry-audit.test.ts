import { describe, expect, it } from 'vitest';
import { auditRemoteKiteRegistry } from '../src/manifest/registry.js';

const VALID_YAML = `name: kite-demo-weather
display_name: Kite Demo Weather
description: Weather data on Kite Testnet
base_url: https://weather.example.com
network: eip155:2368
status: testnet
categories: [Weather]
endpoints:
  - method: GET
    path: /v1/forecast
    description: Forecast
    price_usd: "0.005"
`;

describe('auditRemoteKiteRegistry official GitHub registry auditor', () => {
  it('fetches and validates services/*/service.yaml from GitHub tree & raw URLs', async () => {
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('/git/trees/')) {
        return new Response(
          JSON.stringify({
            tree: [
              { path: 'README.md', type: 'blob' },
              { path: 'services/weather/service.yaml', type: 'blob' },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/services/weather/service.yaml')) {
        return new Response(VALID_YAML, { status: 200 });
      }
      return new Response('Not Found', { status: 404 });
    };

    const report = await auditRemoteKiteRegistry({
      repo: 'gokite-ai/kite-x402-services',
      ref: 'main',
      fetchImpl: mockFetch,
    });

    expect(report.valid).toBe(true);
    expect(report.scannedFiles).toBe(1);
    expect(report.validCount).toBe(1);
    expect(report.entries[0]?.path).toBe('services/weather/service.yaml');
  });

  it('flags duplicate service names across remote registry manifests', async () => {
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('/git/trees/')) {
        return new Response(
          JSON.stringify({
            tree: [
              { path: 'services/a/service.yaml', type: 'blob' },
              { path: 'services/b/service.yaml', type: 'blob' },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(VALID_YAML, { status: 200 });
    };

    const report = await auditRemoteKiteRegistry({ fetchImpl: mockFetch });
    expect(report.valid).toBe(false);
    expect(report.crossManifestIssues.some((i) => /Duplicate service name/.test(i.message))).toBe(true);
  });
});
