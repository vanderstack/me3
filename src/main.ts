import './style.css';
import { getDefaultGitHubConfig } from './core/defaults';
import { parseHeadersFile, type HeaderRule } from './core/headers';
import {
  buildBootUrl,
  formatAdapterName,
  formatBundleAdapters,
  loadNetworkAdapterPref,
  normalizeNetworkAdapterPref,
  saveNetworkAdapterPref,
  type NetworkAdapterPref,
} from './core/network-pref';
import type { BootState } from './core/router';
import {
  clearAllStorage,
  getCachedBlobCount,
  loadBootState,
  saveBootState,
} from './core/storage';
import { parseSealedVault, unsealVault, type SealedVault } from './core/vault';
import {
  getProvider,
  parseGitHubRepoInput,
  parseManifestJson,
  type AnyProviderConfig,
  type ConnectionSummary,
  type Me3Manifest,
  type ProviderId,
} from './providers';

const BASE_URL = import.meta.env.BASE_URL.endsWith('/')
  ? import.meta.env.BASE_URL
  : `${import.meta.env.BASE_URL}/`;
const BOOT_URL = `${BASE_URL}os/`;

const vaultCard = document.getElementById('vault-card') as HTMLElement;
const vaultRepoLabel = document.getElementById('vault-repo-label') as HTMLElement;
const vaultErrorBanner = document.getElementById('vault-error') as HTMLDivElement;
const vaultInfoBanner = document.getElementById('vault-info') as HTMLDivElement;
const vaultForm = document.getElementById('vault-form') as HTMLFormElement;
const vaultUsernameInput = document.getElementById('vault-username') as HTMLInputElement;
const vaultPassphraseInput = document.getElementById('vault-passphrase') as HTMLInputElement;
const vaultUnlockBtn = document.getElementById('btn-vault-unlock') as HTMLButtonElement;
const toggleManualBtn = document.getElementById('btn-toggle-manual') as HTMLButtonElement;
const manualSourceCard = document.getElementById('manual-source-card') as HTMLElement;

const tabGithub = document.getElementById('tab-github') as HTMLButtonElement;
const tabHttp = document.getElementById('tab-http') as HTMLButtonElement;
const githubForm = document.getElementById('github-form') as HTMLFormElement;
const httpForm = document.getElementById('http-form') as HTMLFormElement;

const ghRepoInput = document.getElementById('gh-repo') as HTMLInputElement;
const ghRefInput = document.getElementById('gh-ref') as HTMLInputElement;
const ghSubdirInput = document.getElementById('gh-subdir') as HTMLInputElement;
const ghTokenInput = document.getElementById('gh-token') as HTMLInputElement;
const ghConnectBtn = document.getElementById('btn-gh-connect') as HTMLButtonElement;

const httpBaseInput = document.getElementById('http-base') as HTMLInputElement;
const httpTreeInput = document.getElementById('http-tree') as HTMLInputElement;
const httpTokenInput = document.getElementById('http-token') as HTMLInputElement;
const httpConnectBtn = document.getElementById('btn-http-connect') as HTMLButtonElement;

const errorBanner = document.getElementById('error-banner') as HTMLDivElement;
const infoBanner = document.getElementById('info-banner') as HTMLDivElement;
const swPill = document.getElementById('sw-pill') as HTMLSpanElement;

const statSource = document.getElementById('stat-source') as HTMLElement;
const statManifest = document.getElementById('stat-manifest') as HTMLElement;
const statFiles = document.getElementById('stat-files') as HTMLElement;
const statCache = document.getElementById('stat-cache') as HTMLElement;
const statSha = document.getElementById('stat-sha') as HTMLElement;
const statRate = document.getElementById('stat-rate') as HTMLElement;
const statAdaptersRow = document.getElementById('stat-adapters-row') as HTMLElement;
const statAdapters = document.getElementById('stat-adapters') as HTMLElement;

const bootBtn = document.getElementById('btn-boot') as HTMLAnchorElement;
const networkPrefWrap = document.getElementById('network-pref-wrap') as HTMLElement;
const networkAdapterSelect = document.getElementById('network-adapter-select') as HTMLSelectElement;
const syncBtn = document.getElementById('btn-sync') as HTMLButtonElement;
const wipeBtn = document.getElementById('btn-wipe') as HTMLButtonElement;

let activeState: BootState | null = null;
let loadedVault: SealedVault | null = null;
let lastRateLimit: number | undefined;
let swReady = false;
let selectedNetworkAdapter: NetworkAdapterPref = loadNetworkAdapterPref();

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB'];
  let value = bytes / 1024;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx += 1;
  }
  return `${value.toFixed(value >= 10 ? 1 : 2)} ${units[idx]}`;
}

function showError(message: string): void {
  infoBanner.classList.add('hidden');
  errorBanner.textContent = message;
  errorBanner.classList.remove('hidden');
}

function showInfo(message: string): void {
  errorBanner.classList.add('hidden');
  infoBanner.textContent = message;
  infoBanner.classList.remove('hidden');
}

function clearBanners(): void {
  errorBanner.classList.add('hidden');
  infoBanner.classList.add('hidden');
  vaultErrorBanner.classList.add('hidden');
  vaultInfoBanner.classList.add('hidden');
}

function showVaultError(message: string): void {
  vaultInfoBanner.classList.add('hidden');
  vaultErrorBanner.textContent = message;
  vaultErrorBanner.classList.remove('hidden');
}

function showVaultInfo(message: string): void {
  vaultErrorBanner.classList.add('hidden');
  vaultInfoBanner.textContent = message;
  vaultInfoBanner.classList.remove('hidden');
}

function setManualSourceVisible(visible: boolean): void {
  manualSourceCard.classList.toggle('hidden', !visible);
  toggleManualBtn.setAttribute('aria-expanded', String(visible));
  toggleManualBtn.textContent = visible ? 'Hide manual source' : 'Connect another source';
}

function applyDefaultGitHubForm(): void {
  const defaults = getDefaultGitHubConfig();
  if (!ghRepoInput.value.trim() && defaults.repo) {
    ghRepoInput.value = defaults.repo;
  }
  if (!ghRefInput.value.trim() || ghRefInput.value.trim() === 'main') {
    ghRefInput.value = defaults.ref;
  }
  if (!ghSubdirInput.value.trim() && defaults.rootPath) {
    ghSubdirInput.value = defaults.rootPath;
  }
}

async function loadSealedVault(): Promise<SealedVault | null> {
  try {
    const res = await fetch(`${BASE_URL}vault.enc.json`, { cache: 'no-store' });
    if (!res.ok) return null;
    const raw: unknown = await res.json();
    return parseSealedVault(raw);
  } catch {
    return null;
  }
}

function setActiveTab(provider: ProviderId): void {
  const isGithub = provider === 'github';
  tabGithub.classList.toggle('active', isGithub);
  tabGithub.setAttribute('aria-selected', String(isGithub));
  tabHttp.classList.toggle('active', !isGithub);
  tabHttp.setAttribute('aria-selected', String(!isGithub));
  githubForm.classList.toggle('hidden', !isGithub);
  httpForm.classList.toggle('hidden', isGithub);
  clearBanners();
}

async function sendSwCommand(command: { type: 'REFRESH' | 'CLEAR_CACHE' | 'STATUS' }): Promise<unknown> {
  if (!('serviceWorker' in navigator)) return null;
  const reg = await navigator.serviceWorker.ready;
  const worker = navigator.serviceWorker.controller ?? reg.active;
  if (!worker) return null;

  return new Promise((resolve) => {
    const channel = new MessageChannel();
    const timer = window.setTimeout(() => resolve(null), 4000);
    channel.port1.onmessage = (evt) => {
      window.clearTimeout(timer);
      resolve(evt.data);
    };
    worker.postMessage(command, [channel.port2]);
  });
}

function setSwStatus(state: 'ready' | 'pending' | 'error', text: string): void {
  swReady = state === 'ready';
  swPill.className = `pill ${state === 'ready' ? 'ok' : state}`;
  swPill.textContent = text;
  updateBootAvailability();
}

function updateBootAvailability(): void {
  const connected = Boolean(activeState);
  const canBoot = swReady && connected;
  bootBtn.href = canBoot ? buildBootUrl(BOOT_URL, selectedNetworkAdapter) : '#';
  bootBtn.classList.toggle('disabled', !canBoot);
  bootBtn.setAttribute('aria-disabled', String(!canBoot));
  networkPrefWrap.classList.toggle('hidden', !connected);
  networkAdapterSelect.disabled = !connected;
  syncBtn.disabled = !connected;
}

function sourceLabel(source: AnyProviderConfig): string {
  if (source.provider === 'github') {
    return getProvider('github').label(source.config);
  }
  return getProvider('http').label(source.config);
}

async function renderStatus(): Promise<void> {
  const cachedBlobs = await getCachedBlobCount();
  statCache.textContent = String(cachedBlobs);

  const defaultOption = networkAdapterSelect.querySelector<HTMLOptionElement>('option[value=""]');

  if (!activeState) {
    statSource.textContent = 'Not connected';
    statManifest.textContent = '—';
    statFiles.textContent = '—';
    statSha.textContent = '—';
    statRate.textContent = '—';
    statAdapters.textContent = '—';
    statAdaptersRow.classList.add('hidden');
    if (defaultOption) {
      defaultOption.textContent = 'Bundle default';
    }
    updateBootAvailability();
    return;
  }

  const totalBytes = activeState.tree.reduce((sum, item) => sum + item.size, 0);
  statSource.textContent = sourceLabel(activeState.source);
  statFiles.textContent = `${activeState.tree.length} files (${formatBytes(totalBytes)})`;
  statSha.textContent = activeState.commitSha ? activeState.commitSha.slice(0, 12) : '—';
  statRate.textContent = lastRateLimit !== undefined ? `${lastRateLimit} remaining` : '—';

  if (activeState.manifest) {
    const ver = activeState.manifest.versionLabel ? ` (${activeState.manifest.versionLabel})` : '';
    statManifest.textContent = `${activeState.manifest.name}${ver} → /${activeState.manifest.entry}`;
  } else {
    const hasIndex = activeState.tree.some((e) => e.path === 'index.html');
    statManifest.textContent = hasIndex ? 'Static bundle → /index.html' : 'No me3.json or index.html';
  }

  const adaptersSummary = formatBundleAdapters(activeState.manifest);
  if (adaptersSummary !== null) {
    statAdapters.textContent = adaptersSummary;
    statAdaptersRow.classList.remove('hidden');
  } else {
    statAdapters.textContent = '—';
    statAdaptersRow.classList.add('hidden');
  }

  if (defaultOption) {
    const manifestDefault = activeState.manifest?.defaultNetworkAdapter;
    defaultOption.textContent = manifestDefault
      ? `Bundle default (${formatAdapterName(manifestDefault)})`
      : 'Bundle default';
  }

  updateBootAvailability();
}

function populateFormsFromState(state: BootState): void {
  if (state.source.provider === 'github') {
    setActiveTab('github');
    ghRepoInput.value = `${state.source.config.owner}/${state.source.config.repo}`;
    ghRefInput.value = state.source.config.ref || 'main';
    ghSubdirInput.value = state.source.config.rootPath || '';
    ghTokenInput.value = state.source.config.token || '';
  } else {
    setActiveTab('http');
    httpBaseInput.value = state.source.config.baseUrl;
    httpTreeInput.value = state.source.config.treePath || 'me3-tree.json';
    httpTokenInput.value = state.source.config.bearerToken || '';
  }
}

async function connectSource(source: AnyProviderConfig): Promise<ConnectionSummary> {
  const resolved =
    source.provider === 'github'
      ? await getProvider('github').resolveTree(source.config)
      : await getProvider('http').resolveTree(source.config);

  if (resolved.entries.length === 0) {
    throw new Error('Connected successfully, but no files were found at that path/subdirectory.');
  }

  const fetchBlob = async (path: string): Promise<Uint8Array | null> => {
    const entry = resolved.entries.find((e) => e.path === path);
    if (!entry) return null;
    if (source.provider === 'github') {
      return getProvider('github').fetchBlob(source.config, entry);
    }
    return getProvider('http').fetchBlob(source.config, entry);
  };

  let manifest: Me3Manifest | undefined;
  const manifestBytes = await fetchBlob('me3.json');
  if (manifestBytes) {
    manifest = parseManifestJson(manifestBytes);
  }

  let headers: HeaderRule[] = [];
  const headersBytes = await fetchBlob('_headers');
  if (headersBytes) {
    headers = parseHeadersFile(new TextDecoder().decode(headersBytes));
  }

  const nextState: BootState = {
    source,
    tree: resolved.entries,
    headers,
    manifest,
    commitSha: resolved.commitSha,
    updatedAt: Date.now(),
  };

  await saveBootState(nextState);
  activeState = nextState;
  lastRateLimit = resolved.rateLimitRemaining;
  await sendSwCommand({ type: 'REFRESH' });
  await renderStatus();

  return {
    provider: source.provider,
    label: sourceLabel(source),
    commitSha: resolved.commitSha,
    fileCount: resolved.entries.length,
    totalBytes: resolved.totalBytes,
    manifest,
    rateLimitRemaining: resolved.rateLimitRemaining,
  };
}

async function registerServiceWorker(): Promise<void> {
  if (!('serviceWorker' in navigator)) {
    setSwStatus('error', 'SW: Unsupported browser');
    showError('Service Workers are not supported in this browser or context (HTTPS/localhost required).');
    return;
  }

  try {
    const swUrl = `${BASE_URL}sw.js`;
    await navigator.serviceWorker.register(swUrl, { scope: BASE_URL });
    await navigator.serviceWorker.ready;
    setSwStatus('ready', 'SW: Ready');
    await sendSwCommand({ type: 'REFRESH' });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    setSwStatus('error', 'SW: Registration failed');
    showError(`Service Worker registration failed: ${msg}`);
  }
}

tabGithub.addEventListener('click', () => setActiveTab('github'));
tabHttp.addEventListener('click', () => setActiveTab('http'));

toggleManualBtn.addEventListener('click', () => {
  const isHidden = manualSourceCard.classList.contains('hidden');
  setManualSourceVisible(isHidden);
});

vaultForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  clearBanners();
  if (!loadedVault) {
    showVaultError('No sealed vault is available.');
    return;
  }

  const passphrase = vaultPassphraseInput.value;
  if (!passphrase) {
    showVaultError('Enter your unlock passphrase.');
    return;
  }

  vaultUnlockBtn.disabled = true;
  vaultUnlockBtn.textContent = 'Unlocking…';
  try {
    const payload = await unsealVault(loadedVault, passphrase);
    const source: AnyProviderConfig = {
      provider: 'github',
      config: {
        owner: payload.owner,
        repo: payload.repo,
        ref: payload.ref,
        rootPath: payload.rootPath,
        token: payload.token,
        apiBase: payload.apiBase,
      },
    };
    const summary = await connectSource(source);
    vaultPassphraseInput.value = '';
    const label = summary.manifest ? summary.manifest.name : summary.label;
    showVaultInfo(`Unlocked and connected to ${label} (${summary.fileCount} files, ${formatBytes(summary.totalBytes)}). Ready to boot.`);
  } catch (err) {
    showVaultError(err instanceof Error ? err.message : String(err));
  } finally {
    vaultUnlockBtn.disabled = false;
    vaultUnlockBtn.textContent = 'Unlock & Connect';
  }
});

for (const btn of document.querySelectorAll<HTMLButtonElement>('.toggle-secret')) {
  btn.addEventListener('click', () => {
    const targetId = btn.dataset.target;
    if (!targetId) return;
    const input = document.getElementById(targetId) as HTMLInputElement | null;
    if (!input) return;
    const reveal = input.type === 'password';
    input.type = reveal ? 'text' : 'password';
    btn.textContent = reveal ? 'Hide' : 'Show';
  });
}

githubForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  clearBanners();

  const parsed = parseGitHubRepoInput(ghRepoInput.value);
  if (!parsed) {
    showError('Enter a valid GitHub repository as owner/repo or https://github.com/owner/repo.');
    return;
  }

  const source: AnyProviderConfig = {
    provider: 'github',
    config: {
      owner: parsed.owner,
      repo: parsed.repo,
      ref: ghRefInput.value.trim() || 'main',
      rootPath: ghSubdirInput.value.trim() || undefined,
      token: ghTokenInput.value.trim() || undefined,
    },
  };

  ghConnectBtn.disabled = true;
  ghConnectBtn.textContent = 'Connecting…';
  try {
    const summary = await connectSource(source);
    const label = summary.manifest ? summary.manifest.name : summary.label;
    showInfo(`Connected to ${label} (${summary.fileCount} files, ${formatBytes(summary.totalBytes)}). Ready to boot.`);
  } catch (err) {
    showError(err instanceof Error ? err.message : String(err));
  } finally {
    ghConnectBtn.disabled = false;
    ghConnectBtn.textContent = 'Connect & Verify';
  }
});

httpForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  clearBanners();

  const source: AnyProviderConfig = {
    provider: 'http',
    config: {
      baseUrl: httpBaseInput.value.trim(),
      treePath: httpTreeInput.value.trim() || 'me3-tree.json',
      bearerToken: httpTokenInput.value.trim() || undefined,
    },
  };

  httpConnectBtn.disabled = true;
  httpConnectBtn.textContent = 'Connecting…';
  try {
    const summary = await connectSource(source);
    const label = summary.manifest ? summary.manifest.name : summary.label;
    showInfo(`Connected to ${label} (${summary.fileCount} files, ${formatBytes(summary.totalBytes)}). Ready to boot.`);
  } catch (err) {
    showError(err instanceof Error ? err.message : String(err));
  } finally {
    httpConnectBtn.disabled = false;
    httpConnectBtn.textContent = 'Connect & Verify';
  }
});

networkAdapterSelect.value = selectedNetworkAdapter;
networkAdapterSelect.addEventListener('change', () => {
  selectedNetworkAdapter = normalizeNetworkAdapterPref(networkAdapterSelect.value);
  saveNetworkAdapterPref(selectedNetworkAdapter);
  updateBootAvailability();
});

syncBtn.addEventListener('click', async () => {
  if (!activeState) return;
  clearBanners();
  syncBtn.disabled = true;
  syncBtn.textContent = 'Syncing…';
  const prevSha = activeState.commitSha;
  try {
    const summary = await connectSource(activeState.source);
    const changed = prevSha && summary.commitSha && prevSha !== summary.commitSha;
    showInfo(
      changed
        ? `Synced update: ${prevSha.slice(0, 8)} → ${summary.commitSha?.slice(0, 8)} (${summary.fileCount} files).`
        : `Up to date (${summary.fileCount} files, ${formatBytes(summary.totalBytes)}).`,
    );
  } catch (err) {
    showError(err instanceof Error ? err.message : String(err));
  } finally {
    syncBtn.textContent = 'Sync Updates';
    updateBootAvailability();
  }
});

wipeBtn.addEventListener('click', async () => {
  clearBanners();
  await clearAllStorage();
  await sendSwCommand({ type: 'CLEAR_CACHE' });
  activeState = null;
  lastRateLimit = undefined;
  ghTokenInput.value = '';
  httpTokenInput.value = '';
  vaultPassphraseInput.value = '';
  await renderStatus();
  if (loadedVault) {
    showVaultInfo('Wiped saved credentials, repository index, and cached blobs from this browser.');
  } else {
    showInfo('Wiped saved credentials, repository index, and cached blobs from this browser.');
  }
});

async function init(): Promise<void> {
  const [savedState, vault] = await Promise.all([
    loadBootState().catch(() => null),
    loadSealedVault(),
  ]);
  activeState = savedState;
  loadedVault = vault;

  if (activeState) {
    populateFormsFromState(activeState);
  } else {
    applyDefaultGitHubForm();
  }

  if (loadedVault) {
    const targetLabel = `${loadedVault.repo}@${loadedVault.ref}${loadedVault.rootPath ? `/${loadedVault.rootPath}` : ''}`;
    vaultRepoLabel.textContent = targetLabel;
    vaultUsernameInput.value = loadedVault.repo;
    vaultCard.classList.remove('hidden');
    const showManual = Boolean(activeState && activeState.source.provider !== 'github');
    setManualSourceVisible(showManual);
  } else {
    vaultCard.classList.add('hidden');
    manualSourceCard.classList.remove('hidden');
  }

  await renderStatus();
  await registerServiceWorker();
}

void init();
