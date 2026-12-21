#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  DEFAULT_ADAPTERS,
  DEFAULT_PC_HEADERS,
  formatMegabytes,
  GITHUB_MAX_BLOB_BYTES,
  mergeHeadersFiles,
  parseAdaptersList,
  scopeHeadersText,
  SUPPORTED_ADAPTERS,
  VALID_DEFAULT_ADAPTERS,
  validateDefaultAdapter,
  writeTreeIndex,
} from './pack-lib.mjs';

const SUPPORTED_TB_APPS = new Set(['files', 'remote', 'pc', 'cwc', 't3', 'torrent', 'dc', 'cluster', 'tunnel']);
const DEFAULT_APPS = ['files', 'remote', 'cwc', 't3'];
const ADAPTER_CONFIG = {
  tailnet: {
    pkgFilter: 'adapter',
    srcDir: ['apps', 'adapter', 'dist'],
    destDir: ['adapters', 'tailnet'],
    label: 'tailnet adapter',
  },
  wireguard: {
    pkgFilter: 'wireguard-adapter',
    srcDir: ['apps', 'wireguard-adapter', 'dist'],
    destDir: ['adapters', 'wireguard'],
    label: 'wireguard adapter',
  },
};
const DROP_T3_UI_LOCALES = [
  'ru', 'ja', 'pl', 'fr', 'de', 'ko', 'es', 'pt-BR', 'sv', 'zh',
  'it', 'nl', 'tr', 'vi', 'uk', 'ar', 'hi', 'cs', 'id', 'th',
];

function shouldKeepT3UiFile(srcPath) {
  const base = srcPath.split('/').pop() ?? '';
  if (base.endsWith('.wasm') || base.endsWith('.glb') || base.endsWith('.zst')) return false;
  if (base === 'third-party-licenses.json') return false;
  if (
    base.startsWith('heic-to-') ||
    base.startsWith('pdf.worker') ||
    base.startsWith('ElectronManagedAuthShell-')
  ) {
    return false;
  }
  if (DROP_T3_UI_LOCALES.some((loc) => base.startsWith(`${loc}-`))) return false;
  return true;
}

function printUsage() {
  console.log(`Usage: node scripts/pack-bundle.mjs [options]

Options:
  --out <dir>       Output bundle directory (default: .bundle-out)
  --nexus <dir>     Path to nexus repo (default: ../nexus)
  --tb <dir>        Path to tailnet-browser repo (default: ../tailnet-browser)
  --apps <list>            Comma-separated TB apps to bundle (default: files,remote,cwc,t3)
                           Supported: ${[...SUPPORTED_TB_APPS].join(', ')} (or none)
  --adapters <list>        Comma-separated network adapters to bundle (default: ${DEFAULT_ADAPTERS.join(',')})
                           Supported: ${SUPPORTED_ADAPTERS.join(', ')} (or none)
  --default-adapter <id>   Optional default network adapter (${VALID_DEFAULT_ADAPTERS.join(' | ')})
                           Passed as VITE_DEFAULT_NETWORK_ADAPTER to Nexus and written to me3.json
  --t3-client <dir>        Optional path to T3 Web UI static client dir (copied slimmed to apps/t3/ui/)
  --skip-build      Reuse existing dist/ directories without rebuilding
  -h, --help        Show this help message
`);
}

export function parseArgs(argv) {
  const me3Root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const opts = {
    out: resolve(me3Root, '.bundle-out'),
    nexus: resolve(me3Root, '..', 'nexus'),
    tb: resolve(me3Root, '..', 'tailnet-browser'),
    apps: [...DEFAULT_APPS],
    adapters: [...DEFAULT_ADAPTERS],
    defaultAdapter: null,
    t3Client: null,
    skipBuild: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
      continue;
    }
    if (arg === '--skip-build') {
      opts.skipBuild = true;
      continue;
    }
    const next = argv[i + 1];
    if (arg === '--out') {
      if (!next) throw new Error('--out requires a directory path');
      opts.out = resolve(process.cwd(), next);
      i++;
      continue;
    }
    if (arg === '--nexus') {
      if (!next) throw new Error('--nexus requires a directory path');
      opts.nexus = resolve(process.cwd(), next);
      i++;
      continue;
    }
    if (arg === '--tb') {
      if (!next) throw new Error('--tb requires a directory path');
      opts.tb = resolve(process.cwd(), next);
      i++;
      continue;
    }
    if (arg === '--apps') {
      if (next === undefined) throw new Error('--apps requires a comma-separated list');
      const trimmed = next.trim();
      if (!trimmed || trimmed.toLowerCase() === 'none') {
        opts.apps = [];
      } else {
        opts.apps = trimmed
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
      }
      i++;
      continue;
    }
    if (arg === '--adapters') {
      if (next === undefined) throw new Error('--adapters requires a comma-separated list');
      opts.adapters = parseAdaptersList(next);
      i++;
      continue;
    }
    if (arg === '--default-adapter') {
      if (!next) {
        throw new Error(`--default-adapter requires an adapter id (${VALID_DEFAULT_ADAPTERS.join(', ')})`);
      }
      opts.defaultAdapter = next;
      i++;
      continue;
    }
    if (arg === '--t3-client') {
      if (!next) throw new Error('--t3-client requires a directory path');
      opts.t3Client = resolve(process.cwd(), next);
      i++;
      continue;
    }
    throw new Error(`Unknown option: ${arg}`);
  }

  for (const app of opts.apps) {
    if (!SUPPORTED_TB_APPS.has(app)) {
      throw new Error(`Unsupported app "${app}". Supported apps: ${[...SUPPORTED_TB_APPS].join(', ')}`);
    }
  }

  opts.defaultAdapter = validateDefaultAdapter(opts.defaultAdapter, opts.adapters);

  return opts;
}

function runCmd(cmd, args, { cwd, env = {} }) {
  console.log(`[pack] (${cwd}) $ ${cmd} ${args.join(' ')}`);
  const res = spawnSync(cmd, args, {
    cwd,
    env: { ...process.env, ...env },
    stdio: 'inherit',
  });
  if (res.error) {
    throw res.error;
  }
  if (res.status !== 0) {
    throw new Error(`Command failed (${res.status}): ${cmd} ${args.join(' ')}`);
  }
}

function gitShortSha(dir) {
  const res = spawnSync('git', ['rev-parse', '--short', 'HEAD'], {
    cwd: dir,
    encoding: 'utf8',
  });
  if (res.status === 0 && res.stdout) {
    return res.stdout.trim();
  }
  return 'local';
}

function copyDist(srcDist, destDir, label) {
  if (!existsSync(srcDist)) {
    throw new Error(`Expected build output for ${label} at ${srcDist}, but it does not exist.`);
  }
  mkdirSync(destDir, { recursive: true });
  cpSync(srcDist, destDir, { recursive: true, force: true });
}

export function packBundle(opts) {
  const {
    out: outDir,
    nexus: nexusDir,
    tb: tbDir,
    apps = [...DEFAULT_APPS],
    adapters: rawAdapters = [...DEFAULT_ADAPTERS],
    defaultAdapter: rawDefaultAdapter = null,
    skipBuild = false,
  } = opts;

  const adapters = Array.isArray(rawAdapters) ? parseAdaptersList(rawAdapters.join(',')) : parseAdaptersList(rawAdapters);
  const defaultAdapter = validateDefaultAdapter(rawDefaultAdapter, adapters);

  if (!existsSync(nexusDir)) {
    throw new Error(`Nexus repo not found at ${nexusDir}`);
  }
  if (!existsSync(tbDir)) {
    throw new Error(`tailnet-browser repo not found at ${tbDir}`);
  }

  // 1. Build Nexus desktop
  if (!skipBuild) {
    const nexusEnv = { NEXUS_BASE: './' };
    if (defaultAdapter) {
      nexusEnv.VITE_DEFAULT_NETWORK_ADAPTER = defaultAdapter;
    }
    runCmd('pnpm', ['--filter', '@vanderstack/nexus-desktop', 'build'], {
      cwd: nexusDir,
      env: nexusEnv,
    });
  }

  // 2. Build requested network adapters
  if (!skipBuild) {
    for (const adapter of adapters) {
      const cfg = ADAPTER_CONFIG[adapter];
      runCmd('pnpm', ['--filter', cfg.pkgFilter, 'build'], {
        cwd: tbDir,
      });
    }
  }

  // 3. Build requested tailnet-browser apps
  if (!skipBuild) {
    for (const app of apps) {
      if (app === 'pc') {
        // Invoke vite build directly so Docker asset generation (scripts/assets.mjs) is not required
        runCmd('pnpm', ['--filter', 'pc', 'exec', 'vite', 'build'], {
          cwd: tbDir,
          env: { TB_BASE: './', TB_PORT_ONLY: '1' },
        });
      } else {
        runCmd('pnpm', ['--filter', app, 'build'], {
          cwd: tbDir,
          env: { TB_BASE: './', TB_PORT_ONLY: '1' },
        });
      }
    }
  }

  // Assemble output bundle directory cleanly
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });

  copyDist(join(nexusDir, 'apps', 'desktop', 'dist'), outDir, 'nexus desktop');
  for (const adapter of adapters) {
    const cfg = ADAPTER_CONFIG[adapter];
    copyDist(join(tbDir, ...cfg.srcDir), join(outDir, ...cfg.destDir), cfg.label);
  }

  for (const app of apps) {
    copyDist(join(tbDir, 'apps', app, 'dist'), join(outDir, 'apps', app), `tb app "${app}"`);
  }

  // Optional slimmed T3 Web UI static files for headless in-browser T3 backends (100% serverless)
  if (apps.includes('t3') && opts.t3Client && existsSync(opts.t3Client)) {
    const uiDest = join(outDir, 'apps', 't3', 'ui');
    mkdirSync(uiDest, { recursive: true });
    cpSync(opts.t3Client, uiDest, {
      recursive: true,
      force: true,
      filter: (src) => shouldKeepT3UiFile(src),
    });
    console.log(`[pack] Bundled slimmed T3 Web UI from ${opts.t3Client} → apps/t3/ui/`);
  }

  // 4. Write merged _headers
  const headerSources = [];
  const nexusHeadersPath = join(nexusDir, 'apps', 'desktop', 'public', '_headers');
  if (existsSync(nexusHeadersPath)) {
    headerSources.push(readFileSync(nexusHeadersPath, 'utf8'));
  }
  const pcHeadersPath = join(tbDir, 'apps', 'pc', 'public', '_headers');
  if (existsSync(pcHeadersPath)) {
    headerSources.push(scopeHeadersText(readFileSync(pcHeadersPath, 'utf8'), '/apps/pc'));
  } else {
    headerSources.push(DEFAULT_PC_HEADERS);
  }
  const mergedHeaders = mergeHeadersFiles(headerSources);
  writeFileSync(join(outDir, '_headers'), mergedHeaders, 'utf8');

  // 5. Write me3.json
  const nexusSha = gitShortSha(nexusDir);
  const tbSha = gitShortSha(tbDir);
  const versionLabel = `${nexusSha}+${tbSha}`;
  const adapterDesc = adapters.length
    ? `${adapters.join(' + ')} adapter${adapters.length > 1 ? 's' : ''}`
    : 'no network adapters';
  const manifest = {
    version: 1,
    name: 'Nexus OS',
    entry: 'index.html',
    description: `Self-hosted Nexus OS desktop with ${adapterDesc}${apps.length ? ` and apps (${apps.join(', ')})` : ''}`,
    versionLabel,
    capabilities: [...adapters, 'cross-origin-isolated'],
    adapters: [...adapters],
    ...(defaultAdapter ? { defaultNetworkAdapter: defaultAdapter } : {}),
  };
  writeFileSync(join(outDir, 'me3.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

  // 6. Index directory & write me3-tree.json
  const index = writeTreeIndex(outDir);

  // 7. Print summary
  const oversized = index.files.filter((f) => f.size > GITHUB_MAX_BLOB_BYTES);
  console.log('');
  console.log('=== me3 bundle packed ===');
  console.log(`Output:       ${outDir}`);
  console.log(`Version:      ${versionLabel}`);
  console.log(`Commit SHA:   ${index.commitSha}`);
  console.log(`Adapters:     ${adapters.length ? adapters.join(', ') : '(none)'}`);
  if (defaultAdapter) {
    console.log(`Default Net:  ${defaultAdapter}`);
  }
  console.log(`TB Apps:      ${apps.length ? apps.join(', ') : '(none)'}`);
  console.log(`Files:        ${index.files.length}`);
  console.log(`Total size:   ${formatMegabytes(index.totalBytes)} (${index.totalBytes} bytes)`);
  if (index.largestFile) {
    console.log(
      `Largest file: ${index.largestFile.path} (${formatMegabytes(index.largestFile.size)}, ${index.largestFile.size} bytes)`,
    );
  }
  if (oversized.length > 0) {
    console.warn('');
    console.warn(
      `WARNING: ${oversized.length} file(s) exceed GitHub's 100 MB (${GITHUB_MAX_BLOB_BYTES} bytes) blob limit:`,
    );
    for (const file of oversized) {
      console.warn(`  - ${file.path}: ${formatMegabytes(file.size)}`);
    }
  }

  return { manifest, index, oversized };
}

function isMainModule() {
  return Boolean(process.argv[1]) && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
}

if (isMainModule()) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.help) {
      printUsage();
      process.exit(0);
    }
    packBundle(opts);
  } catch (err) {
    console.error(`[pack] Error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
