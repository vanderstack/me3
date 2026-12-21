export const TUNNEL_SHIM_FILENAME = '__me3_shim.js';

const STRIP_RESPONSE_HEADERS = new Set([
  'x-frame-options',
  'content-encoding',
  'content-length',
  'transfer-encoding',
  'connection',
  'keep-alive',
]);

export function normalizeTunnelPrefix(prefix: string): string {
  const withLead = prefix.startsWith('/') ? prefix : `/${prefix}`;
  return withLead.endsWith('/') ? withLead : `${withLead}/`;
}

/**
 * Removes frame-blocking directives (`frame-ancestors`) from a CSP header so a
 * tunneled tailnet web app can render inside a Nexus OS window.
 */
export function stripFrameAncestorsCsp(csp: string): string {
  return csp
    .split(';')
    .map((part) => part.trim())
    .filter((part) => part.length > 0 && !/^frame-ancestors\b/i.test(part))
    .join('; ');
}

/**
 * Sanitizes upstream response headers for a tunneled response:
 * - strips X-Frame-Options & CSP frame-ancestors so the app can render in a Nexus window
 * - strips hop-by-hop & encoding/length headers (SW returns decoded bytes)
 * - rewrites root-relative Location redirects to stay under `tunnelPrefix`
 */
export function sanitizeTunnelHeaders(
  rawHeaders: Iterable<[string, string]>,
  tunnelPrefix: string,
): Headers {
  const prefix = normalizeTunnelPrefix(tunnelPrefix);
  const out = new Headers();
  for (const [k, v] of rawHeaders) {
    const lower = k.toLowerCase();
    if (STRIP_RESPONSE_HEADERS.has(lower)) continue;
    if (lower === 'set-cookie') continue; // managed by tunnel host CookieJar
    if (lower === 'content-security-policy') {
      const cleaned = stripFrameAncestorsCsp(v);
      if (cleaned) out.append(k, cleaned);
      continue;
    }
    if (lower === 'location' && v.startsWith('/') && !v.startsWith('//') && !v.startsWith(prefix)) {
      out.set(k, `${prefix}${v.slice(1)}`);
      continue;
    }
    out.append(k, v);
  }
  out.set('Cache-Control', 'no-store');
  return out;
}

/**
 * Rewrites root-absolute HTML asset references (`src="/..."`, `href="/..."`) to live
 * under `tunnelPrefix` and injects the synchronous tunnel shim script at the top of `<head>`.
 */
export function rewriteHtmlForTunnel(html: string, tunnelPrefix: string): string {
  const prefix = normalizeTunnelPrefix(tunnelPrefix);
  const shimUrl = `${prefix}${TUNNEL_SHIM_FILENAME}`;

  // Rewrite root-absolute src="/..." and href="/..." (skip protocol-relative // and already-prefixed paths)
  const rewritten = html.replace(
    /(\b(?:src|href)\s*=\s*)(["'])\/(?!\/)([^"']*)\2/gi,
    (full, attr: string, quote: string, rest: string) => {
      const candidate = `/${rest}`;
      if (candidate.startsWith(prefix)) return full;
      return `${attr}${quote}${prefix}${rest}${quote}`;
    },
  );

  const shimTag = `<script src="${shimUrl}"></script>`;
  const headMatch = /<head(\s[^>]*)?>/i.exec(rewritten);
  if (headMatch) {
    const at = headMatch.index + headMatch[0].length;
    return `${rewritten.slice(0, at)}\n${shimTag}${rewritten.slice(at)}`;
  }
  return `${shimTag}\n${rewritten}`;
}

/**
 * Rewrites root-absolute CSS `url(/...)` references (e.g. `@font-face` `.woff2` files
 * and background images) to live under `tunnelPrefix`.
 */
export function rewriteCssForTunnel(css: string, tunnelPrefix: string): string {
  const prefix = normalizeTunnelPrefix(tunnelPrefix);
  return css.replace(
    /url\(\s*(["']?)\/(?!\/)([^)"']*)\1\s*\)/gi,
    (full, quote: string, rest: string) => {
      const candidate = `/${rest}`;
      if (candidate.startsWith(prefix)) return full;
      return `url(${quote}${prefix}${rest}${quote})`;
    },
  );
}

/**
 * Generates the synchronous client shim injected into every tunneled HTML document.
 *
 * 1. Normalizes `location.pathname` via `history.replaceState` from `/me3/tunnel/<id>/foo`
 *    to `/foo` so SPA routers (e.g. TanStack Router in T3 Code) match their native routes.
 * 2. Rewrites same-origin root-relative `fetch`, `XHR`, `EventSource`, and dynamic DOM
 *    `link.href` / `script.src` / `img.src` (e.g. Vite preload-helper CSS) to route through
 *    `tunnelPrefix` into me3's Service Worker.
 * 3. Replaces `window.WebSocket` for same-origin URLs with a MessagePort bridge to the
 *    parent Nexus tunnel host (which speaks RFC 6455 over TailnetClient.connect()).
 */
export function buildTunnelShimScript(tunnelPrefix: string, tunnelId: string): string {
  const prefix = normalizeTunnelPrefix(tunnelPrefix);
  const prefixNoSlash = prefix.slice(0, -1);

  return `/* me3 tailnet tunnel shim */
(() => {
  if (window.__ME3_TUNNEL_SHIM__) return;
  window.__ME3_TUNNEL_SHIM__ = true;

  const PREFIX = ${JSON.stringify(prefix)};
  const PREFIX_NO_SLASH = ${JSON.stringify(prefixNoSlash)};
  const TUNNEL_ID = ${JSON.stringify(tunnelId)};
  const ORIGIN = window.location.origin;

  // 1. Expose native root pathname to SPA routers before app scripts execute.
  try {
    const curPath = window.location.pathname;
    if (curPath === PREFIX_NO_SLASH || curPath.startsWith(PREFIX)) {
      const inner = curPath === PREFIX_NO_SLASH ? '/' : '/' + curPath.slice(PREFIX.length);
      window.history.replaceState(window.history.state, '', inner + window.location.search + window.location.hash);
    }
  } catch {}

  function rewriteSameOriginUrl(raw) {
    if (typeof raw !== 'string' || !raw) return raw;
    if (/^(data:|blob:|mailto:|tel:|javascript:|#)/i.test(raw)) return raw;
    try {
      const u = new URL(raw, ORIGIN + '/');
      if (u.origin !== ORIGIN) return raw;
      if (u.pathname === PREFIX_NO_SLASH || u.pathname.startsWith(PREFIX)) return u.href;
      if (u.pathname.startsWith('/')) {
        u.pathname = PREFIX + u.pathname.slice(1);
        return u.href;
      }
    } catch {}
    return raw;
  }

  // 2. Patch fetch
  const nativeFetch = window.fetch.bind(window);
  window.fetch = function(input, init) {
    if (typeof input === 'string') {
      return nativeFetch(rewriteSameOriginUrl(input), init);
    }
    if (input instanceof URL) {
      return nativeFetch(rewriteSameOriginUrl(input.href), init);
    }
    if (input instanceof Request) {
      const nextUrl = rewriteSameOriginUrl(input.url);
      if (nextUrl !== input.url) {
        return nativeFetch(new Request(nextUrl, input), init);
      }
    }
    return nativeFetch(input, init);
  };

  // 3. Patch XMLHttpRequest.open
  const nativeXhrOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function(method, url, ...rest) {
    const nextUrl = typeof url === 'string' ? rewriteSameOriginUrl(url) : url instanceof URL ? rewriteSameOriginUrl(url.href) : url;
    return nativeXhrOpen.call(this, method, nextUrl, ...rest);
  };

  // 4. Patch EventSource
  if (typeof window.EventSource === 'function') {
    const NativeEventSource = window.EventSource;
    window.EventSource = function(url, init) {
      const nextUrl = typeof url === 'string' ? rewriteSameOriginUrl(url) : url instanceof URL ? rewriteSameOriginUrl(url.href) : url;
      return new NativeEventSource(nextUrl, init);
    };
    window.EventSource.prototype = NativeEventSource.prototype;
    window.EventSource.CONNECTING = NativeEventSource.CONNECTING;
    window.EventSource.OPEN = NativeEventSource.OPEN;
    window.EventSource.CLOSED = NativeEventSource.CLOSED;
  }

  // 5. Patch dynamic DOM href/src (catches Vite preload-helper CSS/JS & dynamic images)
  function patchProp(Ctor, prop) {
    const desc = Ctor && Object.getOwnPropertyDescriptor(Ctor.prototype, prop);
    if (!desc || !desc.set) return;
    Object.defineProperty(Ctor.prototype, prop, {
      configurable: true,
      enumerable: desc.enumerable,
      get: desc.get,
      set(val) {
        desc.set.call(this, typeof val === 'string' ? rewriteSameOriginUrl(val) : val);
      },
    });
  }
  patchProp(window.HTMLLinkElement, 'href');
  patchProp(window.HTMLScriptElement, 'src');
  patchProp(window.HTMLImageElement, 'src');

  const nativeSetAttr = Element.prototype.setAttribute;
  Element.prototype.setAttribute = function(name, value) {
    const lower = String(name).toLowerCase();
    if ((lower === 'src' || lower === 'href') && typeof value === 'string') {
      const tag = this.tagName;
      if (tag === 'LINK' || tag === 'SCRIPT' || tag === 'IMG' || tag === 'SOURCE' || tag === 'AUDIO' || tag === 'VIDEO') {
        return nativeSetAttr.call(this, name, rewriteSameOriginUrl(value));
      }
    }
    return nativeSetAttr.call(this, name, value);
  };

  // 6. Patch WebSocket for same-origin URLs -> MessagePort bridge to parent Nexus host
  const NativeWebSocket = window.WebSocket;
  class Me3TunnelWebSocket extends EventTarget {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    CONNECTING = 0;
    OPEN = 1;
    CLOSING = 2;
    CLOSED = 3;

    url;
    readyState = 0;
    bufferedAmount = 0;
    extensions = '';
    protocol = '';
    binaryType = 'blob';
    onopen = null;
    onmessage = null;
    onerror = null;
    onclose = null;
    #port;

    constructor(url, protocols) {
      super();
      const rawUrl = url instanceof URL ? url.href : String(url);
      let parsed;
      try {
        parsed = new URL(rawUrl, window.location.href);
      } catch {
        return new NativeWebSocket(rawUrl, protocols);
      }
      const wsSameOrigin =
        (parsed.protocol === 'ws:' || parsed.protocol === 'wss:') && parsed.host === window.location.host;
      if (!wsSameOrigin) {
        return new NativeWebSocket(rawUrl, protocols);
      }

      this.url = parsed.href;
      let innerPath = parsed.pathname;
      if (innerPath === PREFIX_NO_SLASH) innerPath = '/';
      else if (innerPath.startsWith(PREFIX)) innerPath = '/' + innerPath.slice(PREFIX.length);
      const targetPath = innerPath + parsed.search;

      const protoList = Array.isArray(protocols) ? protocols.map(String) : typeof protocols === 'string' ? [protocols] : [];
      const ch = new MessageChannel();
      this.#port = ch.port1;
      ch.port1.onmessage = (ev) => this.#handleHostMessage(ev.data);
      ch.port1.start();

      window.parent.postMessage(
        { me3TunnelWs: 1, tunnelId: TUNNEL_ID, path: targetPath, protocols: protoList },
        '*',
        [ch.port2],
      );
    }

    #fire(name, event) {
      const prop = this['on' + name];
      if (typeof prop === 'function') {
        try { prop.call(this, event); } catch (err) { console.error(err); }
      }
      this.dispatchEvent(event);
    }

    #handleHostMessage(m) {
      if (!m || typeof m !== 'object') return;
      if (m.t === 'open') {
        if (this.readyState !== 0) return;
        this.readyState = 1;
        this.protocol = typeof m.protocol === 'string' ? m.protocol : '';
        this.#fire('open', new Event('open'));
        return;
      }
      if (m.t === 'message') {
        if (this.readyState !== 1) return;
        let data = m.data;
        if (m.binary && data instanceof ArrayBuffer && this.binaryType === 'blob') {
          data = new Blob([data]);
        }
        this.#fire('message', new MessageEvent('message', { data, origin: ORIGIN }));
        return;
      }
      if (m.t === 'error') {
        this.#fire('error', new Event('error'));
        return;
      }
      if (m.t === 'close') {
        if (this.readyState === 3) return;
        this.readyState = 3;
        this.#port.close();
        this.#fire('close', new CloseEvent('close', {
          code: typeof m.code === 'number' ? m.code : 1000,
          reason: typeof m.reason === 'string' ? m.reason : '',
          wasClean: Boolean(m.wasClean),
        }));
      }
    }

    send(data) {
      if (this.readyState === 0) throw new DOMException('WebSocket is still in CONNECTING state.', 'InvalidStateError');
      if (this.readyState !== 1) return;
      if (typeof data === 'string') {
        this.#port.postMessage({ t: 'send', binary: false, data });
      } else if (data instanceof ArrayBuffer) {
        const copy = data.slice(0);
        this.#port.postMessage({ t: 'send', binary: true, data: copy }, [copy]);
      } else if (ArrayBuffer.isView(data)) {
        const copy = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
        this.#port.postMessage({ t: 'send', binary: true, data: copy }, [copy]);
      } else if (data instanceof Blob) {
        void data.arrayBuffer().then((buf) => {
          if (this.readyState === 1) {
            this.#port.postMessage({ t: 'send', binary: true, data: buf }, [buf]);
          }
        });
      }
    }

    close(code = 1000, reason = '') {
      if (this.readyState === 2 || this.readyState === 3) return;
      this.readyState = 2;
      this.#port.postMessage({ t: 'close', code, reason: String(reason) });
    }
  }

  window.WebSocket = Me3TunnelWebSocket;

  // 7. Keep reloads and root-absolute document navigations inside the tunnel prefix.
  // Because step 1 rewrites location.pathname to '/' for SPA routers, a subsequent
  // window.location.reload() or location.assign('/') would otherwise escape a subpath
  // mount (e.g. /me3/tunnel/<id>/ -> / on GitHub Pages) and leave the me3 Service Worker scope.
  // Wrapping pushState/replaceState lets us ignore synchronous SPA router updates while
  // intercepting real document navigations (location.reload / assign / replace / <a href>).
  let inHistoryApi = false;
  for (const method of ['pushState', 'replaceState']) {
    const orig = window.history[method];
    if (typeof orig === 'function') {
      window.history[method] = function(...args) {
        inHistoryApi = true;
        try {
          return orig.apply(this, args);
        } finally {
          inHistoryApi = false;
        }
      };
    }
  }

  if (window.navigation && typeof window.navigation.addEventListener === 'function') {
    window.navigation.addEventListener('navigate', (ev) => {
      if (inHistoryApi || !ev.cancelable || ev.downloadRequest || ev.hashChange) return;
      let dest;
      try {
        dest = new URL(ev.destination.url, ORIGIN + '/');
      } catch {
        return;
      }
      if (dest.origin !== ORIGIN) return;
      const isReload = ev.navigationType === 'reload';
      const outsidePrefix = dest.pathname !== PREFIX_NO_SLASH && !dest.pathname.startsWith(PREFIX);
      if (!isReload && !outsidePrefix) return;
      let innerPath = dest.pathname;
      if (innerPath === PREFIX_NO_SLASH) innerPath = '/';
      else if (innerPath.startsWith(PREFIX)) innerPath = '/' + innerPath.slice(PREFIX.length);
      ev.preventDefault();
      window.parent.postMessage(
        {
          me3TunnelNav: 1,
          tunnelId: TUNNEL_ID,
          path: innerPath + dest.search + dest.hash,
          reload: isReload,
        },
        '*',
      );
    });
  }
})();
`;
}
