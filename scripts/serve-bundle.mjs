#!/usr/bin/env node
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { indexBundleDirectory } from './pack-lib.mjs';

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.cjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.wasm': 'application/wasm',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.zst': 'application/zstd',
  '.gz': 'application/gzip',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
};

function mimeFor(filePath) {
  const idx = filePath.lastIndexOf('.');
  if (idx < 0) return 'application/octet-stream';
  return MIME_TYPES[filePath.slice(idx).toLowerCase()] ?? 'application/octet-stream';
}

function setCorsHeaders(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Accept, X-GitHub-Api-Version');
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
  res.setHeader('Access-Control-Expose-Headers', 'X-RateLimit-Remaining, Content-Length, Content-Type');
}

function sendJson(res, status, data, extraHeaders = {}) {
  const body = Buffer.from(JSON.stringify(data), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(body.byteLength),
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

function checkMockAuth(req, requiredToken) {
  if (!requiredToken) return true;
  const auth = String(req.headers.authorization ?? '').trim();
  return auth === `Bearer ${requiredToken}` || auth === `token ${requiredToken}`;
}

function safeResolveStatic(rootDir, pathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (decoded.includes('\0') || decoded.includes('\\')) {
    return null;
  }
  const rel = decoded.replace(/^\/+/, '');
  const segments = rel.split('/').filter(Boolean);
  if (segments.some((s) => s === '.' || s === '..')) {
    return null;
  }
  const abs = resolve(rootDir, ...segments);
  const rootPrefix = rootDir.endsWith(sep) ? rootDir : `${rootDir}${sep}`;
  if (abs !== rootDir && !abs.startsWith(rootPrefix)) {
    return null;
  }
  return { abs, rel };
}

/**
 * Create a local HTTP server that serves a packed me3 bundle both as:
 *  1. Static HTTP host (for Custom Static Host provider: /me3-tree.json, /me3.json, assets)
 *  2. Mock GitHub REST API under /mock-gh (for Private GitHub Repo provider)
 */
export function createBundleServer(options) {
  const rootDir = resolve(options.dir);
  if (!existsSync(rootDir)) {
    throw new Error(`Bundle directory does not exist: ${rootDir}`);
  }

  const host = options.host ?? '127.0.0.1';
  const port = options.port ?? 0;
  const token = options.token?.trim() || undefined;

  let index = indexBundleDirectory(rootDir);
  let shaToAbs = new Map();
  const rebuildIndex = () => {
    index = indexBundleDirectory(rootDir);
    shaToAbs = new Map();
    for (const file of index.files) {
      shaToAbs.set(file.sha, join(rootDir, ...file.path.split('/')));
    }
  };
  rebuildIndex();

  const stats = {
    total: 0,
    static: 0,
    mockTree: 0,
    mockBlob: 0,
    blobHitsBySha: {},
  };

  const resetStats = () => {
    stats.total = 0;
    stats.static = 0;
    stats.mockTree = 0;
    stats.mockBlob = 0;
    stats.blobHitsBySha = {};
  };

  const getStats = () => ({
    total: stats.total,
    static: stats.static,
    mockTree: stats.mockTree,
    mockBlob: stats.mockBlob,
    blobHitsBySha: { ...stats.blobHitsBySha },
  });

  const TREE_RE = /^\/mock-gh\/repos\/([^/]+)\/([^/]+)\/git\/trees\/([^/]+)$/;
  const BLOB_RE = /^\/mock-gh\/repos\/([^/]+)\/([^/]+)\/git\/blobs\/([^/]+)$/;

  const server = createServer((req, res) => {
    setCorsHeaders(res);

    const method = (req.method ?? 'GET').toUpperCase();
    if (method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    if (method !== 'GET' && method !== 'HEAD') {
      sendJson(res, 405, { message: 'Method Not Allowed' });
      return;
    }

    stats.total += 1;
    const url = new URL(req.url ?? '/', `http://${host}`);
    const { pathname } = url;

    // Mock GitHub REST API routes
    if (pathname === '/mock-gh' || pathname.startsWith('/mock-gh/')) {
      const ghHeaders = { 'X-RateLimit-Remaining': '4999' };
      if (!checkMockAuth(req, token)) {
        sendJson(res, 401, { message: 'Bad credentials' }, ghHeaders);
        return;
      }

      const treeMatch = TREE_RE.exec(pathname);
      if (treeMatch) {
        stats.mockTree += 1;
        sendJson(
          res,
          200,
          {
            sha: index.commitSha,
            truncated: false,
            tree: index.files.map((f) => ({
              path: f.path,
              type: 'blob',
              sha: f.sha,
              size: f.size,
            })),
          },
          ghHeaders,
        );
        return;
      }

      const blobMatch = BLOB_RE.exec(pathname);
      if (blobMatch) {
        const sha = decodeURIComponent(blobMatch[3]);
        stats.mockBlob += 1;
        stats.blobHitsBySha[sha] = (stats.blobHitsBySha[sha] ?? 0) + 1;

        const absPath = shaToAbs.get(sha);
        if (!absPath || !existsSync(absPath)) {
          sendJson(res, 404, { message: 'Not Found' }, ghHeaders);
          return;
        }

        const bytes = readFileSync(absPath);
        const accept = String(req.headers.accept ?? '').toLowerCase();
        if (!accept || accept.includes('raw') || accept.includes('octet-stream')) {
          res.writeHead(200, {
            'Content-Type': 'application/octet-stream',
            'Content-Length': String(bytes.byteLength),
            'Cache-Control': 'no-store',
            ...ghHeaders,
          });
          res.end(method === 'HEAD' ? undefined : bytes);
          return;
        }

        sendJson(
          res,
          200,
          {
            sha,
            size: bytes.byteLength,
            encoding: 'base64',
            content: bytes.toString('base64'),
          },
          ghHeaders,
        );
        return;
      }

      sendJson(res, 404, { message: 'Not Found' }, ghHeaders);
      return;
    }

    // Static HTTP host mode
    stats.static += 1;
    const resolved = safeResolveStatic(rootDir, pathname);
    if (!resolved) {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Bad Request');
      return;
    }

    let target = resolved.abs;
    if (existsSync(target) && statSync(target).isDirectory()) {
      target = join(target, 'index.html');
    }

    if (!existsSync(target) || !statSync(target).isFile()) {
      if (resolved.rel === 'me3-tree.json') {
        sendJson(res, 200, {
          version: 1,
          commitSha: index.commitSha,
          files: index.files,
        });
        return;
      }
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }

    const bytes = readFileSync(target);
    res.writeHead(200, {
      'Content-Type': mimeFor(target),
      'Content-Length': String(bytes.byteLength),
      'Cache-Control': 'no-store',
    });
    res.end(method === 'HEAD' ? undefined : bytes);
  });

  const listen = () =>
    new Promise((resolveListen, rejectListen) => {
      server.once('error', rejectListen);
      server.listen(port, host, () => {
        server.off('error', rejectListen);
        const addr = server.address();
        const actualPort = typeof addr === 'object' && addr ? addr.port : port;
        const baseUrl = `http://${host}:${actualPort}`;
        resolveListen({
          host,
          port: actualPort,
          baseUrl,
          mockGitHubBaseUrl: `${baseUrl}/mock-gh`,
        });
      });
    });

  const close = () =>
    new Promise((resolveClose, rejectClose) => {
      if (!server.listening) {
        resolveClose();
        return;
      }
      server.close((err) => (err ? rejectClose(err) : resolveClose()));
    });

  return {
    server,
    index,
    listen,
    close,
    reload: rebuildIndex,
    getStats,
    resetStats,
  };
}

function parseCliArgs(argv) {
  const me3Root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const opts = {
    dir: resolve(me3Root, '.bundle-out'),
    host: '127.0.0.1',
    port: 4190,
    token: undefined,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
      continue;
    }
    const next = argv[i + 1];
    if (arg === '--dir') {
      if (!next) throw new Error('--dir requires a path');
      opts.dir = resolve(process.cwd(), next);
      i++;
      continue;
    }
    if (arg === '--port') {
      if (!next) throw new Error('--port requires a number');
      const parsed = Number.parseInt(next, 10);
      if (!Number.isFinite(parsed) || parsed < 0 || parsed > 65535) {
        throw new Error(`Invalid port: ${next}`);
      }
      opts.port = parsed;
      i++;
      continue;
    }
    if (arg === '--host') {
      if (!next) throw new Error('--host requires a hostname');
      opts.host = next;
      i++;
      continue;
    }
    if (arg === '--token') {
      if (!next) throw new Error('--token requires a value');
      opts.token = next;
      i++;
      continue;
    }
    throw new Error(`Unknown option: ${arg}`);
  }

  return opts;
}

function isMainModule() {
  return Boolean(process.argv[1]) && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
}

if (isMainModule()) {
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    if (opts.help) {
      console.log(`Usage: node scripts/serve-bundle.mjs [options]

Options:
  --dir <dir>      Bundle directory to serve (default: .bundle-out)
  --port <port>    Port to bind on 127.0.0.1 (default: 4190)
  --host <host>    Bind address (default: 127.0.0.1)
  --token <tok>    Require Bearer token on /mock-gh/* GitHub API mock routes
  -h, --help       Show this help message
`);
      process.exit(0);
    }
    const handle = createBundleServer(opts);
    const info = await handle.listen();
    console.log(`Serving bundle from ${opts.dir} (${handle.index.files.length} files, sha ${handle.index.commitSha.slice(0, 10)})`);
    console.log(`  Custom Static Host:  ${info.baseUrl}`);
    console.log(`  Mock GitHub API:     ${info.mockGitHubBaseUrl}${opts.token ? ' (Bearer token required)' : ''}`);
  } catch (err) {
    console.error(`[serve] Error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
