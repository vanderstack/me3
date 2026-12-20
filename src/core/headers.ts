export interface HeaderRule {
  pattern: string;
  headers: Array<[string, string]>;
}

export function parseHeadersFile(text: string): HeaderRule[] {
  const rules: HeaderRule[] = [];
  let current: HeaderRule | null = null;

  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      continue;
    }

    const isIndented = /^\s+/.test(rawLine);
    if (!isIndented) {
      if (trimmed.startsWith('/')) {
        current = { pattern: trimmed, headers: [] };
        rules.push(current);
      } else {
        current = null;
      }
      continue;
    }

    if (!current) continue;
    if (trimmed.startsWith('!')) {
      const target = trimmed.slice(1).trim();
      if (target) {
        current.headers.push([`!${target}`, '']);
      }
      continue;
    }
    const colonIdx = trimmed.indexOf(':');
    if (colonIdx <= 0) continue;

    const name = trimmed.slice(0, colonIdx).trim();
    const value = trimmed.slice(colonIdx + 1).trim();
    if (!name) continue;

    current.headers.push([name, value]);
  }

  return rules.filter((r) => r.headers.length > 0);
}

function normalizeMatchPath(path: string): string {
  const noQuery = path.split('?')[0].split('#')[0];
  return noQuery.startsWith('/') ? noQuery : `/${noQuery}`;
}

function escapeRegex(str: string): string {
  return str.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
}

export function matchHeaderPattern(pattern: string, path: string): boolean {
  const normalizedPath = normalizeMatchPath(path);
  const normalizedPattern = pattern.startsWith('/') ? pattern : `/${pattern}`;

  if (!normalizedPattern.includes('*')) {
    return normalizedPath === normalizedPattern;
  }

  if (normalizedPattern === '/*') {
    return normalizedPath.startsWith('/');
  }

  if (normalizedPattern.endsWith('/*') && normalizedPattern.indexOf('*') === normalizedPattern.length - 1) {
    const prefix = normalizedPattern.slice(0, -1); // keep trailing '/'
    return normalizedPath.startsWith(prefix);
  }

  const regexSrc = `^${normalizedPattern.split('*').map(escapeRegex).join('.*')}$`;
  return new RegExp(regexSrc).test(normalizedPath);
}

export function resolveHeaders(rules: readonly HeaderRule[], path: string): Record<string, string> {
  const byLower = new Map<string, [string, string]>();

  for (const rule of rules) {
    if (!matchHeaderPattern(rule.pattern, path)) continue;
    for (const [name, value] of rule.headers) {
      if (name.startsWith('!')) {
        const target = name.slice(1).trim().toLowerCase();
        byLower.delete(target);
      } else {
        byLower.set(name.toLowerCase(), [name, value]);
      }
    }
  }

  const out: Record<string, string> = {};
  for (const [name, value] of byLower.values()) {
    out[name] = value;
  }
  return out;
}
