import type { BundleIndexResult, IndexedBundleFile } from './pack-lib.mjs';

export interface PackBundleOptions {
  out: string;
  nexus: string;
  tb: string;
  apps?: string[];
  adapters?: string[];
  defaultAdapter?: string | null;
  t3Client?: string | null;
  skipBuild?: boolean;
  help?: boolean;
}

export interface PackBundleResult {
  manifest: {
    version: 1;
    name: string;
    entry: string;
    description: string;
    versionLabel: string;
    capabilities: string[];
    adapters: string[];
    defaultNetworkAdapter?: string;
  };
  index: BundleIndexResult;
  oversized: IndexedBundleFile[];
}

export declare function parseArgs(argv: string[]): Required<PackBundleOptions>;
export declare function packBundle(opts: PackBundleOptions): PackBundleResult;
