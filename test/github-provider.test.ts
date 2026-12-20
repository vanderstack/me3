import { describe, expect, it, vi } from 'vitest';
import { githubProvider, parseGitHubRepoInput } from '../src/providers/github';
import { ProviderError } from '../src/providers/types';

function jsonResponse(body: unknown, init?: ResponseInit): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json', ...(init?.headers as Record<string, string>) },
    ...init,
  });
}

describe('parseGitHubRepoInput', () => {
  it('accepts owner/repo and full GitHub URLs', () => {
    expect(parseGitHubRepoInput('vanderstack/nexus')).toEqual({ owner: 'vanderstack', repo: 'nexus' });
    expect(parseGitHubRepoInput('https://github.com/vanderstack/nexus.git')).toEqual({
      owner: 'vanderstack',
      repo: 'nexus',
    });
    expect(parseGitHubRepoInput('github.com/vanderstack/my-os/')).toEqual({
      owner: 'vanderstack',
      repo: 'my-os',
    });
    expect(parseGitHubRepoInput('just-one-part')).toBeNull();
    expect(parseGitHubRepoInput('bad/repo name')).toBeNull();
  });
});

describe('githubProvider', () => {
  it('resolves recursive tree with Bearer token, strips rootPath, and records rate limit', async () => {
    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      expect(url).toBe('https://api.github.com/repos/alice/os-bundle/git/trees/main?recursive=1');
      const headers = init?.headers as Record<string, string>;
      expect(headers.Authorization).toBe('Bearer ghp_secret123');
      expect(headers.Accept).toBe('application/vnd.github+json');

      return jsonResponse(
        {
          sha: 'abc123def456',
          truncated: false,
          tree: [
            { path: 'README.md', type: 'blob', sha: 'sha-readme', size: 100 },
            { path: 'dist', type: 'tree', sha: 'sha-dir' },
            { path: 'dist/index.html', type: 'blob', sha: 'sha-index', size: 512 },
            { path: 'dist/assets/tailnet.wasm', type: 'blob', sha: 'sha-wasm', size: 28_000_000 },
          ],
        },
        { headers: { 'X-RateLimit-Remaining': '4997' } },
      );
    });

    const tree = await githubProvider.resolveTree(
      {
        owner: 'alice',
        repo: 'os-bundle',
        ref: 'main',
        rootPath: '/dist/',
        token: 'ghp_secret123',
      },
      mockFetch,
    );

    expect(tree.commitSha).toBe('abc123def456');
    expect(tree.rateLimitRemaining).toBe(4997);
    expect(tree.entries).toEqual([
      { path: 'index.html', sha: 'sha-index', size: 512 },
      { path: 'assets/tailnet.wasm', sha: 'sha-wasm', size: 28_000_000 },
    ]);
    expect(tree.totalBytes).toBe(28_000_512);
  });

  it('fetches raw binary blobs via Git Blobs API with raw+json Accept header', async () => {
    const payload = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe('https://api.github.com/repos/alice/os-bundle/git/blobs/sha-wasm');
      const headers = init?.headers as Record<string, string>;
      expect(headers.Accept).toBe('application/vnd.github.raw+json');
      expect(headers.Authorization).toBe('Bearer ghp_secret123');
      return new Response(payload, { status: 200 });
    });

    const bytes = await githubProvider.fetchBlob(
      { owner: 'alice', repo: 'os-bundle', ref: 'main', token: 'ghp_secret123' },
      { path: 'tailnet.wasm', sha: 'sha-wasm', size: payload.byteLength },
      mockFetch,
    );

    expect(Array.from(bytes)).toEqual(Array.from(payload));
  });

  it('rejects .. traversal in rootPath and in tree entries', async () => {
    expect(
      githubProvider.validate({ owner: 'alice', repo: 'os', ref: 'main', rootPath: '../etc' }).ok,
    ).toBe(false);

    const mockFetch = vi.fn(async () =>
      jsonResponse({
        sha: 'abc',
        truncated: false,
        tree: [{ path: 'safe/../evil.js', type: 'blob', sha: 'sha1', size: 10 }],
      }),
    );

    await expect(
      githubProvider.resolveTree({ owner: 'alice', repo: 'os', ref: 'main' }, mockFetch),
    ).rejects.toThrow(/Unsafe path segment/);
  });

  it('throws clear actionable errors for 401, 403 rate limit, 403 forbidden, 404, and truncated trees', async () => {
    const fetch401 = vi.fn(async () => jsonResponse({ message: 'Bad credentials' }, { status: 401 }));
    await expect(
      githubProvider.resolveTree({ owner: 'alice', repo: 'os', ref: 'main', token: 'bad' }, fetch401),
    ).rejects.toMatchObject({ status: 401, code: 'GITHUB_UNAUTHORIZED' });

    const fetch403Rate = vi.fn(async () =>
      jsonResponse(
        { message: 'API rate limit exceeded' },
        { status: 403, headers: { 'X-RateLimit-Remaining': '0' } },
      ),
    );
    await expect(
      githubProvider.resolveTree({ owner: 'alice', repo: 'os', ref: 'main' }, fetch403Rate),
    ).rejects.toMatchObject({ status: 403, code: 'GITHUB_RATE_LIMIT' });

    const fetch403Perm = vi.fn(async () =>
      jsonResponse({ message: 'Resource not accessible by personal access token' }, { status: 403 }),
    );
    await expect(
      githubProvider.resolveTree({ owner: 'alice', repo: 'os', ref: 'main', token: 'pat' }, fetch403Perm),
    ).rejects.toMatchObject({ status: 403, code: 'GITHUB_FORBIDDEN' });

    const fetch404 = vi.fn(async () => jsonResponse({ message: 'Not Found' }, { status: 404 }));
    await expect(
      githubProvider.resolveTree({ owner: 'alice', repo: 'private-os', ref: 'main' }, fetch404),
    ).rejects.toThrow(/Fine-Grained PAT/);

    const fetchTruncated = vi.fn(async () =>
      jsonResponse({ sha: 'abc', truncated: true, tree: [] }, { status: 200 }),
    );
    await expect(
      githubProvider.resolveTree({ owner: 'alice', repo: 'huge', ref: 'main' }, fetchTruncated),
    ).rejects.toBeInstanceOf(ProviderError);
  });
});
