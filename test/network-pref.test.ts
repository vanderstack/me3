import { describe, expect, it } from 'vitest';
import {
  buildBootUrl,
  formatAdapterName,
  formatBundleAdapters,
  loadNetworkAdapterPref,
  NETWORK_ADAPTER_PREF_KEY,
  normalizeNetworkAdapterPref,
  saveNetworkAdapterPref,
} from '../src/core/network-pref';

function createMemoryStorage() {
  const map = new Map<string, string>();
  return {
    map,
    getItem(key: string) {
      return map.get(key) ?? null;
    },
    setItem(key: string, value: string) {
      map.set(key, value);
    },
    removeItem(key: string) {
      map.delete(key);
    },
  };
}

describe('network stack launch preference', () => {
  it('normalizes valid adapter preferences and falls back to bundle default', () => {
    expect(normalizeNetworkAdapterPref('wireguard')).toBe('wireguard');
    expect(normalizeNetworkAdapterPref('  Tailnet ')).toBe('tailnet');
    expect(normalizeNetworkAdapterPref('NONE')).toBe('none');
    expect(normalizeNetworkAdapterPref('')).toBe('');
    expect(normalizeNetworkAdapterPref('unknown')).toBe('');
    expect(normalizeNetworkAdapterPref(null)).toBe('');
  });

  it('loads and saves preferences in localStorage under me3-network-adapter-pref', () => {
    const storage = createMemoryStorage();
    expect(loadNetworkAdapterPref(storage)).toBe('');

    saveNetworkAdapterPref('wireguard', storage);
    expect(storage.map.get(NETWORK_ADAPTER_PREF_KEY)).toBe('wireguard');
    expect(loadNetworkAdapterPref(storage)).toBe('wireguard');

    saveNetworkAdapterPref('', storage);
    expect(storage.map.has(NETWORK_ADAPTER_PREF_KEY)).toBe(false);
    expect(loadNetworkAdapterPref(storage)).toBe('');
  });

  it('builds clean /os/ URL for bundle default and appends ?adapter= only when explicitly chosen', () => {
    expect(buildBootUrl('/me3/os/', '')).toBe('/me3/os/');
    expect(buildBootUrl('/me3/os/', 'wireguard')).toBe('/me3/os/?adapter=wireguard');
    expect(buildBootUrl('/me3/os/', 'tailnet')).toBe('/me3/os/?adapter=tailnet');
    expect(buildBootUrl('/me3/os/', 'none')).toBe('/me3/os/?adapter=none');
  });

  it('formats bundle adapter summaries cleanly from manifest', () => {
    expect(formatAdapterName('wireguard')).toBe('WireGuard');
    expect(formatAdapterName('tailnet')).toBe('Tailnet');
    expect(formatAdapterName('none')).toBe('None');

    expect(formatBundleAdapters(undefined)).toBeNull();
    expect(
      formatBundleAdapters({ version: 1, name: 'Nexus OS', entry: 'index.html' }),
    ).toBeNull();
    expect(
      formatBundleAdapters({
        version: 1,
        name: 'Nexus OS',
        entry: 'index.html',
        adapters: ['tailnet', 'wireguard'],
      }),
    ).toBe('Tailnet, WireGuard');
    expect(
      formatBundleAdapters({
        version: 1,
        name: 'Nexus OS',
        entry: 'index.html',
        adapters: ['tailnet', 'wireguard'],
        defaultNetworkAdapter: 'wireguard',
      }),
    ).toBe('Tailnet, WireGuard (default: WireGuard)');
    expect(
      formatBundleAdapters({
        version: 1,
        name: 'Nexus OS',
        entry: 'index.html',
        adapters: [],
      }),
    ).toBe('None');
  });
});
