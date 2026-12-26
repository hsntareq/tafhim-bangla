// ---------- Offline downloads (IndexedDB) ----------
// Downloaded / auto-saved surahs live in IndexedDB, not localStorage:
// a full download (114 surahs × Arabic + translations + Tafhimul Quran
// tafsir/tika + tajweed + word meanings + mushaf pages) is tens of
// megabytes, far beyond the ~5 MB localStorage quota. Two object
// stores: "surahs" holds the payloads, "meta" holds one light row per
// download (size + time + completeness) so the offline page can list
// everything without loading every surah's text.
//
// A record may be partial (e.g. the surah text arrived but the tafsir
// fetch failed, or the reader auto-saved what it had loaded so far):
// partial records still open offline with whatever they carry, and the
// background downloader completes them later. Merging never downgrades
// a stored part to nothing, and a complete tafsir is never replaced by
// an incomplete one.
import { api, type ApiResponse } from "./api";

export type OfflineSurahData = ApiResponse<typeof api, "getSurah">;
export type OfflineTafsirData = ApiResponse<typeof api, "getTafsir">;
export type OfflineTajweedData = ApiResponse<typeof api, "getTajweed">;
export type OfflineWordsData = ApiResponse<typeof api, "getWordMeanings">;
export type OfflinePagesData = ApiResponse<typeof api, "getMushafPages">;

export interface OfflineSurah {
  number: number;
  surah: OfflineSurahData;
  tafsir: OfflineTafsirData | null;
  tajweed: OfflineTajweedData | null;
  words?: OfflineWordsData | null;
  pages?: OfflinePagesData | null;
}

export interface OfflineMeta {
  number: number;
  bytes: number;
  downloadedAt: number;
  // True only when every part is on the device: surah text, complete
  // tafsir (translation + tika), tajweed, word meanings, mushaf pages.
  // Older meta rows have no flag — treated as incomplete so the
  // background downloader verifies/completes them once.
  complete?: boolean;
}

/**
 * Is this tafsir payload whole? The bundled tafsir JSON sometimes
 * carries a surah with empty translations and no tika at all (৬০/৬১
 * do), and others with translations but no tika (৪, ১১, ১৫, ১৬, ২৯,
 * ৩৭, ৪৯) — those must not be trusted as "downloaded". There is no
 * version field on the local data (unlike the hosted app's repaired
 * payloads), so completeness is judged on the content itself: every
 * ayah translated, and at least one tika present.
 */
export function tafsirIsComplete(
  tafsir: OfflineTafsirData | null | undefined,
): boolean {
  if (!tafsir) return false;
  if (tafsir.ayahs.length === 0) return false;
  let notes = 0;
  for (const a of tafsir.ayahs) {
    if (!a.translation.trim()) return false;
    notes += a.notes.filter((n) => n.noteNo > 0).length;
  }
  return notes > 0;
}

export function offlineIsComplete(record: OfflineSurah): boolean {
  return (
    tafsirIsComplete(record.tafsir) &&
    !!record.tajweed &&
    !!record.words &&
    !!record.pages
  );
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
    complete: offlineIsComplete(record),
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
export function requestPersistentStorage(): void {
  if (persistRequested) return;
  persistRequested = true;
  try {
    void navigator.storage?.persist?.().catch(() => undefined);
  } catch {
    // Best-effort only.
  }
}

/**
 * Merge freshly loaded parts into the stored record for one surah and
 * save it. Used by the reader's auto-save (whatever has loaded so far)
 * and by explicit/background downloads. A part that is missing now
 * keeps its stored value; an incomplete tafsir never replaces a
 * complete one. Returns the meta row, or null when there is no surah
 * text to store at all.
 */
export async function mergeOfflineSurah(parts: {
  number: number;
  surah?: OfflineSurahData | null;
  tafsir?: OfflineTafsirData | null;
  tajweed?: OfflineTajweedData | null;
  words?: OfflineWordsData | null;
  pages?: OfflinePagesData | null;
}): Promise<OfflineMeta | null> {
  const existing = await getOfflineSurah(parts.number);
  const surah = parts.surah ?? existing?.surah ?? null;
  if (!surah) return null;
  const tafsir =
    parts.tafsir && (tafsirIsComplete(parts.tafsir) || !tafsirIsComplete(existing?.tafsir))
      ? parts.tafsir
      : (existing?.tafsir ?? parts.tafsir ?? null);
  const record: OfflineSurah = {
    number: parts.number,
    surah,
    tafsir,
    tajweed: parts.tajweed ?? existing?.tajweed ?? null,
    words: parts.words ?? existing?.words ?? null,
    pages: parts.pages ?? existing?.pages ?? null,
  };
  requestPersistentStorage();
  return putOfflineSurah(record);
}

/**
 * Download one surah in full — Arabic + translations, Tafhimul Quran
 * tafsir with its tika, tajweed colouring, word-by-word meanings and
 * mushaf pages — and store it in IndexedDB. Each part is fetched
 * independently: one part failing (a slow tafsir source, say) no
 * longer kills the whole download; what arrived is saved and the
 * returned meta says whether the record is complete. Throws only when
 * even the surah text could not be fetched and nothing is stored.
 */
export async function downloadSurahOffline(number: number): Promise<OfflineMeta> {
  const [surah, tafsir, tajweed, words, pages] = await Promise.allSettled([
    api.getSurah({ surah: number }),
    api.getTafsir({ surah: number }),
    api.getTajweed({ surah: number }),
    api.getWordMeanings({ surah: number }),
    api.getMushafPages({ surah: number }),
  ]);
  const value = <T,>(r: PromiseSettledResult<T>): T | null =>
    r.status === "fulfilled" ? r.value : null;
  const meta = await mergeOfflineSurah({
    number,
    surah: value(surah),
    tafsir: value(tafsir),
    tajweed: value(tajweed),
    words: value(words),
    pages: value(pages),
  });
  if (!meta) {
    throw surah.status === "rejected"
      ? surah.reason
      : new Error(`Surah ${number} could not be downloaded`);
  }
  return meta;
}
