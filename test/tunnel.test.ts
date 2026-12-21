import { describe, expect, it } from 'vitest';
import {
  buildTunnelShimScript,
  rewriteCssForTunnel,
  rewriteHtmlForTunnel,
  sanitizeTunnelHeaders,
  stripFrameAncestorsCsp,
  TUNNEL_SHIM_FILENAME,
} from '../src/core/tunnel';

describe('me3 tunnel helpers', () => {
  it('strips X-Frame-Options, CSP frame-ancestors, Set-Cookie, and rewrites root Location', () => {
    const headers = sanitizeTunnelHeaders(
      [
        ['Content-Type', 'text/html; charset=utf-8'],
        ['X-Frame-Options', 'DENY'],
        ['Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'; img-src *"],
        ['Set-Cookie', 't3_session=secret; HttpOnly'],
        ['Content-Encoding', 'gzip'],
        ['Content-Length', '999'],
        ['Location', '/pair?token=abc'],
      ],
      '/me3/tunnel/t3/',
    );

    expect(headers.get('x-frame-options')).toBeNull();
    expect(headers.get('set-cookie')).toBeNull();
    expect(headers.get('content-encoding')).toBeNull();
    expect(headers.get('content-length')).toBeNull();
    expect(headers.get('content-security-policy')).toBe("default-src 'self'; img-src *");
    expect(headers.get('location')).toBe('/me3/tunnel/t3/pair?token=abc');
    expect(stripFrameAncestorsCsp("frame-ancestors 'none'")).toBe('');
  });

  it('rewrites root-absolute HTML src/href and injects __me3_shim.js at start of head', () => {
    const input = `<!doctype html>
<html>
<head>
  <link rel="icon" href="/favicon.ico" />
  <link rel="stylesheet" href="//cdn.example.com/a.css" />
  <script type="module" src="/assets/index.js"></script>
</head>
<body><img src="/logo.png"></body>
</html>`;
    const out = rewriteHtmlForTunnel(input, '/me3/tunnel/t3/');
    expect(out).toContain(`<script src="/me3/tunnel/t3/${TUNNEL_SHIM_FILENAME}"></script>`);
    expect(out).toContain('href="/me3/tunnel/t3/favicon.ico"');
    expect(out).toContain('href="//cdn.example.com/a.css"');
    expect(out).toContain('src="/me3/tunnel/t3/assets/index.js"');
    expect(out).toContain('src="/me3/tunnel/t3/logo.png"');
    expect(out.indexOf(TUNNEL_SHIM_FILENAME)).toBeLessThan(out.indexOf('index.js'));
  });

  it('rewrites root-absolute CSS url(...) references without touching protocol-relative or data URIs', () => {
    const css = `@font-face{src:url(/assets/inter.woff2) format("woff2"),url('/assets/inter.ttf'),url("data:font/woff2;base64,AA"),url(//cdn.example.com/a.woff2)}`;
    const out = rewriteCssForTunnel(css, '/me3/tunnel/t3/');
    expect(out).toContain('url(/me3/tunnel/t3/assets/inter.woff2)');
    expect(out).toContain("url('/me3/tunnel/t3/assets/inter.ttf')");
    expect(out).toContain('url("data:font/woff2;base64,AA")');
    expect(out).toContain('url(//cdn.example.com/a.woff2)');
  });

  it('generates valid JS shim script with tunnel prefix, WebSocket bridge, and reload/escape guard', () => {
    const script = buildTunnelShimScript('/me3/tunnel/t3/', 't3');
    expect(script).toContain('"/me3/tunnel/t3/"');
    expect(script).toContain('"t3"');
    expect(script).toContain('me3TunnelWs');
    expect(script).toContain('me3TunnelNav');
    expect(script).toContain('Me3TunnelWebSocket');
    // Confirm it parses cleanly as JS
    expect(() => new Function(script)).not.toThrow();
  });
});
