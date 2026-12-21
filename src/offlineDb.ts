// ---------- Offline downloads (IndexedDB) ----------
// Explicitly downloaded surahs live in IndexedDB, not localStorage:
// a full download (114 surahs × Arabic + translations + Tafhimul Quran
// tafsir/tika + tajweed) is tens of megabytes, far beyond the ~5 MB
// localStorage quota. Two object stores: "surahs" holds the payloads,
// "meta" holds one light row per download (size + time) so the offline
// page can list everything without loading every surah's text.
// The reader checks IndexedDB first, so a downloaded surah opens with
// no network at all; localStorage stays only for small personal state
// (settings, places, queues) and the best-effort cache of opened surahs.
import { api, type ApiResponse } from "./api";

export type OfflineSurahData = ApiResponse<typeof api, "getSurah">;
export type OfflineTafsirData = ApiResponse<typeof api, "getTafsir">;
export type OfflineTajweedData = ApiResponse<typeof api, "getTajweed">;

export interface OfflineSurah {
  number: number;
  surah: OfflineSurahData;
  tafsir: OfflineTafsirData;
  tajweed: OfflineTajweedData;
}

export interface OfflineMeta {
  number: number;
  bytes: number;
  downloadedAt: number;
}

const DB_NAME = "quran-reader-offline";
const DB_VERSION = 1;

let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("IndexedDB is not available in this browser"));
      return;
    }
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains("surahs")) {
        db.createObjectStore("surahs", { keyPath: "number" });
      }
      if (!db.objectStoreNames.contains("meta")) {
        db.createObjectStore("meta", { keyPath: "number" });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB open failed"));
  });
  // A failed open must not poison every later attempt.
  dbPromise.catch(() => {
    dbPromise = null;
  });
  return dbPromise;
}

function requestToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB request failed"));
  });
}

function transactionDone(tx: IDBTransaction): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("IndexedDB transaction failed"));
    tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted"));
  });
}

/** Approximate stored size of a payload, for the "মোট সাইজ" display. */
export function payloadBytes(record: OfflineSurah): number {
  try {
    return new TextEncoder().encode(JSON.stringify(record)).length;
  } catch {
    return 0;
  }
}

export async function putOfflineSurah(record: OfflineSurah): Promise<OfflineMeta> {
  const db = await openDb();
  const meta: OfflineMeta = {
    number: record.number,
    bytes: payloadBytes(record),
    downloadedAt: Date.now(),
  };
  const tx = db.transaction(["surahs", "meta"], "readwrite");
  tx.objectStore("surahs").put(record);
  tx.objectStore("meta").put(meta);
  await transactionDone(tx);
  return meta;
}

export async function getOfflineSurah(number: number): Promise<OfflineSurah | null> {
  try {
    const db = await openDb();
    const tx = db.transaction("surahs", "readonly");
    const record = await requestToPromise(
      tx.objectStore("surahs").get(number) as IDBRequest<OfflineSurah | undefined>,
    );
    return record ?? null;
  } catch {
    return null;
  }
}

export async function listOfflineMeta(): Promise<OfflineMeta[]> {
  const db = await openDb();
  const tx = db.transaction("meta", "readonly");
  const rows = await requestToPromise(
    tx.objectStore("meta").getAll() as IDBRequest<OfflineMeta[]>,
  );
  return rows.sort((a, b) => a.number - b.number);
}

export async function deleteOfflineSurah(number: number): Promise<void> {
  const db = await openDb();
  const tx = db.transaction(["surahs", "meta"], "readwrite");
  tx.objectStore("surahs").delete(number);
  tx.objectStore("meta").delete(number);
  await transactionDone(tx);
}

export async function clearOfflineSurahs(): Promise<void> {
  const db = await openDb();
  const tx = db.transaction(["surahs", "meta"], "readwrite");
  tx.objectStore("surahs").clear();
  tx.objectStore("meta").clear();
  await transactionDone(tx);
}

let persistRequested = false;
/** Ask the browser not to evict the downloads under storage pressure. */
function requestPersistentStorage(): void {
  if (persistRequested) return;
  persistRequested = true;
  try {
    void navigator.storage?.persist?.().catch(() => undefined);
  } catch {
    // Best-effort only.
  }
}

/**
 * Download one surah in full — Arabic + translations, Tafhimul Quran
 * tafsir with its tika, and the tajweed colouring — and store it in
 * IndexedDB. Throws when the network or the store fails, so callers can
 * show exactly which surah did not come down.
 */
export async function downloadSurahOffline(number: number): Promise<OfflineMeta> {
  const [surah, tafsir, tajweed] = await Promise.all([
    api.getSurah({ surah: number }),
    api.getTafsir({ surah: number }),
    api.getTajweed({ surah: number }),
  ]);
  requestPersistentStorage();
  return putOfflineSurah({ number, surah, tafsir, tajweed });
}
