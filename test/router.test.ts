import { describe, expect, it, vi } from 'vitest';
import { parseHeadersFile } from '../src/core/headers';
import { handleBootRequest, type BootState, type CacheLike } from '../src/core/router';

function createMemoryCache(): CacheLike {
  const store = new Map<string, Uint8Array>();
  return {
    async match(key) {
      const bytes = store.get(String(key));
      if (!bytes) return undefined;
      return new Response(new Uint8Array(bytes), { status: 200 });
    },
    async put(key, response) {
      const buf = new Uint8Array(await response.arrayBuffer());
      store.set(String(key), buf);
    },
  };
}

function makeState(): BootState {
  return {
    source: {
      provider: 'http',
      config: { baseUrl: 'https://origin.example.com/bundle' },
    },
    manifest: {
      version: 1,
      name: 'Nexus OS',
      entry: 'index.html',
    },
    headers: parseHeadersFile(`
/apps/pc/*
  Cross-Origin-Opener-Policy: same-origin
  Cross-Origin-Embedder-Policy: require-corp
  Document-Isolation-Policy: isolate-and-require-corp
`),
    tree: [
      { path: 'index.html', sha: 'sha-html', size: 20 },
      { path: 'apps/pc/index.html', sha: 'sha-pc-html', size: 22 },
      { path: 'apps/pc/qemu.wasm', sha: 'sha-wasm', size: 4 },
      { path: 'assets/shell-D08aciQ8.js', sha: 'sha-js', size: 12 },
      { path: 'apps/pc/t3vm/qemu-system-x86_64.data.0.gz', sha: 'sha-gz', size: 8 },
    ],
    commitSha: 'commit-1',
    updatedAt: 1700000000000,
  };
}

describe('handleBootRequest', () => {
  it('redirects bare mount path and directory paths to trailing slash', async () => {
    const state = makeState();
    const resMount = await handleBootRequest({
      request: new Request('https://vanderstack.github.io/me3/os?debug=1'),
      mountPrefix: '/me3/os/',
      state,
    });
    expect(resMount.status).toBe(302);
    expect(resMount.headers.get('Location')).toBe('/me3/os/?debug=1');

    const resDir = await handleBootRequest({
      request: new Request('https://vanderstack.github.io/me3/os/apps/pc'),
      mountPrefix: '/me3/os/',
      state,
    });
    expect(resDir.status).toBe(302);
    expect(resDir.headers.get('Location')).toBe('/me3/os/apps/pc/');
  });

  it('serves root index, injects _headers, and caches blobs by SHA', async () => {
    const state = makeState();
    const cache = createMemoryCache();
    const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/index.html')) {
        return new Response('<!doctype html><h1>OS</h1>', { status: 200 });
      }
      if (url.endsWith('/apps/pc/qemu.wasm')) {
        return new Response(new Uint8Array([0, 97, 115, 109]), { status: 200 });
      }
      return new Response('missing', { status: 404 });
    });

    // Root request -> MISS then HIT
    const firstHtml = await handleBootRequest({
      request: new Request('https://vanderstack.github.io/me3/os/'),
      mountPrefix: '/me3/os/',
      state,
      cache,
      fetchFn: mockFetch,
    });
    expect(firstHtml.status).toBe(200);
    expect(firstHtml.headers.get('Content-Type')).toBe('text/html; charset=utf-8');
    expect(firstHtml.headers.get('Cache-Control')).toBe('no-store');
    expect(firstHtml.headers.get('X-Me3-Cache')).toBe('MISS');
    expect(await firstHtml.text()).toBe('<!doctype html><h1>OS</h1>');

    const secondHtml = await handleBootRequest({
      request: new Request('https://vanderstack.github.io/me3/os/'),
      mountPrefix: '/me3/os/',
      state,
      cache,
      fetchFn: mockFetch,
    });
    expect(secondHtml.status).toBe(200);
    expect(secondHtml.headers.get('X-Me3-Cache')).toBe('HIT');
    expect(mockFetch).toHaveBeenCalledTimes(1);

    // WASM under /apps/pc/* gets application/wasm + COOP/COEP/DIP headers
    const wasmRes = await handleBootRequest({
      request: new Request('https://vanderstack.github.io/me3/os/apps/pc/qemu.wasm'),
      mountPrefix: '/me3/os/',
      state,
      cache,
      fetchFn: mockFetch,
    });
    expect(wasmRes.status).toBe(200);
    expect(wasmRes.headers.get('Content-Type')).toBe('application/wasm');
    expect(wasmRes.headers.get('Cross-Origin-Opener-Policy')).toBe('same-origin');
    expect(wasmRes.headers.get('Cross-Origin-Embedder-Policy')).toBe('require-corp');
    expect(wasmRes.headers.get('Document-Isolation-Policy')).toBe('isolate-and-require-corp');
    expect(Array.from(new Uint8Array(await wasmRes.arrayBuffer()))).toEqual([0, 97, 115, 109]);
  });

  it('returns 404 for unknown paths, 400 for traversal, and supports HEAD', async () => {
    const state = makeState();
    const cache = createMemoryCache();
    const mockFetch = vi.fn(async () => new Response('hello', { status: 200 }));

    const res404 = await handleBootRequest({
      request: new Request('https://example.com/os/nope.js'),
      mountPrefix: '/os/',
      state,
      cache,
      fetchFn: mockFetch,
    });
    expect(res404.status).toBe(404);

    const resTraversal = await handleBootRequest({
      request: new Request('https://example.com/os/apps/..%2fsecret'),
      mountPrefix: '/os/',
      state,
      cache,
      fetchFn: mockFetch,
    });
    expect(resTraversal.status).toBe(400);

    const resHead = await handleBootRequest({
      request: new Request('https://example.com/os/', { method: 'HEAD' }),
      mountPrefix: '/os/',
      state,
      cache,
      fetchFn: mockFetch,
    });
    expect(resHead.status).toBe(200);
    expect(resHead.headers.get('Content-Length')).toBe('5');
    expect(await resHead.text()).toBe('');
  });

  it('streams cached hits without buffering arrayBuffer and defers cache.put via waitUntil on miss', async () => {
    const state = makeState();
    const arrayBufferSpy = vi.fn(async () => new ArrayBuffer(0));
    let resolvePut: (() => void) | undefined;
    const putPromise = new Promise<void>((resolve) => {
      resolvePut = resolve;
    });
    const waitUntilCalls: Promise<unknown>[] = [];

    const hitCache: CacheLike = {
      async match() {
        const res = new Response(new Uint8Array([0, 97, 115, 109]), {
          status: 200,
          headers: { 'Content-Length': '4' },
        });
        Object.defineProperty(res, 'arrayBuffer', { value: arrayBufferSpy });
        return res;
      },
      async put() {},
    };

    const hitRes = await handleBootRequest({
      request: new Request('https://vanderstack.github.io/me3/os/apps/pc/qemu.wasm'),
      mountPrefix: '/me3/os/',
      state,
      cache: hitCache,
    });
    expect(hitRes.status).toBe(200);
    expect(hitRes.headers.get('X-Me3-Cache')).toBe('HIT');
    expect(hitRes.headers.get('Content-Length')).toBe('4');
    expect(arrayBufferSpy).not.toHaveBeenCalled();
    expect(Array.from(new Uint8Array(await hitRes.arrayBuffer()))).toEqual([0, 97, 115, 109]);

    const missCache: CacheLike = {
      async match() {
        return undefined;
      },
      put() {
        return putPromise;
      },
    };
    const mockFetch = vi.fn(async () => new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 }));

    // Should resolve immediately while cache.put is still pending because waitUntil is passed
    const missRes = await handleBootRequest({
      request: new Request('https://vanderstack.github.io/me3/os/apps/pc/qemu.wasm'),
      mountPrefix: '/me3/os/',
      state,
      cache: missCache,
      fetchFn: mockFetch,
      waitUntil: (p) => waitUntilCalls.push(p),
    });
    expect(missRes.status).toBe(200);
    expect(missRes.headers.get('X-Me3-Cache')).toBe('MISS');
    expect(waitUntilCalls).toHaveLength(1);
    expect(Array.from(new Uint8Array(await missRes.arrayBuffer()))).toEqual([1, 2, 3, 4]);
    resolvePut?.();
    await Promise.all(waitUntilCalls);
  });

  it('marks content-hashed assets and split VM data parts as immutable while keeping HTML no-store', async () => {
    const state = makeState();
    const mockFetch = vi.fn(async () => new Response('ok', { status: 200 }));

    const jsRes = await handleBootRequest({
      request: new Request('https://vanderstack.github.io/me3/os/assets/shell-D08aciQ8.js'),
      mountPrefix: '/me3/os/',
      state,
      fetchFn: mockFetch,
    });
    expect(jsRes.headers.get('Cache-Control')).toBe('public, max-age=31536000, immutable');

    const gzRes = await handleBootRequest({
      request: new Request('https://vanderstack.github.io/me3/os/apps/pc/t3vm/qemu-system-x86_64.data.0.gz'),
      mountPrefix: '/me3/os/',
      state,
      fetchFn: mockFetch,
    });
    expect(gzRes.headers.get('Cache-Control')).toBe('public, max-age=31536000, immutable');

    const unhashedRes = await handleBootRequest({
      request: new Request('https://vanderstack.github.io/me3/os/apps/pc/qemu.wasm'),
      mountPrefix: '/me3/os/',
      state,
      fetchFn: mockFetch,
    });
    expect(unhashedRes.headers.get('Cache-Control')).toBe('no-cache');
  });
});
