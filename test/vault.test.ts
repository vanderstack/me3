import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_VAULT_ITERATIONS,
  parseSealedVault,
  sealVault,
  unsealVault,
  type VaultPayload,
} from '../src/core/vault';

const FAKE_TOKEN = 'test_fake_token_12345';
const STRONG_PASSPHRASE = 'correct-horse-battery-staple';
const TEST_ITERATIONS = 100_000;

const TEST_PAYLOAD: VaultPayload = {
  provider: 'github',
  owner: 'vanderstack',
  repo: 'me3-os',
  ref: 'main',
  token: FAKE_TOKEN,
};

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'me3-vault-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('WebCrypto sealed vault', () => {
  it('round-trips sealVault -> unsealVault with full payload fidelity', async () => {
    const payload: VaultPayload = {
      ...TEST_PAYLOAD,
      rootPath: 'dist',
      apiBase: 'https://api.github.com',
    };
    const sealed = await sealVault(payload, STRONG_PASSPHRASE, { iterations: TEST_ITERATIONS });

    expect(sealed.version).toBe(1);
    expect(sealed.kdf).toBe('PBKDF2-SHA256');
    expect(sealed.cipher).toBe('AES-256-GCM');
    expect(sealed.iterations).toBe(TEST_ITERATIONS);
    expect(sealed.repo).toBe('vanderstack/me3-os');
    expect(sealed.ref).toBe('main');
    expect(sealed.rootPath).toBe('dist');

    const parsed = parseSealedVault(JSON.parse(JSON.stringify(sealed)));
    const unsealed = await unsealVault(parsed, STRONG_PASSPHRASE);
    expect(unsealed).toEqual(payload);
  });

  it('fails cleanly with wrong passphrase', async () => {
    const sealed = await sealVault(TEST_PAYLOAD, STRONG_PASSPHRASE, { iterations: TEST_ITERATIONS });

    await expect(unsealVault(sealed, 'wrong-passphrase-value')).rejects.toThrow(
      'Incorrect passphrase or corrupted vault.',
    );
    await expect(unsealVault(sealed, 'short')).rejects.toThrow(
      'Incorrect passphrase or corrupted vault.',
    );
    await expect(unsealVault(sealed, '')).rejects.toThrow(
      'Incorrect passphrase or corrupted vault.',
    );
  });

  it('rejects tampered vault.repo, vault.ref, or vault.rootPath via AAD check', async () => {
    const sealed = await sealVault(TEST_PAYLOAD, STRONG_PASSPHRASE, { iterations: TEST_ITERATIONS });

    await expect(
      unsealVault({ ...sealed, repo: 'attacker/me3-os' }, STRONG_PASSPHRASE),
    ).rejects.toThrow('Incorrect passphrase or corrupted vault.');

    await expect(
      unsealVault({ ...sealed, ref: 'evil-branch' }, STRONG_PASSPHRASE),
    ).rejects.toThrow('Incorrect passphrase or corrupted vault.');

    await expect(
      unsealVault({ ...sealed, rootPath: 'sub' }, STRONG_PASSPHRASE),
    ).rejects.toThrow('Incorrect passphrase or corrupted vault.');
  });

  it('rejects passphrases shorter than 12 characters when sealing', async () => {
    await expect(
      sealVault(TEST_PAYLOAD, 'too-short11', { iterations: TEST_ITERATIONS }),
    ).rejects.toThrow(/at least 12 characters/i);
  });

  it('never leaks plaintext token or passphrase in serialized vault JSON', async () => {
    const sealed = await sealVault(TEST_PAYLOAD, STRONG_PASSPHRASE, { iterations: TEST_ITERATIONS });
    const serialized = JSON.stringify(sealed);

    expect(serialized).not.toContain(FAKE_TOKEN);
    expect(serialized).not.toContain(STRONG_PASSPHRASE);
  });

  it('validates SealedVault schema in parseSealedVault', async () => {
    const sealed = await sealVault(TEST_PAYLOAD, STRONG_PASSPHRASE, { iterations: TEST_ITERATIONS });

    expect(() => parseSealedVault({ ...sealed, version: 2 })).toThrow();
    expect(() => parseSealedVault({ ...sealed, kdf: 'PBKDF2-SHA1' })).toThrow();
    expect(() => parseSealedVault({ ...sealed, cipher: 'AES-128-GCM' })).toThrow();
    expect(() => parseSealedVault({ ...sealed, iterations: 50_000 })).toThrow();
    expect(() => parseSealedVault({ ...sealed, repo: 'not-valid' })).toThrow();
  });
});

describe('scripts/seal-vault.mjs CLI cross-test', () => {
  const rootDir = resolve(fileURLToPath(new URL('..', import.meta.url)));
  const scriptPath = join(rootDir, 'scripts', 'seal-vault.mjs');

  function runCli(args: string[], envOverrides: Record<string, string | undefined>) {
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? '',
    };
    for (const [k, v] of Object.entries(envOverrides)) {
      if (v !== undefined) env[k] = v;
    }
    return spawnSync(process.execPath, [scriptPath, ...args], {
      cwd: rootDir,
      env,
      encoding: 'utf8',
    });
  }

  it('exits 0 and writes no file when both ME3_PAT and ME3_UNLOCK_PASSPHRASE are unset', () => {
    const dir = makeTempDir();
    const outPath = join(dir, 'vault.enc.json');

    const res = runCli(['--out', outPath], {
      ME3_DEFAULT_REPO: 'vanderstack/me3-os',
    });

    expect(res.status).toBe(0);
    expect(res.stdout).toContain('No ME3_PAT / ME3_UNLOCK_PASSPHRASE configured; skipping vault.enc.json.');
    expect(existsSync(outPath)).toBe(false);
  });

  it('exits non-zero when only one of ME3_PAT or ME3_UNLOCK_PASSPHRASE is set', () => {
    const dir = makeTempDir();
    const outPath = join(dir, 'vault.enc.json');

    const onlyPat = runCli(['--out', outPath], {
      ME3_PAT: FAKE_TOKEN,
      ME3_DEFAULT_REPO: 'vanderstack/me3-os',
    });
    expect(onlyPat.status).not.toBe(0);
    expect(existsSync(outPath)).toBe(false);

    const onlyPass = runCli(['--out', outPath], {
      ME3_UNLOCK_PASSPHRASE: STRONG_PASSPHRASE,
      ME3_DEFAULT_REPO: 'vanderstack/me3-os',
    });
    expect(onlyPass.status).not.toBe(0);
    expect(existsSync(outPath)).toBe(false);
  });

  it('seals a vault file that decrypts cleanly with unsealVault() and never logs secrets', async () => {
    const dir = makeTempDir();
    const outPath = join(dir, 'vault.enc.json');

    const res = runCli(['--out', outPath], {
      ME3_PAT: FAKE_TOKEN,
      ME3_UNLOCK_PASSPHRASE: STRONG_PASSPHRASE,
      ME3_DEFAULT_REPO: 'vanderstack/me3-os',
      ME3_DEFAULT_REF: 'main',
      ME3_DEFAULT_ROOT_PATH: 'bundle',
    });

    expect(res.status).toBe(0);
    expect(existsSync(outPath)).toBe(true);
    expect(res.stdout).toContain('vanderstack/me3-os@main/bundle');
    expect(res.stdout).not.toContain(FAKE_TOKEN);
    expect(res.stdout).not.toContain(STRONG_PASSPHRASE);
    expect(res.stderr).not.toContain(FAKE_TOKEN);
    expect(res.stderr).not.toContain(STRONG_PASSPHRASE);

    const rawText = readFileSync(outPath, 'utf8');
    expect(rawText).not.toContain(FAKE_TOKEN);
    expect(rawText).not.toContain(STRONG_PASSPHRASE);

    const parsed = parseSealedVault(JSON.parse(rawText));
    expect(parsed.iterations).toBe(DEFAULT_VAULT_ITERATIONS);
    expect(parsed.repo).toBe('vanderstack/me3-os');
    expect(parsed.ref).toBe('main');
    expect(parsed.rootPath).toBe('bundle');

    const unsealed = await unsealVault(parsed, STRONG_PASSPHRASE);
    expect(unsealed).toEqual({
      provider: 'github',
      owner: 'vanderstack',
      repo: 'me3-os',
      ref: 'main',
      rootPath: 'bundle',
      token: FAKE_TOKEN,
    });
  });
});
