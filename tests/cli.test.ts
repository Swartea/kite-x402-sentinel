import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { KITE_NETWORKS } from '../src/kite/networks.js';

const ROOT_DIR = fileURLToPath(new URL('..', import.meta.url));
const TSX_BIN = path.join(ROOT_DIR, 'node_modules', '.bin', 'tsx');
const CLI_ENTRY = path.join(ROOT_DIR, 'src', 'cli.ts');

function runCli(args: string[]) {
  return spawnSync(TSX_BIN, [CLI_ENTRY, ...args], {
    cwd: ROOT_DIR,
    encoding: 'utf8',
    timeout: 15_000,
  });
}

describe('kite-x402-sentinel CLI subprocess integration', () => {
  const asset = KITE_NETWORKS['eip155:2368'].settlementAsset;
  const challenge = Buffer.from(
    JSON.stringify({
      x402Version: 2,
      accepts: [
        {
          scheme: 'exact',
          network: 'eip155:2368',
          asset: asset.address,
          maxAmountRequired: '5000000000000000',
          payTo: '0x2222222222222222222222222222222222222222',
          maxTimeoutSeconds: 120,
          extra: { name: asset.eip712Name, version: asset.eip712Version },
        },
      ],
    }),
    'utf8',
  ).toString('base64');

  it('validates examples/sample-service.yaml with JSON output and exit code 0', () => {
    const out = execFileSync(TSX_BIN, [CLI_ENTRY, 'validate', 'examples/sample-service.yaml', '--format', 'json'], {
      cwd: ROOT_DIR,
      encoding: 'utf8',
    });
    const parsed = JSON.parse(out);
    expect(parsed.valid).toBe(true);
    expect(parsed.manifest.name).toBe('kite-weather-oracle');
  });

  it('enforces persistent daily caps across dry-run-pay invocations via --state-file', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kite-sentinel-cli-'));
    const stateFile = path.join(tmpDir, 'state.json');

    try {
      // First 0.005 USD call succeeds under 0.008 daily cap
      const first = runCli([
        'dry-run-pay',
        '--challenge',
        challenge,
        '--max-usd',
        '0.01',
        '--max-daily-usd',
        '0.008',
        '--state-file',
        stateFile,
      ]);
      expect(first.status).toBe(0);
      const firstJson = JSON.parse(first.stdout);
      expect(firstJson.signatureVerifiedLocally).toBe(true);

      // Second 0.005 USD call is blocked (0.005 + 0.005 > 0.008) with exit code 2
      const second = runCli([
        'dry-run-pay',
        '--challenge',
        challenge,
        '--max-usd',
        '0.01',
        '--max-daily-usd',
        '0.008',
        '--state-file',
        stateFile,
      ]);
      expect(second.status).toBe(2);
      expect(second.stderr).toMatch(/EXCEEDS_DAILY_CAP/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
