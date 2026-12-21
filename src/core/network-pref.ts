import type { Me3Manifest } from '../providers';

export const NETWORK_ADAPTER_PREF_KEY = 'me3-network-adapter-pref';

export type NetworkAdapterPref = '' | 'wireguard' | 'tailnet' | 'none';

const ADAPTER_LABELS: Record<string, string> = {
  wireguard: 'WireGuard',
  tailnet: 'Tailnet',
  none: 'None',
};

export function normalizeNetworkAdapterPref(raw: string | null | undefined): NetworkAdapterPref {
  const normalized = (raw ?? '').trim().toLowerCase();
  if (normalized === 'wireguard' || normalized === 'tailnet' || normalized === 'none') {
    return normalized;
  }
  return '';
}

export function loadNetworkAdapterPref(
  storage?: Pick<Storage, 'getItem'> | null,
): NetworkAdapterPref {
  try {
    const target = storage === undefined ? globalThis.localStorage : storage;
    if (!target) return '';
    return normalizeNetworkAdapterPref(target.getItem(NETWORK_ADAPTER_PREF_KEY));
  } catch {
    return '';
  }
}

export function saveNetworkAdapterPref(
  pref: NetworkAdapterPref,
  storage?: Pick<Storage, 'setItem' | 'removeItem'> | null,
): void {
  try {
    const target = storage === undefined ? globalThis.localStorage : storage;
    if (!target) return;
    const normalized = normalizeNetworkAdapterPref(pref);
    if (!normalized) {
      target.removeItem(NETWORK_ADAPTER_PREF_KEY);
    } else {
      target.setItem(NETWORK_ADAPTER_PREF_KEY, normalized);
    }
  } catch {
    // Ignore storage failures (e.g. private browsing restrictions).
  }
}

export function buildBootUrl(baseBootUrl: string, pref: NetworkAdapterPref): string {
  const normalized = normalizeNetworkAdapterPref(pref);
  if (!normalized) {
    return baseBootUrl;
  }
  const sep = baseBootUrl.includes('?') ? '&' : '?';
  return `${baseBootUrl}${sep}adapter=${encodeURIComponent(normalized)}`;
}

export function formatAdapterName(id: string): string {
  const key = id.trim().toLowerCase();
  return ADAPTER_LABELS[key] ?? id.trim();
}

export function formatBundleAdapters(manifest?: Me3Manifest): string | null {
  if (!manifest || !Array.isArray(manifest.adapters)) {
    return null;
  }
  const list = manifest.adapters.length
    ? manifest.adapters.map(formatAdapterName).join(', ')
    : 'None';
  if (manifest.defaultNetworkAdapter) {
    return `${list} (default: ${formatAdapterName(manifest.defaultNetworkAdapter)})`;
  }
  return list;
}
