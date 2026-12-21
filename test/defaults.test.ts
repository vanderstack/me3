import { describe, expect, it } from 'vitest';
import { resolveDefaultRepo } from '../src/core/defaults';

describe('resolveDefaultRepo', () => {
  it('uses explicit build-time default when valid owner/repo or GitHub URL', () => {
    expect(resolveDefaultRepo('vanderstack/me3-os', 'localhost')).toBe('vanderstack/me3-os');
    expect(resolveDefaultRepo('https://github.com/acme/my-os.git', 'alice.github.io')).toBe('acme/my-os');
    expect(resolveDefaultRepo('  org-1/custom_os  ', 'vanderstack.github.io')).toBe('org-1/custom_os');
  });

  it('infers {owner}/me3-os from github.io hostnames', () => {
    expect(resolveDefaultRepo('', 'vanderstack.github.io')).toBe('vanderstack/me3-os');
    expect(resolveDefaultRepo(undefined, 'alice.github.io')).toBe('alice/me3-os');
    expect(resolveDefaultRepo(undefined, 'Bob-42.GITHUB.IO')).toBe('Bob-42/me3-os');
  });

  it('returns empty string for localhost and non-GitHub-Pages hosts', () => {
    expect(resolveDefaultRepo('', 'localhost')).toBe('');
    expect(resolveDefaultRepo(undefined, '127.0.0.1')).toBe('');
    expect(resolveDefaultRepo(undefined, 'me3.example.com')).toBe('');
    expect(resolveDefaultRepo(undefined, 'sub.alice.github.io')).toBe('');
  });

  it('handles invalid buildDefault input gracefully', () => {
    expect(resolveDefaultRepo('not-a-valid-repo', 'localhost')).toBe('');
    expect(resolveDefaultRepo('bad repo/name!', 'localhost')).toBe('');
    expect(resolveDefaultRepo('invalid-only-one-segment', 'alice.github.io')).toBe('alice/me3-os');
    expect(resolveDefaultRepo('', '')).toBe('');
  });
});
