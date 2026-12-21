export declare const GITHUB_MAX_BLOB_BYTES: number;
export declare const SUPPORTED_ADAPTERS: readonly string[];
export declare const DEFAULT_ADAPTERS: readonly string[];
export declare const VALID_DEFAULT_ADAPTERS: readonly string[];
export declare const DEFAULT_PC_HEADERS: string;

export interface HeaderSource {
  text: string;
  scopePrefix?: string;
}

export interface IndexedBundleFile {
  path: string;
  sha: string;
  size: number;
}

export interface BundleIndexResult {
  commitSha: string;
  files: IndexedBundleFile[];
  totalBytes: number;
  largestFile?: { path: string; size: number };
}

export declare function gitBlobSha1(bytes: Uint8Array | string): string;
export declare function scopeHeadersText(text: string, prefix: string): string;
export declare function mergeHeadersFiles(sources: Array<string | HeaderSource>): string;
export declare function indexBundleDirectory(dir: string): BundleIndexResult;
export declare function writeTreeIndex(dir: string): BundleIndexResult;
export declare function parseAdaptersList(rawValue: string): string[];
export declare function validateDefaultAdapter(
  rawValue: string | null | undefined,
  includedAdapters?: readonly string[],
): string | null;
export declare function formatMegabytes(bytes: number): string;
