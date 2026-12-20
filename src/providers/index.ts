import { githubProvider, type GitHubProviderConfig } from './github';
import { httpProvider, type HttpProviderConfig } from './http';
import type { SourceProvider } from './types';

export * from './types';
export * from './github';
export * from './http';

export type ProviderId = 'github' | 'http';

export type AnyProviderConfig =
  | { provider: 'github'; config: GitHubProviderConfig }
  | { provider: 'http'; config: HttpProviderConfig };

export const PROVIDERS = {
  github: githubProvider,
  http: httpProvider,
} as const;

export function getProvider(id: 'github'): SourceProvider<GitHubProviderConfig>;
export function getProvider(id: 'http'): SourceProvider<HttpProviderConfig>;
export function getProvider(id: ProviderId): SourceProvider<GitHubProviderConfig> | SourceProvider<HttpProviderConfig>;
export function getProvider(id: ProviderId): SourceProvider<GitHubProviderConfig> | SourceProvider<HttpProviderConfig> {
  return PROVIDERS[id];
}
