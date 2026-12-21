import { parseGitHubRepoInput } from '../providers/github';

const GITHUB_PAGES_HOST_RE = /^([A-Za-z0-9-]+)\.github\.io$/i;

export interface DefaultGitHubConfig {
  repo: string;
  ref: string;
  rootPath: string;
}

/**
 * Resolve the default GitHub repository (`owner/repo`) for the portal:
 * 1. Explicit build-time default (`VITE_ME3_DEFAULT_REPO`) if valid.
 * 2. Convention `{owner}/me3-os` when hosted on `{owner}.github.io`.
 * 3. Empty string otherwise.
 */
export function resolveDefaultRepo(buildDefault?: string, hostname?: string): string {
  const candidate = (buildDefault ?? '').trim();
  if (candidate) {
    const parsed = parseGitHubRepoInput(candidate);
    if (parsed) {
      return `${parsed.owner}/${parsed.repo}`;
    }
  }

  const host = (hostname ?? '').trim();
  if (host) {
    const match = GITHUB_PAGES_HOST_RE.exec(host);
    if (match) {
      return `${match[1]}/me3-os`;
    }
  }

  return '';
}

export function getDefaultGitHubConfig(hostname?: string): DefaultGitHubConfig {
  const rawRepo: unknown = import.meta.env?.VITE_ME3_DEFAULT_REPO;
  const rawRef: unknown = import.meta.env?.VITE_ME3_DEFAULT_REF;
  const rawRootPath: unknown = import.meta.env?.VITE_ME3_DEFAULT_ROOT_PATH;
  const buildRepo = typeof rawRepo === 'string' ? rawRepo : undefined;
  const buildRef = typeof rawRef === 'string' ? rawRef.trim() : '';
  const buildRootPath = typeof rawRootPath === 'string' ? rawRootPath.trim() : '';

  const resolvedHost =
    hostname ?? (typeof window !== 'undefined' && window.location ? window.location.hostname : undefined);

  return {
    repo: resolveDefaultRepo(buildRepo, resolvedHost),
    ref: buildRef || 'main',
    rootPath: buildRootPath,
  };
}
