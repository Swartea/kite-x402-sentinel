import yaml from 'js-yaml';
import { z } from 'zod';
import {
  getKiteNetworkConfig,
  normalizeKiteNetwork,
  usdToAtomicUnits,
  type KiteNetworkId,
} from '../kite/networks.js';

const HttpMethodSchema = z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD']);

export const ServiceEndpointSchema = z.object({
  method: HttpMethodSchema,
  path: z
    .string()
    .min(1, 'Endpoint path is required')
    .refine((value) => value.startsWith('/'), 'Endpoint path must start with "/"')
    .refine((value) => !value.includes('..'), 'Endpoint path must not contain dot segments ("..")'),
  description: z.string().min(1, 'Endpoint description is required'),
  price_usd: z.union([z.number(), z.string()]).refine((value) => {
    const str = typeof value === 'number' ? value.toString() : value.trim();
    return /^\d+(?:\.\d+)?$/.test(str) && Number(str) > 0;
  }, 'price_usd must be a positive decimal amount'),
});

export const ServiceManifestSchema = z.object({
  name: z
    .string()
    .min(2)
    .max(64)
    .regex(/^[a-z0-9][a-z0-9-]*$/, 'Service name must be lowercase alphanumeric kebab-case'),
  display_name: z.string().min(1).max(120),
  description: z.string().min(1).max(1000),
  base_url: z.string().url('base_url must be a valid URL'),
  network: z.string().min(1, 'network is required'),
  status: z.enum(['live', 'testnet', 'draft']).default('testnet'),
  categories: z.array(z.string().min(1)).min(1, 'At least one category is required'),
  endpoints: z.array(ServiceEndpointSchema).min(1, 'At least one monetized endpoint is required'),
});

export type ServiceManifest = z.infer<typeof ServiceManifestSchema> & {
  normalizedNetwork: KiteNetworkId;
};

export interface ManifestIssue {
  severity: 'error' | 'warning';
  path: string;
  message: string;
}

export interface ManifestValidationResult {
  valid: boolean;
  manifest?: ServiceManifest;
  issues: ManifestIssue[];
}

export function validateManifestYaml(rawYaml: string): ManifestValidationResult {
  if (typeof rawYaml !== 'string' || rawYaml.trim().length === 0) {
    return {
      valid: false,
      issues: [{ severity: 'error', path: '$', message: 'Manifest YAML content is empty' }],
    };
  }

  let parsed: unknown;
  try {
    // Use CORE_SCHEMA to match YAML 1.2 registry validation (no implicit dates or merge keys)
    parsed = yaml.load(rawYaml, { schema: yaml.CORE_SCHEMA });
  } catch (error) {
    return {
      valid: false,
      issues: [
        {
          severity: 'error',
          path: '$',
          message: `YAML parse error: ${error instanceof Error ? error.message : String(error)}`,
        },
      ],
    };
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return {
      valid: false,
      issues: [{ severity: 'error', path: '$', message: 'Manifest YAML must evaluate to a mapping object' }],
    };
  }

  const schemaResult = ServiceManifestSchema.safeParse(parsed);
  if (!schemaResult.success) {
    return {
      valid: false,
      issues: schemaResult.error.issues.map((issue) => ({
        severity: 'error' as const,
        path: issue.path.length > 0 ? issue.path.join('.') : '$',
        message: issue.message,
      })),
    };
  }

  const data = schemaResult.data;
  const issues: ManifestIssue[] = [];

  // Kite network validation
  const normalizedNetwork = normalizeKiteNetwork(data.network);
  if (!normalizedNetwork) {
    issues.push({
      severity: 'error',
      path: 'network',
      message: `Unsupported Kite network "${data.network}". Expected eip155:2368 or eip155:2366.`,
    });
  }

  // URL transport validation
  const parsedUrl = new URL(data.base_url);
  const isLocalhost = parsedUrl.hostname === '127.0.0.1' || parsedUrl.hostname === 'localhost';
  if (parsedUrl.protocol !== 'https:' && !isLocalhost) {
    issues.push({
      severity: 'error',
      path: 'base_url',
      message: `Non-local base_url must use https:// (got ${parsedUrl.protocol})`,
    });
  } else if (parsedUrl.protocol === 'http:' && isLocalhost) {
    issues.push({
      severity: 'warning',
      path: 'base_url',
      message: 'Using http://localhost base_url (acceptable for local testing only; use https:// for registry submission).',
    });
  }

  // Status vs network alignment check
  if (normalizedNetwork === 'eip155:2368' && data.status === 'live') {
    issues.push({
      severity: 'warning',
      path: 'status',
      message: 'Service targets KiteAI Testnet (eip155:2368) but status is marked "live". Consider "testnet".',
    });
  }
  if (normalizedNetwork === 'eip155:2366' && data.status === 'testnet') {
    issues.push({
      severity: 'warning',
      path: 'status',
      message: 'Service targets KiteAI Mainnet (eip155:2366) but status is marked "testnet".',
    });
  }

  // Endpoint uniqueness & exact atomic price representability
  const seenRoutes = new Set<string>();
  const networkConfig = normalizedNetwork ? getKiteNetworkConfig(normalizedNetwork) : null;

  data.endpoints.forEach((ep, index) => {
    const routeKey = `${ep.method} ${ep.path}`;
    if (seenRoutes.has(routeKey)) {
      issues.push({
        severity: 'error',
        path: `endpoints[${index}]`,
        message: `Duplicate endpoint route: ${routeKey}`,
      });
    }
    seenRoutes.add(routeKey);

    if (ep.path === '/healthz') {
      issues.push({
        severity: 'error',
        path: `endpoints[${index}].path`,
        message: '/healthz must remain unmonetized and should not be listed as a paid x402 endpoint',
      });
    }

    if (networkConfig) {
      try {
        const atomic = usdToAtomicUnits(ep.price_usd, networkConfig.settlementAsset.decimals);
        if (atomic <= 0n) {
          issues.push({
            severity: 'error',
            path: `endpoints[${index}].price_usd`,
            message: 'price_usd must convert to a positive atomic amount',
          });
        }
      } catch (error) {
        issues.push({
          severity: 'error',
          path: `endpoints[${index}].price_usd`,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }
  });

  const hasErrors = issues.some((item) => item.severity === 'error');
  if (hasErrors || !normalizedNetwork) {
    return { valid: false, issues };
  }

  return {
    valid: true,
    manifest: { ...data, normalizedNetwork },
    issues,
  };
}
