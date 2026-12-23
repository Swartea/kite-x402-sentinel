import { isAddress, type Address } from 'viem';
import {
  DEFAULT_FACILITATOR_URL,
  getKiteNetworkConfig,
  normalizeKiteNetwork,
  usdToAtomicUnits,
  type KiteNetworkId,
} from '../kite/networks.js';
import type { ServiceManifest } from '../manifest/validator.js';

export interface WellKnownX402Endpoint {
  method: string;
  path: string;
  description?: string;
  scheme: string;
  network: KiteNetworkId;
  asset: Address;
  amount: string;
  payTo: Address;
  maxTimeoutSeconds?: number;
}

export interface WellKnownX402Document {
  x402Version: number;
  service: string;
  network: KiteNetworkId;
  facilitator?: string;
  endpoints: WellKnownX402Endpoint[];
}

export interface DiscoveryIssue {
  severity: 'error' | 'warning';
  code: string;
  message: string;
}

export interface DiscoveryAuditResult {
  discoveryUrl: string;
  valid: boolean;
  httpStatus?: number;
  document?: WellKnownX402Document;
  issues: DiscoveryIssue[];
}

export interface DiscoverOptions {
  expectedNetwork?: KiteNetworkId;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

/**
 * Generates a spec-friendly /.well-known/x402 discovery payload from a validated Kite service.yaml manifest.
 */
export function buildWellKnownX402Document(
  manifest: ServiceManifest,
  payTo: Address,
  options: { facilitatorUrl?: string; maxTimeoutSeconds?: number } = {},
): WellKnownX402Document {
  if (!isAddress(payTo)) {
    throw new Error(`Invalid payTo address: "${payTo}"`);
  }
  const networkCfg = getKiteNetworkConfig(manifest.normalizedNetwork);
  return {
    x402Version: 2,
    service: manifest.name,
    network: networkCfg.id,
    facilitator: options.facilitatorUrl ?? DEFAULT_FACILITATOR_URL,
    endpoints: manifest.endpoints.map((ep) => ({
      method: ep.method,
      path: ep.path,
      description: ep.description,
      scheme: 'exact',
      network: networkCfg.id,
      asset: networkCfg.settlementAsset.address,
      amount: usdToAtomicUnits(ep.price_usd, networkCfg.settlementAsset.decimals).toString(),
      payTo,
      maxTimeoutSeconds: options.maxTimeoutSeconds ?? 120,
    })),
  };
}

/**
 * Validates a parsed /.well-known/x402 JSON payload against KiteAI network, asset, and endpoint rules.
 */
export function validateWellKnownX402Document(
  payload: unknown,
  discoveryUrl: string,
  expectedNetwork?: KiteNetworkId,
): DiscoveryAuditResult {
  const issues: DiscoveryIssue[] = [];
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    return {
      discoveryUrl,
      valid: false,
      issues: [{ severity: 'error', code: 'INVALID_DOCUMENT', message: 'Discovery payload must be a JSON object' }],
    };
  }

  const obj = payload as Record<string, unknown>;
  const version = obj.x402Version;
  if (version !== 1 && version !== 2) {
    issues.push({
      severity: 'error',
      code: 'UNSUPPORTED_VERSION',
      message: `Unsupported x402Version "${String(version)}" (expected 1 or 2)`,
    });
  }

  const service = typeof obj.service === 'string' ? obj.service.trim() : '';
  if (!service) {
    issues.push({
      severity: 'error',
      code: 'MISSING_SERVICE_NAME',
      message: 'Discovery document must declare a non-empty "service" string',
    });
  }

  const rawNetwork = typeof obj.network === 'string' ? obj.network : '';
  const network = normalizeKiteNetwork(rawNetwork);
  if (!network) {
    issues.push({
      severity: 'error',
      code: 'UNSUPPORTED_NETWORK',
      message: `Unsupported Kite network "${rawNetwork}" (expected eip155:2368 or eip155:2366)`,
    });
  } else if (expectedNetwork && network !== expectedNetwork) {
    issues.push({
      severity: 'error',
      code: 'NETWORK_MISMATCH',
      message: `Document network "${network}" does not match expected "${expectedNetwork}"`,
    });
  }

  if (!Array.isArray(obj.endpoints) || obj.endpoints.length === 0) {
    issues.push({
      severity: 'error',
      code: 'EMPTY_ENDPOINTS',
      message: 'Discovery document must include a non-empty "endpoints" array',
    });
    return { discoveryUrl, valid: false, issues };
  }

  const networkCfg = network ? getKiteNetworkConfig(network) : null;
  const parsedEndpoints: WellKnownX402Endpoint[] = [];

  obj.endpoints.forEach((rawEp, idx) => {
    const prefix = `endpoints[${idx}]`;
    if (typeof rawEp !== 'object' || rawEp === null || Array.isArray(rawEp)) {
      issues.push({ severity: 'error', code: 'INVALID_ENDPOINT', message: `${prefix} must be an object` });
      return;
    }
    const ep = rawEp as Record<string, unknown>;
    const method = typeof ep.method === 'string' ? ep.method.toUpperCase().trim() : '';
    const epPath = typeof ep.path === 'string' ? ep.path.trim() : '';
    if (!method || !epPath.startsWith('/')) {
      issues.push({
        severity: 'error',
        code: 'INVALID_ENDPOINT_ROUTE',
        message: `${prefix} must declare a valid HTTP method and path starting with "/"`,
      });
      return;
    }
    if (epPath === '/healthz') {
      issues.push({
        severity: 'error',
        code: 'MONETIZED_HEALTHZ',
        message: `${prefix} must not advertise /healthz as a paid endpoint`,
      });
    }

    const scheme = typeof ep.scheme === 'string' ? ep.scheme.trim() : '';
    if (scheme !== 'exact') {
      issues.push({
        severity: 'error',
        code: 'UNSUPPORTED_SCHEME',
        message: `${prefix}.scheme "${scheme}" is not supported (expected "exact")`,
      });
    }

    const epNetworkRaw = typeof ep.network === 'string' ? ep.network : rawNetwork;
    const epNetwork = normalizeKiteNetwork(epNetworkRaw);
    if (!epNetwork) {
      issues.push({
        severity: 'error',
        code: 'UNSUPPORTED_NETWORK',
        message: `${prefix}.network "${epNetworkRaw}" is not a supported KiteAI network`,
      });
      return;
    }
    const epCfg = networkCfg && epNetwork === networkCfg.id ? networkCfg : getKiteNetworkConfig(epNetwork);

    const asset = typeof ep.asset === 'string' ? ep.asset.trim() : '';
    if (!isAddress(asset)) {
      issues.push({ severity: 'error', code: 'INVALID_ASSET', message: `${prefix}.asset is not a valid EVM address` });
      return;
    }
    if (asset.toLowerCase() !== epCfg.settlementAsset.address.toLowerCase()) {
      issues.push({
        severity: 'error',
        code: 'UNEXPECTED_ASSET',
        message: `${prefix}.asset "${asset}" does not match ${epCfg.name} ${epCfg.settlementAsset.symbol} (${epCfg.settlementAsset.address})`,
      });
    }

    const payTo = typeof ep.payTo === 'string' ? ep.payTo.trim() : '';
    if (!isAddress(payTo)) {
      issues.push({ severity: 'error', code: 'INVALID_PAY_TO', message: `${prefix}.payTo is not a valid EVM address` });
      return;
    }

    const amount = typeof ep.amount === 'string' ? ep.amount.trim() : '';
    if (!/^\d+$/.test(amount) || BigInt(amount) <= 0n) {
      issues.push({
        severity: 'error',
        code: 'INVALID_AMOUNT',
        message: `${prefix}.amount "${amount}" must be a positive integer string in atomic units`,
      });
      return;
    }

    parsedEndpoints.push({
      method,
      path: epPath,
      description: typeof ep.description === 'string' ? ep.description : undefined,
      scheme,
      network: epNetwork,
      asset: asset as Address,
      amount,
      payTo: payTo as Address,
      maxTimeoutSeconds: typeof ep.maxTimeoutSeconds === 'number' ? ep.maxTimeoutSeconds : undefined,
    });
  });

  const hasErrors = issues.some((i) => i.severity === 'error');
  return {
    discoveryUrl,
    valid: !hasErrors && parsedEndpoints.length > 0 && network !== null,
    document:
      network !== null && parsedEndpoints.length > 0
        ? {
            x402Version: Number(version),
            service,
            network,
            facilitator: typeof obj.facilitator === 'string' ? obj.facilitator : undefined,
            endpoints: parsedEndpoints,
          }
        : undefined,
    issues,
  };
}

/**
 * Fetches and audits <baseUrl>/.well-known/x402 for KiteAI x402 payment discovery compliance.
 */
export async function discoverWellKnownX402(
  baseUrl: string,
  options: DiscoverOptions = {},
): Promise<DiscoveryAuditResult> {
  const discoveryUrl = new URL('/.well-known/x402', baseUrl).href;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? 8_000;

  let response: Response;
  try {
    response = await fetchImpl(discoveryUrl, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    return {
      discoveryUrl,
      valid: false,
      issues: [
        {
          severity: 'error',
          code: 'NETWORK_ERROR',
          message: `Failed to fetch ${discoveryUrl}: ${error instanceof Error ? error.message : String(error)}`,
        },
      ],
    };
  }

  if (response.status !== 200) {
    return {
      discoveryUrl,
      valid: false,
      httpStatus: response.status,
      issues: [
        {
          severity: 'error',
          code: 'HTTP_ERROR',
          message: `Expected HTTP 200 from ${discoveryUrl}, received HTTP ${response.status}`,
        },
      ],
    };
  }

  let json: unknown;
  try {
    json = await response.json();
  } catch (error) {
    return {
      discoveryUrl,
      valid: false,
      httpStatus: response.status,
      issues: [
        {
          severity: 'error',
          code: 'INVALID_JSON',
          message: `Discovery endpoint returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
        },
      ],
    };
  }

  const result = validateWellKnownX402Document(json, discoveryUrl, options.expectedNetwork);
  return { ...result, httpStatus: response.status };
}
