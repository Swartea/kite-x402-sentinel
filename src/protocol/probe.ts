import {
  DEFAULT_FACILITATOR_URL,
  getKiteNetworkConfig,
  inspectKiteRpc,
  normalizeKiteNetwork,
  type KiteNetworkId,
  type KiteRpcInspectionResult,
} from '../kite/networks.js';
import { validateManifestYaml, type ManifestValidationResult, type ServiceManifest } from '../manifest/validator.js';
import { parseAndAuditChallenge, type ChallengeAuditResult } from './challenge.js';

export type CheckStatus = 'pass' | 'warn' | 'fail' | 'skipped';

export interface AuditCheck {
  id: string;
  title: string;
  status: CheckStatus;
  latencyMs?: number;
  details: string;
}

export interface AuditReport {
  timestamp: string;
  evidenceMode: 'live-http' | 'live-http+rpc' | 'offline-manifest';
  serviceName?: string;
  network?: KiteNetworkId;
  summary: {
    passed: number;
    warned: number;
    failed: number;
    skipped: number;
    overallStatus: 'pass' | 'warn' | 'fail';
  };
  manifestValidation: ManifestValidationResult;
  checks: AuditCheck[];
  challengeAudits: Array<{
    endpoint: string;
    httpStatus: number;
    result?: ChallengeAuditResult;
  }>;
  rpcInspection?: KiteRpcInspectionResult;
}

export interface AuditServiceOptions {
  manifestYaml: string;
  endpointPath?: string;
  facilitatorUrl?: string;
  includeRpc?: boolean;
  rpcUrl?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

function summarizeChecks(checks: AuditCheck[]): AuditReport['summary'] {
  let passed = 0;
  let warned = 0;
  let failed = 0;
  let skipped = 0;
  for (const check of checks) {
    if (check.status === 'pass') passed++;
    else if (check.status === 'warn') warned++;
    else if (check.status === 'fail') failed++;
    else skipped++;
  }
  const overallStatus = failed > 0 ? 'fail' : warned > 0 ? 'warn' : 'pass';
  return { passed, warned, failed, skipped, overallStatus };
}

async function fetchWithTimeout(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<{ response: Response; latencyMs: number }> {
  const startedAt = Date.now();
  const response = await fetchImpl(url, {
    ...init,
    signal: AbortSignal.timeout(timeoutMs),
  });
  return { response, latencyMs: Date.now() - startedAt };
}

/**
 * Runs a full compliance audit for a Kite x402 service manifest:
 * 1. Validates service.yaml schema and Kite semantics
 * 2. Probes unmonetized /healthz
 * 3. Probes Pieverse Facilitator /v2/supported for Kite network compatibility
 * 4. Probes monetized endpoints without PAYMENT-SIGNATURE to verify HTTP 402 + PAYMENT-REQUIRED
 * 5. Optionally performs read-only Kite Chain RPC verification via viem
 */
export async function auditService(options: AuditServiceOptions): Promise<AuditReport> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? 8_000;
  const checks: AuditCheck[] = [];
  const challengeAudits: AuditReport['challengeAudits'] = [];

  const manifestValidation = validateManifestYaml(options.manifestYaml);
  if (!manifestValidation.valid || !manifestValidation.manifest) {
    checks.push({
      id: 'manifest-schema',
      title: 'service.yaml schema & Kite semantic validation',
      status: 'fail',
      details: manifestValidation.issues.map((i) => `[${i.severity}] ${i.path}: ${i.message}`).join('; '),
    });
    return {
      timestamp: new Date().toISOString(),
      evidenceMode: 'offline-manifest',
      summary: summarizeChecks(checks),
      manifestValidation,
      checks,
      challengeAudits,
    };
  }

  const manifest: ServiceManifest = manifestValidation.manifest;
  const networkCfg = getKiteNetworkConfig(manifest.normalizedNetwork);

  checks.push({
    id: 'manifest-schema',
    title: 'service.yaml schema & Kite semantic validation',
    status: manifestValidation.issues.some((i) => i.severity === 'warning') ? 'warn' : 'pass',
    details:
      manifestValidation.issues.length > 0
        ? manifestValidation.issues.map((i) => `[${i.severity}] ${i.path}: ${i.message}`).join('; ')
        : `Valid Kite x402 manifest (${manifest.name} on ${manifest.normalizedNetwork})`,
  });

  // 2. Probe /healthz (must be unmonetized HTTP 200)
  const healthUrl = new URL('/healthz', manifest.base_url).href;
  try {
    const { response, latencyMs } = await fetchWithTimeout(
      fetchImpl,
      healthUrl,
      { method: 'GET', headers: { Accept: 'application/json' } },
      timeoutMs,
    );
    if (response.status !== 200) {
      checks.push({
        id: 'healthz',
        title: 'Unmonetized /healthz endpoint',
        status: 'fail',
        latencyMs,
        details: `Expected HTTP 200 from ${healthUrl}, received HTTP ${response.status}`,
      });
    } else {
      let body: Record<string, unknown> | null = null;
      try {
        const parsed = await response.json();
        if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
          body = parsed as Record<string, unknown>;
        }
      } catch {
        // Non-JSON /healthz is handled below
      }
      if (!body) {
        checks.push({
          id: 'healthz',
          title: 'Unmonetized /healthz endpoint',
          status: 'warn',
          latencyMs,
          details: `HTTP 200 from ${healthUrl}, but body was not a JSON object`,
        });
      } else {
        const warnings: string[] = [];
        if (typeof body.network === 'string') {
          const reportedNet = normalizeKiteNetwork(body.network);
          if (reportedNet !== manifest.normalizedNetwork) {
            warnings.push(`healthz network "${body.network}" != manifest "${manifest.normalizedNetwork}"`);
          }
        }
        if (
          typeof body.asset === 'string' &&
          body.asset.toLowerCase() !== networkCfg.settlementAsset.address.toLowerCase()
        ) {
          warnings.push(
            `healthz asset "${body.asset}" != ${networkCfg.settlementAsset.symbol} (${networkCfg.settlementAsset.address})`,
          );
        }
        checks.push({
          id: 'healthz',
          title: 'Unmonetized /healthz endpoint',
          status: warnings.length > 0 ? 'fail' : 'pass',
          latencyMs,
          details:
            warnings.length > 0
              ? warnings.join('; ')
              : `HTTP 200 OK (${latencyMs}ms) aligned with ${manifest.normalizedNetwork}`,
        });
      }
    }
  } catch (error) {
    checks.push({
      id: 'healthz',
      title: 'Unmonetized /healthz endpoint',
      status: 'fail',
      details: `Failed to reach ${healthUrl}: ${error instanceof Error ? error.message : String(error)}`,
    });
  }

  // 3. Probe Pieverse Facilitator /v2/supported
  const facilitatorBase = (options.facilitatorUrl ?? DEFAULT_FACILITATOR_URL).replace(/\/+$/, '');
  const supportedUrl = `${facilitatorBase}/supported`;
  try {
    const { response, latencyMs } = await fetchWithTimeout(
      fetchImpl,
      supportedUrl,
      { method: 'GET', headers: { Accept: 'application/json' } },
      timeoutMs,
    );
    if (response.status !== 200) {
      checks.push({
        id: 'facilitator',
        title: 'Facilitator /supported capability check',
        status: 'fail',
        latencyMs,
        details: `Facilitator ${supportedUrl} returned HTTP ${response.status}`,
      });
    } else {
      const json = (await response.json()) as { kinds?: Array<{ scheme?: string; network?: string }> };
      const kinds = Array.isArray(json.kinds) ? json.kinds : [];
      const supportsNetwork = kinds.some(
        (kind) =>
          kind.scheme === 'exact' &&
          typeof kind.network === 'string' &&
          normalizeKiteNetwork(kind.network) === manifest.normalizedNetwork,
      );
      checks.push({
        id: 'facilitator',
        title: 'Facilitator /supported capability check',
        status: supportsNetwork ? 'pass' : 'fail',
        latencyMs,
        details: supportsNetwork
          ? `Facilitator supports exact/${manifest.normalizedNetwork} (${latencyMs}ms)`
          : `Facilitator did not advertise exact/${manifest.normalizedNetwork} in kinds[]`,
      });
    }
  } catch (error) {
    checks.push({
      id: 'facilitator',
      title: 'Facilitator /supported capability check',
      status: 'fail',
      details: `Failed to query facilitator ${supportedUrl}: ${error instanceof Error ? error.message : String(error)}`,
    });
  }

  // 4. Probe monetized endpoints for HTTP 402 + valid PAYMENT-REQUIRED header
  const targetEndpoints = options.endpointPath
    ? manifest.endpoints.filter((ep) => ep.path === options.endpointPath)
    : manifest.endpoints;

  if (targetEndpoints.length === 0) {
    checks.push({
      id: 'endpoint-filter',
      title: 'Endpoint filter match',
      status: 'fail',
      details: `No endpoint matching "${options.endpointPath}" found in manifest`,
    });
  }

  for (const ep of targetEndpoints) {
    const endpointUrl = new URL(ep.path, manifest.base_url).href;
    const label = `${ep.method} ${ep.path}`;
    try {
      const init: RequestInit = {
        method: ep.method,
        headers: {
          Accept: 'application/json',
          ...(ep.method !== 'GET' && ep.method !== 'HEAD' ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(ep.method !== 'GET' && ep.method !== 'HEAD' ? { body: '{}' } : {}),
      };
      const { response, latencyMs } = await fetchWithTimeout(fetchImpl, endpointUrl, init, timeoutMs);
      if (response.status !== 402) {
        challengeAudits.push({ endpoint: label, httpStatus: response.status });
        checks.push({
          id: `x402:${label}`,
          title: `HTTP 402 challenge on ${label}`,
          status: 'fail',
          latencyMs,
          details: `Expected HTTP 402 without PAYMENT-SIGNATURE, received HTTP ${response.status}`,
        });
        continue;
      }

      const header = response.headers.get('payment-required') ?? '';
      const challengeAudit = parseAndAuditChallenge(header, {
        expectedNetwork: manifest.normalizedNetwork,
        expectedPriceUsd: ep.price_usd,
      });
      challengeAudits.push({ endpoint: label, httpStatus: 402, result: challengeAudit });

      const hasWarnings = challengeAudit.issues.some((i) => i.severity === 'warning');
      checks.push({
        id: `x402:${label}`,
        title: `HTTP 402 challenge on ${label}`,
        status: !challengeAudit.valid ? 'fail' : hasWarnings ? 'warn' : 'pass',
        latencyMs,
        details: challengeAudit.valid
          ? `Valid x402 v${challengeAudit.challenge?.x402Version} challenge (${ep.price_usd} USD on ${manifest.normalizedNetwork})`
          : challengeAudit.issues.map((i) => `[${i.code}] ${i.message}`).join('; '),
      });
    } catch (error) {
      checks.push({
        id: `x402:${label}`,
        title: `HTTP 402 challenge on ${label}`,
        status: 'fail',
        details: `Failed to reach ${endpointUrl}: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }

  // 5. Optional read-only Kite RPC check
  let rpcInspection: KiteRpcInspectionResult | undefined;
  if (options.includeRpc) {
    try {
      rpcInspection = await inspectKiteRpc({
        network: manifest.normalizedNetwork,
        rpcUrl: options.rpcUrl,
        timeoutMs,
      });
      const ok = rpcInspection.chainIdMatches && rpcInspection.settlementAsset.decimalsMatch !== false;
      checks.push({
        id: 'kite-rpc',
        title: `Kite Chain read-only RPC check (${manifest.normalizedNetwork})`,
        status: !ok ? 'fail' : rpcInspection.warnings.length > 0 ? 'warn' : 'pass',
        latencyMs: rpcInspection.latencyMs,
        details: ok
          ? `chainId=${rpcInspection.observedChainId}, block=#${rpcInspection.blockNumber}, token=${rpcInspection.settlementAsset.observedName ?? networkCfg.settlementAsset.symbol} (${rpcInspection.settlementAsset.observedDecimals ?? '?'} decimals)`
          : rpcInspection.warnings.join('; '),
      });
    } catch (error) {
      checks.push({
        id: 'kite-rpc',
        title: `Kite Chain read-only RPC check (${manifest.normalizedNetwork})`,
        status: 'fail',
        details: `RPC check failed: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }

  return {
    timestamp: new Date().toISOString(),
    evidenceMode: options.includeRpc ? 'live-http+rpc' : 'live-http',
    serviceName: manifest.name,
    network: manifest.normalizedNetwork,
    summary: summarizeChecks(checks),
    manifestValidation,
    checks,
    challengeAudits,
    rpcInspection,
  };
}
