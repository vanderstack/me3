import { describe, expect, it, vi } from 'vitest';
import { httpProvider } from '../src/providers/http';

describe('httpProvider', () => {
  it('resolves me3-tree.json and sends optional bearer token', async () => {
    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe('https://cdn.example.com/nexus/me3-tree.json');
      const headers = init?.headers as Record<string, string>;
      expect(headers.Authorization).toBe('Bearer tok_abc');
      return new Response(
        JSON.stringify({
          version: 1,
          commitSha: 'rev-42',
          files: [
            { path: 'index.html', sha: 'sha-1', size: 256 },
            { path: 'js/main.js', sha: 'sha-2', size: 1024 },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const tree = await httpProvider.resolveTree(
      { baseUrl: 'https://cdn.example.com/nexus/', bearerToken: 'tok_abc' },
      mockFetch,
    );

    expect(tree.commitSha).toBe('rev-42');
    expect(tree.entries).toHaveLength(2);
    expect(tree.totalBytes).toBe(1280);
  });

  it('fetches blob bytes from relative path or explicit entry url', async () => {
    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = init?.headers as Record<string, string>;
      expect(headers.Authorization).toBe('Bearer tok_abc');
      if (String(input) === 'https://cdn.example.com/nexus/app.js') {
        return new Response('console.log(1);', { status: 200 });
      }
      if (String(input) === 'https://blobs.example.com/custom.wasm') {
        return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    });

    const cfg = { baseUrl: 'https://cdn.example.com/nexus', bearerToken: 'tok_abc' };
    const jsBytes = await httpProvider.fetchBlob(cfg, { path: 'app.js', sha: 's1', size: 15 }, mockFetch);
    expect(new TextDecoder().decode(jsBytes)).toBe('console.log(1);');

    const wasmBytes = await httpProvider.fetchBlob(
      cfg,
      { path: 'app.wasm', sha: 's2', size: 3, url: 'https://blobs.example.com/custom.wasm' },
      mockFetch,
    );
    expect(Array.from(wasmBytes)).toEqual([1, 2, 3]);
  });

  it('rejects invalid URLs, path traversal, and malformed tree payloads', async () => {
    expect(httpProvider.validate({ baseUrl: 'ftp://example.com' }).ok).toBe(false);
    expect(httpProvider.validate({ baseUrl: 'https://example.com', treePath: '../secret.json' }).ok).toBe(false);

    const badPayloadFetch = vi.fn(async () => new Response(JSON.stringify({ version: 2, files: [] })));
    await expect(
      httpProvider.resolveTree({ baseUrl: 'https://example.com' }, badPayloadFetch),
    ).rejects.toThrow(/Invalid tree index format/);
  });
});
