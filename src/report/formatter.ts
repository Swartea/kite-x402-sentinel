import type { AuditReport } from '../protocol/probe.js';

export type OutputFormat = 'text' | 'json' | 'markdown' | 'sarif';

export interface FormatOptions {
  manifestPath?: string;
  toolVersion?: string;
}

function statusBadge(status: 'pass' | 'warn' | 'fail' | 'skipped'): string {
  switch (status) {
    case 'pass':
      return '[PASS]';
    case 'warn':
      return '[WARN]';
    case 'fail':
      return '[FAIL]';
    case 'skipped':
      return '[SKIP]';
  }
}

export function formatAuditReport(
  report: AuditReport,
  format: OutputFormat,
  options: FormatOptions = {},
): string {
  if (format === 'json') {
    return JSON.stringify(
      report,
      (_key, value: unknown) => (typeof value === 'bigint' ? value.toString() : value),
      2,
    );
  }

  if (format === 'sarif') {
    const artifactUri = options.manifestPath ?? 'service.yaml';
    const findings = report.checks.filter((check) => check.status === 'fail' || check.status === 'warn');
    const rules = Array.from(new Map(report.checks.map((c) => [c.id, c])).values()).map((check) => ({
      id: check.id,
      name: check.id.replace(/[^A-Za-z0-9]/g, '_'),
      shortDescription: { text: check.title },
    }));
    const sarif = {
      $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
      version: '2.1.0',
      runs: [
        {
          tool: {
            driver: {
              name: 'kite-x402-sentinel',
              version: options.toolVersion ?? '0.3.0',
              informationUri: 'https://github.com/Swartea/kite-x402-sentinel',
              rules,
            },
          },
          results: findings.map((check) => ({
            ruleId: check.id,
            level: check.status === 'fail' ? 'error' : 'warning',
            message: { text: `${check.title}: ${check.details}` },
            locations: [
              {
                physicalLocation: {
                  artifactLocation: { uri: artifactUri },
                },
              },
            ],
          })),
        },
      ],
    };
    return JSON.stringify(sarif, null, 2);
  }

  if (format === 'markdown') {
    const lines: string[] = [
      `# Kite x402 Sentinel Compliance Report`,
      '',
      `- **Service**: \`${report.serviceName ?? 'unknown'}\``,
      `- **Network**: \`${report.network ?? 'unknown'}\``,
      `- **Evidence Mode**: \`${report.evidenceMode}\``,
      `- **Overall Status**: **${report.summary.overallStatus.toUpperCase()}** (${report.summary.passed} pass, ${report.summary.warned} warn, ${report.summary.failed} fail)`,
      `- **Timestamp**: ${report.timestamp}`,
      '',
      '| Check | Status | Latency | Details |',
      '| --- | --- | --- | --- |',
    ];
    for (const check of report.checks) {
      const latency = check.latencyMs !== undefined ? `${check.latencyMs}ms` : '—';
      const escapedDetails = check.details.replace(/\|/g, '\\|');
      lines.push(`| ${check.title} | ${check.status.toUpperCase()} | ${latency} | ${escapedDetails} |`);
    }
    return lines.join('\n');
  }

  // Default human-readable text output
  const lines: string[] = [
    `Kite x402 Sentinel Audit — ${report.serviceName ?? 'unknown'} (${report.network ?? 'unknown'})`,
    `Mode: ${report.evidenceMode} | Overall: ${report.summary.overallStatus.toUpperCase()} (${report.summary.passed} pass, ${report.summary.warned} warn, ${report.summary.failed} fail)`,
    '-'.repeat(72),
  ];
  for (const check of report.checks) {
    const latency = check.latencyMs !== undefined ? ` (${check.latencyMs}ms)` : '';
    lines.push(`${statusBadge(check.status)} ${check.title}${latency}`);
    lines.push(`       ${check.details}`);
  }
  return lines.join('\n');
}
