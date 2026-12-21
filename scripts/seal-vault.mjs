#!/usr/bin/env node
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_ITERATIONS = 600_000;
const MIN_ITERATIONS = 100_000;
const MAX_ITERATIONS = 10_000_000;
const MIN_PASSPHRASE_LENGTH = 12;
const SALT_BYTES = 16;
const IV_BYTES = 12;
const SAFE_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;

const textEncoder = new TextEncoder();

function parseGitHubRepo(input) {
  const trimmed = (input ?? '').trim();
  if (!trimmed) return null;

  let pathPart = trimmed;
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      pathPart = new URL(trimmed).pathname;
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

function normalizeRootPath(rootPath) {
  if (typeof rootPath !== 'string') return undefined;
  const trimmed = rootPath.trim().replace(/^\/+|\/+$/g, '');
  return trimmed || undefined;
}

function bytesToBase64(bytes) {
  return Buffer.from(bytes).toString('base64');
}

function parseArgs(argv) {
  const opts = {
    out: 'dist/vault.enc.json',
    repo: undefined,
    ref: undefined,
    rootPath: undefined,
    iterations: DEFAULT_ITERATIONS,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--out' && i + 1 < argv.length) {
      opts.out = argv[++i];
    } else if (arg.startsWith('--out=')) {
      opts.out = arg.slice('--out='.length);
    } else if (arg === '--repo' && i + 1 < argv.length) {
      opts.repo = argv[++i];
    } else if (arg.startsWith('--repo=')) {
      opts.repo = arg.slice('--repo='.length);
    } else if (arg === '--ref' && i + 1 < argv.length) {
      opts.ref = argv[++i];
    } else if (arg.startsWith('--ref=')) {
      opts.ref = arg.slice('--ref='.length);
    } else if (arg === '--root-path' && i + 1 < argv.length) {
      opts.rootPath = argv[++i];
    } else if (arg.startsWith('--root-path=')) {
      opts.rootPath = arg.slice('--root-path='.length);
    } else if (arg === '--iterations' && i + 1 < argv.length) {
      opts.iterations = Number.parseInt(argv[++i], 10);
    } else if (arg.startsWith('--iterations=')) {
      opts.iterations = Number.parseInt(arg.slice('--iterations='.length), 10);
    } else {
      throw new Error(`Unknown or incomplete argument: ${arg}`);
    }
  }
  return opts;
}

export async function sealVaultPayload(payload, passphrase, iterations = DEFAULT_ITERATIONS) {
  if (typeof passphrase !== 'string' || passphrase.length < MIN_PASSPHRASE_LENGTH) {
    throw new Error(`Passphrase must be at least ${MIN_PASSPHRASE_LENGTH} characters long.`);
  }
  if (!Number.isInteger(iterations) || iterations < MIN_ITERATIONS || iterations > MAX_ITERATIONS) {
    throw new Error(`Iterations must be an integer between ${MIN_ITERATIONS} and ${MAX_ITERATIONS}.`);
  }

  const { owner, repo, ref, token, apiBase } = payload;
  const rootPath = normalizeRootPath(payload.rootPath);
  const fullRepo = `${owner}/${repo}`;

  const cleanPayload = {
    provider: 'github',
    owner,
    repo,
    ref,
    ...(rootPath !== undefined ? { rootPath } : {}),
    token,
    ...(apiBase ? { apiBase } : {}),
  };

  const salt = new Uint8Array(SALT_BYTES);
  const iv = new Uint8Array(IV_BYTES);
  globalThis.crypto.getRandomValues(salt);
  globalThis.crypto.getRandomValues(iv);

  const baseKey = await globalThis.crypto.subtle.importKey(
    'raw',
    textEncoder.encode(passphrase),
    'PBKDF2',
    false,
    ['deriveKey'],
  );
  const key = await globalThis.crypto.subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt,
      iterations,
      hash: 'SHA-256',
    },
    baseKey,
    {
      name: 'AES-GCM',
      length: 256,
    },
    false,
    ['encrypt'],
  );

  const aadObj = {
    v: 1,
    repo: fullRepo,
    ref,
    ...(rootPath !== undefined ? { rootPath } : {}),
  };
  const aad = textEncoder.encode(JSON.stringify(aadObj));
  const plaintext = textEncoder.encode(JSON.stringify(cleanPayload));

  const encrypted = await globalThis.crypto.subtle.encrypt(
    {
      name: 'AES-GCM',
      iv,
      additionalData: aad,
      tagLength: 128,
    },
    key,
    plaintext,
  );

  return {
    version: 1,
    kdf: 'PBKDF2-SHA256',
    iterations,
    cipher: 'AES-256-GCM',
    salt: bytesToBase64(salt),
    iv: bytesToBase64(iv),
    ciphertext: bytesToBase64(new Uint8Array(encrypted)),
    repo: fullRepo,
    ref,
    ...(rootPath !== undefined ? { rootPath } : {}),
  };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(
      'Usage: node scripts/seal-vault.mjs [--out dist/vault.enc.json] [--repo owner/repo] [--ref main] [--root-path path]',
    );
    return;
  }

  const pat = (process.env.ME3_PAT ?? '').trim();
  const passphrase = process.env.ME3_UNLOCK_PASSPHRASE ?? '';
  const hasPat = pat.length > 0;
  const hasPassphrase = passphrase.trim().length > 0;

  if (!hasPat && !hasPassphrase) {
    console.log('No ME3_PAT / ME3_UNLOCK_PASSPHRASE configured; skipping vault.enc.json.');
    return;
  }

  if (hasPat !== hasPassphrase) {
    console.error(
      'Error: both ME3_PAT and ME3_UNLOCK_PASSPHRASE must be set together to seal vault.enc.json.',
    );
    process.exit(1);
  }

  if (passphrase.length < MIN_PASSPHRASE_LENGTH) {
    console.error(
      `Error: ME3_UNLOCK_PASSPHRASE must be at least ${MIN_PASSPHRASE_LENGTH} characters long.`,
    );
    process.exit(1);
  }

  const repoInput = opts.repo ?? process.env.ME3_DEFAULT_REPO ?? '';
  const parsedRepo = parseGitHubRepo(repoInput);
  if (!parsedRepo) {
    console.error(
      'Error: invalid or missing target repository. Set ME3_DEFAULT_REPO or pass --repo owner/repo.',
    );
    process.exit(1);
  }

  const ref = (opts.ref ?? process.env.ME3_DEFAULT_REF ?? 'main').trim() || 'main';
  const rootPath = normalizeRootPath(opts.rootPath ?? process.env.ME3_DEFAULT_ROOT_PATH ?? '');

  const sealed = await sealVaultPayload(
    {
      provider: 'github',
      owner: parsedRepo.owner,
      repo: parsedRepo.repo,
      ref,
      rootPath,
      token: pat,
    },
    passphrase,
    opts.iterations,
  );

  const outPath = resolve(process.cwd(), opts.out);
  mkdirSync(dirname(outPath), { recursive: true });
  const json = `${JSON.stringify(sealed, null, 2)}\n`;
  writeFileSync(outPath, json, 'utf8');

  const targetLabel = `${sealed.repo}@${sealed.ref}${sealed.rootPath ? `/${sealed.rootPath}` : ''}`;
  const byteSize = Buffer.byteLength(json, 'utf8');
  console.log(`Sealed vault written to ${opts.out} (${targetLabel}, ${byteSize} bytes).`);
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1]);
if (isMain) {
  main().catch((err) => {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
