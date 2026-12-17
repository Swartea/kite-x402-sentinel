import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { validateManifestYaml } from '../src/manifest/validator.js';

describe('service.yaml manifest validator', () => {
  it('accepts the bundled sample-service.yaml without errors', () => {
    const raw = fs.readFileSync(new URL('../examples/sample-service.yaml', import.meta.url), 'utf8');
    const result = validateManifestYaml(raw);
    expect(result.valid).toBe(true);
    expect(result.manifest?.name).toBe('kite-weather-oracle');
    expect(result.manifest?.normalizedNetwork).toBe('eip155:2368');
    expect(result.issues).toHaveLength(0);
  });

  it('rejects duplicate routes, /healthz monetization, and non-Kite networks', () => {
    const badYaml = `
name: broken-service
display_name: Broken
description: Invalid manifest test
base_url: http://public.example.com
network: eip155:1
status: live
categories: [Data]
endpoints:
  - method: GET
    path: /healthz
    description: Health
    price_usd: "0.01"
  - method: GET
    path: /v1/data
    description: First
    price_usd: "0.01"
  - method: GET
    path: /v1/data
    description: Duplicate
    price_usd: "0.02"
`;
    const result = validateManifestYaml(badYaml);
    expect(result.valid).toBe(false);
    const messages = result.issues.map((i) => i.message).join('\n');
    expect(messages).toMatch(/Unsupported Kite network/);
    expect(messages).toMatch(/must use https:\/\//);
    expect(messages).toMatch(/Duplicate endpoint route/);
    expect(messages).toMatch(/\/healthz must remain unmonetized/);
  });

  it('rejects sub-micro USD prices that exceed Kite Mainnet USDC 6 decimals', () => {
    const yaml = `
name: micro-service
display_name: Micro
description: Mainnet precision test
base_url: https://api.example.com
network: eip155:2366
status: live
categories: [AI]
endpoints:
  - method: POST
    path: /v1/infer
    description: Tiny price
    price_usd: "0.0000001"
`;
    const result = validateManifestYaml(yaml);
    expect(result.valid).toBe(false);
    expect(result.issues.some((i) => /exceeding token decimals \(6\)/.test(i.message))).toBe(true);
  });
});
