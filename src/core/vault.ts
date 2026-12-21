import { parseGitHubRepoInput } from '../providers/github';

export const DEFAULT_VAULT_ITERATIONS = 600_000;
export const MIN_VAULT_ITERATIONS = 100_000;
export const MAX_VAULT_ITERATIONS = 10_000_000;
export const MIN_PASSPHRASE_LENGTH = 12;

const SALT_BYTES = 16;
const IV_BYTES = 12;
const MIN_CIPHERTEXT_BYTES = 17; // >= 1 byte plaintext + 16-byte GCM tag
const SAFE_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;

export interface SealedVault {
  version: 1;
  kdf: 'PBKDF2-SHA256';
  iterations: number;
  cipher: 'AES-256-GCM';
  salt: string;
  iv: string;
  ciphertext: string;
  repo: string;
  ref: string;
  rootPath?: string;
}

export interface VaultPayload {
  provider: 'github';
  owner: string;
  repo: string;
  ref: string;
  rootPath?: string;
  token: string;
  apiBase?: string;
}

export interface SealVaultOptions {
  iterations?: number;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function getSubtleCrypto(): Crypto {
  const cryptoObj = globalThis.crypto;
  if (!cryptoObj || !cryptoObj.subtle) {
    throw new Error('WebCrypto API is unavailable in this environment.');
  }
  return cryptoObj;
}

function utf8ToBytes(value: string): Uint8Array<ArrayBuffer> {
  const encoded = textEncoder.encode(value);
  const out = new Uint8Array(new ArrayBuffer(encoded.byteLength));
  out.set(encoded);
  return out;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  if (typeof b64 !== 'string' || !b64.trim()) {
    throw new Error('Invalid base64 encoding in vault.');
  }
  let binary: string;
  try {
    binary = atob(b64);
  } catch {
    throw new Error('Invalid base64 encoding in vault.');
  }
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function normalizeRootPath(rootPath?: string): string | undefined {
  if (typeof rootPath !== 'string') return undefined;
  const trimmed = rootPath.trim().replace(/^\/+|\/+$/g, '');
  return trimmed || undefined;
}

function buildVaultAad(repo: string, ref: string, rootPath?: string): Uint8Array<ArrayBuffer> {
  const normalizedRootPath = normalizeRootPath(rootPath);
  const aadPayload = {
    v: 1,
    repo,
    ref,
    ...(normalizedRootPath !== undefined ? { rootPath: normalizedRootPath } : {}),
  };
  return utf8ToBytes(JSON.stringify(aadPayload));
}

async function deriveAesKey(
  passphrase: string,
  salt: Uint8Array<ArrayBuffer>,
  iterations: number,
  usage: KeyUsage,
): Promise<CryptoKey> {
  const cryptoObj = getSubtleCrypto();
  const baseKey = await cryptoObj.subtle.importKey(
    'raw',
    utf8ToBytes(passphrase),
    'PBKDF2',
    false,
    ['deriveKey'],
  );
  return cryptoObj.subtle.deriveKey(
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
    [usage],
  );
}

export function parseSealedVault(raw: unknown): SealedVault {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Invalid vault: expected a JSON object.');
  }
  const obj = raw as Record<string, unknown>;

  if (obj.version !== 1) {
    throw new Error('Unsupported vault version.');
  }
  if (obj.kdf !== 'PBKDF2-SHA256') {
    throw new Error('Unsupported vault KDF.');
  }
  if (obj.cipher !== 'AES-256-GCM') {
    throw new Error('Unsupported vault cipher.');
  }
  if (
    typeof obj.iterations !== 'number' ||
    !Number.isInteger(obj.iterations) ||
    obj.iterations < MIN_VAULT_ITERATIONS ||
    obj.iterations > MAX_VAULT_ITERATIONS
  ) {
    throw new Error(`Invalid vault PBKDF2 iterations (must be an integer >= ${MIN_VAULT_ITERATIONS}).`);
  }
  if (typeof obj.salt !== 'string' || typeof obj.iv !== 'string' || typeof obj.ciphertext !== 'string') {
    throw new Error('Invalid vault cryptographic fields.');
  }

  const saltBytes = base64ToBytes(obj.salt);
  if (saltBytes.byteLength !== SALT_BYTES) {
    throw new Error('Invalid vault salt length.');
  }
  const ivBytes = base64ToBytes(obj.iv);
  if (ivBytes.byteLength !== IV_BYTES) {
    throw new Error('Invalid vault IV length.');
  }
  const cipherBytes = base64ToBytes(obj.ciphertext);
  if (cipherBytes.byteLength < MIN_CIPHERTEXT_BYTES) {
    throw new Error('Invalid vault ciphertext length.');
  }

  if (typeof obj.repo !== 'string') {
    throw new Error('Invalid vault repository.');
  }
  const parsedRepo = parseGitHubRepoInput(obj.repo);
  if (!parsedRepo || `${parsedRepo.owner}/${parsedRepo.repo}` !== obj.repo.trim()) {
    throw new Error('Invalid vault repository format (expected owner/repo).');
  }

  if (typeof obj.ref !== 'string' || !obj.ref.trim()) {
    throw new Error('Invalid vault ref.');
  }
  if (obj.rootPath !== undefined && typeof obj.rootPath !== 'string') {
    throw new Error('Invalid vault rootPath.');
  }

  const rootPath = normalizeRootPath(obj.rootPath);
  return {
    version: 1,
    kdf: 'PBKDF2-SHA256',
    iterations: obj.iterations,
    cipher: 'AES-256-GCM',
    salt: obj.salt,
    iv: obj.iv,
    ciphertext: obj.ciphertext,
    repo: `${parsedRepo.owner}/${parsedRepo.repo}`,
    ref: obj.ref.trim(),
    ...(rootPath !== undefined ? { rootPath } : {}),
  };
}

export async function sealVault(
  payload: VaultPayload,
  passphrase: string,
  opts?: SealVaultOptions,
): Promise<SealedVault> {
  if (typeof passphrase !== 'string' || passphrase.length < MIN_PASSPHRASE_LENGTH) {
    throw new Error(`Passphrase must be at least ${MIN_PASSPHRASE_LENGTH} characters long.`);
  }
  if (payload.provider !== 'github') {
    throw new Error('Vault payload provider must be "github".');
  }

  const owner = payload.owner?.trim() ?? '';
  const repo = payload.repo?.trim() ?? '';
  const ref = payload.ref?.trim() ?? '';
  const token = payload.token?.trim() ?? '';
  const rootPath = normalizeRootPath(payload.rootPath);
  const apiBase = payload.apiBase?.trim() || undefined;

  if (!SAFE_SEGMENT_RE.test(owner) || !SAFE_SEGMENT_RE.test(repo)) {
    throw new Error('Invalid repository owner or name in vault payload.');
  }
  if (!ref) {
    throw new Error('Repository ref is required in vault payload.');
  }
  if (!token) {
    throw new Error('Token is required in vault payload.');
  }

  const iterations = opts?.iterations ?? DEFAULT_VAULT_ITERATIONS;
  if (!Number.isInteger(iterations) || iterations < MIN_VAULT_ITERATIONS || iterations > MAX_VAULT_ITERATIONS) {
    throw new Error(`Iterations must be an integer between ${MIN_VAULT_ITERATIONS} and ${MAX_VAULT_ITERATIONS}.`);
  }

  const cryptoObj = getSubtleCrypto();
  const salt = new Uint8Array(new ArrayBuffer(SALT_BYTES));
  const iv = new Uint8Array(new ArrayBuffer(IV_BYTES));
  cryptoObj.getRandomValues(salt);
  cryptoObj.getRandomValues(iv);

  const fullRepo = `${owner}/${repo}`;
  const cleanPayload: VaultPayload = {
    provider: 'github',
    owner,
    repo,
    ref,
    ...(rootPath !== undefined ? { rootPath } : {}),
    token,
    ...(apiBase !== undefined ? { apiBase } : {}),
  };

  const key = await deriveAesKey(passphrase, salt, iterations, 'encrypt');
  const aad = buildVaultAad(fullRepo, ref, rootPath);
  const plaintext = utf8ToBytes(JSON.stringify(cleanPayload));

  const encrypted = await cryptoObj.subtle.encrypt(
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

export async function unsealVault(vault: SealedVault, passphrase: string): Promise<VaultPayload> {
  const validVault = parseSealedVault(vault);
  if (typeof passphrase !== 'string' || !passphrase) {
    throw new Error('Incorrect passphrase or corrupted vault.');
  }

  const cryptoObj = getSubtleCrypto();
  const salt = base64ToBytes(validVault.salt);
  const iv = base64ToBytes(validVault.iv);
  const ciphertext = base64ToBytes(validVault.ciphertext);
  const aad = buildVaultAad(validVault.repo, validVault.ref, validVault.rootPath);

  let decryptedBuffer: ArrayBuffer;
  try {
    const key = await deriveAesKey(passphrase, salt, validVault.iterations, 'decrypt');
    decryptedBuffer = await cryptoObj.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv,
        additionalData: aad,
        tagLength: 128,
      },
      key,
      ciphertext,
    );
  } catch {
    throw new Error('Incorrect passphrase or corrupted vault.');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(textDecoder.decode(decryptedBuffer));
  } catch {
    throw new Error('Incorrect passphrase or corrupted vault.');
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Incorrect passphrase or corrupted vault.');
  }

  const obj = parsed as Record<string, unknown>;
  if (
    obj.provider !== 'github' ||
    typeof obj.owner !== 'string' ||
    typeof obj.repo !== 'string' ||
    typeof obj.ref !== 'string' ||
    typeof obj.token !== 'string' ||
    !obj.owner.trim() ||
    !obj.repo.trim() ||
    !obj.ref.trim() ||
    !obj.token.trim()
  ) {
    throw new Error('Incorrect passphrase or corrupted vault.');
  }

  const payloadRootPath = typeof obj.rootPath === 'string' ? normalizeRootPath(obj.rootPath) : undefined;
  if (
    `${obj.owner.trim()}/${obj.repo.trim()}` !== validVault.repo ||
    obj.ref.trim() !== validVault.ref ||
    payloadRootPath !== validVault.rootPath
  ) {
    throw new Error('Incorrect passphrase or corrupted vault.');
  }

  return {
    provider: 'github',
    owner: obj.owner.trim(),
    repo: obj.repo.trim(),
    ref: obj.ref.trim(),
    ...(payloadRootPath !== undefined ? { rootPath: payloadRootPath } : {}),
    token: obj.token.trim(),
    ...(typeof obj.apiBase === 'string' && obj.apiBase.trim() ? { apiBase: obj.apiBase.trim() } : {}),
  };
}
