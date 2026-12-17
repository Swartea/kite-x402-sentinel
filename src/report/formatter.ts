import type { AuditReport } from '../protocol/probe.js';

export type OutputFormat = 'text' | 'json' | 'markdown';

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

export function formatAuditReport(report: AuditReport, format: OutputFormat): string {
  if (format === 'json') {
    return JSON.stringify(
      report,
      (_key, value: unknown) => (typeof value === 'bigint' ? value.toString() : value),
      2,
    );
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
