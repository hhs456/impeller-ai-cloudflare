import type { Note } from "./types";

const DB_NAME = "impeller-note-snapshots";
const STORE_NAME = "notes";
const DB_VERSION = 1;
export const NOTE_CACHE_TTL_MS = 5 * 60 * 1000;
const META_KEY = "__meta__";
export type NoteCacheGeneration = { scope: number; workspace: number };
type Snapshot = { cacheScope: string; workspaceId: string; notes: Note[]; syncedAt: number; generation: NoteCacheGeneration };
type Metadata = { cacheScope: string; workspaceId: string; generation: number; workspaceGenerations?: Record<string, number>; blocked?: boolean };

let database: Promise<IDBDatabase> | null = null;
const blockedScopes = new Set<string>();
const activeScopes = new Set<string>();
const channel = typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel("impeller-note-snapshots");

function persistedBlockKey(cacheScope: string) { return `impeller.note-cache.blocked:${cacheScope}`; }

function hasPersistedBlock(cacheScope: string) {
  try { return typeof window !== "undefined" && window.localStorage?.getItem(persistedBlockKey(cacheScope)) === "1"; }
  catch { return false; }
}

function setPersistedBlock(cacheScope: string, blocked: boolean) {
  try {
    if (typeof window === "undefined" || !window.localStorage) return;
    if (blocked) window.localStorage.setItem(persistedBlockKey(cacheScope), "1");
    else window.localStorage.removeItem(persistedBlockKey(cacheScope));
  } catch { /* The in-memory block remains active for this page. */ }
}

function openDatabase() {
  if (database) return database;
  database = new Promise<IDBDatabase>((resolve, reject) => {
    if (typeof indexedDB === "undefined") { reject(new Error("IndexedDB unavailable")); return; }
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) db.createObjectStore(STORE_NAME, { keyPath: ["cacheScope", "workspaceId"] });
    };
    request.onsuccess = () => {
      request.result.onversionchange = () => request.result.close();
      resolve(request.result);
    };
    request.onerror = () => reject(request.error ?? new Error("Unable to open note cache"));
    request.onblocked = () => reject(new Error("Note cache upgrade blocked"));
  }).catch((error) => { database = null; throw error; });
  return database;
}

function requestResult<T>(request: IDBRequest<T>) {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB request failed"));
  });
}

function transactionDone(transaction: IDBTransaction) {
  return new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = transaction.onerror = () => reject(transaction.error ?? new Error("IndexedDB transaction failed"));
  });
}

export function subscribeNoteCache(listener: (message: { cacheScope: string; workspaceIds?: string[]; loggedOut?: boolean }) => void) {
  const notify = (message: { cacheScope: string; workspaceIds?: string[]; loggedOut?: boolean }) => {
    if (message.loggedOut) {
      blockedScopes.add(message.cacheScope);
      setPersistedBlock(message.cacheScope, true);
    }
    listener(message);
  };
  const onMessage = (event: MessageEvent) => {
    if (event.data && typeof event.data.cacheScope === "string") notify(event.data);
  };
  const onLocal = (event: Event) => {
    const message = (event as CustomEvent).detail;
    if (message && typeof message.cacheScope === "string") notify(message);
  };
  channel?.addEventListener("message", onMessage);
  if (typeof window !== "undefined") window.addEventListener("note-cache-invalidation", onLocal);
  return () => {
    channel?.removeEventListener("message", onMessage);
    if (typeof window !== "undefined") window.removeEventListener("note-cache-invalidation", onLocal);
  };
}

function notifyOtherTabs(message: { cacheScope: string; workspaceIds?: string[]; loggedOut?: boolean }) {
  channel?.postMessage(message);
  if (typeof window !== "undefined" && typeof CustomEvent !== "undefined") {
    window.dispatchEvent(new CustomEvent("note-cache-invalidation", { detail: message }));
  }
}

export async function activateNoteCacheScope(cacheScope: string) {
  if (hasPersistedBlock(cacheScope)) blockedScopes.add(cacheScope);
  if (activeScopes.has(cacheScope) && !blockedScopes.has(cacheScope)) return;
  const wasBlocked = blockedScopes.has(cacheScope);
  for (const previous of activeScopes) {
    if (previous !== cacheScope) await invalidateNoteSnapshots(previous, undefined, true, true);
  }
  activeScopes.clear();
  activeScopes.add(cacheScope);
  const db = await openDatabase();
  const transaction = db.transaction(STORE_NAME, "readwrite");
  const done = transactionDone(transaction);
  const store = transaction.objectStore(STORE_NAME);
  const key: IDBValidKey = [cacheScope, META_KEY];
  const current = await requestResult(store.get(key)) as Metadata | undefined;
  const clearOldSnapshots = wasBlocked || Boolean(current?.blocked);
  store.put({ cacheScope, workspaceId: META_KEY,
    generation: (current?.generation ?? 0) + (clearOldSnapshots ? 1 : 0), workspaceGenerations: {}, blocked: false } satisfies Metadata);
  if (clearOldSnapshots) {
    const cursorRequest = store.openCursor();
    await new Promise<void>((resolve, reject) => {
      cursorRequest.onerror = () => reject(cursorRequest.error ?? new Error("Unable to clear blocked note snapshots"));
      cursorRequest.onsuccess = () => {
        const cursor = cursorRequest.result;
        if (!cursor) { resolve(); return; }
        if (cursor.value.cacheScope === cacheScope && cursor.value.workspaceId !== META_KEY) cursor.delete();
        cursor.continue();
      };
    });
  }
  await done;
  blockedScopes.delete(cacheScope);
  setPersistedBlock(cacheScope, false);
}

export async function getNoteCacheGeneration(cacheScope: string, workspaceId: string): Promise<NoteCacheGeneration | null> {
  if (blockedScopes.has(cacheScope) || hasPersistedBlock(cacheScope)) return null;
  const db = await openDatabase();
  const transaction = db.transaction(STORE_NAME, "readonly");
  const done = transactionDone(transaction);
  const metadata = await requestResult(transaction.objectStore(STORE_NAME).get([cacheScope, META_KEY])) as Metadata | undefined;
  await done;
  if (metadata?.blocked) return null;
  return { scope: metadata?.generation ?? 0, workspace: metadata?.workspaceGenerations?.[workspaceId] ?? 0 };
}

export async function readFreshNoteSnapshot(cacheScope: string, workspaceId: string, now = Date.now()): Promise<Snapshot | null> {
  if (blockedScopes.has(cacheScope) || hasPersistedBlock(cacheScope)) return null;
  const db = await openDatabase();
  const transaction = db.transaction(STORE_NAME, "readonly");
  const done = transactionDone(transaction);
  const store = transaction.objectStore(STORE_NAME);
  const [scopeMetadata, snapshot] = await Promise.all([
    requestResult(store.get([cacheScope, META_KEY])) as Promise<Metadata | undefined>,
    requestResult(store.get([cacheScope, workspaceId])) as Promise<Snapshot | undefined>
  ]);
  await done;
  const age = snapshot && Number.isFinite(snapshot.syncedAt) ? now - snapshot.syncedAt : -1;
  if (scopeMetadata?.blocked || !snapshot || snapshot.generation.scope !== (scopeMetadata?.generation ?? 0)
    || snapshot.generation.workspace !== (scopeMetadata?.workspaceGenerations?.[workspaceId] ?? 0)
    || age < 0 || age >= NOTE_CACHE_TTL_MS || !Array.isArray(snapshot.notes)) return null;
  return snapshot;
}

export async function writeNoteSnapshot(cacheScope: string, workspaceId: string, notes: Note[], syncedAt: number, generation: NoteCacheGeneration) {
  if (blockedScopes.has(cacheScope) || hasPersistedBlock(cacheScope)) return false;
  const db = await openDatabase();
  const transaction = db.transaction(STORE_NAME, "readwrite");
  const done = transactionDone(transaction);
  const store = transaction.objectStore(STORE_NAME);
  const scopeMetadata = await requestResult(store.get([cacheScope, META_KEY])) as Metadata | undefined;
  if (scopeMetadata?.blocked || (scopeMetadata?.generation ?? 0) !== generation.scope
    || (scopeMetadata?.workspaceGenerations?.[workspaceId] ?? 0) !== generation.workspace) {
    transaction.abort();
    await done.catch(() => {});
    return false;
  }
  store.put({ cacheScope, workspaceId, notes, syncedAt, generation } satisfies Snapshot);
  await done;
  return true;
}

export async function invalidateNoteSnapshots(cacheScope: string, workspaceIds?: string[], all = false, block = false) {
  if (block) {
    blockedScopes.add(cacheScope);
    setPersistedBlock(cacheScope, true);
  }
  const message = { cacheScope, workspaceIds: all ? undefined : workspaceIds, loggedOut: block };
  notifyOtherTabs(message);
  const db = await openDatabase();
  const transaction = db.transaction(STORE_NAME, "readwrite");
  const done = transactionDone(transaction);
  const store = transaction.objectStore(STORE_NAME);
  const scopeMetadata = await requestResult(store.get([cacheScope, META_KEY])) as Metadata | undefined;
  const workspaceGenerations = all || block ? {} : { ...(scopeMetadata?.workspaceGenerations ?? {}) };
  if (!all && !block) {
    for (const workspaceId of new Set(workspaceIds ?? [])) workspaceGenerations[workspaceId] = (workspaceGenerations[workspaceId] ?? 0) + 1;
  }
  store.put({ cacheScope, workspaceId: META_KEY,
    generation: (scopeMetadata?.generation ?? 0) + (all || block ? 1 : 0), workspaceGenerations, blocked: block } satisfies Metadata);
  if (all) {
    const cursorRequest = store.openCursor();
    await new Promise<void>((resolve, reject) => {
      cursorRequest.onerror = () => reject(cursorRequest.error ?? new Error("Unable to clear note snapshots"));
      cursorRequest.onsuccess = () => {
        const cursor = cursorRequest.result;
        if (!cursor) { resolve(); return; }
        if (cursor.value.cacheScope === cacheScope && cursor.value.workspaceId !== META_KEY) cursor.delete();
        cursor.continue();
      };
    });
  } else {
    for (const workspaceId of new Set(workspaceIds ?? [])) {
      store.delete([cacheScope, workspaceId]);
    }
  }
  await done;
}

export async function clearActiveNoteCaches() {
  await Promise.all([...activeScopes].map((cacheScope) => invalidateNoteSnapshots(cacheScope, undefined, true, true)));
}
