import type { Server } from 'node:http';
import type { BundleIndexResult } from './pack-lib.mjs';

export interface BundleServerOptions {
  dir: string;
  port?: number;
  host?: string;
  token?: string;
}

export interface BundleServerAddress {
  host: string;
  port: number;
  baseUrl: string;
  mockGitHubBaseUrl: string;
}

export interface BundleServerStats {
  total: number;
  static: number;
  mockTree: number;
  mockBlob: number;
  blobHitsBySha: Record<string, number>;
}

export interface BundleServerHandle {
  server: Server;
  index: BundleIndexResult;
  listen(): Promise<BundleServerAddress>;
  close(): Promise<void>;
  reload(): void;
  getStats(): BundleServerStats;
  resetStats(): void;
}

export declare function createBundleServer(options: BundleServerOptions): BundleServerHandle;
