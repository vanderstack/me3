export type FetchFn = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export interface TreeEntry {
  path: string;
  sha: string;
  size: number;
  url?: string;
}

export interface Me3Manifest {
  version: 1;
  name: string;
  entry: string;
  description?: string;
  versionLabel?: string;
  capabilities?: string[];
  adapters?: string[];
  defaultNetworkAdapter?: string;
}

export interface ResolvedTree {
  commitSha?: string;
  entries: TreeEntry[];
  totalBytes: number;
  rateLimitRemaining?: number;
}

export interface ConnectionSummary {
  provider: string;
  label: string;
  commitSha?: string;
  fileCount: number;
  totalBytes: number;
  manifest?: Me3Manifest;
  rateLimitRemaining?: number;
}

export type ValidationResult = { ok: true } | { ok: false; error: string };

export class ProviderError extends Error {
  readonly status?: number;
  readonly code: string;

  constructor(message: string, code: string, status?: number) {
    super(message);
    this.name = 'ProviderError';
    this.code = code;
    this.status = status;
  }
}

export interface SourceProvider<TConfig = unknown> {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  label(cfg: TConfig): string;
  validate(cfg: TConfig): ValidationResult;
  resolveTree(cfg: TConfig, fetchFn?: FetchFn): Promise<ResolvedTree>;
  fetchBlob(cfg: TConfig, entry: TreeEntry, fetchFn?: FetchFn): Promise<Uint8Array>;
}

export function normalizeTreePath(rawPath: string): string {
  const cleaned = rawPath.replace(/^\/+/, '').trim();
  if (!cleaned || cleaned.includes('\\') || cleaned.includes('\0')) {
    throw new ProviderError(`Invalid file path in bundle tree: "${rawPath}"`, 'INVALID_PATH');
  }
  const segments = cleaned.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') {
      throw new ProviderError(`Unsafe path segment in bundle tree: "${rawPath}"`, 'INVALID_PATH');
    }
  }
  return segments.join('/');
}

export function parseManifestJson(bytes: Uint8Array): Me3Manifest | undefined {
  try {
    const text = new TextDecoder().decode(bytes);
    const raw = JSON.parse(text) as Record<string, unknown>;
    if (raw.version !== 1 || typeof raw.name !== 'string' || typeof raw.entry !== 'string') {
      return undefined;
    }
    const manifest: Me3Manifest = {
      version: 1,
      name: raw.name.trim(),
      entry: normalizeTreePath(raw.entry),
    };
    if (typeof raw.description === 'string') manifest.description = raw.description;
    if (typeof raw.versionLabel === 'string') manifest.versionLabel = raw.versionLabel;
    if (Array.isArray(raw.capabilities)) {
      manifest.capabilities = raw.capabilities.filter((c): c is string => typeof c === 'string');
    }
    if (Array.isArray(raw.adapters)) {
      manifest.adapters = raw.adapters
        .filter((a): a is string => typeof a === 'string')
        .map((a) => a.trim())
        .filter(Boolean);
    }
    if (typeof raw.defaultNetworkAdapter === 'string' && raw.defaultNetworkAdapter.trim()) {
      manifest.defaultNetworkAdapter = raw.defaultNetworkAdapter.trim();
    }
    return manifest;
  } catch {
    return undefined;
  }
}
