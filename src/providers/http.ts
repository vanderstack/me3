import {
  normalizeTreePath,
  ProviderError,
  type FetchFn,
  type ResolvedTree,
  type SourceProvider,
  type TreeEntry,
  type ValidationResult,
} from './types';

export interface HttpProviderConfig {
  baseUrl: string;
  bearerToken?: string;
  treePath?: string;
}

interface HttpTreePayload {
  version: number;
  commitSha?: string;
  files: Array<{
    path: string;
    sha: string;
    size?: number;
    url?: string;
  }>;
}

const DEFAULT_TREE_PATH = 'me3-tree.json';

function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, '');
}

function buildAuthHeaders(bearerToken?: string, accept?: string): Record<string, string> {
  const headers: Record<string, string> = {};
  if (accept) headers.Accept = accept;
  const clean = bearerToken?.trim();
  if (clean) {
    headers.Authorization = `Bearer ${clean}`;
  }
  return headers;
}

export const httpProvider: SourceProvider<HttpProviderConfig> = {
  id: 'http',
  name: 'Custom Static Host',
  description: 'Load a bundle from any HTTP/HTTPS host, CDN, Tailnet fileserver, or local server serving me3-tree.json.',

  label(cfg) {
    return normalizeBaseUrl(cfg.baseUrl);
  },

  validate(cfg): ValidationResult {
    if (!cfg.baseUrl?.trim()) {
      return { ok: false, error: 'Base URL is required (e.g. https://files.example.com/nexus).' };
    }
    try {
      const parsed = new URL(cfg.baseUrl.trim());
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        return { ok: false, error: 'Base URL must use https:// or http://.' };
      }
    } catch {
      return { ok: false, error: 'Base URL is not a valid URL.' };
    }
    if (cfg.treePath?.trim()) {
      try {
        normalizeTreePath(cfg.treePath);
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : 'Invalid tree manifest path.' };
      }
    }
    return { ok: true };
  },

  async resolveTree(cfg, fetchFn: FetchFn = fetch): Promise<ResolvedTree> {
    const valid = this.validate(cfg);
    if (!valid.ok) {
      throw new ProviderError(valid.error, 'INVALID_CONFIG');
    }

    const baseUrl = normalizeBaseUrl(cfg.baseUrl);
    const treePath = normalizeTreePath(cfg.treePath?.trim() || DEFAULT_TREE_PATH);
    const url = `${baseUrl}/${treePath}`;

    const res = await fetchFn(url, {
      method: 'GET',
      headers: buildAuthHeaders(cfg.bearerToken, 'application/json'),
    });

    if (!res.ok) {
      throw new ProviderError(
        `Failed to fetch tree index at ${url} (HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ''}).`,
        'HTTP_TREE_ERROR',
        res.status,
      );
    }

    const payload = (await res.json()) as HttpTreePayload;
    if (payload.version !== 1 || !Array.isArray(payload.files)) {
      throw new ProviderError(
        `Invalid tree index format at ${url}: expected { version: 1, files: [...] }.`,
        'HTTP_INVALID_TREE',
      );
    }

    const entries: TreeEntry[] = [];
    let totalBytes = 0;

    for (const file of payload.files) {
      if (!file || typeof file.path !== 'string' || typeof file.sha !== 'string' || !file.sha.trim()) {
        throw new ProviderError('Each entry in me3-tree.json must include string "path" and "sha" fields.', 'HTTP_INVALID_TREE');
      }
      const path = normalizeTreePath(file.path);
      const size = typeof file.size === 'number' && Number.isFinite(file.size) ? file.size : 0;
      entries.push({
        path,
        sha: file.sha,
        size,
        url: file.url,
      });
      totalBytes += size;
    }

    return {
      commitSha: payload.commitSha,
      entries,
      totalBytes,
    };
  },

  async fetchBlob(cfg, entry, fetchFn: FetchFn = fetch): Promise<Uint8Array> {
    const baseUrl = normalizeBaseUrl(cfg.baseUrl);
    const url = entry.url && /^https?:\/\//i.test(entry.url) ? entry.url : `${baseUrl}/${normalizeTreePath(entry.path)}`;

    const res = await fetchFn(url, {
      method: 'GET',
      headers: buildAuthHeaders(cfg.bearerToken),
    });

    if (!res.ok) {
      throw new ProviderError(
        `Failed to fetch asset ${entry.path} (HTTP ${res.status}).`,
        'HTTP_BLOB_ERROR',
        res.status,
      );
    }

    return new Uint8Array(await res.arrayBuffer());
  },
};
