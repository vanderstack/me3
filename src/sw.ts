import { BLOB_CACHE_NAME, handleBootRequest, type BootState } from './core/router';
import { getCachedBlobCount, loadBootState } from './core/storage';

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

function getScopePath(): string {
  const scopeUrl = new URL(sw.registration.scope);
  return scopeUrl.pathname.endsWith('/') ? scopeUrl.pathname : `${scopeUrl.pathname}/`;
}

function getMountPrefix(): string {
  return `${getScopePath()}os/`;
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
  const msg = (event.data ?? {}) as { type?: string };
  event.waitUntil(
    (async () => {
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
