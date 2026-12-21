import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseHeadersFile, resolveHeaders } from '../src/core/headers';
import { handleBootRequest, type BootState, type CacheLike } from '../src/core/router';
import { githubProvider, httpProvider, parseManifestJson, ProviderError } from '../src/providers';
import {
  gitBlobSha1,
  indexBundleDirectory,
  mergeHeadersFiles,
  scopeHeadersText,
  writeTreeIndex,
} from '../scripts/pack-lib.mjs';
import { packBundle, parseArgs } from '../scripts/pack-bundle.mjs';
import { createBundleServer, type BundleServerHandle } from '../scripts/serve-bundle.mjs';

function createMemoryCache(): CacheLike {
  const store = new Map<string, Uint8Array>();
  return {
    async match(key) {
      const bytes = store.get(String(key));
      if (!bytes) return undefined;
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      return new Response(copy, { status: 200 });
    },
    async put(key, response) {
      store.set(String(key), new Uint8Array(await response.arrayBuffer()));
    },
  };
}

describe('packager helpers', () => {
  it('computes exact Git blob SHA-1 digests', () => {
    // Matches `git hash-object --stdin` for empty input and "hello\n"
    expect(gitBlobSha1(new Uint8Array())).toBe('e69de29bb2d1d6434b8b29ae775ad8c2e48c5391');
    expect(gitBlobSha1(new TextEncoder().encode('hello\n'))).toBe('ce013625030ba8dba906f756967f9e9ca394464a');

    // Respects non-zero byteOffset on Uint8Array views
    const padded = new TextEncoder().encode('XXhello\nYY');
    const slice = padded.subarray(2, 8);
    expect(gitBlobSha1(slice)).toBe('ce013625030ba8dba906f756967f9e9ca394464a');
  });

  it('merges _headers files and scopes rules without losing comments or directives', () => {
    const nexusHeaders = `# Nexus headers
/isolation-probe.html
  Document-Isolation-Policy: isolate-and-require-corp

/nexus-broker.js
  Cross-Origin-Embedder-Policy: require-corp
  Cross-Origin-Resource-Policy: same-origin
`;
    const pcHeaders = `# PC cross-origin isolation
/*
  Cross-Origin-Opener-Policy: same-origin
  Cross-Origin-Embedder-Policy: require-corp
  Cross-Origin-Resource-Policy: same-origin
  Document-Isolation-Policy: isolate-and-require-corp
`;

    const merged = mergeHeadersFiles([nexusHeaders, scopeHeadersText(pcHeaders, '/apps/pc')]);

    expect(merged).toContain('# Nexus headers');
    expect(merged).toContain('# PC cross-origin isolation');
    expect(merged).toContain('/apps/pc/*');

    const parsed = parseHeadersFile(merged);
    expect(resolveHeaders(parsed, '/isolation-probe.html')).toEqual({
      'Document-Isolation-Policy': 'isolate-and-require-corp',
    });
    expect(resolveHeaders(parsed, '/apps/pc/index.html')).toEqual({
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp',
      'Cross-Origin-Resource-Policy': 'same-origin',
      'Document-Isolation-Policy': 'isolate-and-require-corp',
    });
    expect(resolveHeaders(parsed, '/index.html')).toEqual({});
  });

  it('indexes a bundle directory deterministically and excludes me3-tree.json', () => {
    const dir = mkdtempSync(join(tmpdir(), 'me3-index-test-'));
    try {
      mkdirSync(join(dir, 'assets'), { recursive: true });
      writeFileSync(join(dir, 'index.html'), '<h1>Nexus</h1>', 'utf8');
      writeFileSync(join(dir, 'assets', 'big.bin'), new Uint8Array(2048).fill(7));
      writeFileSync(join(dir, 'me3-tree.json'), '{"stale":true}', 'utf8');

      const first = indexBundleDirectory(dir);
      const second = indexBundleDirectory(dir);

      expect(first.commitSha).toBe(second.commitSha);
      expect(first.commitSha).toMatch(/^[0-9a-f]{40}$/);
      expect(first.files.map((f) => f.path)).toEqual(['assets/big.bin', 'index.html']);
      expect(first.totalBytes).toBe(2048 + '<h1>Nexus</h1>'.length);
      expect(first.largestFile).toEqual({ path: 'assets/big.bin', size: 2048 });
      expect(first.files.find((f) => f.path === 'index.html')?.sha).toBe(
        gitBlobSha1(new TextEncoder().encode('<h1>Nexus</h1>')),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('parses --adapters and --default-adapter CLI options and rejects invalid inputs', () => {
    const defaults = parseArgs([]);
    expect(defaults.adapters).toEqual(['tailnet', 'wireguard']);
    expect(defaults.defaultAdapter).toBeNull();

    const wgDefault = parseArgs(['--default-adapter', 'wireguard']);
    expect(wgDefault.adapters).toEqual(['tailnet', 'wireguard']);
    expect(wgDefault.defaultAdapter).toBe('wireguard');

    const wgOnly = parseArgs(['--adapters', 'wireguard,wireguard', '--default-adapter', 'WIREGUARD']);
    expect(wgOnly.adapters).toEqual(['wireguard']);
    expect(wgOnly.defaultAdapter).toBe('wireguard');

    const noAdapters = parseArgs(['--adapters', 'none', '--default-adapter', 'none']);
    expect(noAdapters.adapters).toEqual([]);
    expect(noAdapters.defaultAdapter).toBe('none');

    expect(() => parseArgs(['--adapters', 'bogus'])).toThrow(/Unsupported adapter/i);
    expect(() => parseArgs(['--adapters', 'tailnet,none'])).toThrow(/Cannot combine "none"/i);
    expect(() => parseArgs(['--adapters'])).toThrow(/--adapters requires/i);
    expect(() => parseArgs(['--default-adapter', 'bogus'])).toThrow(/Unsupported default adapter/i);
    expect(() => parseArgs(['--default-adapter'])).toThrow(/--default-adapter requires/i);
    expect(() => parseArgs(['--adapters', 'tailnet', '--default-adapter', 'wireguard'])).toThrow(
      /must be included in --adapters/i,
    );
  });

  it('parses adapters and defaultNetworkAdapter in parseManifestJson', () => {
    const fullBytes = new TextEncoder().encode(
      JSON.stringify({
        version: 1,
        name: 'Nexus OS',
        entry: 'index.html',
        adapters: ['tailnet', 'wireguard', 123, '  '],
        defaultNetworkAdapter: 'wireguard',
      }),
    );
    const full = parseManifestJson(fullBytes);
    expect(full?.adapters).toEqual(['tailnet', 'wireguard']);
    expect(full?.defaultNetworkAdapter).toBe('wireguard');

    const emptyAdapters = parseManifestJson(
      new TextEncoder().encode(
        JSON.stringify({
          version: 1,
          name: 'Nexus OS',
          entry: 'index.html',
          adapters: [],
          defaultNetworkAdapter: '   ',
        }),
      ),
    );
    expect(emptyAdapters?.adapters).toEqual([]);
    expect(emptyAdapters?.defaultNetworkAdapter).toBeUndefined();

    const legacy = parseManifestJson(
      new TextEncoder().encode(
        JSON.stringify({
          version: 1,
          name: 'Legacy OS',
          entry: 'index.html',
        }),
      ),
    );
    expect(legacy?.adapters).toBeUndefined();
    expect(legacy?.defaultNetworkAdapter).toBeUndefined();
  });

  it('packs both tailnet and wireguard adapters cleanly in --skip-build mode', () => {
    const root = mkdtempSync(join(tmpdir(), 'me3-pack-multi-adapter-'));
    try {
      const nexusDir = join(root, 'nexus');
      const tbDir = join(root, 'tailnet-browser');
      const outBoth = join(root, 'out-both');
      const outWgOnly = join(root, 'out-wg-only');

      mkdirSync(join(nexusDir, 'apps', 'desktop', 'dist'), { recursive: true });
      mkdirSync(join(tbDir, 'apps', 'adapter', 'dist', 'assets'), { recursive: true });
      mkdirSync(join(tbDir, 'apps', 'wireguard-adapter', 'dist', 'assets'), { recursive: true });
      mkdirSync(join(tbDir, 'apps', 't3', 'dist'), { recursive: true });

      writeFileSync(join(nexusDir, 'apps', 'desktop', 'dist', 'index.html'), '<h1>Nexus</h1>', 'utf8');
      writeFileSync(join(tbDir, 'apps', 'adapter', 'dist', 'index.html'), '<h1>Tailnet</h1>', 'utf8');
      writeFileSync(
        join(tbDir, 'apps', 'adapter', 'dist', 'assets', 'tailnet-abcd1234.wasm'),
        new Uint8Array([0x00, 0x61, 0x73, 0x6d]),
      );
      writeFileSync(join(tbDir, 'apps', 'wireguard-adapter', 'dist', 'index.html'), '<h1>WireGuard</h1>', 'utf8');
      writeFileSync(
        join(tbDir, 'apps', 'wireguard-adapter', 'dist', 'assets', 'wireguard-efgh5678.wasm'),
        new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]),
      );
      writeFileSync(join(tbDir, 'apps', 't3', 'dist', 'index.html'), '<h1>T3</h1>', 'utf8');

      // 1. Default multi-adapter bundle (no defaultAdapter -> omitted from me3.json)
      const resBoth = packBundle({
        out: outBoth,
        nexus: nexusDir,
        tb: tbDir,
        apps: ['t3'],
        adapters: ['tailnet', 'wireguard'],
        defaultAdapter: null,
        skipBuild: true,
      });

      expect(resBoth.oversized).toEqual([]);
      expect(existsSync(join(outBoth, 'adapters', 'tailnet', 'index.html'))).toBe(true);
      expect(existsSync(join(outBoth, 'adapters', 'wireguard', 'index.html'))).toBe(true);
      expect(existsSync(join(outBoth, 'adapters', 'wireguard', 'assets', 'wireguard-efgh5678.wasm'))).toBe(true);
      expect(resBoth.index.files.map((f) => f.path)).toEqual(
        expect.arrayContaining([
          'adapters/tailnet/index.html',
          'adapters/tailnet/assets/tailnet-abcd1234.wasm',
          'adapters/wireguard/index.html',
          'adapters/wireguard/assets/wireguard-efgh5678.wasm',
          'apps/t3/index.html',
          'me3.json',
        ]),
      );

      const parsedBoth = parseManifestJson(readFileSync(join(outBoth, 'me3.json')));
      expect(parsedBoth?.adapters).toEqual(['tailnet', 'wireguard']);
      expect(parsedBoth?.defaultNetworkAdapter).toBeUndefined();
      expect(parsedBoth?.capabilities).toEqual(['tailnet', 'wireguard', 'cross-origin-isolated']);

      // 2. WireGuard-only bundle with explicit defaultNetworkAdapter
      const resWg = packBundle({
        out: outWgOnly,
        nexus: nexusDir,
        tb: tbDir,
        apps: [],
        adapters: ['wireguard'],
        defaultAdapter: 'wireguard',
        skipBuild: true,
      });

      expect(resWg.oversized).toEqual([]);
      expect(existsSync(join(outWgOnly, 'adapters', 'wireguard', 'index.html'))).toBe(true);
      expect(existsSync(join(outWgOnly, 'adapters', 'tailnet'))).toBe(false);

      const parsedWg = parseManifestJson(readFileSync(join(outWgOnly, 'me3.json')));
      expect(parsedWg?.adapters).toEqual(['wireguard']);
      expect(parsedWg?.defaultNetworkAdapter).toBe('wireguard');
      expect(parsedWg?.capabilities).toEqual(['wireguard', 'cross-origin-isolated']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('bundle server & provider boot integration', () => {
  const REQUIRED_TOKEN = 'ghp_test_me3_secret_token';
  const WASM_BYTES = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0xde, 0xad, 0xbe, 0xef]);

  let fixtureDir: string;
  let serverHandle: BundleServerHandle;
  let baseUrl: string;
  let mockGitHubBaseUrl: string;

  beforeAll(async () => {
    fixtureDir = mkdtempSync(join(tmpdir(), 'me3-bundle-fixture-'));
    mkdirSync(join(fixtureDir, 'adapters', 'tailnet'), { recursive: true });
    mkdirSync(join(fixtureDir, 'apps', 'pc'), { recursive: true });

    writeFileSync(join(fixtureDir, 'index.html'), '<!doctype html><title>Nexus OS</title><main>Shell</main>', 'utf8');
    writeFileSync(
      join(fixtureDir, 'adapters', 'tailnet', 'index.html'),
      '<!doctype html><title>Tailnet Adapter</title>',
      'utf8',
    );
    writeFileSync(join(fixtureDir, 'adapters', 'tailnet', 'tailnet.wasm'), WASM_BYTES);
    writeFileSync(join(fixtureDir, 'apps', 'pc', 'index.html'), '<!doctype html><title>PC VM</title>', 'utf8');
    writeFileSync(
      join(fixtureDir, 'me3.json'),
      JSON.stringify(
        {
          version: 1,
          name: 'Nexus OS',
          entry: 'index.html',
          description: 'Fixture Nexus bundle',
          versionLabel: 'abc1234+def5678',
          capabilities: ['tailnet', 'cross-origin-isolated'],
        },
        null,
        2,
      ),
      'utf8',
    );
    writeFileSync(
      join(fixtureDir, '_headers'),
      mergeHeadersFiles([
        `# Nexus shell rules
/isolation-probe.html
  Document-Isolation-Policy: isolate-and-require-corp
`,
        scopeHeadersText(
          `# PC isolation
/*
  Cross-Origin-Opener-Policy: same-origin
  Cross-Origin-Embedder-Policy: require-corp
  Cross-Origin-Resource-Policy: same-origin
  Document-Isolation-Policy: isolate-and-require-corp
`,
          '/apps/pc',
        ),
      ]),
      'utf8',
    );

    writeTreeIndex(fixtureDir);

    serverHandle = createBundleServer({
      dir: fixtureDir,
      port: 0,
      host: '127.0.0.1',
      token: REQUIRED_TOKEN,
    });
    const addr = await serverHandle.listen();
    baseUrl = addr.baseUrl;
    mockGitHubBaseUrl = addr.mockGitHubBaseUrl;
  });

  afterAll(async () => {
    await serverHandle.close();
    rmSync(fixtureDir, { recursive: true, force: true });
  });

  it('boots Nexus via githubProvider against mock GitHub API with token auth, isolation headers, and SHA blob caching', async () => {
    serverHandle.resetStats();

    const ghConfig = {
      owner: 'vanderstack',
      repo: 'nexus-private-bundle',
      ref: 'main',
      token: REQUIRED_TOKEN,
      apiBase: mockGitHubBaseUrl,
    };

    const tree = await githubProvider.resolveTree(ghConfig);
    expect(tree.rateLimitRemaining).toBe(4999);
    expect(tree.entries.map((e) => e.path)).toContain('adapters/tailnet/tailnet.wasm');

    const manifestEntry = tree.entries.find((e) => e.path === 'me3.json')!;
    const headersEntry = tree.entries.find((e) => e.path === '_headers')!;
    const manifestBytes = await githubProvider.fetchBlob(ghConfig, manifestEntry);
    const headersBytes = await githubProvider.fetchBlob(ghConfig, headersEntry);

    const manifest = parseManifestJson(manifestBytes);
    expect(manifest?.name).toBe('Nexus OS');
    expect(manifest?.versionLabel).toBe('abc1234+def5678');

    const headerRules = parseHeadersFile(new TextDecoder().decode(headersBytes));
    const state: BootState = {
      source: { provider: 'github', config: ghConfig },
      tree: tree.entries,
      headers: headerRules,
      manifest,
      commitSha: tree.commitSha,
      updatedAt: Date.now(),
    };
    const cache = createMemoryCache();

    // Boot root shell
    const shellRes = await handleBootRequest({
      request: new Request('https://vanderstack.github.io/me3/os/'),
      mountPrefix: '/me3/os/',
      state,
      cache,
    });
    expect(shellRes.status).toBe(200);
    expect(await shellRes.text()).toContain('Nexus OS');
    expect(shellRes.headers.get('Cross-Origin-Opener-Policy')).toBeNull();

    // Boot tailnet adapter directory
    const adapterRes = await handleBootRequest({
      request: new Request('https://vanderstack.github.io/me3/os/adapters/tailnet/'),
      mountPrefix: '/me3/os/',
      state,
      cache,
    });
    expect(adapterRes.status).toBe(200);
    expect(await adapterRes.text()).toContain('Tailnet Adapter');

    // Boot /apps/pc/index.html and verify SharedArrayBuffer isolation headers
    const pcRes = await handleBootRequest({
      request: new Request('https://vanderstack.github.io/me3/os/apps/pc/index.html'),
      mountPrefix: '/me3/os/',
      state,
      cache,
    });
    expect(pcRes.status).toBe(200);
    expect(await pcRes.text()).toContain('PC VM');
    expect(pcRes.headers.get('Cross-Origin-Opener-Policy')).toBe('same-origin');
    expect(pcRes.headers.get('Cross-Origin-Embedder-Policy')).toBe('require-corp');
    expect(pcRes.headers.get('Cross-Origin-Resource-Policy')).toBe('same-origin');
    expect(pcRes.headers.get('Document-Isolation-Policy')).toBe('isolate-and-require-corp');

    // Fetch .wasm twice: second hit must come from SHA cache with 0 additional server hits
    const wasmEntry = tree.entries.find((e) => e.path === 'adapters/tailnet/tailnet.wasm')!;
    const wasmFirst = await handleBootRequest({
      request: new Request('https://vanderstack.github.io/me3/os/adapters/tailnet/tailnet.wasm'),
      mountPrefix: '/me3/os/',
      state,
      cache,
    });
    expect(wasmFirst.status).toBe(200);
    expect(wasmFirst.headers.get('Content-Type')).toBe('application/wasm');
    expect(wasmFirst.headers.get('X-Me3-Cache')).toBe('MISS');
    expect(new Uint8Array(await wasmFirst.arrayBuffer())).toEqual(WASM_BYTES);
    expect(serverHandle.getStats().blobHitsBySha[wasmEntry.sha]).toBe(1);

    const hitsBeforeSecondWasm = serverHandle.getStats().total;
    const wasmSecond = await handleBootRequest({
      request: new Request('https://vanderstack.github.io/me3/os/adapters/tailnet/tailnet.wasm'),
      mountPrefix: '/me3/os/',
      state,
      cache,
    });
    expect(wasmSecond.status).toBe(200);
    expect(wasmSecond.headers.get('X-Me3-Cache')).toBe('HIT');
    expect(new Uint8Array(await wasmSecond.arrayBuffer())).toEqual(WASM_BYTES);
    expect(serverHandle.getStats().blobHitsBySha[wasmEntry.sha]).toBe(1);
    expect(serverHandle.getStats().total).toBe(hitsBeforeSecondWasm);
  });

  it('rejects wrong or missing Bearer token with 401 ProviderError on mock GitHub API', async () => {
    await expect(
      githubProvider.resolveTree({
        owner: 'vanderstack',
        repo: 'nexus-private-bundle',
        ref: 'main',
        apiBase: mockGitHubBaseUrl,
      }),
    ).rejects.toSatisfy((err: unknown) => err instanceof ProviderError && err.status === 401 && err.code === 'GITHUB_UNAUTHORIZED');

    await expect(
      githubProvider.resolveTree({
        owner: 'vanderstack',
        repo: 'nexus-private-bundle',
        ref: 'main',
        token: 'ghp_wrong_token',
        apiBase: mockGitHubBaseUrl,
      }),
    ).rejects.toSatisfy((err: unknown) => err instanceof ProviderError && err.status === 401 && err.code === 'GITHUB_UNAUTHORIZED');
  });

  it('boots the exact same bundle over plain HTTP via httpProvider', async () => {
    serverHandle.resetStats();
    const httpConfig = { baseUrl };

    const tree = await httpProvider.resolveTree(httpConfig);
    expect(tree.entries.length).toBeGreaterThanOrEqual(6);

    const manifestEntry = tree.entries.find((e) => e.path === 'me3.json')!;
    const headersEntry = tree.entries.find((e) => e.path === '_headers')!;
    const manifest = parseManifestJson(await httpProvider.fetchBlob(httpConfig, manifestEntry));
    const headers = parseHeadersFile(new TextDecoder().decode(await httpProvider.fetchBlob(httpConfig, headersEntry)));

    const state: BootState = {
      source: { provider: 'http', config: httpConfig },
      tree: tree.entries,
      headers,
      manifest,
      commitSha: tree.commitSha,
      updatedAt: Date.now(),
    };
    const cache = createMemoryCache();

    const shellRes = await handleBootRequest({
      request: new Request('https://vanderstack.github.io/me3/os/'),
      mountPrefix: '/me3/os/',
      state,
      cache,
    });
    expect(shellRes.status).toBe(200);
    expect(await shellRes.text()).toContain('Nexus OS');

    const pcRes = await handleBootRequest({
      request: new Request('https://vanderstack.github.io/me3/os/apps/pc/index.html'),
      mountPrefix: '/me3/os/',
      state,
      cache,
    });
    expect(pcRes.status).toBe(200);
    expect(pcRes.headers.get('Cross-Origin-Opener-Policy')).toBe('same-origin');
    expect(pcRes.headers.get('Cross-Origin-Embedder-Policy')).toBe('require-corp');
    expect(pcRes.headers.get('Cross-Origin-Resource-Policy')).toBe('same-origin');
    expect(pcRes.headers.get('Document-Isolation-Policy')).toBe('isolate-and-require-corp');

    const wasmFirst = await handleBootRequest({
      request: new Request('https://vanderstack.github.io/me3/os/adapters/tailnet/tailnet.wasm'),
      mountPrefix: '/me3/os/',
      state,
      cache,
    });
    expect(wasmFirst.headers.get('X-Me3-Cache')).toBe('MISS');
    expect(new Uint8Array(await wasmFirst.arrayBuffer())).toEqual(WASM_BYTES);

    const hitsBeforeCache = serverHandle.getStats().static;
    const wasmSecond = await handleBootRequest({
      request: new Request('https://vanderstack.github.io/me3/os/adapters/tailnet/tailnet.wasm'),
      mountPrefix: '/me3/os/',
      state,
      cache,
    });
    expect(wasmSecond.headers.get('X-Me3-Cache')).toBe('HIT');
    expect(serverHandle.getStats().static).toBe(hitsBeforeCache);
  });
});
