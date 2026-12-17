import type { Message } from '../types/message';

interface CacheRecord {
  conversationId: string;
  messages: Message[];
  updatedAt: number;
}

const DB_NAME = 'khn-chat-cache';
const DB_VERSION = 1;
const STORE_NAME = 'messages';
const MAX_CACHED_CONVERSATIONS = 25;
const STORAGE_KEY_PREFIX = 'khn-chat:message-cache:';

const memoryCache = new Map<string, Message[]>();
const writeQueues = new Map<string, Promise<unknown>>();
let databasePromise: Promise<IDBDatabase | null> | null = null;

function openDatabase(): Promise<IDBDatabase | null> {
  if (databasePromise) return databasePromise;

  databasePromise = new Promise((resolve) => {
    if (typeof indexedDB === 'undefined') {
      resolve(null);
      return;
    }

    let settled = false;
    const finish = (db: IDBDatabase | null) => {
      if (settled) return;
      settled = true;
      resolve(db);
    };

    try {
      const request = indexedDB.open(DB_NAME, DB_VERSION);

      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          const store = db.createObjectStore(STORE_NAME, { keyPath: 'conversationId' });
          store.createIndex('updatedAt', 'updatedAt');
        }
      };
      request.onsuccess = () => finish(request.result);
      request.onerror = () => finish(null);
      request.onblocked = () => finish(null);
    } catch {
      finish(null);
    }
  });

  return databasePromise;
}

function requestToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'));
  });
}

function transactionToPromise(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error('IndexedDB transaction failed'));
    transaction.onabort = () => reject(transaction.error ?? new Error('IndexedDB transaction aborted'));
  });
}

function getStorageKey(conversationId: string) {
  return `${STORAGE_KEY_PREFIX}${conversationId}`;
}

function readLocalStorage(conversationId: string): Message[] | null {
  try {
    const raw = window.localStorage.getItem(getStorageKey(conversationId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<CacheRecord>;
    return Array.isArray(parsed.messages) ? parsed.messages : null;
  } catch {
    return null;
  }
}

function writeLocalStorage(conversationId: string, messages: Message[]) {
  try {
    window.localStorage.setItem(
      getStorageKey(conversationId),
      JSON.stringify({ conversationId, messages, updatedAt: Date.now() }),
    );
    pruneLocalStorage();
  } catch {
    return;
  }
}

function pruneLocalStorage() {
  try {
    const entries: { key: string; updatedAt: number }[] = [];

    for (let index = 0; index < window.localStorage.length; index += 1) {
      const key = window.localStorage.key(index);
      if (!key?.startsWith(STORAGE_KEY_PREFIX)) continue;

      let updatedAt = 0;
      try {
        const parsed = JSON.parse(window.localStorage.getItem(key) ?? '') as Partial<CacheRecord>;
        updatedAt = typeof parsed.updatedAt === 'number' ? parsed.updatedAt : 0;
      } catch {
        updatedAt = 0;
      }
      entries.push({ key, updatedAt });
    }

    if (entries.length <= MAX_CACHED_CONVERSATIONS) return;
    entries.sort((a, b) => a.updatedAt - b.updatedAt);
    for (const entry of entries.slice(0, entries.length - MAX_CACHED_CONVERSATIONS)) {
      window.localStorage.removeItem(entry.key);
    }
  } catch {
    return;
  }
}

async function readPersistedMessages(conversationId: string): Promise<Message[] | null> {
  const db = await openDatabase();

  if (db) {
    try {
      const transaction = db.transaction(STORE_NAME, 'readonly');
      const record = (await requestToPromise(
        transaction.objectStore(STORE_NAME).get(conversationId),
      )) as CacheRecord | undefined;
      if (record && Array.isArray(record.messages)) {
        return record.messages;
      }
      return null;
    } catch {
      return readLocalStorage(conversationId);
    }
  }

  return readLocalStorage(conversationId);
}

async function pruneIndexedDb(db: IDBDatabase) {
  const transaction = db.transaction(STORE_NAME, 'readwrite');
  const store = transaction.objectStore(STORE_NAME);
  const count = await requestToPromise(store.count());
  const excess = count - MAX_CACHED_CONVERSATIONS;

  if (excess > 0) {
    const index = store.index('updatedAt');
    let deleted = 0;
    await new Promise<void>((resolve, reject) => {
      const cursorRequest = index.openCursor();
      cursorRequest.onsuccess = () => {
        const cursor = cursorRequest.result;
        if (!cursor || deleted >= excess) {
          resolve();
          return;
        }
        cursor.delete();
        deleted += 1;
        cursor.continue();
      };
      cursorRequest.onerror = () => reject(cursorRequest.error);
    });
  }

  await transactionToPromise(transaction);
}

async function writePersistedMessages(conversationId: string, messages: Message[]) {
  const db = await openDatabase();

  if (db) {
    try {
      const transaction = db.transaction(STORE_NAME, 'readwrite');
      const record: CacheRecord = { conversationId, messages, updatedAt: Date.now() };
      transaction.objectStore(STORE_NAME).put(record);
      await transactionToPromise(transaction);
      await pruneIndexedDb(db);
      return;
    } catch {
      writeLocalStorage(conversationId, messages);
      return;
    }
  }

  writeLocalStorage(conversationId, messages);
}

function enqueueWrite<T>(conversationId: string, task: () => Promise<T>): Promise<T> {
  const previous = writeQueues.get(conversationId) ?? Promise.resolve();
  const next = previous.catch(() => {}).then(task);
  writeQueues.set(conversationId, next);
  void next.finally(() => {
    if (writeQueues.get(conversationId) === next) {
      writeQueues.delete(conversationId);
    }
  }).catch(() => {});
  return next;
}

async function readCachedMessages(conversationId: string): Promise<Message[] | null> {
  if (memoryCache.has(conversationId)) {
    return memoryCache.get(conversationId) ?? null;
  }

  const persisted = await readPersistedMessages(conversationId);
  if (persisted) {
    memoryCache.set(conversationId, persisted);
    return persisted;
  }

  return null;
}

export function mergeMessages(existing: Message[], incoming: Message[]): Message[] {
  const byId = new Map<string, Message>();

  for (const message of existing) {
    byId.set(message.id, message);
  }
  for (const message of incoming) {
    byId.set(message.id, message);
  }

  return [...byId.values()].sort((a, b) => a.timestamp - b.timestamp);
}

export async function getCachedMessages(conversationId: string): Promise<Message[] | null> {
  const pendingWrite = writeQueues.get(conversationId);
  if (pendingWrite) {
    await pendingWrite.catch(() => {});
  }

  return readCachedMessages(conversationId);
}

export function mergeCachedMessages(
  conversationId: string,
  messages: Message[],
): Promise<Message[]> {
  return enqueueWrite(conversationId, async () => {
    const cached = (await readCachedMessages(conversationId)) ?? [];
    const merged = mergeMessages(cached, messages);
    memoryCache.set(conversationId, merged);
    await writePersistedMessages(conversationId, merged);
    return merged;
  });
}

export function appendCachedMessage(
  conversationId: string,
  message: Message,
): Promise<Message[]> {
  return mergeCachedMessages(conversationId, [message]);
}
