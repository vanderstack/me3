import {
  normalizeTreePath,
  ProviderError,
  type FetchFn,
  type ResolvedTree,
  type SourceProvider,
  type TreeEntry,
  type ValidationResult,
} from './types';

export interface GitHubProviderConfig {
  owner: string;
  repo: string;
  ref: string;
  rootPath?: string;
  token?: string;
  apiBase?: string;
}

interface GitHubTreeItem {
  path: string;
  type: string;
  sha: string;
  size?: number;
}

interface GitHubTreeResponse {
  sha: string;
  truncated?: boolean;
  tree: GitHubTreeItem[];
}

const DEFAULT_API_BASE = 'https://api.github.com';
const SAFE_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;

export function parseGitHubRepoInput(input: string): { owner: string; repo: string } | null {
  const trimmed = input.trim();
  if (!trimmed) return null;

  let pathPart = trimmed;
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      pathPart = parsed.pathname;
    } catch {
      return null;
    }
  } else if (/^github\.com\//i.test(trimmed)) {
    pathPart = trimmed.slice('github.com/'.length);
  }

  const parts = pathPart
    .replace(/^\/+|\/+$/g, '')
    .split('/')
    .filter(Boolean);
  if (parts.length < 2) return null;

  const owner = parts[0];
  const repo = parts[1].replace(/\.git$/i, '');
  if (!SAFE_SEGMENT_RE.test(owner) || !SAFE_SEGMENT_RE.test(repo)) {
    return null;
  }
  return { owner, repo };
}

function normalizeRootPath(rootPath?: string): string {
  const trimmed = (rootPath ?? '').trim().replace(/^\/+|\/+$/g, '');
  if (!trimmed) return '';
  return normalizeTreePath(trimmed);
}

function normalizeApiBase(apiBase?: string): string {
  return (apiBase?.trim() || DEFAULT_API_BASE).replace(/\/+$/, '');
}

function buildHeaders(accept: string, token?: string): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: accept,
    'X-GitHub-Api-Version': '2022-11-28',
  };
  const cleanToken = token?.trim();
  if (cleanToken) {
    headers.Authorization = `Bearer ${cleanToken}`;
  }
  return headers;
}

function parseRateLimit(res: Response): number | undefined {
  const raw = res.headers.get('X-RateLimit-Remaining');
  if (raw === null) return undefined;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed : undefined;
}

async function readErrorMessage(res: Response): Promise<string> {
  try {
    const data = (await res.json()) as { message?: string };
    if (typeof data.message === 'string' && data.message.trim()) {
      return data.message.trim();
    }
  } catch {
    // ignore non-JSON body
  }
  return res.statusText || `HTTP ${res.status}`;
}

async function throwGitHubError(
  res: Response,
  cfg: GitHubProviderConfig,
  context: 'tree' | 'blob',
): Promise<never> {
  const apiMsg = await readErrorMessage(res);
  const remaining = parseRateLimit(res);
  const hasToken = Boolean(cfg.token?.trim());

  if (res.status === 401) {
    throw new ProviderError(
      `GitHub rejected your token (401 Unauthorized: ${apiMsg}). Check that your Fine-Grained PAT is valid and has not expired.`,
      'GITHUB_UNAUTHORIZED',
      401,
    );
  }

  if (res.status === 403) {
    if (remaining === 0 || /rate limit/i.test(apiMsg)) {
      throw new ProviderError(
        `GitHub API rate limit exceeded (403). ${hasToken ? 'Wait for the rate-limit window to reset.' : 'Add a Personal Access Token to raise the hourly limit from 60 to 5,000 requests.'}`,
        'GITHUB_RATE_LIMIT',
        403,
      );
    }
    throw new ProviderError(
      `GitHub denied access (403 Forbidden: ${apiMsg}). Ensure your Fine-Grained PAT has "Contents: Read" permission on ${cfg.owner}/${cfg.repo}.`,
      'GITHUB_FORBIDDEN',
      403,
    );
  }

  if (res.status === 404) {
    const target = context === 'tree' ? `${cfg.owner}/${cfg.repo}@${cfg.ref}` : `${cfg.owner}/${cfg.repo} blob`;
    const hint = hasToken
      ? 'Verify the repository name, branch/ref, and that your PAT grants access to this repository.'
      : 'If this is a private repository, provide a Fine-Grained PAT with "Contents: Read" access.';
    throw new ProviderError(
      `Not found on GitHub (404) for ${target}. ${hint}`,
      'GITHUB_NOT_FOUND',
      404,
    );
  }

  throw new ProviderError(
    `GitHub API error (${res.status}): ${apiMsg}`,
    'GITHUB_HTTP_ERROR',
    res.status,
  );
}

export const githubProvider: SourceProvider<GitHubProviderConfig> = {
  id: 'github',
  name: 'GitHub Repository',
  description: 'Connect to any private or public GitHub repository via Git Trees & Blobs API.',

  label(cfg) {
    const prefix = cfg.rootPath?.trim().replace(/^\/+|\/+$/g, '');
    return `${cfg.owner}/${cfg.repo}@${cfg.ref || 'main'}${prefix ? `/${prefix}` : ''}`;
  },

  validate(cfg): ValidationResult {
    if (!cfg.owner?.trim() || !SAFE_SEGMENT_RE.test(cfg.owner.trim())) {
      return { ok: false, error: 'Repository owner is required and may only contain letters, numbers, dots, hyphens, or underscores.' };
    }
    if (!cfg.repo?.trim() || !SAFE_SEGMENT_RE.test(cfg.repo.trim())) {
      return { ok: false, error: 'Repository name is required and may only contain letters, numbers, dots, hyphens, or underscores.' };
    }
    if (!cfg.ref?.trim()) {
      return { ok: false, error: 'Branch, tag, or commit ref is required (e.g. main).' };
    }
    if (cfg.rootPath?.trim()) {
      try {
        normalizeRootPath(cfg.rootPath);
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : 'Invalid subdirectory path.' };
      }
    }
    if (cfg.apiBase?.trim()) {
      try {
        const parsed = new URL(cfg.apiBase.trim());
        if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
          return { ok: false, error: 'GitHub API base URL must use https:// or http://.' };
        }
      } catch {
        return { ok: false, error: 'GitHub API base URL is not a valid URL.' };
      }
    }
    return { ok: true };
  },

  async resolveTree(cfg, fetchFn: FetchFn = fetch): Promise<ResolvedTree> {
    const valid = this.validate(cfg);
    if (!valid.ok) {
      throw new ProviderError(valid.error, 'INVALID_CONFIG');
    }

    const owner = cfg.owner.trim();
    const repo = cfg.repo.trim();
    const ref = (cfg.ref || 'main').trim();
    const apiBase = normalizeApiBase(cfg.apiBase);
    const rootPrefix = normalizeRootPath(cfg.rootPath);

    const url = `${apiBase}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/trees/${encodeURIComponent(ref)}?recursive=1`;
    const res = await fetchFn(url, {
      method: 'GET',
      headers: buildHeaders('application/vnd.github+json', cfg.token),
    });

    if (!res.ok) {
      await throwGitHubError(res, cfg, 'tree');
    }

    const rateLimitRemaining = parseRateLimit(res);
    const data = (await res.json()) as GitHubTreeResponse;

    if (data.truncated) {
      throw new ProviderError(
        'GitHub truncated the recursive tree response because this repository has too many files. Publish a dedicated slim bundle branch or repository for me3.',
        'GITHUB_TREE_TRUNCATED',
      );
    }

    const entries: TreeEntry[] = [];
    let totalBytes = 0;
    const prefixWithSlash = rootPrefix ? `${rootPrefix}/` : '';

    for (const item of data.tree ?? []) {
      if (item.type !== 'blob') continue;
      const normalizedFull = normalizeTreePath(item.path);

      let relativePath = normalizedFull;
      if (prefixWithSlash) {
        if (!normalizedFull.startsWith(prefixWithSlash)) continue;
        relativePath = normalizedFull.slice(prefixWithSlash.length);
        if (!relativePath) continue;
      }

      const size = typeof item.size === 'number' && Number.isFinite(item.size) ? item.size : 0;
      entries.push({
        path: relativePath,
        sha: item.sha,
        size,
      });
      totalBytes += size;
    }

    return {
      commitSha: data.sha,
      entries,
      totalBytes,
      rateLimitRemaining,
    };
  },

  async fetchBlob(cfg, entry, fetchFn: FetchFn = fetch): Promise<Uint8Array> {
    const owner = cfg.owner.trim();
    const repo = cfg.repo.trim();
    const apiBase = normalizeApiBase(cfg.apiBase);
    const url = `${apiBase}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/blobs/${encodeURIComponent(entry.sha)}`;

    const res = await fetchFn(url, {
      method: 'GET',
      headers: buildHeaders('application/vnd.github.raw+json', cfg.token),
    });

    if (!res.ok) {
      await throwGitHubError(res, cfg, 'blob');
    }

    return new Uint8Array(await res.arrayBuffer());
  },
};
