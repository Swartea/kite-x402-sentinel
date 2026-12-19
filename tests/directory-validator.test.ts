import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { validateManifestDirectory } from '../src/manifest/directory.js';

function makeManifest(name: string, url: string): string {
  return `name: ${name}
display_name: ${name}
description: Batch test service ${name}
base_url: ${url}
network: eip155:2368
status: testnet
categories: [Data]
endpoints:
  - method: GET
    path: /v1/ping
    description: Ping endpoint
    price_usd: "0.005"
`;
}

describe('validateManifestDirectory batch registry validator', () => {
  it('validates all nested service.yaml files and passes when names are unique', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kite-sentinel-dir-ok-'));
    try {
      fs.mkdirSync(path.join(tmpDir, 'svc-a'), { recursive: true });
      fs.mkdirSync(path.join(tmpDir, 'svc-b'), { recursive: true });
      fs.writeFileSync(path.join(tmpDir, 'svc-a', 'service.yaml'), makeManifest('svc-alpha', 'https://a.example.com'));
      fs.writeFileSync(path.join(tmpDir, 'svc-b', 'service.yaml'), makeManifest('svc-beta', 'https://b.example.com'));

      const report = validateManifestDirectory(tmpDir);
      expect(report.valid).toBe(true);
      expect(report.scannedFiles).toBe(2);
      expect(report.validCount).toBe(2);
      expect(report.invalidCount).toBe(0);
      expect(report.crossManifestIssues).toHaveLength(0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('detects duplicate service names across different service.yaml files', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kite-sentinel-dir-dup-'));
    try {
      fs.mkdirSync(path.join(tmpDir, 'dir1'), { recursive: true });
      fs.mkdirSync(path.join(tmpDir, 'dir2'), { recursive: true });
      fs.writeFileSync(path.join(tmpDir, 'dir1', 'service.yaml'), makeManifest('same-name', 'https://a.example.com'));
      fs.writeFileSync(path.join(tmpDir, 'dir2', 'service.yaml'), makeManifest('same-name', 'https://b.example.com'));

      const report = validateManifestDirectory(tmpDir);
      expect(report.valid).toBe(false);
      expect(report.crossManifestIssues.some((i) => /Duplicate service name "same-name"/.test(i.message))).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('fails when directory contains no service.yaml manifests', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kite-sentinel-dir-empty-'));
    try {
      const report = validateManifestDirectory(tmpDir);
      expect(report.valid).toBe(false);
      expect(report.scannedFiles).toBe(0);
      expect(report.crossManifestIssues[0]?.message).toMatch(/No service\.yaml/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
