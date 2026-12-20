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
}

export function normalizeMountPrefix(mountPrefix: string): string {
  const withLeading = mountPrefix.startsWith('/') ? mountPrefix : `/${mountPrefix}`;
  return withLeading.endsWith('/') ? withLeading : `${withLeading}/`;
}

function blobCacheKey(sha: string): string {
  return `https://me3-blob.invalid/${encodeURIComponent(sha)}`;
}

function findTreeEntry(
  entries: readonly TreeEntry[],
  relPath: string,
  manifest?: Me3Manifest,
): { entry?: TreeEntry; redirectDir?: string } {
  const byPath = new Map<string, TreeEntry>();
  for (const entry of entries) {
    byPath.set(entry.path, entry);
  }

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
  const { request, state, cache, fetchFn = fetch } = options;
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
  let bytes: Uint8Array | null = null;
  let cacheStatus: 'HIT' | 'MISS' = 'MISS';

  if (cache) {
    const cached = await cache.match(cacheKey);
    if (cached) {
      bytes = new Uint8Array(await cached.arrayBuffer());
      cacheStatus = 'HIT';
    }
  }

  if (!bytes) {
    bytes = await fetchEntryBytes(state.source, entry, fetchFn);
    if (cache) {
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      await cache.put(
        cacheKey,
        new Response(copy, {
          status: 200,
          headers: { 'Content-Type': 'application/octet-stream' },
        }),
      );
    }
  }

  const contentType = contentTypeFor(entry.path);
  const responseHeaders = new Headers();
  responseHeaders.set('Content-Type', contentType);
  responseHeaders.set('Content-Length', String(bytes.byteLength));
  responseHeaders.set('X-Me3-Cache', cacheStatus);
  responseHeaders.set('X-Me3-Sha', entry.sha);

  if (contentType.startsWith('text/html')) {
    responseHeaders.set('Cache-Control', 'no-store');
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

  const body = request.method.toUpperCase() === 'HEAD' ? null : (bytes as BodyInit);
  return new Response(body, {
    status: 200,
    headers: responseHeaders,
  });
}
