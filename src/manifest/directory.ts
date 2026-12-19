import fs from 'node:fs';
import path from 'node:path';
import { validateManifestYaml, type ManifestIssue, type ManifestValidationResult } from './validator.js';

export interface DirectoryManifestEntry {
  relativePath: string;
  result: ManifestValidationResult;
}

export interface DirectoryValidationReport {
  rootDir: string;
  scannedFiles: number;
  validCount: number;
  invalidCount: number;
  valid: boolean;
  entries: DirectoryManifestEntry[];
  crossManifestIssues: ManifestIssue[];
}

function collectManifestFiles(rootDir: string, currentDir: string, acc: string[]): void {
  const entries = fs.readdirSync(currentDir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules' || entry.name === 'dist') {
      continue;
    }
    const fullPath = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      collectManifestFiles(rootDir, fullPath, acc);
    } else if (entry.isFile() && (entry.name === 'service.yaml' || entry.name === 'service.yml')) {
      acc.push(fullPath);
    }
  }
}

/**
 * Recursively scans a directory (e.g. kite-x402-services/services/) for service.yaml manifests,
 * validates every file against Kite x402 schema/semantics, and checks cross-service name uniqueness.
 */
export function validateManifestDirectory(rootDir: string): DirectoryValidationReport {
  const resolvedRoot = path.resolve(rootDir);
  if (!fs.existsSync(resolvedRoot) || !fs.statSync(resolvedRoot).isDirectory()) {
    throw new Error(`Directory not found: "${rootDir}"`);
  }

  const manifestPaths: string[] = [];
  collectManifestFiles(resolvedRoot, resolvedRoot, manifestPaths);
  manifestPaths.sort();

  const entries: DirectoryManifestEntry[] = [];
  const crossManifestIssues: ManifestIssue[] = [];
  const seenNames = new Map<string, string>();
  let validCount = 0;
  let invalidCount = 0;

  for (const fullPath of manifestPaths) {
    const relativePath = path.relative(resolvedRoot, fullPath);
    const rawYaml = fs.readFileSync(fullPath, 'utf8');
    const result = validateManifestYaml(rawYaml);
    entries.push({ relativePath, result });

    if (result.valid && result.manifest) {
      validCount++;
      const existing = seenNames.get(result.manifest.name);
      if (existing) {
        crossManifestIssues.push({
          severity: 'error',
          path: relativePath,
          message: `Duplicate service name "${result.manifest.name}" (already defined in ${existing})`,
        });
      } else {
        seenNames.set(result.manifest.name, relativePath);
      }
    } else {
      invalidCount++;
    }
  }

  if (manifestPaths.length === 0) {
    crossManifestIssues.push({
      severity: 'error',
      path: '$',
      message: `No service.yaml or service.yml files found under "${rootDir}"`,
    });
  }

  const hasCrossErrors = crossManifestIssues.some((issue) => issue.severity === 'error');
  return {
    rootDir: resolvedRoot,
    scannedFiles: manifestPaths.length,
    validCount,
    invalidCount,
    valid: invalidCount === 0 && !hasCrossErrors,
    entries,
    crossManifestIssues,
  };
}
