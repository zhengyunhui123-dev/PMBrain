import { parseSourceConfig } from '../sources-load.ts';
import { QUICK_MAINTENANCE_EXCLUDED_PATH } from './quick-maintenance-policy.ts';

export const libraryPath = (path: string) => path.replace(/\\/g, '/');

export function libraryExcludedPaths(raw: unknown): string[] {
  const paths = parseSourceConfig(raw).library_excluded_paths;
  return Array.isArray(paths) ? paths.filter((path): path is string => typeof path === 'string') : [];
}

export function libraryFolderExclusionPattern(raw: unknown): string {
  const paths = libraryExcludedPaths(raw).map(path => path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return paths.length ? `${QUICK_MAINTENANCE_EXCLUDED_PATH}|^(?:${paths.join('|')})$` : QUICK_MAINTENANCE_EXCLUDED_PATH;
}

export function libraryFolderSyncOptions(raw: unknown, storedExclusions?: string | null) {
  const exclude = (storedExclusions ?? '').split(/[\n,]/).map(pattern => pattern.trim()).filter(Boolean).map(pattern => pattern.endsWith('/') ? `${pattern}**` : pattern);
  return { strategy: 'markdown' as const, includeOffice: true, includeImages: true, exclude, excludePathPattern: libraryFolderExclusionPattern(raw) };
}
