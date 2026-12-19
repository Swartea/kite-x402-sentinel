import { describe, expect, it } from 'vitest';
import type { AuditReport } from '../src/protocol/probe.js';
import { formatAuditReport } from '../src/report/formatter.js';

describe('SARIF 2.1.0 compliance report formatter', () => {
  const sampleReport: AuditReport = {
    timestamp: '2026-12-19T05:00:00.000Z',
    evidenceMode: 'live-http',
    serviceName: 'kite-demo-api',
    network: 'eip155:2368',
    summary: {
      passed: 1,
      warned: 1,
      failed: 1,
      skipped: 0,
      overallStatus: 'fail',
    },
    manifestValidation: { valid: true, issues: [] },
    checks: [
      { id: 'healthz', title: 'Unmonetized /healthz endpoint', status: 'pass', latencyMs: 12, details: 'HTTP 200 OK' },
      {
        id: 'manifest-schema',
        title: 'service.yaml schema & Kite semantic validation',
        status: 'warn',
        details: 'Using http://localhost base_url',
      },
      {
        id: 'x402:GET /v1/quote',
        title: 'HTTP 402 challenge on GET /v1/quote',
        status: 'fail',
        details: 'Expected HTTP 402 without PAYMENT-SIGNATURE, received HTTP 200',
      },
    ],
    challengeAudits: [],
  };

  it('emits valid SARIF 2.1.0 with error/warning results and excludes passing checks from findings', () => {
    const output = formatAuditReport(sampleReport, 'sarif', {
      manifestPath: 'services/kite-demo/service.yaml',
      toolVersion: '0.3.0',
    });
    const sarif = JSON.parse(output);

    expect(sarif.version).toBe('2.1.0');
    expect(sarif.runs).toHaveLength(1);
    expect(sarif.runs[0].tool.driver.name).toBe('kite-x402-sentinel');
    expect(sarif.runs[0].tool.driver.rules).toHaveLength(3);

    const results = sarif.runs[0].results;
    expect(results).toHaveLength(2);
    expect(results[0]).toMatchObject({
      ruleId: 'manifest-schema',
      level: 'warning',
      locations: [{ physicalLocation: { artifactLocation: { uri: 'services/kite-demo/service.yaml' } } }],
    });
    expect(results[1]).toMatchObject({
      ruleId: 'x402:GET /v1/quote',
      level: 'error',
    });
  });
});
