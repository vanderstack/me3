import { fileURLToPath } from 'node:url';
import { build, defineConfig, type Plugin } from 'vite';

function normalizeBase(raw?: string): string {
  if (!raw || raw === '/') return '/';
  const withLeading = raw.startsWith('/') ? raw : `/${raw}`;
  return withLeading.endsWith('/') ? withLeading : `${withLeading}/`;
}

function buildServiceWorkerPlugin(): Plugin {
  let outDir = 'dist';
  return {
    name: 'me3-build-sw',
    apply: 'build',
    configResolved(config) {
      outDir = config.build.outDir;
    },
    async closeBundle() {
      await build({
        configFile: false,
        logLevel: 'warn',
        build: {
          emptyOutDir: false,
          outDir,
          sourcemap: false,
          minify: 'esbuild',
          lib: {
            entry: fileURLToPath(new URL('./src/sw.ts', import.meta.url)),
            name: 'Me3ServiceWorker',
            formats: ['iife'],
            fileName: () => 'sw.js',
          },
        },
      });
    },
  };
}

export default defineConfig({
  base: normalizeBase(process.env.ME3_BASE),
  build: {
    target: 'es2022',
    outDir: 'dist',
    sourcemap: false,
  },
  plugins: [buildServiceWorkerPlugin()],
});
