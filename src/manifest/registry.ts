import { validateManifestYaml, type ManifestIssue, type ManifestValidationResult } from './validator.js';

export const DEFAULT_KITE_REGISTRY_REPO = 'gokite-ai/kite-x402-services';

export interface RemoteRegistryEntry {
  path: string;
  result: ManifestValidationResult;
}

export interface RemoteRegistryAuditReport {
  repo: string;
  ref: string;
  fetchedAt: string;
  scannedFiles: number;
  validCount: number;
  invalidCount: number;
  valid: boolean;
  entries: RemoteRegistryEntry[];
  crossManifestIssues: ManifestIssue[];
}

export interface AuditRemoteRegistryOptions {
  repo?: string;
  ref?: string;
  githubToken?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

interface GitHubTreeItem {
  path?: string;
  type?: string;
}

/**
 * Fetches services/<name>/service.yaml manifests from the official KiteAI x402 services repository
 * (default: gokite-ai/kite-x402-services) via GitHub REST API and validates every manifest.
 */
export async function auditRemoteKiteRegistry(
  options: AuditRemoteRegistryOptions = {},
): Promise<RemoteRegistryAuditReport> {
  const repo = options.repo ?? DEFAULT_KITE_REGISTRY_REPO;
  const ref = options.ref ?? 'main';
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? 12_000;

  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'kite-x402-sentinel',
  };
  if (options.githubToken) {
    headers.Authorization = `Bearer ${options.githubToken}`;
  }

  const treeUrl = `https://api.github.com/repos/${repo}/git/trees/${encodeURIComponent(ref)}?recursive=1`;
  const treeResp = await fetchImpl(treeUrl, {
    headers,
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!treeResp.ok) {
    throw new Error(`Failed to fetch registry tree from ${treeUrl}: HTTP ${treeResp.status}`);
  }
  const treeJson = (await treeResp.json()) as { tree?: GitHubTreeItem[] };
  const treeItems = Array.isArray(treeJson.tree) ? treeJson.tree : [];

  const manifestPaths = treeItems
    .filter(
      (item): item is { path: string; type: string } =>
        item.type === 'blob' &&
        typeof item.path === 'string' &&
        /^services\/[^/]+\/service\.ya?ml$/i.test(item.path),
    )
    .map((item) => item.path)
    .sort();

  const entries: RemoteRegistryEntry[] = [];
  const crossManifestIssues: ManifestIssue[] = [];
  const seenNames = new Map<string, string>();
  let validCount = 0;
  let invalidCount = 0;

  for (const manifestPath of manifestPaths) {
    const rawUrl = `https://raw.githubusercontent.com/${repo}/${encodeURIComponent(ref)}/${manifestPath}`;
    const resp = await fetchImpl(rawUrl, {
      headers: { 'User-Agent': 'kite-x402-sentinel' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!resp.ok) {
      invalidCount++;
      entries.push({
        path: manifestPath,
        result: {
          valid: false,
          issues: [
            {
              severity: 'error',
              path: manifestPath,
              message: `Failed to fetch raw manifest (${rawUrl}): HTTP ${resp.status}`,
            },
          ],
        },
      });
      continue;
    }

    const rawYaml = await resp.text();
    const result = validateManifestYaml(rawYaml);
    entries.push({ path: manifestPath, result });

    if (result.valid && result.manifest) {
      validCount++;
      const prev = seenNames.get(result.manifest.name);
      if (prev) {
        crossManifestIssues.push({
          severity: 'error',
          path: manifestPath,
          message: `Duplicate service name "${result.manifest.name}" (already defined in ${prev})`,
        });
      } else {
        seenNames.set(result.manifest.name, manifestPath);
      }
    } else {
      invalidCount++;
    }
  }

  if (manifestPaths.length === 0) {
    crossManifestIssues.push({
      severity: 'error',
      path: '$',
      message: `No services/*/service.yaml manifests found in ${repo}@${ref}`,
    });
  }

  const hasCrossErrors = crossManifestIssues.some((i) => i.severity === 'error');
  return {
    repo,
    ref,
    fetchedAt: new Date().toISOString(),
    scannedFiles: manifestPaths.length,
    validCount,
    invalidCount,
    valid: invalidCount === 0 && !hasCrossErrors,
    entries,
    crossManifestIssues,
  };
}
