import { getProvider, type AnyProviderConfig, type FetchFn, type Me3Manifest, type TreeEntry } from '../providers';
import { resolveHeaders, type HeaderRule } from './headers';
import { contentTypeFor } from './mime';

export const BLOB_CACHE_NAME = 'me3-blobs-v1';

export interface BootState {
  source: AnyProviderConfig;
  tree: TreeEntry[];
  headers: HeaderRule[];
  manifest?: Me3Manifest;
  commitSha?: string;
  updatedAt: number;
}

export interface CacheLike {
  match(request: RequestInfo | URL): Promise<Response | undefined>;
  put(request: RequestInfo | URL, response: Response): Promise<void>;
}

export interface HandleBootRequestOptions {
  request: Request;
  mountPrefix: string;
  state: BootState;
  cache?: CacheLike | null;
  fetchFn?: FetchFn;
  waitUntil?: (promise: Promise<unknown>) => void;
}

export function normalizeMountPrefix(mountPrefix: string): string {
  const withLeading = mountPrefix.startsWith('/') ? mountPrefix : `/${mountPrefix}`;
  return withLeading.endsWith('/') ? withLeading : `${withLeading}/`;
}

function blobCacheKey(sha: string): string {
  return `https://me3-blob.invalid/${encodeURIComponent(sha)}`;
}

const treeIndexCache = new WeakMap<readonly TreeEntry[], Map<string, TreeEntry>>();

function getTreeIndex(entries: readonly TreeEntry[]): Map<string, TreeEntry> {
  let byPath = treeIndexCache.get(entries);
  if (!byPath) {
    byPath = new Map<string, TreeEntry>();
    for (const entry of entries) {
      byPath.set(entry.path, entry);
    }
    treeIndexCache.set(entries, byPath);
  }
  return byPath;
}

function isContentHashedPath(path: string): boolean {
  // Vite hashed chunks (e.g. assets/shell-D08aciQ8.js, assets/tailnet-desktop-DTqsVyPK.wasm)
  // or split VM data chunks (t3vm/qemu-system-x86_64.data.0.gz)
  return (
    /(?:^|\/)assets\/[^/]+-[A-Za-z0-9_-]{8}\.[a-z0-9]{1,8}$/i.test(path) ||
    /\.data\.\d+(?:\.gz)?$/i.test(path)
  );
}

function findTreeEntry(
  entries: readonly TreeEntry[],
  relPath: string,
  manifest?: Me3Manifest,
): { entry?: TreeEntry; redirectDir?: string } {
  const byPath = getTreeIndex(entries);

  if (relPath === '') {
    const rootEntry = manifest?.entry || 'index.html';
    return { entry: byPath.get(rootEntry) ?? byPath.get('index.html') };
  }

  if (relPath.endsWith('/')) {
    return { entry: byPath.get(`${relPath}index.html`) };
  }

  const exact = byPath.get(relPath);
  if (exact) {
    return { entry: exact };
  }

  const dirIndex = byPath.get(`${relPath}/index.html`);
  if (dirIndex) {
    return { redirectDir: `${relPath}/` };
  }

  return {};
}

async function fetchEntryBytes(
  source: AnyProviderConfig,
  entry: TreeEntry,
  fetchFn: FetchFn,
): Promise<Uint8Array> {
  if (source.provider === 'github') {
    return getProvider('github').fetchBlob(source.config, entry, fetchFn);
  }
  return getProvider('http').fetchBlob(source.config, entry, fetchFn);
}

export async function handleBootRequest(options: HandleBootRequestOptions): Promise<Response> {
  const { request, state, cache, fetchFn = fetch, waitUntil } = options;
  const mountPrefix = normalizeMountPrefix(options.mountPrefix);
  const mountNoSlash = mountPrefix.slice(0, -1);
  const url = new URL(request.url);

  if (url.pathname === mountNoSlash) {
    return new Response(null, {
      status: 302,
      headers: { Location: `${mountPrefix}${url.search}` },
    });
  }

  if (!url.pathname.startsWith(mountPrefix)) {
    return new Response('Not under me3 mount prefix', { status: 404 });
  }

  let relPath: string;
  try {
    relPath = decodeURIComponent(url.pathname.slice(mountPrefix.length));
  } catch {
    return new Response('Malformed URL encoding', { status: 400 });
  }

  const segments = relPath.split('/').filter(Boolean);
  if (segments.some((seg) => seg === '..' || seg === '.') || relPath.includes('\\')) {
    return new Response('Invalid path', { status: 400 });
  }

  const { entry, redirectDir } = findTreeEntry(state.tree, relPath, state.manifest);
  if (redirectDir) {
    return new Response(null, {
      status: 302,
      headers: { Location: `${mountPrefix}${redirectDir}${url.search}` },
    });
  }

  if (!entry) {
    return new Response(`me3: asset not found (/${relPath})`, {
      status: 404,
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store',
      },
    });
  }

  const cacheKey = blobCacheKey(entry.sha);
  const isHead = request.method.toUpperCase() === 'HEAD';
  let cacheStatus: 'HIT' | 'MISS' = 'MISS';
  let responseBody: BodyInit | null = null;
  let contentLength: string | null = null;

  if (cache) {
    const cached = await cache.match(cacheKey);
    if (cached) {
      cacheStatus = 'HIT';
      contentLength =
        cached.headers.get('Content-Length') ?? (entry.size > 0 ? String(entry.size) : null);
      if (isHead) {
        void cached.body?.cancel?.();
        responseBody = null;
      } else {
        // Zero-copy stream directly from Cache Storage (critical for 35 MB WASM on mobile)
        responseBody = cached.body;
      }
    }
  }

  if (cacheStatus === 'MISS') {
    const bytes = await fetchEntryBytes(state.source, entry, fetchFn);
    contentLength = String(bytes.byteLength);
    responseBody = isHead ? null : (bytes as BodyInit);
    if (cache) {
      const cacheEntry = new Response(bytes as BodyInit, {
        status: 200,
        headers: {
          'Content-Type': 'application/octet-stream',
          'Content-Length': contentLength,
        },
      });
      const putPromise = cache.put(cacheKey, cacheEntry).catch(() => {});
      if (waitUntil) {
        waitUntil(putPromise);
      } else {
        await putPromise;
      }
    }
  }

  const contentType = contentTypeFor(entry.path);
  const responseHeaders = new Headers();
  responseHeaders.set('Content-Type', contentType);
  if (contentLength !== null) {
    responseHeaders.set('Content-Length', contentLength);
  }
  responseHeaders.set('X-Me3-Cache', cacheStatus);
  responseHeaders.set('X-Me3-Sha', entry.sha);

  if (contentType.startsWith('text/html')) {
    responseHeaders.set('Cache-Control', 'no-store');
  } else if (isContentHashedPath(entry.path)) {
    responseHeaders.set('Cache-Control', 'public, max-age=31536000, immutable');
  } else {
    responseHeaders.set('Cache-Control', 'no-cache');
  }

  // Match _headers against both the requested virtual path and the resolved file path
  const virtualPath = `/${relPath}`;
  const resolvedPath = `/${entry.path}`;
  const matchedRules = {
    ...resolveHeaders(state.headers, resolvedPath),
    ...resolveHeaders(state.headers, virtualPath),
  };
  for (const [k, v] of Object.entries(matchedRules)) {
    responseHeaders.set(k, v);
  }

  return new Response(responseBody, {
    status: 200,
    headers: responseHeaders,
  });
}
