import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, posix } from 'node:path';

export const GITHUB_MAX_BLOB_BYTES = 100 * 1024 * 1024;

export const SUPPORTED_ADAPTERS = ['tailnet', 'wireguard'];
export const DEFAULT_ADAPTERS = ['tailnet', 'wireguard'];
export const VALID_DEFAULT_ADAPTERS = ['tailnet', 'wireguard', 'none'];

const SUPPORTED_ADAPTERS_SET = new Set(SUPPORTED_ADAPTERS);
const VALID_DEFAULT_ADAPTERS_SET = new Set(VALID_DEFAULT_ADAPTERS);

/**
 * Parse and validate a comma-separated `--adapters` value (`tailnet,wireguard`, `wireguard`, or `none`).
 */
export function parseAdaptersList(rawValue) {
  if (typeof rawValue !== 'string') {
    throw new Error('--adapters requires a comma-separated list');
  }
  const trimmed = rawValue.trim();
  if (!trimmed || trimmed.toLowerCase() === 'none') {
    return [];
  }

  const seen = new Set();
  const parsed = [];
  for (const rawPart of trimmed.split(',')) {
    const part = rawPart.trim();
    if (!part) continue;
    const normalized = part.toLowerCase();
    if (normalized === 'none') {
      throw new Error('Cannot combine "none" with other adapters in --adapters');
    }
    if (!SUPPORTED_ADAPTERS_SET.has(normalized)) {
      throw new Error(
        `Unsupported adapter "${part}". Supported adapters: ${SUPPORTED_ADAPTERS.join(', ')} (or none)`,
      );
    }
    if (!seen.has(normalized)) {
      seen.add(normalized);
      parsed.push(normalized);
    }
  }
  return parsed;
}

/**
 * Validate an optional `--default-adapter` value against supported ids and the bundled adapters list.
 */
export function validateDefaultAdapter(rawValue, includedAdapters = DEFAULT_ADAPTERS) {
  if (rawValue === null || rawValue === undefined) {
    return null;
  }
  if (typeof rawValue !== 'string' || !rawValue.trim()) {
    throw new Error(
      `--default-adapter requires an adapter id (${VALID_DEFAULT_ADAPTERS.join(', ')})`,
    );
  }
  const normalized = rawValue.trim().toLowerCase();
  if (!VALID_DEFAULT_ADAPTERS_SET.has(normalized)) {
    throw new Error(
      `Unsupported default adapter "${rawValue.trim()}". Supported values: ${VALID_DEFAULT_ADAPTERS.join(', ')}`,
    );
  }
  if (normalized !== 'none' && !includedAdapters.includes(normalized)) {
    throw new Error(
      `Default adapter "${normalized}" must be included in --adapters (${includedAdapters.length ? includedAdapters.join(', ') : 'none'})`,
    );
  }
  return normalized;
}

export const DEFAULT_PC_HEADERS = `# Cross-origin isolation for /apps/pc/* (SharedArrayBuffer)
/apps/pc/*
  Cross-Origin-Opener-Policy: same-origin
  Cross-Origin-Embedder-Policy: require-corp
  Cross-Origin-Resource-Policy: same-origin
  Document-Isolation-Policy: isolate-and-require-corp
`;

/**
 * Compute the exact Git blob SHA-1: sha1("blob " + byteLength + "\0" + bytes).
 * Matches GitHub's Git Trees & Blobs API SHAs byte-for-byte.
 */
export function gitBlobSha1(bytes) {
  const buf =
    typeof bytes === 'string'
      ? Buffer.from(bytes, 'utf8')
      : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const hash = createHash('sha1');
  hash.update(`blob ${buf.byteLength}\0`);
  hash.update(buf);
  return hash.digest('hex');
}

/**
 * Rewrite all unindented route patterns in a _headers file so they are scoped under `prefix`
 * (e.g. "/*" scoped under "/apps/pc" becomes "/apps/pc/*"). Comments and header lines are preserved.
 */
export function scopeHeadersText(text, prefix) {
  const normalizedPrefix = '/' + String(prefix).replace(/^\/+|\/+$/g, '');
  if (normalizedPrefix === '/') {
    return text.replace(/\r\n?/g, '\n');
  }

  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const out = lines.map((line) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#') || /^\s+/.test(line)) {
      return line;
    }
    if (!trimmed.startsWith('/')) {
      return line;
    }
    if (trimmed === '/*') {
      return `${normalizedPrefix}/*`;
    }
    if (trimmed === '/') {
      return `${normalizedPrefix}/`;
    }
    return `${normalizedPrefix}${trimmed}`;
  });
  return out.join('\n');
}

/**
 * Merge multiple _headers texts (or `{ text, scopePrefix }` entries) without losing any rules or comments.
 */
export function mergeHeadersFiles(sources) {
  const blocks = [];

  for (const source of sources) {
    let raw;
    if (typeof source === 'string') {
      raw = source;
    } else if (source && typeof source.text === 'string') {
      raw = source.scopePrefix ? scopeHeadersText(source.text, source.scopePrefix) : source.text;
    } else {
      continue;
    }

    const normalized = raw.replace(/\r\n?/g, '\n');
    const trimmedBlock = normalized.replace(/^\n+|\n+$/g, '');
    if (!trimmedBlock.trim()) {
      continue;
    }
    blocks.push(trimmedBlock);
  }

  if (blocks.length === 0) {
    return '';
  }
  return `${blocks.join('\n\n')}\n`;
}

/**
 * Recursively index every file in `dir` (excluding root `me3-tree.json` and `.git`),
 * computing exact Git blob SHA-1s and a deterministic bundle `commitSha`.
 */
export function indexBundleDirectory(dir) {
  const files = [];

  function walk(absDir, relPrefix) {
    const entries = readdirSync(absDir, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );

    for (const entry of entries) {
      if (entry.name === '.git') continue;
      const relPath = relPrefix ? posix.join(relPrefix, entry.name) : entry.name;
      const absPath = join(absDir, entry.name);

      if (entry.isDirectory()) {
        walk(absPath, relPath);
        continue;
      }

      if (entry.isSymbolicLink()) {
        const st = statSync(absPath);
        if (st.isDirectory()) {
          walk(absPath, relPath);
          continue;
        }
        if (!st.isFile()) continue;
      } else if (!entry.isFile()) {
        continue;
      }

      if (relPath === 'me3-tree.json') continue;

      const bytes = readFileSync(absPath);
      files.push({
        path: relPath,
        sha: gitBlobSha1(bytes),
        size: bytes.byteLength,
      });
    }
  }

  walk(dir, '');

  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  let totalBytes = 0;
  let largestFile;
  const commitHash = createHash('sha1');
  commitHash.update('me3-tree-v1\n');

  for (const file of files) {
    totalBytes += file.size;
    if (!largestFile || file.size > largestFile.size) {
      largestFile = { path: file.path, size: file.size };
    }
    commitHash.update(`${file.sha} ${file.size} ${file.path}\n`);
  }

  return {
    commitSha: commitHash.digest('hex'),
    files,
    totalBytes,
    ...(largestFile ? { largestFile } : {}),
  };
}

/**
 * Index `dir` and write `<dir>/me3-tree.json`.
 */
export function writeTreeIndex(dir) {
  const index = indexBundleDirectory(dir);
  const payload = {
    version: 1,
    commitSha: index.commitSha,
    files: index.files,
  };
  writeFileSync(join(dir, 'me3-tree.json'), `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  return index;
}

export function formatMegabytes(bytes) {
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}
