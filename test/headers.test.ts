import { describe, expect, it } from 'vitest';
import { parseHeadersFile, resolveHeaders } from '../src/core/headers';

const SAMPLE_HEADERS = `
# Nexus cross-origin isolation headers
/*
  X-Frame-Options: SAMEORIGIN

/isolation-probe.html
  Document-Isolation-Policy: isolate-and-require-corp

/nexus-broker.js
  Cross-Origin-Embedder-Policy: require-corp
  Cross-Origin-Resource-Policy: same-origin

/apps/pc/*
  Document-Isolation-Policy: isolate-and-require-corp
  Cross-Origin-Opener-Policy: same-origin
  Cross-Origin-Embedder-Policy: require-corp
  Cross-Origin-Resource-Policy: same-origin
  ! X-Frame-Options
`;

describe('_headers parser & resolver', () => {
  it('parses rules and ignores comments and blank lines', () => {
    const rules = parseHeadersFile(SAMPLE_HEADERS);
    expect(rules).toHaveLength(4);
    expect(rules[0].pattern).toBe('/*');
    expect(rules[3].pattern).toBe('/apps/pc/*');
  });

  it('resolves exact and wildcard prefix rules including COOP/COEP/DIP', () => {
    const rules = parseHeadersFile(SAMPLE_HEADERS);

    expect(resolveHeaders(rules, '/isolation-probe.html')).toEqual({
      'X-Frame-Options': 'SAMEORIGIN',
      'Document-Isolation-Policy': 'isolate-and-require-corp',
    });

    expect(resolveHeaders(rules, '/nexus-broker.js')).toEqual({
      'X-Frame-Options': 'SAMEORIGIN',
      'Cross-Origin-Embedder-Policy': 'require-corp',
      'Cross-Origin-Resource-Policy': 'same-origin',
    });

    // Matches /apps/pc/* and removes X-Frame-Options via ! directive
    expect(resolveHeaders(rules, '/apps/pc/index.html?boot=1')).toEqual({
      'Document-Isolation-Policy': 'isolate-and-require-corp',
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp',
      'Cross-Origin-Resource-Policy': 'same-origin',
    });

    // Does not falsely match sibling path
    expect(resolveHeaders(rules, '/apps/pc-other/index.html')).toEqual({
      'X-Frame-Options': 'SAMEORIGIN',
    });
  });
});
