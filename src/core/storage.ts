import { BLOB_CACHE_NAME, type BootState } from './router';

const DB_NAME = 'me3-portal-db';
const DB_VERSION = 1;
const STORE_NAME = 'kv';
const BOOT_STATE_KEY = 'boot-state';

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('Failed to open IndexedDB'));
  });
}

export async function loadBootState(): Promise<BootState | null> {
  const db = await openDb();
  try {
    return await new Promise<BootState | null>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get(BOOT_STATE_KEY);
      req.onsuccess = () => resolve((req.result as BootState | undefined) ?? null);
      req.onerror = () => reject(req.error ?? new Error('Failed to read boot state'));
    });
  } finally {
    db.close();
  }
}

export async function saveBootState(state: BootState): Promise<void> {
  const db = await openDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).put(state, BOOT_STATE_KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('Failed to save boot state'));
    });
  } finally {
    db.close();
  }
}

export async function clearBootState(): Promise<void> {
  const db = await openDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).delete(BOOT_STATE_KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('Failed to clear boot state'));
    });
  } finally {
    db.close();
  }
}

export async function clearAllStorage(): Promise<void> {
  await clearBootState();
  if (typeof caches !== 'undefined') {
    await caches.delete(BLOB_CACHE_NAME);
  }
}

export async function getCachedBlobCount(): Promise<number> {
  if (typeof caches === 'undefined') return 0;
  const hasCache = await caches.has(BLOB_CACHE_NAME);
  if (!hasCache) return 0;
  const cache = await caches.open(BLOB_CACHE_NAME);
  const keys = await cache.keys();
  return keys.length;
}
