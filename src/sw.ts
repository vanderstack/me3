import { BLOB_CACHE_NAME, handleBootRequest, type BootState } from './core/router';
import { getCachedBlobCount, loadBootState } from './core/storage';
import {
  buildTunnelShimScript,
  rewriteCssForTunnel,
  rewriteHtmlForTunnel,
  sanitizeTunnelHeaders,
  TUNNEL_SHIM_FILENAME,
} from './core/tunnel';

interface SwRegistrationLike {
  scope: string;
}

interface SwClientsLike {
  claim(): Promise<void>;
}

interface SwExtendableEvent extends Event {
  waitUntil(promise: Promise<unknown>): void;
}

interface SwFetchEvent extends SwExtendableEvent {
  readonly request: Request;
  respondWith(response: Promise<Response> | Response): void;
}

interface SwMessageEvent extends SwExtendableEvent {
  readonly data: unknown;
  readonly ports: readonly MessagePort[];
  readonly source: { postMessage(message: unknown): void } | null;
}

interface SwGlobalScope {
  readonly registration: SwRegistrationLike;
  readonly clients: SwClientsLike;
  skipWaiting(): Promise<void>;
  addEventListener(type: 'install', listener: (event: SwExtendableEvent) => void): void;
  addEventListener(type: 'activate', listener: (event: SwExtendableEvent) => void): void;
  addEventListener(type: 'fetch', listener: (event: SwFetchEvent) => void): void;
  addEventListener(type: 'message', listener: (event: SwMessageEvent) => void): void;
}

const sw = self as unknown as SwGlobalScope;

let cachedState: BootState | null | undefined;
const tunnelPorts = new Map<string, MessagePort>();

function getScopePath(): string {
  const scopeUrl = new URL(sw.registration.scope);
  return scopeUrl.pathname.endsWith('/') ? scopeUrl.pathname : `${scopeUrl.pathname}/`;
}

function getMountPrefix(): string {
  return `${getScopePath()}os/`;
}

function getTunnelRoot(): string {
  return `${getScopePath()}tunnel/`;
}

async function handleTunnelFetch(
  request: Request,
  tunnelId: string,
  tunnelPrefix: string,
  relPath: string,
): Promise<Response> {
  if (relPath === TUNNEL_SHIM_FILENAME) {
    return new Response(buildTunnelShimScript(tunnelPrefix, tunnelId), {
      status: 200,
      headers: {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Cache-Control': 'no-store',
      },
    });
  }

  const tunnelPort = tunnelPorts.get(tunnelId);
  if (!tunnelPort) {
    return new Response(`me3 tunnel "${tunnelId}" is not active. Reopen the app inside Nexus OS.`, {
      status: 503,
      headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
    });
  }

  const url = new URL(request.url);
  const targetPath = `/${relPath}${url.search}`;
  const reqHeaders: [string, string][] = [];
  request.headers.forEach((v, k) => reqHeaders.push([k, v]));

  const hasBody = request.method !== 'GET' && request.method !== 'HEAD';
  const bodyBuf = hasBody ? await request.arrayBuffer() : null;

  return new Promise<Response>((resolve) => {
    const ch = new MessageChannel();
    let headed = false;
    let rewriteMode: 'none' | 'html' | 'css' = 'none';
    let headStatus = 200;
    let headStatusText = 'OK';
    let headHeaders = new Headers();
    const textChunks: Uint8Array[] = [];
    let controller: ReadableStreamDefaultController<Uint8Array> | null = null;

    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c;
      },
      cancel() {
        try {
          ch.port1.postMessage({ t: 'cancel' });
        } catch {}
        ch.port1.close();
      },
    });

    const timeout = setTimeout(() => {
      if (!headed) {
        ch.port1.close();
        resolve(
          new Response('me3 tunnel timed out waiting for tailnet peer.', {
            status: 504,
            headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
          }),
        );
      }
    }, 60_000);

    ch.port1.onmessage = (ev) => {
      const m = ev.data as {
        t?: string;
        status?: number;
        statusText?: string;
        headers?: [string, string][];
        data?: ArrayBuffer | Uint8Array;
        message?: string;
        forbidden?: boolean;
      };
      if (m.t === 'head') {
        clearTimeout(timeout);
        headed = true;
        headStatus = m.status ?? 200;
        headStatusText = m.statusText ?? '';
        headHeaders = sanitizeTunnelHeaders(m.headers ?? [], tunnelPrefix);
        const ct = (headHeaders.get('content-type') ?? '').toLowerCase();
        const nullBody = [101, 103, 204, 205, 304].includes(headStatus) || request.method === 'HEAD';
        if (!nullBody && ct.includes('text/html')) {
          rewriteMode = 'html';
        } else if (!nullBody && ct.includes('text/css')) {
          rewriteMode = 'css';
        }
        if (rewriteMode === 'none') {
          resolve(
            new Response(nullBody ? null : stream, {
              status: headStatus,
              statusText: headStatusText,
              headers: headHeaders,
            }),
          );
        }
      } else if (m.t === 'chunk' && m.data) {
        const chunk = m.data instanceof Uint8Array ? m.data : new Uint8Array(m.data);
        if (rewriteMode !== 'none') {
          textChunks.push(chunk);
        } else {
          controller?.enqueue(chunk);
        }
      } else if (m.t === 'end') {
        clearTimeout(timeout);
        if (rewriteMode !== 'none') {
          const total = textChunks.reduce((n, b) => n + b.byteLength, 0);
          const merged = new Uint8Array(total);
          let off = 0;
          for (const b of textChunks) {
            merged.set(b, off);
            off += b.byteLength;
          }
          const decoded = new TextDecoder().decode(merged);
          const rewritten =
            rewriteMode === 'html'
              ? rewriteHtmlForTunnel(decoded, tunnelPrefix)
              : rewriteCssForTunnel(decoded, tunnelPrefix);
          resolve(
            new Response(rewritten, {
              status: headStatus,
              statusText: headStatusText,
              headers: headHeaders,
            }),
          );
        } else {
          try {
            controller?.close();
          } catch {}
        }
        ch.port1.close();
      } else if (m.t === 'error') {
        clearTimeout(timeout);
        const status = m.forbidden ? 403 : 502;
        if (!headed || rewriteMode !== 'none') {
          resolve(
            new Response(`me3 tunnel error: ${m.message ?? 'failed to reach tailnet peer'}`, {
              status,
              headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
            }),
          );
        } else {
          try {
            controller?.error(new Error(m.message ?? 'tunnel stream error'));
          } catch {}
        }
        ch.port1.close();
      }
    };
    ch.port1.start();

    const transfer: Transferable[] = [ch.port2];
    if (bodyBuf) transfer.push(bodyBuf);
    tunnelPort.postMessage(
      { t: 'fetch', path: targetPath, method: request.method, headers: reqHeaders, body: bodyBuf },
      transfer,
    );
  });
}

async function getState(): Promise<BootState | null> {
  if (cachedState !== undefined) {
    return cachedState;
  }
  try {
    cachedState = await loadBootState();
  } catch {
    cachedState = null;
  }
  return cachedState;
}

function replyToMessage(event: SwMessageEvent, payload: unknown): void {
  if (event.ports && event.ports.length > 0) {
    event.ports[0].postMessage(payload);
  } else if (event.source) {
    event.source.postMessage(payload);
  }
}

function notConfiguredResponse(portalPath: string): Response {
  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>me3 — Not Connected</title>
  <style>
    body { font-family: system-ui, sans-serif; max-width: 34rem; margin: 4rem auto; padding: 0 1.25rem; line-height: 1.5; }
    a { color: #2563eb; font-weight: 600; }
  </style>
</head>
<body>
  <h1>me3 bootloader is not connected</h1>
  <p>No repository or bundle source is currently configured in this browser.</p>
  <p><a href="${portalPath}">Return to the me3 portal</a> to connect a source.</p>
</body>
</html>`;
  return new Response(html, {
    status: 503,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}

sw.addEventListener('install', (event) => {
  event.waitUntil(sw.skipWaiting());
});

sw.addEventListener('activate', (event) => {
  event.waitUntil(sw.clients.claim());
});

sw.addEventListener('message', (event) => {
  const msg = (event.data ?? {}) as { type?: string; id?: string };
  event.waitUntil(
    (async () => {
      if (msg.type === 'REGISTER_TUNNEL' && typeof msg.id === 'string' && event.ports[0]) {
        const id = msg.id.trim();
        const prev = tunnelPorts.get(id);
        if (prev && prev !== event.ports[0]) {
          try {
            prev.close();
          } catch {}
        }
        event.ports[0].start();
        tunnelPorts.set(id, event.ports[0]);
        if (event.ports[1]) {
          event.ports[1].postMessage({ ok: true, id, prefix: `${getTunnelRoot()}${id}/` });
        } else if (event.source) {
          event.source.postMessage({ type: 'TUNNEL_REGISTERED', ok: true, id, prefix: `${getTunnelRoot()}${id}/` });
        }
        return;
      }

      if (msg.type === 'UNREGISTER_TUNNEL' && typeof msg.id === 'string') {
        const prev = tunnelPorts.get(msg.id.trim());
        if (prev) {
          try {
            prev.close();
          } catch {}
          tunnelPorts.delete(msg.id.trim());
        }
        replyToMessage(event, { ok: true });
        return;
      }

      if (msg.type === 'REFRESH') {
        cachedState = await loadBootState().catch(() => null);
        replyToMessage(event, {
          ok: true,
          hasState: Boolean(cachedState),
          fileCount: cachedState?.tree.length ?? 0,
          commitSha: cachedState?.commitSha,
        });
        return;
      }

      if (msg.type === 'CLEAR_CACHE') {
        cachedState = null;
        if (typeof caches !== 'undefined') {
          await caches.delete(BLOB_CACHE_NAME);
        }
        replyToMessage(event, { ok: true });
        return;
      }

      if (msg.type === 'STATUS') {
        const state = await getState();
        const cachedBlobs = await getCachedBlobCount();
        replyToMessage(event, {
          ok: true,
          hasState: Boolean(state),
          mountPrefix: getMountPrefix(),
          fileCount: state?.tree.length ?? 0,
          commitSha: state?.commitSha,
          cachedBlobs,
        });
        return;
      }

      replyToMessage(event, { ok: false, error: `Unknown command: ${String(msg.type)}` });
    })(),
  );
});

sw.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  const scopeUrl = new URL(sw.registration.scope);
  if (url.origin !== scopeUrl.origin) return;

  const tunnelRoot = getTunnelRoot();
  if (url.pathname.startsWith(tunnelRoot)) {
    const rest = url.pathname.slice(tunnelRoot.length);
    const slash = rest.indexOf('/');
    const tunnelId = slash === -1 ? rest : rest.slice(0, slash);
    if (!tunnelId) return;
    if (slash === -1) {
      event.respondWith(
        new Response(null, {
          status: 302,
          headers: { Location: `${tunnelRoot}${tunnelId}/${url.search}` },
        }),
      );
      return;
    }
    const relPath = rest.slice(slash + 1);
    const tunnelPrefix = `${tunnelRoot}${tunnelId}/`;
    event.respondWith(handleTunnelFetch(event.request, tunnelId, tunnelPrefix, relPath));
    return;
  }

  const mountPrefix = getMountPrefix();
  const mountNoSlash = mountPrefix.slice(0, -1);
  if (url.pathname !== mountNoSlash && !url.pathname.startsWith(mountPrefix)) {
    return;
  }

  event.respondWith(
    (async () => {
      try {
        const state = await getState();
        if (!state) {
          return notConfiguredResponse(getScopePath());
        }
        const cache = typeof caches !== 'undefined' ? await caches.open(BLOB_CACHE_NAME) : null;
        return await handleBootRequest({
          request: event.request,
          mountPrefix,
          state,
          cache,
          waitUntil: (promise) => event.waitUntil(promise),
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return new Response(`me3 bootloader error: ${message}`, {
          status: 502,
          headers: {
            'Content-Type': 'text/plain; charset=utf-8',
            'Cache-Control': 'no-store',
          },
        });
      }
    })(),
  );
});
