// Per-surah reading-place history: up to 3 saved places per surah,
// newest first. Tafsir mode saves the ayah number, Hifz mode saves the
// mushaf page number (+ the page's first ayah, so a saved page can be
// reopened exactly). The two modes keep SEPARATE histories and are
// never merged.
//
// Why a history at all: the reader auto-saves the ayah at the middle of
// the screen as you scroll, so scrolling back to the top used to
// overwrite the real reading place with ayah 1. With a history, the top
// becomes at most one entry and the real place stays in the list.
//
// A new entry is recorded only when the place is meaningfully far from
// the last saved one (a few ayahs away in tafsir mode, a different page
// in Hifz mode), so ordinary scrolling does not flood the list; when
// there are already 3, the oldest drops off. Jumping back to a place
// already in the list moves it to the front instead of duplicating it.

export interface PlaceHistoryEntry {
  ayah: number;
  updatedAt: number;
}

export interface HifzHistoryEntry {
  page: number;
  ayah: number;
  updatedAt: number;
}

export const PLACE_HISTORY_MAX = 3;
// Tafsir: a move counts as new only when it is at least this many
// ayahs from the last saved place. Smaller moves just update the
// newest entry in place, so steady reading tracks the current ayah
// without growing the list.
export const PLACE_HISTORY_MIN_AYAH_GAP = 3;

function cleanTafsir(list: PlaceHistoryEntry[]): PlaceHistoryEntry[] {
  const seen = new Set<number>();
  const out: PlaceHistoryEntry[] = [];
  for (const e of list) {
    if (!e || !Number.isFinite(e.ayah) || e.ayah < 1) continue;
    if (seen.has(e.ayah)) continue;
    seen.add(e.ayah);
    out.push({ ayah: e.ayah, updatedAt: Number.isFinite(e.updatedAt) ? e.updatedAt : 0 });
    if (out.length >= PLACE_HISTORY_MAX) break;
  }
  return out;
}

function cleanHifz(list: HifzHistoryEntry[]): HifzHistoryEntry[] {
  const seen = new Set<number>();
  const out: HifzHistoryEntry[] = [];
  for (const e of list) {
    if (!e || !Number.isFinite(e.page) || e.page < 1) continue;
    if (!Number.isFinite(e.ayah) || e.ayah < 1) continue;
    if (seen.has(e.page)) continue;
    seen.add(e.page);
    out.push({
      page: e.page,
      ayah: e.ayah,
      updatedAt: Number.isFinite(e.updatedAt) ? e.updatedAt : 0,
    });
    if (out.length >= PLACE_HISTORY_MAX) break;
  }
  return out;
}

/** Record a tafsir-mode place (ayah number) in the newest-first list. */
export function pushTafsirHistory(
  list: PlaceHistoryEntry[],
  ayah: number,
  now: number,
): PlaceHistoryEntry[] {
  const entry: PlaceHistoryEntry = { ayah, updatedAt: now };
  const deduped = (list ?? []).filter((e) => e && e.ayah !== ayah);
  if (deduped.length === 0) return [entry];
  const [last, ...rest] = deduped as [PlaceHistoryEntry, ...PlaceHistoryEntry[]];
  // Near the last saved place: update that entry in place instead of
  // adding a new one.
  if (Math.abs(ayah - last.ayah) < PLACE_HISTORY_MIN_AYAH_GAP) {
    return cleanTafsir([entry, ...rest]);
  }
  return cleanTafsir([entry, ...deduped]);
}

/** Record a Hifz-mode place (mushaf page + its first ayah). */
export function pushHifzHistory(
  list: HifzHistoryEntry[],
  page: number,
  ayah: number,
  now: number,
): HifzHistoryEntry[] {
  const entry: HifzHistoryEntry = { page, ayah, updatedAt: now };
  // A page already in the list is removed first, so re-saving it moves
  // it to the front instead of duplicating it.
  const deduped = (list ?? []).filter((e) => e && e.page !== page);
  return cleanHifz([entry, ...deduped]);
}

/** Validate a tafsir history read back from storage (Firestore/mirror). */
export function parseTafsirHistory(raw: unknown): PlaceHistoryEntry[] {
  if (!Array.isArray(raw)) return [];
  return cleanTafsir(
    raw.map((e) => {
      const r = e as Partial<PlaceHistoryEntry> | null;
      return {
        ayah: typeof r?.ayah === "number" ? r.ayah : NaN,
        updatedAt: typeof r?.updatedAt === "number" ? r.updatedAt : 0,
      };
    }),
  );
}

/** Validate a Hifz history read back from storage (Firestore/mirror). */
export function parseHifzHistory(raw: unknown): HifzHistoryEntry[] {
  if (!Array.isArray(raw)) return [];
  return cleanHifz(
    raw.map((e) => {
      const r = e as Partial<HifzHistoryEntry> | null;
      return {
        page: typeof r?.page === "number" ? r.page : NaN,
        ayah: typeof r?.ayah === "number" ? r.ayah : NaN,
        updatedAt: typeof r?.updatedAt === "number" ? r.updatedAt : 0,
      };
    }),
  );
}
