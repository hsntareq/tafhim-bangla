import {
useCallback,
useEffect,
useLayoutEffect,
useMemo,
useRef,
useState,
type CSSProperties,
type PointerEvent as ReactPointerEvent,
type ReactNode,
} from "react";
import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, RECITERS, RECITER_IDS, type ApiResponse, type AyahAudioData, type WordMeaningsData } from "./api";
import {
  signInWithGoogle,
  signOutUser,
  useFirebaseViewer as useSpaceViewer,
} from "./firebase";
// Real same-origin manifest file (bundled as an asset), not a blob:
// Chrome only offers desktop install for a manifest it can fetch,
// with a start_url/scope that resolve against the manifest's own URL
// (assets/ -> ../ is the app root) and fetchable 192/512 icons.
import manifestUrl from "./assets/manifest.webmanifest";
import {
MAKHRAJ_EXAMPLES,
TAJWEED_EXAMPLES,
type TajweedExample,
} from "./tajweedExamples";
import { ALL_DUAS } from "./allDuas";
import {
DEFAULT_MINIMAL_COLOR,
MINIMAL_DARK_PRESETS,
MINIMAL_LIGHT_PRESETS,
isDarkColor,
isHexColor,
minimalColorPalette,
} from "./minimalColor";
import {
pushHifzHistory,
pushTafsirHistory,
type HifzHistoryEntry,
type PlaceHistoryEntry,
} from "./placeHistory";
import {
bengaliSurahName,
parseReferences,
type TikaRef,
} from "./tikaRefs";
import {
  clearOfflineSurahs,
  deleteOfflineSurah,
  downloadSurahOffline,
  getOfflineSurah,
  listOfflineMeta,
  mergeOfflineSurah,
  requestPersistentStorage,
  tafsirIsComplete,
  type OfflineMeta,
  type OfflinePagesData,
  type OfflineTajweedData,
  type OfflineWordsData,
} from "./offlineDb";

type Home = ApiResponse<typeof api, "getHome">;
type SurahMeta = Home["surahs"][number];
type Settings = Home["settings"];
type SurahData = ApiResponse<typeof api, "getSurah">;
type TafsirData = ApiResponse<typeof api, "getTafsir">;
type SavedNote = Home["savedNotes"][number];
type Category = Home["categories"][number];
type MemorizeItem = Home["memorize"][number];
type Tab = "read" | "tika" | "memorize" | "categories" | "tajweed" | "offline";
interface NoteTarget {
  surah: number;
  ayah: number;
  noteNo: number;
  text: string;
}

// ---------- Bengali / Arabic numerals ----------
const BN_DIGITS = "০১২৩৪৫৬৭৮৯";
const AR_DIGITS = "٠١٢٣٤٥٦٧٨٩";
export const bn = (n: number | string): string =>
  String(n).replace(/[0-9]/g, (d) => BN_DIGITS[Number(d)] ?? d);
const arNum = (n: number): string =>
  String(n).replace(/[0-9]/g, (d) => AR_DIGITS[Number(d)] ?? d);
const fromBn = (s: string): number =>
  Number(s.replace(/[০-৯]/g, (d) => String(BN_DIGITS.indexOf(d))));

function relativeTime(iso: string): string {
  const diff = Date.now() - new Date(iso).getTime();
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return "এইমাত্র";
  if (mins < 60) return `${bn(mins)} মিনিট আগে`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${bn(hours)} ঘণ্টা আগে`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${bn(days)} দিন আগে`;
  return new Date(iso).toLocaleDateString("bn-BD");
}

// ---------- Offline cache (localStorage) ----------
// Every surah/tafsir opened is cached on the phone, so it can be re-read
// offline. Saved places are mirrored locally and queued if a save happens
// while offline, then synced when the connection returns.
const CACHE_PREFIX = "qr1:";
// Personal cache (history mirror, saved tika, settings, queued saves) is
// namespaced per user, so on a shared device one user's history never shows
// as another's. Quran/tafsir text cache is shared content, not personal.
let cacheScope = "guest";
let cacheScopeIsOwner = false;
function setCacheScope(scope: string, isOwner: boolean): void {
  cacheScope = scope;
  cacheScopeIsOwner = isOwner;
}
const PERSONAL_KEYS = ["home", "places", "covered", "pending", "pendingClears", "pendingOps", "settings"];
function isPersonalKey(key: string): boolean {
  return PERSONAL_KEYS.includes(key) || key.startsWith("noteScroll:");
}
function cacheKey(key: string): string {
  return isPersonalKey(key) ? `${CACHE_PREFIX}${cacheScope}:${key}` : CACHE_PREFIX + key;
}
function cacheGet<T>(key: string): T | null {
  try {
    let raw = localStorage.getItem(cacheKey(key));
    // The owner's pre-per-user cache lived unscoped; keep reading it once.
    if (!raw && cacheScopeIsOwner && isPersonalKey(key)) {
      raw = localStorage.getItem(CACHE_PREFIX + key);
    }
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}
function cacheSet(key: string, value: unknown): void {
  try {
    localStorage.setItem(cacheKey(key), JSON.stringify(value));
  } catch {
    // Quota full: evict cached surah/tafsir payloads (oldest keys first) and retry once.
    try {
      const keys = Object.keys(localStorage).filter(
        (k) => k.startsWith(CACHE_PREFIX + "surah:") || k.startsWith(CACHE_PREFIX + "tafsir:"),
      );
      for (const k of keys.slice(0, Math.ceil(keys.length / 2))) localStorage.removeItem(k);
      localStorage.setItem(cacheKey(key), JSON.stringify(value));
    } catch {
      // Offline cache is best-effort; reading online still works.
    }
  }
}

function cacheRemove(key: string): void {
  try {
    localStorage.removeItem(cacheKey(key));
  } catch {
    // Best-effort.
  }
}

// Downloaded surahs themselves live in IndexedDB (see offlineDb.ts — the
// full Quran with tafsir is far beyond the localStorage quota). Only the
// light list of downloaded numbers is mirrored here, so Home and the
// reader can show "অফলাইনে আছে" instantly; every download/delete keeps
// the mirror in step, and the offline page reconciles it with IndexedDB.
function markDownloaded(number: number, on: boolean): void {
  const list = cacheGet<number[]>("downloaded") ?? [];
  const next = on
    ? [...new Set([...list, number])].sort((a, b) => a - b)
    : list.filter((n) => n !== number);
  cacheSet("downloaded", next);
  // Home/reader/offline views listen so auto-downloaded surahs show
  // their অফলাইনে আছে mark without a reload.
  try {
    window.dispatchEvent(new CustomEvent("qr-downloaded", { detail: { number, on } }));
  } catch {
    // Non-browser context; the mirror is still saved.
  }
}

/** Background auto-download pause flag (device-level, like downloads). */
const AUTO_DOWNLOAD_PAUSED_KEY = "qr1:autoDownloadPaused";
function autoDownloadPaused(): boolean {
  try {
    return localStorage.getItem(AUTO_DOWNLOAD_PAUSED_KEY) === "1";
  } catch {
    return false;
  }
}
function setAutoDownloadPaused(paused: boolean): void {
  try {
    if (paused) localStorage.setItem(AUTO_DOWNLOAD_PAUSED_KEY, "1");
    else localStorage.removeItem(AUTO_DOWNLOAD_PAUSED_KEY);
  } catch {
    // Best-effort.
  }
  try {
    window.dispatchEvent(new CustomEvent("qr-auto-download", { detail: { paused } }));
  } catch {
    // Ignore.
  }
}

/**
 * Downloads made before IndexedDB sat in localStorage. Move any whose
 * payloads are still there into IndexedDB, drop mirror entries whose
 * payload was evicted, and return the true IndexedDB list.
 */
async function loadOfflineMeta(): Promise<OfflineMeta[]> {
  let metas = await listOfflineMeta();
  const have = new Set(metas.map((m) => m.number));
  for (const n of cacheGet<number[]>("downloaded") ?? []) {
    if (have.has(n)) continue;
    const surah = cacheGet<SurahData>(`surah:${n}`);
    if (!surah) continue;
    // Even a partial set moves over; the background downloader
    // completes whatever is missing or stale.
    await mergeOfflineSurah({
      number: n,
      surah,
      tafsir: cacheGet<TafsirData>(`tafsir:${n}`),
      tajweed: cacheGet<OfflineTajweedData>(`tajweed:${n}`),
      words: cacheGet<OfflineWordsData>(`words:${n}`),
      pages: cacheGet<OfflinePagesData>(`pages:${n}`),
    });
  }
  metas = await listOfflineMeta();
  cacheSet("downloaded", metas.map((m) => m.number));
  return metas;
}

// ---------- Offline-first surah data ----------
// Every surah opened is saved on the device (IndexedDB) automatically,
// so it reopens seamlessly offline. These loaders are the one path
// reader / tika references / memorize / topics all share: device copy
// first, network only for what is missing or known-stale, and whatever
// the network returns is merged back into the device copy.
async function fetchSurahData(surah: number): Promise<SurahData> {
  const offline = await getOfflineSurah(surah);
  if (offline) return offline.surah;
  try {
    const data = await api.getSurah({ surah });
    cacheSet(`surah:${surah}`, data);
    void mergeOfflineSurah({ number: surah, surah: data }).then((meta) => {
      if (meta) markDownloaded(surah, true);
    });
    return data;
  } catch (e) {
    const cached = cacheGet<SurahData>(`surah:${surah}`);
    if (cached) return cached;
    throw e;
  }
}

async function fetchTafsirData(surah: number): Promise<TafsirData> {
  const offline = await getOfflineSurah(surah);
  // A complete device tafsir opens with no network. An incomplete one
  // (empty translations / missing tika — সূরা ৬০/৬১ were saved that
  // way) is refetched while online so a better copy reaches this
  // device; offline it is still shown as-is.
  if (offline?.tafsir && tafsirIsComplete(offline.tafsir)) return offline.tafsir;
  try {
    const data = await api.getTafsir({ surah });
    cacheSet(`tafsir:${surah}`, data);
    void mergeOfflineSurah({ number: surah, tafsir: data }).then((meta) => {
      if (meta) markDownloaded(surah, true);
    });
    return data;
  } catch (e) {
    if (offline?.tafsir) return offline.tafsir;
    const cached = cacheGet<TafsirData>(`tafsir:${surah}`);
    if (cached) return cached;
    throw e;
  }
}

async function fetchTajweedData(surah: number): Promise<OfflineTajweedData> {
  const offline = await getOfflineSurah(surah);
  if (offline?.tajweed) return offline.tajweed;
  try {
    const data = await api.getTajweed({ surah });
    cacheSet(`tajweed:${surah}`, data);
    void mergeOfflineSurah({ number: surah, tajweed: data });
    return data;
  } catch (e) {
    const cached = cacheGet<OfflineTajweedData>(`tajweed:${surah}`);
    if (cached) return cached;
    throw e;
  }
}

async function fetchWordsData(surah: number): Promise<OfflineWordsData> {
  const offline = await getOfflineSurah(surah);
  if (offline?.words) return offline.words;
  try {
    const data = await api.getWordMeanings({ surah });
    cacheSet(`words:${surah}`, data);
    void mergeOfflineSurah({ number: surah, words: data });
    return data;
  } catch (e) {
    const cached = cacheGet<OfflineWordsData>(`words:${surah}`);
    if (cached) return cached;
    throw e;
  }
}

async function fetchPagesData(surah: number): Promise<OfflinePagesData> {
  const offline = await getOfflineSurah(surah);
  if (offline?.pages) return offline.pages;
  try {
    const data = await api.getMushafPages({ surah });
    cacheSet(`pages:${surah}`, data);
    void mergeOfflineSurah({ number: surah, pages: data });
    return data;
  } catch (e) {
    const cached = cacheGet<OfflinePagesData>(`pages:${surah}`);
    if (cached) return cached;
    throw e;
  }
}

interface PendingPlace {
  surah: number;
  ayah: number;
  // Hifz-mode places also carry the mushaf page, so the queued sync
  // records the page in the Hifz history instead of the tafsir one.
  page?: number;
}
function queuePlace(p: PendingPlace): void {
  const queue = cacheGet<PendingPlace[]>("pending") ?? [];
  const next = [...queue.filter((q) => q.surah !== p.surah), p];
  cacheSet("pending", next);
  // A fresh saved place cancels any queued removal of that surah.
  const clears = cacheGet<number[]>("pendingClears") ?? [];
  if (clears.includes(p.surah)) {
    cacheSet("pendingClears", clears.filter((s) => s !== p.surah));
  }
}
interface PendingOp {
  action: string;
  args: unknown;
}
function queueOp(action: string, args: unknown): void {
  const queue = cacheGet<PendingOp[]>("pendingOps") ?? [];
  // Settings are a full snapshot each time; only the newest needs syncing.
  let kept = action === "saveSettings" ? queue.filter((q) => q.action !== "saveSettings") : queue;
  if (action === "setCovered") {
    // One queued cover per surah — the NEWEST one. A force tap after
    // scrolling back moves the cover back, so an older queued forward
    // cover must never overwrite it when the queue finally syncs.
    const a = args as { surah?: number; ayah?: number };
    kept = kept.filter(
      (q) => !(q.action === "setCovered" && (q.args as { surah?: number })?.surah === a.surah),
    );
  }
  cacheSet("pendingOps", [...kept, { action, args }]);
}
/** How many local changes are still waiting to sync online. */
function pendingCount(): number {
  return (
    (cacheGet<PendingOp[]>("pendingOps") ?? []).length +
    (cacheGet<number[]>("pendingClears") ?? []).length +
    (cacheGet<PendingPlace[]>("pending") ?? []).length
  );
}
/**
 * A category created offline carries a temporary negative id until it syncs.
 * If it is deleted before syncing, drop its queued creation (and unlink any
 * queued filing under it) so it does not resurrect online.
 */
function purgeQueuedCategory(tempId: number): void {
  const queue = cacheGet<PendingOp[]>("pendingOps") ?? [];
  const next = queue
    .filter((op) => {
      const args = op.args as { tempId?: number; id?: number } | null;
      if (op.action === "createCategory" && args?.tempId === tempId) return false;
      if (
        (op.action === "renameCategory" || op.action === "deleteCategory") &&
        args?.id === tempId
      )
        return false;
      return true;
    })
    .map((op) => {
      const args = op.args as { categoryId?: number | null } | null;
      return args?.categoryId === tempId
        ? { ...op, args: { ...args, categoryId: null } }
        : op;
    });
  cacheSet("pendingOps", next);
}
/** Point a queued offline category creation at its newest name. */
function renameQueuedCategory(tempId: number, name: string): boolean {
  const queue = cacheGet<PendingOp[]>("pendingOps") ?? [];
  let found = false;
  const next = queue.map((op) => {
    const args = op.args as { tempId?: number; name?: string } | null;
    if (op.action === "createCategory" && args?.tempId === tempId) {
      found = true;
      return { ...op, args: { ...args, name } };
    }
    return op;
  });
  if (found) cacheSet("pendingOps", next);
  return found;
}
async function runAction(action: string, args: unknown): Promise<unknown> {
  const fn = (api as unknown as Record<string, (a: unknown) => Promise<unknown>>)[action];
  if (!fn) throw new Error(`Unknown action ${action}`);
  return fn(args);
}

// Everything is saved on this device first (localStorage mirrors + queues
// above); when online, flushPending syncs the queues to the account.
// One flush at a time, however many triggers fire (online event, focus,
// manual "sync now", app open).
let flushInFlight: Promise<void> | null = null;
function flushPending(): Promise<void> {
  if (!flushInFlight) {
    flushInFlight = doFlushPending().finally(() => {
      flushInFlight = null;
    });
  }
  return flushInFlight;
}

async function doFlushPending(): Promise<void> {
  const ops = cacheGet<PendingOp[]>("pendingOps") ?? [];
  if (ops.length > 0) {
    const remainingOps: PendingOp[] = [];
    // Temporary (offline) category id -> real server id, learned as queued
    // creations sync; later queued ops and the local home mirror are
    // re-pointed at the real id.
    const remap = new Map<number, number>();
    const applyRemap = (args: unknown): unknown => {
      if (!args || typeof args !== "object") return args;
      const a = { ...(args as Record<string, unknown>) };
      if (typeof a.categoryId === "number" && remap.has(a.categoryId)) {
        a.categoryId = remap.get(a.categoryId);
      }
      if (typeof a.id === "number" && remap.has(a.id)) a.id = remap.get(a.id);
      return a;
    };
    for (const op of ops) {
      const args = applyRemap(op.args) as { tempId?: number; name?: string };
      try {
        if (op.action === "createCategory") {
          const category = await api.createCategory({ name: args.name ?? "" });
          if (typeof args.tempId === "number") remap.set(args.tempId, category.id);
        } else {
          await runAction(op.action, args);
        }
      } catch {
        remainingOps.push({ action: op.action, args });
      }
    }
    cacheSet("pendingOps", remainingOps);
    if (remap.size > 0) {
      const cached = cacheGet<Home>("home");
      if (cached) {
        cacheSet("home", {
          ...cached,
          categories: cached.categories.map((c) =>
            remap.has(c.id) ? { ...c, id: remap.get(c.id) ?? c.id } : c,
          ),
          savedNotes: cached.savedNotes.map((n) =>
            n.categoryId !== null && remap.has(n.categoryId)
              ? { ...n, categoryId: remap.get(n.categoryId) ?? n.categoryId }
              : n,
          ),
          memorize: cached.memorize.map((i) =>
            i.categoryId !== null && remap.has(i.categoryId)
              ? { ...i, categoryId: remap.get(i.categoryId) ?? i.categoryId }
              : i,
          ),
        });
      }
    }
  }
  const clears = cacheGet<number[]>("pendingClears") ?? [];
  if (clears.length > 0) {
    const remainingClears: number[] = [];
    for (const surah of clears) {
      try {
        await api.clearPlace({ surah });
      } catch {
        remainingClears.push(surah);
      }
    }
    cacheSet("pendingClears", remainingClears);
  }
  const queue = cacheGet<PendingPlace[]>("pending") ?? [];
  if (queue.length === 0) return;
  const remaining: PendingPlace[] = [];
  for (const p of queue) {
    try {
      if (p.page !== undefined) {
        await api.saveHifzPlace({ surah: p.surah, page: p.page, ayah: p.ayah });
      } else {
        await api.savePlace(p);
      }
    } catch {
      remaining.push(p);
    }
  }
  cacheSet("pending", remaining);
}

function mirrorPlace(surah: number, ayah: number): void {
  const mirror = cacheGet<Record<string, number>>("places") ?? {};
  mirror[String(surah)] = ayah;
  cacheSet("places", mirror);
}
function mirroredPlace(surah: number): number | null {
  const mirror = cacheGet<Record<string, number>>("places") ?? {};
  return mirror[String(surah)] ?? null;
}

// কভার mirror — how far the reader has covered in each surah. Same
// nature as the last-read mirror above: reading forward advances both
// together; scrolling back moves only last-read, and the cover moves
// back only on a force tap of its tag. Each entry carries when it was
// set, so a newer forced-back cover on this device is never undone by
// an older home value (and vice versa). Older mirrors stored a
// bare ayah number — read as timestamp 0.
type CoveredMirrorEntry = number | { ayah: number; at: number };
function coveredMirror(): Record<string, CoveredMirrorEntry> {
  return cacheGet<Record<string, CoveredMirrorEntry>>("covered") ?? {};
}
function mirrorCovered(surah: number, ayah: number, at: number = Date.now()): void {
  const mirror = coveredMirror();
  mirror[String(surah)] = { ayah, at };
  cacheSet("covered", mirror);
}
function mirroredCovered(surah: number): number | null {
  const entry = coveredMirror()[String(surah)];
  if (entry === undefined) return null;
  return typeof entry === "number" ? entry : entry.ayah;
}
function mirroredCoveredAt(surah: number): number {
  const entry = coveredMirror()[String(surah)];
  if (entry === undefined || typeof entry === "number") return 0;
  return entry.at ?? 0;
}
function clearMirroredCovered(surah: number): void {
  const mirror = coveredMirror();
  delete mirror[String(surah)];
  cacheSet("covered", mirror);
}

// Is a computed CSS colour dark? Handles the rgb()/rgba() strings
// getComputedStyle returns as well as hex. Used by the safe-area theme
// effect: the status-bar style follows the header colour, the page
// colour-scheme follows the background colour.
function cssColorIsDark(value: string): boolean {
  const v = (value || "").trim();
  const rgb = v.match(/rgba?\(([^)]+)\)/);
  let r = 0;
  let g = 0;
  let b = 0;
  if (rgb) {
    const parts = rgb[1]?.split(",").map((x) => Number(x.trim())) ?? [];
    [r, g, b] = [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0];
  } else {
    let hex = v.replace("#", "");
    if (hex.length === 3) hex = hex.split("").map((c) => c + c).join("");
    const n = parseInt(hex, 16);
    if (!Number.isFinite(n) || hex.length !== 6) return false;
    r = (n >> 16) & 255;
    g = (n >> 8) & 255;
    b = n & 255;
  }
  const f = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b) < 0.5;
}

// ---------- Icons (inline, stroke style) ----------
function Icon({ d, size = 20 }: { d: string; size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={d} />
    </svg>
  );
}
const I = {
  back: "M19 12H5m7-7-7 7 7 7",
  search: "M11 5a6 6 0 1 0 0 12 6 6 0 0 0 0-12Zm10 16-4.3-4.3",
  bookmark: "M6 3h12v18l-6-4.5L6 21z",
  sliders: "M4 7h10M18 7h2M4 17h4M12 17h8M16 4v6M10 14v6",
  chevD: "m6 9 6 6 6-6",
  chevL: "m15 6-6 6 6 6",
  chevR: "m9 6 6 6-6 6",
  x: "M6 6l12 12M18 6L6 18",
  check: "m4 12.5 5 5L20 6.5",
  download: "M12 4v11m0 0 4-4m-4 4-4-4M5 20h14",
  book: "M4 19.5A2.5 2.5 0 0 1 6.5 17H20V4a2 2 0 0 0-2-2H6.5A2.5 2.5 0 0 0 4 4.5zM4 19.5A2.5 2.5 0 0 0 6.5 22H20v-5",
  moon: "M20 13.5A8.5 8.5 0 1 1 10.5 4a7 7 0 0 0 9.5 9.5z",
  sun: "M12 17a5 5 0 1 0 0-10 5 5 0 0 0 0 10Zm0-14v2m0 14v2M2 12h2m16 0h2M4.9 4.9l1.4 1.4m11.4 11.4 1.4 1.4m0-14.2-1.4 1.4M6.3 17.7l-1.4 1.4",
  pin: "M12 21s-7-5.5-7-11a7 7 0 0 1 14 0c0 5.5-7 11-7 11Zm0-8.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5z",
  wifiOff: "M3 3l18 18M8.5 16.5a5 5 0 0 1 7 0M5 12.9a10 10 0 0 1 3.2-2.2m7.6 0a10 10 0 0 1 3.2 2.2M12 20h.01",
  trash: "M4 7h16M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2m3 0-1 13a1 1 0 0 1-1 1H8a1 1 0 0 1-1-1L6 7m4 4v6m4-6v6",
  undo: "M9 14 4 9l5-5M4 9h9a7 7 0 0 1 0 14h-3",
  grad: "M12 4 2 9l10 5 10-5zM6 11.5V16c0 1.7 2.7 3 6 3s6-1.3 6-3v-4.5M22 9v5",
  layers: "m12 3 9 5-9 5-9-5zM3 13l9 5 9-5M3 17.5l9 5 9-5",
  eye: "M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Zm10 3a3 3 0 1 0 0-6 3 3 0 0 0 0 6z",
  plus: "M12 5v14M5 12h14",
  pencil: "M17 3a2.8 2.8 0 1 1 4 4L8 20l-5 1 1-5Z",
  repeat: "M21 12a9 9 0 1 1-2.6-6.4M21 4v5h-5",
  tag: "M12 2H2v10l9.3 9.3a1 1 0 0 0 1.4 0l8.6-8.6a1 1 0 0 0 0-1.4ZM7 7h.01",
  sound: "M4 10v4M8 7v10M12 4v16M16 7v10M20 10v4",
  play: "M8 5.5v13l10-6.5z",
  pause: "M7 5v14M17 5v14",
  history: "M3 12a9 9 0 1 0 3-6.7M3 4v5h5M12 7.5V12l3.5 2",
  // সূরার অবস্থার ট্যাব: তালিকা / খোলা বই / টিক / খালি বৃত্ত
  list: "M8.5 6H21M8.5 12H21M8.5 18H21M3.5 6h.01M3.5 12h.01M3.5 18h.01",
  bookOpen: "M12 6.5C10 5 7 4.5 4 4.5v14c3 0 6 .5 8 2 2-1.5 5-2 8-2v-14c-3 0-6 .5-8 2Zm0 0v14",
  checkCircle: "M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Zm-12.5.5 2.5 2.5 5-5.5",
  circle: "M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z",
  more: "M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z",
  flag: "M5 21V4m0 1h13l-2.5 3.5L18 12H5",
};

// Eight-point star medallion with a number inside (Tafhim app style).
function StarBadge({
  label,
  size = 46,
  filled = false,
  tone = "var(--accent)",
  labelColor,
}: {
  label: string;
  size?: number;
  filled?: boolean;
  tone?: string;
  // Override for the number itself (e.g. the highlighted saved ayah, whose
  // number takes the dark colour of the এখানে থেমেছেন pill text, not white).
  labelColor?: string;
}) {
  return (
    <span
      className="star-badge relative inline-flex shrink-0 items-center justify-center"
      data-filled={filled || undefined}
      style={{ width: size, height: size }}
      aria-hidden="true"
    >
      <svg viewBox="0 0 48 48" width={size} height={size} className="absolute inset-0">
        <path
          d="M24 2 30 12 40 8 38 18 46 24 38 30 40 40 30 36 24 46 18 36 8 40 10 30 2 24 10 18 8 8 18 12 Z"
          fill={filled ? tone : "transparent"}
          stroke={tone}
          strokeWidth="1.6"
          strokeLinejoin="round"
        />
        <circle cx="24" cy="24" r="10.5" fill="none" stroke={tone} strokeWidth="1" opacity="0.55" />
      </svg>
      <span
        className="relative font-semibold"
        style={{
          color: labelColor ?? (filled ? "var(--on-accent)" : tone),
          fontWeight: labelColor ? 700 : undefined,
          fontSize: label.length > 2 ? size * 0.3 : size * 0.36,
        }}
      >
        {label}
      </span>
    </span>
  );
}

const MEDALLION_TONES = ["#0b7a55", "#b8860b", "#38618c", "#8c4a2f", "#5b4a8a", "#0e7c86"];

// Revelation place as an icon only (no মাক্কী/মাদানী word taking space):
// Kaaba for Meccan, mosque dome + minarets for Medinan. The word stays
// available to screen readers and as a hover title.
function RevelationIcon({ revelation, size = 18 }: { revelation: string; size?: number }) {
  const meccan = revelation === "Meccan";
  const label = meccan ? "মাক্কী" : "মাদানী";
  return (
    <span className="inline-flex shrink-0 items-center" title={label}>
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <path
          d={
            meccan
              ? "M5 8h14v12H5zM5 12h14M10 20v-4.5h4V20"
              : "M12 7.5V10M7 21v-5c0-3 2-4.2 5-6 3 1.8 5 3 5 6v5M4 21V10.5M20 21V10.5M2.5 10.5h3M18.5 10.5h3M2.5 21h19M10.5 21v-2.5a1.5 1.5 0 0 1 3 0V21"
          }
        />
      </svg>
      <span className="sr-only">{label}</span>
    </span>
  );
}

// Slide a saved-history row left to remove it: a short slide reveals the
// red "মুছুন" strip (tap it to remove), a long slide removes outright.
// Vertical scrolling still works (touch-action: pan-y).
function SwipeToRemove({
  label,
  onRemove,
  className = "",
  children,
}: {
  label: string;
  onRemove: () => void;
  className?: string;
  children: ReactNode;
}) {
  const [dx, setDx] = useState(0);
  const [dragging, setDragging] = useState(false);
  const [removing, setRemoving] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const startRef = useRef<{
    x: number;
    y: number;
    dx: number;
    id: number;
    horizontal: boolean;
  } | null>(null);
  const movedRef = useRef(false);

  const finishRemove = useCallback(() => {
    if (removing) return;
    setRemoving(true);
    setDx(-(rootRef.current?.offsetWidth ?? 320));
    window.setTimeout(onRemove, 200);
  }, [removing, onRemove]);

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (removing) return;
    movedRef.current = false;
    startRef.current = { x: e.clientX, y: e.clientY, dx, id: e.pointerId, horizontal: false };
  };
  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const start = startRef.current;
    if (!start || start.id !== e.pointerId || removing) return;
    const deltaX = e.clientX - start.x;
    const deltaY = e.clientY - start.y;
    if (!start.horizontal) {
      if (Math.abs(deltaX) < 8) return;
      if (Math.abs(deltaY) > Math.abs(deltaX)) {
        startRef.current = null;
        return;
      }
      start.horizontal = true;
      setDragging(true);
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        // Pointer capture is best-effort; move/up on the row still work.
      }
    }
    movedRef.current = true;
    const width = rootRef.current?.offsetWidth ?? 320;
    setDx(Math.max(-width, Math.min(0, start.dx + deltaX)));
  };
  const endPointer = (e: ReactPointerEvent<HTMLDivElement>) => {
    const start = startRef.current;
    if (!start || start.id !== e.pointerId) return;
    startRef.current = null;
    setDragging(false);
    if (!start.horizontal || removing) return;
    const width = rootRef.current?.offsetWidth ?? 320;
    if (dx < -Math.min(170, width * 0.45)) finishRemove();
    else if (dx < -64) setDx(-92);
    else setDx(0);
  };

  return (
    <div
      ref={rootRef}
      className={`relative overflow-hidden ${className}`}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endPointer}
      onPointerCancel={endPointer}
      onClickCapture={(e) => {
        if (movedRef.current) {
          e.preventDefault();
          e.stopPropagation();
          movedRef.current = false;
        }
      }}
    >
      <button
        type="button"
        tabIndex={-1}
        aria-hidden="true"
        aria-label={label}
        onClick={finishRemove}
        className="absolute inset-0 flex items-center justify-end gap-2 bg-[#b3261e] pr-5 text-[15px] font-bold text-white"
      >
        <Icon d={I.trash} size={20} /> মুছুন
      </button>
      <div
        className="relative"
        style={{
          transform: `translateX(${dx}px)`,
          transition: dragging ? "none" : "transform 220ms ease",
          touchAction: "pan-y",
        }}
      >
        {children}
      </div>
    </div>
  );
}

// ---------- PWA: manifest + install prompt ----------
interface InstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: string }>;
}
function useInstallPrompt() {
  const [deferred, setDeferred] = useState<InstallPromptEvent | null>(null);
  useEffect(() => {
    // Installable PWA (desktop Chrome/Edge included): link the real
    // bundled manifest file. The old blob-URL manifest could never
    // install — its start_url/scope resolved against the blob, and
    // Chrome does not offer install for a manifest it cannot fetch
    // from the origin. Icons inside the manifest are the bundled
    // logo PNGs at the app root (see manifest.webmanifest).
    // Favicon + iOS home-screen icon already live in index.html.
    try {
      if (!document.querySelector('link[rel="manifest"]')) {
        const link = document.createElement("link");
        link.rel = "manifest";
        link.href = new URL(manifestUrl, document.baseURI).href;
        document.head.appendChild(link);
      }
      requestPersistentStorage();
    } catch {
      // Manifest is progressive enhancement only.
    }
    const onPrompt = (e: Event) => {
      e.preventDefault();
      setDeferred(e as InstallPromptEvent);
    };
    window.addEventListener("beforeinstallprompt", onPrompt);
    return () => window.removeEventListener("beforeinstallprompt", onPrompt);
  }, []);
  const install = useCallback(async () => {
    if (!deferred) return;
    await deferred.prompt();
    await deferred.userChoice.catch(() => undefined);
    setDeferred(null);
  }, [deferred]);
  return { canInstall: deferred !== null, install };
}

function useOnline(): boolean {
  const [online, setOnline] = useState(() => navigator.onLine);
  useEffect(() => {
    const on = () => setOnline(true);
    const off = () => setOnline(false);
    window.addEventListener("online", on);
    window.addEventListener("offline", off);
    return () => {
      window.removeEventListener("online", on);
      window.removeEventListener("offline", off);
    };
  }, []);
  return online;
}

// ---------- Settings sheet ----------
const TRANSLATION_OPTIONS: Array<{ value: Settings["translation"]; label: string; hint: string }> = [
  { value: "tafhim", label: "তাফহীমুল কুরআন অনুবাদ", hint: "টিকা নাম্বারসহ — ট্যাপ করলেই ব্যাখ্যা" },
  { value: "bn", label: "মুহিউদ্দীন খান", hint: "বাংলা অনুবাদ" },
  { value: "bn-en", label: "বাংলা + English", hint: "মুহিউদ্দীন খান ও Saheeh International" },
  { value: "en", label: "English", hint: "Saheeh International" },
  { value: "none", label: "শুধু আরবি", hint: "অনুবাদ ছাড়া তিলাওয়াত" },
];

// ---------- Tajweed (colour-coded rules) ----------
// The quran-tajweed edition marks the exact letters each rule applies to,
// e.g. [g[نّ] ghunnah, [q[قْ] qalqalah, [h:1[ٱ] hamzat wasl. Spans can
// nest, so parse with a stack and colour each marked run in place.
function parseTajweed(text: string): Array<{ text: string; code: string | null }> {
  const parts: Array<{ text: string; code: string | null }> = [];
  const stack: string[] = [];
  const re = /\[([a-z])(?::\d+)?\[|\]/g;
  let last = 0;
  let m: RegExpExecArray | null;
  const push = (chunk: string) => {
    if (chunk) parts.push({ text: chunk, code: stack[stack.length - 1] ?? null });
  };
  while ((m = re.exec(text)) !== null) {
    push(text.slice(last, m.index));
    if (m[1]) stack.push(m[1]);
    else stack.pop();
    last = m.index + m[0].length;
  }
  push(text.slice(last));
  return parts;
}

function TajweedText({ text }: { text: string }) {
  return (
    <>
      {parseTajweed(text).map((p, i) =>
        p.code ? (
          <span key={i} className={`tj-${p.code}`}>
            <AlefSafe text={p.text} />
          </span>
        ) : (
          <span key={i}>
            <AlefSafe text={p.text} />
          </span>
        ),
      )}
    </>
  );
}

// U+0672 (alef with wavy hamza above, e.g. the second alif of
// السَّمَاوَاتِ) is drawn as a filled disc inside a dotted ring in the
// KFGQPC Uthmanic font, so it never reads as an alif there — while the
// other Arabic fonts draw it as a clear alef with a wavy hamza above.
// Render just that one character in a font that draws it as an alif
// (Scheherazade New first — the app's own fallback for the uthmanic
// stack). The text itself is untouched: same characters, same order,
// only a span boundary and font change, so copy-paste, word taps and
// the saved place all see the exact same text. The dagger alef U+0670
// is left alone — it already renders as a small stroke in every font,
// and wrapping a combining mark in another font would misplace it.
const WAVY_ALEF_FONT =
  "'Scheherazade New', 'Noto Naskh Arabic', 'Amiri', 'Traditional Arabic', serif";

function AlefSafe({ text }: { text: string }) {
  const nodes: ReactNode[] = [];
  let buf = "";
  let k = 0;
  for (const ch of text) {
    if (ch === "ٲ") {
      if (buf) {
        nodes.push(buf);
        buf = "";
      }
      nodes.push(
        <span key={k++} style={{ fontFamily: WAVY_ALEF_FONT }}>
          {"ٲ"}
        </span>,
      );
    } else {
      buf += ch;
    }
  }
  if (buf) nodes.push(buf);
  return <>{nodes}</>;
}

// ---------- Browser back button closes sheets ----------
// The app has no router, so pressing the browser back button while a
// sheet is open would otherwise leave the app. Instead, every open
// sheet pushes one same-URL history entry; a back press pops that entry
// and closes the topmost sheet. When no sheet is open, back behaves
// normally (the popstate handler finds an empty stack and does nothing,
// and the browser navigates as usual). In the PWA there is no browser
// chrome, so this is harmless there — pushState just adds an entry
// nobody presses back on.
const sheetBackStack: Array<{ key: string; close: () => void }> = [];
let suppressNextSheetPop = false;

// Register a sheet (or modal panel) with the back-button manager while
// it is open. `open` flips true when the sheet opens and false when it
// closes; `onClose` is the sheet's own close handler.
function useSheetHistory(key: string, open: boolean, onClose: () => void) {
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    if (!open) return;
    const entry = { key, close: () => closeRef.current() };
    sheetBackStack.push(entry);
    try {
      history.pushState({ sheet: key }, "");
    } catch {
      // Odd embed / private mode: back-to-close just doesn't apply.
    }
    return () => {
      const i = sheetBackStack.findIndex((s) => s.key === key);
      if (i === -1) return; // already closed by a back press
      sheetBackStack.splice(i, 1);
      if (i === sheetBackStack.length) {
        // It was the topmost sheet: step back over the entry we pushed,
        // so a later Back doesn't need an extra press to leave the app.
        // The popstate this causes is swallowed by the App listener.
        suppressNextSheetPop = true;
        try {
          history.back();
        } catch {
          suppressNextSheetPop = false;
        }
      }
    };
  }, [open, key]);
}

// Call once, in App: the single popstate listener for all sheets.
function useSheetBackButton() {
  useEffect(() => {
    const onPopState = () => {
      if (suppressNextSheetPop) {
        suppressNextSheetPop = false;
        return;
      }
      const top = sheetBackStack[sheetBackStack.length - 1];
      if (!top) return; // no sheet open — normal back behaviour
      sheetBackStack.pop();
      top.close();
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);
}

type WordMeaning = {
  arabic: string;
  meaning: string;
  transliteration: string | null;
  audio: string | null;
};

// সাধারণ পড়ার মোডে প্রতি আরবি শব্দে ট্যাপ করলেই বাংলা অর্থ (শব্দে শব্দে
// কোরআনের মতো, Quran.com-এর বাংলা শব্দার্থ)। তাজভীদের রং শব্দের ভেতরেই
// থাকে — মার্কআপ শব্দ পেরোলেও আগে রঙিন টুকরো করে তারপর শব্দ ভাগ করা হয়।
// দেখানো শব্দ আর অর্থের শব্দের সংখ্যা না মিললে ট্যাপ বন্ধ, ভুল অর্থ নয়।
// মুসহাফ (শুধু-আরবি) মোডে এটা নেই — হিফজের পাতা পরিষ্কার।
function ClickableArabic({
  text,
  tajweed,
  words,
  selected,
  spoken,
  onWord,
}: {
  text: string;
  tajweed: boolean;
  words?: WordMeaning[];
  selected?: number | null;
  // শব্দে শব্দে তিলাওয়াতে এখন যে শব্দটা বাজছে তার ইনডেক্স — সোনালি
  // হাইলাইট দিয়ে চিহ্নিত হয় (selected-এর মতোই দেখতে)। null হলে কিছু নয়।
  spoken?: number | null;
  onWord: (index: number) => void;
}) {
  const parts = tajweed ? parseTajweed(text) : [{ text, code: null }];
  const tokens: Array<{ chunks: Array<{ text: string; code: string | null }>; plain: string }> = [];
  let current: { chunks: Array<{ text: string; code: string | null }>; plain: string } | null = null;
  for (const part of parts) {
    for (const piece of part.text.split(/(\s+)/)) {
      if (!piece) continue;
      if (/^\s+$/.test(piece)) {
        current = null;
        continue;
      }
      if (!current) {
        current = { chunks: [], plain: "" };
        tokens.push(current);
      }
      current.chunks.push({ text: piece, code: part.code });
      current.plain += piece;
    }
  }
  const isWord = (t: string) => /[\u0621-\u064A\u0671-\u06D3]/.test(t);
  const wordCount = tokens.filter((t) => isWord(t.plain)).length;
  const clickable = !!words && words.length === wordCount && wordCount > 0;
  let wordIndex = -1;
  return (
    <>
      {tokens.map((token, i) => {
        const inner = token.chunks.map((c, j) =>
          c.code ? (
            <span key={j} className={`tj-${c.code}`}>
              <AlefSafe text={c.text} />
            </span>
          ) : (
            <span key={j}>
              <AlefSafe text={c.text} />
            </span>
          ),
        );
        if (!clickable || !isWord(token.plain)) {
          return (
            <span key={i}>
              {inner}
              {i < tokens.length - 1 ? " " : ""}
            </span>
          );
        }
        wordIndex += 1;
        const idx = wordIndex;
        const isSpoken = spoken === idx;
        return (
          <span key={i}>
            <button
              type="button"
              aria-label={`শব্দ ${token.plain} — বাংলা অর্থ দেখুন`}
              onClick={() => onWord(idx)}
              className={`min-h-0 rounded-md px-0.5 align-baseline leading-[inherit] ${
                selected === idx || isSpoken ? "bg-[var(--saved-bg)] shadow-[inset_0_0_0_1.5px_var(--gold-bright)]" : ""
              }`}
            >
              {inner}
            </button>
            {i < tokens.length - 1 ? " " : ""}
          </span>
        );
      })}
    </>
  );
}

// শব্দের অর্থের পপআপ: বড় আরবি শব্দ, বাংলা অর্থ, উচ্চারণ, শব্দের অডিও,
// আর আয়াতের আগের/পরের শব্দে যাওয়া।
function WordSheet({
  surah,
  surahName,
  ayah,
  words,
  index,
  onIndex,
  onClose,
}: {
  surah: number;
  surahName: string;
  ayah: number;
  words: WordMeaning[];
  index: number;
  onIndex: (index: number) => void;
  onClose: () => void;
}) {
  const word = words[index];
  if (!word) return null;
  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center sm:items-center" role="dialog" aria-modal="true" aria-label={`শব্দের অর্থ — সূরা ${bn(surah)} আয়াত ${bn(ayah)}`}>
      <button type="button" aria-label="বাইরে ট্যাপ করে বন্ধ করুন" className="absolute inset-0 bg-black/55" onClick={onClose} />
      <div className="relative w-full max-w-md rounded-t-3xl bg-[var(--surface)] text-[var(--text)] shadow-2xl sm:rounded-3xl">
        <div className="star-pattern rounded-t-3xl bg-[var(--header)] px-5 py-3.5 text-[var(--on-header)]">
          <div className="flex items-center justify-between gap-3">
            <div className="min-w-0">
              <p className="truncate text-[15px] font-bold leading-5">
                সূরা <span className="text-[var(--gold-bright)]">{bn(surah)}</span> · {surahName} · আয়াত {bn(ayah)}
              </p>
              <p className="text-[13px] leading-5 text-[var(--header-dim)]">
                শব্দে শব্দে অর্থ · শব্দ {bn(index + 1)}/{bn(words.length)}
              </p>
            </div>
            <button type="button" aria-label="বন্ধ করুন" onClick={onClose} className="shrink-0 rounded-full p-2">
              <Icon d={I.x} />
            </button>
          </div>
        </div>
        <div className="px-5 py-5 text-center">
          <p className="font-arabic text-[44px] leading-[1.7] text-[var(--accent)]" dir="rtl" lang="ar">
            <AlefSafe text={word.arabic} />
          </p>
          {word.transliteration && (
            <p className="mt-1 text-sm italic text-[var(--dim)]">{word.transliteration}</p>
          )}
          <p className="mt-2 text-[22px] font-bold leading-8">{word.meaning || "—"}</p>
          {word.audio && (
            <button
              type="button"
              aria-label="শব্দটির উচ্চারণ শুনুন"
              onClick={() => void new Audio(word.audio ?? "").play().catch(() => {})}
              className="mx-auto mt-4 flex items-center gap-2 rounded-full bg-[var(--accent)] px-4 py-2 text-sm font-bold text-[var(--on-accent)]"
            >
              <Icon d={I.play} size={15} /> উচ্চারণ শুনুন
            </button>
          )}
          <div className="mt-5 flex items-center justify-between gap-3 pb-safe">
            <button
              type="button"
              disabled={index <= 0}
              onClick={() => onIndex(index - 1)}
              className="flex items-center gap-1 rounded-full border border-[var(--border)] px-4 py-2 text-sm font-bold disabled:opacity-35"
            >
              <Icon d={I.chevR} size={15} /> আগের শব্দ
            </button>
            <button
              type="button"
              disabled={index >= words.length - 1}
              onClick={() => onIndex(index + 1)}
              className="flex items-center gap-1 rounded-full border border-[var(--border)] px-4 py-2 text-sm font-bold disabled:opacity-35"
            >
              পরের শব্দ <Icon d={I.chevL} size={15} />
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

// colorName says in plain Bengali which colour the reader sees in the text,
// so a colour spotted while reading can be matched to its rule here.
// Two colour sets: সেট ১ is this app's original scheme, সেট ২ is the scheme
// of the app the reader was used to (ikhafa red, qalqalah green, idgham
// purple, idgham without ghunnah grey, iqlab blue; ghunnah orange, madd
// blue and silent grey in both). colorName2 is the set-২ name.
const TAJWEED_RULES: Array<{
  code: string;
  name: string;
  colorName: string;
  colorName2: string;
  glyph: string;
  desc: string;
}> = [
  { code: "g", name: "গুন্নাহ", colorName: "কমলা", colorName2: "কমলা", glyph: "نّ", desc: "নাক দিয়ে গুঞ্জন করে ২ হরকত টানা — তাশদীদওয়ালা নূন (نّ) ও মীমে (مّ)" },
  { code: "n", name: "মাদ্দ স্বাভাবিক", colorName: "হালকা নীল", colorName2: "হালকা নীল", glyph: "ـٰ", desc: "২ হরকত টানা — মাদ্দের হরফের (ا و ي) স্বাভাবিক টান" },
  { code: "p", name: "মাদ্দ আরিদ / জায়েয", colorName: "নীল", colorName2: "নীল", glyph: "ـٰ", desc: "থামার কারণে বা হামযার আগে ২, ৪ বা ৬ হরকত টানা যায়" },
  { code: "o", name: "মাদ্দ ওয়াজিব", colorName: "গাঢ় নীল", colorName2: "গাঢ় নীল", glyph: "ـٰ", desc: "একই শব্দে মাদ্দের পর হামযা এলে ৪–৫ হরকত টানা ওয়াজিব" },
  { code: "m", name: "মাদ্দ লাযিম", colorName: "সবচেয়ে গাঢ় নীল", colorName2: "সবচেয়ে গাঢ় নীল", glyph: "ـٰ", desc: "মাদ্দের পর সাকিন/তাশদীদ থাকলে ৬ হরকত টানা আবশ্যক" },
  { code: "q", name: "ক্বলক্বলা", colorName: "লাল", colorName2: "সবুজ", glyph: "قْ", desc: "ق ط ب ج د — সাকিন হলে ধ্বনি প্রতিধ্বনির মতো ঝাঁকুনি দিয়ে পড়া" },
  { code: "f", name: "ইখফা", colorName: "বেগুনি", colorName2: "লাল", glyph: "نْ", desc: "নূন সাকিন/তানভীনের পর ১৫ হরফের কোনোটি এলে গুন্নাসহ লুকিয়ে পড়া" },
  { code: "c", name: "ইখফা শাফাবী", colorName: "গোলাপি-বেগুনি", colorName2: "গোলাপি-লাল", glyph: "مْ", desc: "মীম সাকিনের পর ب এলে ঠোঁটে লুকিয়ে গুন্নাসহ পড়া" },
  { code: "i", name: "ইক্বলাব", colorName: "আকাশি", colorName2: "নীল", glyph: "نْ", desc: "নূন সাকিন/তানভীনের পর ب এলে নূন মীমে বদলে গুন্নাসহ পড়া" },
  { code: "a", name: "ইদগাম গুন্নাসহ", colorName: "সবুজ", colorName2: "বেগুনি", glyph: "نْ", desc: "নূন সাকিন/তানভীন ي ن م و-এর সাথে মিলিয়ে গুন্নাসহ পড়া" },
  { code: "u", name: "ইদগাম গুন্না ছাড়া", colorName: "গাঢ় সবুজ", colorName2: "ধূসর", glyph: "نْ", desc: "নূন সাকিন/তানভীন ل ও ر-এর সাথে মিলিয়ে গুন্না ছাড়া পড়া" },
  { code: "w", name: "ইদগাম শাফাবী", colorName: "হালকা সবুজ", colorName2: "হালকা বেগুনি", glyph: "مْ", desc: "মীম সাকিনের পর মীম এলে মিলিয়ে গুন্নাসহ পড়া" },
  { code: "d", name: "ইদগাম মুতাজানিসাইন / মুতাকারিবাইন", colorName: "ধূসর", colorName2: "ধূসর", glyph: "دْ", desc: "একই বা কাছাকাছি মাখরাজের হরফ পরস্পর মিলিয়ে পড়া" },
  { code: "h", name: "হামযাতুল ওয়াসল", colorName: "ধূসর", colorName2: "ধূসর", glyph: "ٱ", desc: "শব্দের শুরুতে পড়া হয়, মাঝখানে মিলিয়ে পড়লে উচ্চারিত হয় না" },
  { code: "l", name: "লামে শামসিয়্যা", colorName: "ধূসর", colorName2: "ধূসর", glyph: "لْ", desc: "ال-এর লাম উচ্চারিত হয় না, পরের হরফে তাশদীদ হয়" },
  { code: "s", name: "নীরব হরফ", colorName: "ধূসর", colorName2: "ধূসর", glyph: "ـْ", desc: "লেখা আছে কিন্তু উচ্চারণে পড়া হয় না" },
];

// Colour-set switch, shown at the top of the তাজভীদ page and in Settings:
// সেট ১ is this app's original scheme; স্ট্যান্ডার্ড is the screenshot app's
// scheme (set ২). The hint under each name says how the sets differ, since
// the palettes overlap, and the selected set carries a green tick below it.
function TajweedColorSetSwitch({
  value,
  onChange,
}: {
  value: Settings["tajweedColorSet"];
  onChange: (value: Settings["tajweedColorSet"]) => void;
}) {
  const options: Array<{ value: Settings["tajweedColorSet"]; label: string; hint: string }> = [
    { value: "set1", label: "সেট ১", hint: "ক্বলক্বলা লাল · ইখফা বেগুনি · ইদগাম সবুজ" },
    { value: "set2", label: "স্ট্যান্ডার্ড", hint: "ইখফা লাল · ক্বলক্বলা সবুজ · ইদগাম বেগুনি" },
  ];
  return (
    <div className="grid grid-cols-2 gap-1.5" role="group" aria-label="তাজভীদ রঙের সেট">
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          aria-pressed={value === o.value}
          aria-label={`তাজভীদ রঙ ${o.label}`}
          onClick={() => onChange(o.value)}
          className={`rounded-xl border px-3 pb-1.5 pt-2.5 text-left ${
            value === o.value
              ? "border-[var(--accent)] bg-[var(--tafsir-bg)]"
              : "border-[var(--border)]"
          }`}
        >
          <span className="block font-bold">{o.label}</span>
          <span className="block text-[12px] leading-5 text-[var(--dim)]">{o.hint}</span>
          <span
            aria-hidden="true"
            className="block h-6 text-center text-[18px] font-bold leading-6 text-[#22b14c]"
          >
            {value === o.value ? "✓" : ""}
          </span>
        </button>
      ))}
    </div>
  );
}

const MAKHRAJ_GROUPS: Array<{ place: string; letters: string; desc: string }> = [
  { place: "কণ্ঠনালী (حلق)", letters: "ء ه · ع ح · غ خ", desc: "গভীর থেকে মুখের দিকে — তিন জায়গা থেকে ছয় হরফ" },
  { place: "জিহ্বা (لسان)", letters: "ق ك · ج ش ي · ض · ل ن ر · ط د ت · ص س ز · ظ ذ ث", desc: "জিহ্বার গোড়া, মাঝ, পাশ ও ডগা থেকে বেশিরভাগ হরফ" },
  { place: "দুই ঠোঁট (شفتان)", letters: "ف · و ب م", desc: "ফা উপরের দাঁত ও নিচের ঠোঁটে; ওয়াও, বা, মীম দুই ঠোঁটে" },
  { place: "নাক (خيشوم)", letters: "ن م", desc: "গুন্নাহর ধ্বনি নাকের ভিতর থেকে বের হয়" },
  { place: "মুখের খালি জায়গা (جوف)", letters: "ا و ي", desc: "মাদ্দের হরফ — মুখ খালি রেখে টেনে পড়া হয়" },
];

function TajweedLegend({ colorSet }: { colorSet: Settings["tajweedColorSet"] }) {
  // One shared player: tapping an example's play button hears that exact
  // word/phrase recited (bundled word audio, works offline); tapping again
  // stops it, tapping another example switches to it.
  const [playingId, setPlayingId] = useState<string | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const seqRef = useRef(0);

  const stop = useCallback(() => {
    seqRef.current += 1;
    audioRef.current?.pause();
    audioRef.current = null;
    setPlayingId(null);
  }, []);

  useEffect(() => stop, [stop]);

  const playExample = useCallback(
    (id: string, example: TajweedExample) => {
      if (playingId === id) {
        stop();
        return;
      }
      stop();
      const seq = seqRef.current;
      setPlayingId(id);
      const playAt = (index: number) => {
        if (seqRef.current !== seq) return;
        const src = example.audio[index];
        if (!src) {
          setPlayingId(null);
          return;
        }
        const audio = new Audio(src);
        audioRef.current = audio;
        audio.onended = () => playAt(index + 1);
        audio.onerror = () => {
          if (seqRef.current === seq) setPlayingId(null);
        };
        void audio.play().catch(() => {
          if (seqRef.current === seq) setPlayingId(null);
        });
      };
      playAt(0);
    },
    [playingId, stop],
  );

  const exampleRow = (id: string, label: string, example: TajweedExample | undefined) => {
    if (!example) return null;
    const playing = playingId === id;
    return (
      <span className="mt-1.5 flex items-center gap-2.5">
        <button
          type="button"
          aria-label={
            playing
              ? `${label} উদাহরণ থামান`
              : `${label} উদাহরণ শুনুন — ${example.ref}`
          }
          aria-pressed={playing}
          onClick={() => playExample(id, example)}
          className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-full shadow-sm ${
            playing
              ? "bg-[var(--gold-bright)] text-[var(--on-gold)]"
              : "bg-[var(--accent)] text-[var(--on-accent)]"
          }`}
        >
          <Icon d={playing ? I.pause : I.play} size={18} />
        </button>
        <span className="font-arabic text-[22px] leading-8" dir="rtl" lang="ar">
          {example.text}
        </span>
        <span className="text-[13px] font-semibold text-[var(--dim)]">{example.ref}</span>
      </span>
    );
  };

  return (
    <div className="text-left">
      <ul className="space-y-3">
        {TAJWEED_RULES.map((r) => (
          <li key={r.code} className="flex items-start gap-2.5">
            <span
              aria-hidden="true"
              className={`tj-${r.code} font-arabic mt-0.5 flex h-7 w-9 shrink-0 items-center justify-center rounded-md bg-[var(--tafsir-bg)] text-[19px] font-bold leading-none`}
              dir="rtl"
              lang="ar"
            >
              {r.glyph}
            </span>
            <span className="min-w-0">
              <span className="font-bold">{r.name}</span>
              <span className="ml-2 inline-flex items-center gap-1 rounded-full bg-[var(--tafsir-bg)] px-2 py-px align-middle text-[12px] font-bold leading-5">
                <span aria-hidden="true" className={`tj-${r.code} text-[13px] leading-none`}>●</span>
                {colorSet === "set2" ? r.colorName2 : r.colorName} রঙ
              </span>
              <span className="block text-sm leading-6 text-[var(--dim)]">{r.desc}</span>
              {exampleRow(`rule-${r.code}`, r.name, TAJWEED_EXAMPLES[r.code])}
            </span>
          </li>
        ))}
      </ul>
      <p className="mb-2 mt-6 font-bold">মাখরাজ — হরফ বের হওয়ার জায়গা</p>
      <ul className="space-y-2">
        {MAKHRAJ_GROUPS.map((g) => (
          <li key={g.place} className="rounded-xl bg-[var(--tafsir-bg)] px-3.5 py-2.5">
            <span className="flex flex-wrap items-baseline justify-between gap-2">
              <span className="font-bold">{g.place}</span>
              <span className="font-arabic text-[19px] leading-6" dir="rtl" lang="ar">
                {g.letters}
              </span>
            </span>
            <span className="block text-sm leading-6 text-[var(--dim)]">{g.desc}</span>
            {exampleRow(`makhraj-${g.place}`, g.place, MAKHRAJ_EXAMPLES[g.place])}
          </li>
        ))}
      </ul>
    </div>
  );
}

interface SyncInfo {
  /** The signed-in user's uid when logged in, "guest" when not. */
  scope: string;
  online: boolean;
  /** Local changes still waiting to sync online. */
  pending: number;
  /** Items saved locally as guest that can be moved into the account. */
  guestDataCount: number;
  onSyncNow: () => Promise<void>;
  onRecheckLogin: () => Promise<void>;
  onSignOut: () => Promise<void>;
  onMigrateGuest: () => Promise<void>;
}

// Login screen for syncing. Identity comes from Google sign-in (Firebase
// Auth) — there is no separate password for this app. Without login
// everything simply stays saved in this device's browser.
function LoginSheet({
  identified,
  onRecheckLogin,
  onClose,
}: {
  identified: boolean;
  onRecheckLogin: () => Promise<void>;
  onClose: () => void;
}) {
  const [checking, setChecking] = useState(false);
  const [checked, setChecked] = useState(false);
  const [signingIn, setSigningIn] = useState(false);
  const [signInError, setSignInError] = useState<string | null>(null);
  return (
    <div
      className="fixed inset-0 z-[60] flex items-end justify-center sm:items-center"
      role="dialog"
      aria-modal="true"
      aria-label="লগইন করে সিঙ্ক করুন"
    >
      <button
        type="button"
        aria-label="বাইরে ট্যাপ করে বন্ধ করুন"
        className="absolute inset-0 bg-black/55"
        onClick={onClose}
      />
      <div className="relative max-h-[88%] w-full max-w-lg overflow-y-auto rounded-t-3xl bg-[var(--surface)] p-5 pb-safe text-[var(--text)] shadow-2xl sm:rounded-3xl">
        <div className="mb-3 flex items-center justify-between">
          <h2 className="text-lg font-bold">লগইন করে সিঙ্ক করুন</h2>
          <button
            type="button"
            aria-label="বন্ধ করুন"
            onClick={onClose}
            className="rounded-full p-2 text-[var(--dim)]"
          >
            <Icon d={I.x} />
          </button>
        </div>
        {identified ? (
          <>
            <p className="mb-4 flex items-center gap-2 font-semibold text-[var(--accent)]">
              <Icon d={I.check} /> লগইন হয়ে গেছে — এখন থেকে সবকিছু অনলাইনে সিঙ্ক হবে।
            </p>
            <button
              type="button"
              onClick={onClose}
              className="w-full rounded-full bg-[var(--accent)] px-5 py-3 font-bold text-[var(--on-accent)]"
            >
              ঠিক আছে
            </button>
          </>
        ) : (
          <>
            <p className="mb-3 leading-7">
              এই অ্যাপের জন্য আলাদা পাসওয়ার্ড লাগে না — আপনার <b>Google অ্যাকাউন্টে</b> লগইন
              থাকলেই সিঙ্ক চালু হয়। সেটিংস, প্রতি সূরায় থামার জায়গা, সেভ করা টিকা, মুখস্ত আর
              টপিকস তখন অনলাইনে আপনার অ্যাকাউন্টে সিঙ্ক হয়ে থাকবে, অন্য ডিভাইসেও পাওয়া যাবে।
            </p>
            {signInError && (
              <p className="mb-3 rounded-xl bg-[var(--tafsir-bg)] px-4 py-2.5 text-sm font-semibold" role="alert">
                {signInError}
              </p>
            )}
            <button
              type="button"
              disabled={signingIn}
              onClick={() => {
                setSigningIn(true);
                setSignInError(null);
                void signInWithGoogle()
                  .then(() => onRecheckLogin())
                  .catch((e: unknown) => {
                    const code = (e as { code?: string } | null)?.code ?? "";
                    setSignInError(
                      code === "auth/unauthorized-domain"
                        ? "এই ঠিকানা থেকে লগইন অনুমোদিত নয় — অ্যাপের সেটিংসে এই ডোমেইনটি যুক্ত করা হয়নি।"
                        : code === "auth/popup-closed-by-user"
                          ? "লগইন উইন্ডোটি বন্ধ হয়ে গেছে — আবার চেষ্টা করুন।"
                          : "লগইন করা যায়নি — ইন্টারনেট সংযোগ দেখে আবার চেষ্টা করুন।",
                    );
                  })
                  .finally(() => setSigningIn(false));
              }}
              className="mb-2 w-full rounded-full bg-[var(--accent)] px-5 py-3 font-bold text-[var(--on-accent)] disabled:opacity-60"
            >
              {signingIn ? "লগইন হচ্ছে…" : "Google দিয়ে লগইন করুন"}
            </button>
            {checked && (
              <p className="mb-3 rounded-xl bg-[var(--tafsir-bg)] px-4 py-2.5 text-sm font-semibold" role="status">
                এখনো লগইন পাওয়া যায়নি। উপরের ধাপগুলো শেষ করে আবার চেক করুন — ততক্ষণ সব ডেটা এই
                ডিভাইসের ব্রাউজারেই লোকালে সেভ থাকবে।
              </p>
            )}
            <button
              type="button"
              disabled={checking}
              onClick={() => {
                setChecking(true);
                void onRecheckLogin().finally(() => {
                  setChecking(false);
                  setChecked(true);
                });
              }}
              className="mb-2 w-full rounded-full bg-[var(--accent)] px-5 py-3 font-bold text-[var(--on-accent)] disabled:opacity-60"
            >
              {checking ? "চেক করা হচ্ছে…" : "লগইন হয়ে গেছে — চেক করুন"}
            </button>
            <button
              type="button"
              onClick={onClose}
              className="w-full rounded-full border border-[var(--border)] px-5 py-3 font-bold"
            >
              লগইন ছাড়াই চালিয়ে যান — ডেটা এই ডিভাইসেই থাকবে
            </button>
          </>
        )}
      </div>
    </div>
  );
}

// মিনিমাল রঙ বাছাই (আগের ‘মিনিমাল অটো’র জায়গায়): পাঠক একটি রঙ
// বাছেন, পুরো মিনিমাল ডিজাইনটা সেই রঙেই হয় — গাঢ় রঙে ডার্কার
// ডিজাইন, হালকা রঙে লাইটার ডিজাইন (minimalColor.ts)। রঙ বদলালেই
// সঙ্গে সঙ্গে পুরো অ্যাপে দেখা যায়, আর পছন্দটা ইউজারের সেটিং হিসেবে
// লোকালে + অনলাইনে সেভ হয়।
function MinimalColorPicker({
  color,
  onChange,
}: {
  color: string;
  onChange: (color: string) => void;
}) {
  const safe = isHexColor(color) ? color : DEFAULT_MINIMAL_COLOR;
  const dark = isDarkColor(safe);
  const rows = [
    { label: "গাঢ় রঙ — ডার্কার ডিজাইন", presets: MINIMAL_DARK_PRESETS },
    { label: "হালকা রঙ — লাইটার ডিজাইন", presets: MINIMAL_LIGHT_PRESETS },
  ];
  return (
    <div className="mt-2 rounded-2xl border border-[var(--border)] bg-[var(--tafsir-bg)] px-4 py-3.5">
      <div className="flex items-center gap-3">
        <span
          aria-hidden="true"
          className="h-10 w-10 shrink-0 rounded-full border-2 border-[var(--border)]"
          style={{ backgroundColor: safe }}
        />
        <span className="min-w-0">
          <span className="block font-bold" role="status">
            {dark ? "গাঢ় রঙ — ডার্কার ডিজাইন চলছে" : "হালকা রঙ — লাইটার ডিজাইন চলছে"}
          </span>
          <span className="block text-sm leading-5 text-[var(--dim)]">
            রঙ যত গাঢ়, পৃষ্ঠা তত গভীর; যত হালকা, পৃষ্ঠা তত হালকা। লেখা সবসময় পরিষ্কার থাকবে।
          </span>
        </span>
      </div>
      {rows.map((row) => (
        <div key={row.label}>
          <p className="mb-1.5 mt-3.5 text-sm font-semibold text-[var(--dim)]">{row.label}</p>
          <div className="flex flex-wrap gap-2" role="group" aria-label={row.label}>
            {row.presets.map((preset) => {
              const selected = safe.toLowerCase() === preset.value.toLowerCase();
              return (
                <button
                  key={preset.value}
                  type="button"
                  aria-pressed={selected}
                  aria-label={`রঙ বাছুন ${preset.label}`}
                  title={preset.label}
                  onClick={() => onChange(preset.value)}
                  className={`flex h-11 w-11 items-center justify-center rounded-full border-2 ${
                    selected ? "border-[var(--text)]" : "border-[var(--border)]"
                  }`}
                  style={{
                    backgroundColor: preset.value,
                    color: isDarkColor(preset.value) ? "#ffffff" : "#18181b",
                  }}
                >
                  {selected && <Icon d={I.check} size={20} />}
                </button>
              );
            })}
          </div>
        </div>
      ))}
      <label className="mt-4 flex cursor-pointer items-center gap-3 rounded-xl border border-[var(--border)] bg-[var(--surface)] px-3.5 py-2.5">
        <input
          type="color"
          value={safe}
          aria-label="নিজে যেকোনো রঙ বাছুন"
          onChange={(e) => {
            if (isHexColor(e.target.value)) onChange(e.target.value);
          }}
          className="h-11 w-14 shrink-0 cursor-pointer rounded-lg border border-[var(--border)] bg-transparent p-1"
        />
        <span className="min-w-0">
          <span className="block font-semibold">নিজে যেকোনো রঙ বাছুন</span>
          <span className="block text-sm text-[var(--dim)]">
            <span dir="ltr">{safe.toUpperCase()}</span> · গাঢ় হলে ডার্কার, হালকা হলে লাইটার ডিজাইন হবে
          </span>
        </span>
      </label>
    </div>
  );
}

function SettingsSheet({
  settings,
  sync,
  onChange,
  onClose,
}: {
  settings: Settings;
  sync: SyncInfo;
  onChange: (patch: Partial<Settings>) => void;
  onClose: () => void;
}) {
  const viewer = useSpaceViewer();
  const [showLogin, setShowLogin] = useState(false);
  // Browser back closes the login sheet instead of leaving the app.
  useSheetHistory("login", showLogin, () => setShowLogin(false));
  const [busy, setBusy] = useState<"sync" | "migrate" | "signout" | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const identified = sync.scope !== "guest";
  const viewerName = viewer?.you.name ?? null;
  // সেটিংস খুললেই একদম শুরু থেকে (উপর থেকে) দেখাবে, মাঝখান থেকে নয়।
  // Opening used to land mid-list (the browser moved the sheet's scroll
  // after mount), so pin it to the top for the first moments — until the
  // reader themselves touches/scrolls it.
  const sheetRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const el = sheetRef.current;
    if (!el) return;
    let cancelled = false;
    const pin = () => {
      if (!cancelled) el.scrollTop = 0;
    };
    pin();
    const raf = requestAnimationFrame(pin);
    const timers = [60, 180, 400].map((ms) => window.setTimeout(pin, ms));
    const cancel = () => {
      cancelled = true;
    };
    el.addEventListener("pointerdown", cancel);
    el.addEventListener("wheel", cancel, { passive: true });
    el.addEventListener("touchmove", cancel, { passive: true });
    return () => {
      cancelAnimationFrame(raf);
      timers.forEach((t) => window.clearTimeout(t));
      el.removeEventListener("pointerdown", cancel);
      el.removeEventListener("wheel", cancel);
      el.removeEventListener("touchmove", cancel);
    };
  }, []);
  // শিটটা নিচের মেইন মেনুর উপরে শেষ হয় (মেনুর মাপা উচ্চতা
  // --qr-bottom-nav-h): সেটিংস খোলা অবস্থায়ও পড়ুন/টিকা/মুখস্ত/
  // শুনুন/আরও মেনু নিচে দেখা যায় আর চাপ দেওয়া যায়। মেনুতে
  // চাপ দিলে navigate() সেটিংস বন্ধ করে সেই ট্যাবে নিয়ে যায়।
  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center sm:items-center"
      style={{ bottom: "var(--qr-bottom-nav-h, 64px)" }}
      role="dialog"
      aria-modal="true"
      aria-label="পাঠের সেটিংস"
    >
      <button type="button" aria-label="বাইরে ট্যাপ করে বন্ধ করুন" className="absolute inset-0 bg-black/55" onClick={onClose} />
      {/* Header sits ABOVE the scrolling body (flex column), never sticky
          inside it: on iPhone the old sticky header hid under the status
          bar and scrolled away, and the old h-dvh sheet ended ~57px short
          of the screen bottom (100dvh computes short of the viewport in
          the iOS PWA — pixel-proved from the user's screenshot: the sheet
          ended at ~795px of an 852px viewport, body background showing).
          h-full of this fixed overlay is the true height. The header's
          top padding is the --qr-top-clear clearance + 10px, same as the
          other headers. */}
      <div className="relative flex h-full w-full max-w-lg flex-col bg-[var(--surface)] text-[var(--text)] shadow-2xl sm:h-auto sm:max-h-[88%] sm:rounded-3xl">
        <div
          className="flex shrink-0 items-center justify-between border-b border-[var(--border)] bg-[var(--surface)] px-5 pb-2.5"
          style={{ paddingTop: "calc(var(--qr-top-clear, 0px) + 0.625rem)" }}
        >
          <h2 className="text-lg font-bold">পাঠের সেটিংস</h2>
          <button type="button" aria-label="বন্ধ করুন" onClick={onClose} className="-mr-2 flex min-h-[44px] min-w-[44px] items-center justify-center rounded-full text-[var(--dim)]">
            <Icon d={I.x} size={22} />
          </button>
        </div>
        <div ref={sheetRef} className="min-h-0 flex-1 overflow-y-auto px-5 pb-safe pt-4 [overflow-anchor:none]">

        {/* লগইন ও সিঙ্ক — সবার আগে। লগইন না করলে সব ডেটা এই ডিভাইসের
            ব্রাউজারেই লোকালে সেভ থাকে; লগইন থাকলে অনলাইনে সিঙ্ক হয়। */}
        <div className="mb-5 rounded-2xl border border-[var(--border)] bg-[var(--tafsir-bg)] px-4 py-3.5">
          {identified ? (
            <>
              <p className="flex items-center gap-2 font-bold">
                <span className="text-[var(--accent)]">
                  <Icon d={I.check} size={18} />
                </span>
                লগইন করা আছে{viewerName ? ` — ${viewerName}` : ""}
              </p>
              <p className="mt-1 text-sm leading-6 text-[var(--dim)]" role="status">
                {!sync.online
                  ? "এখন অফলাইন — সবকিছু এই ডিভাইসে সেভ আছে, অনলাইন হলেই নিজে নিজে সিঙ্ক হয়ে যাবে।"
                  : sync.pending > 0
                    ? `${bn(sync.pending)}টি পরিবর্তন সিঙ্ক হওয়ার অপেক্ষায় আছে।`
                    : "সবকিছু সিঙ্ক হয়ে গেছে — সেটিংস, পড়ার জায়গা, টিকা, মুখস্ত সব অনলাইনে আছে।"}
              </p>
              <button
                type="button"
                disabled={!sync.online || busy !== null}
                onClick={() => {
                  setBusy("sync");
                  setNotice(null);
                  void sync
                    .onSyncNow()
                    .then(() => setNotice("সিঙ্ক হয়ে গেছে।"))
                    .catch(() =>
                      setNotice("সিঙ্ক শেষ হয়নি — ডেটা এই ডিভাইসে সেভ আছে, অনলাইন হলেই আবার চেষ্টা হবে।"),
                    )
                    .finally(() => setBusy(null));
                }}
                className="mt-2.5 flex items-center gap-1.5 rounded-full bg-[var(--accent)] px-4 py-2 text-sm font-bold text-[var(--on-accent)] disabled:opacity-50"
              >
                <Icon d={I.repeat} size={16} />
                {busy === "sync" ? "সিঙ্ক হচ্ছে…" : "এখনই সিঙ্ক করুন"}
              </button>
              <button
                type="button"
                disabled={busy !== null}
                onClick={() => {
                  setBusy("signout");
                  setNotice(null);
                  void sync
                    .onSignOut()
                    .catch(() => setNotice("লগআউট করা যায়নি — আবার চেষ্টা করুন।"))
                    .finally(() => setBusy(null));
                }}
                className="mt-2.5 rounded-full border border-[var(--border)] px-4 py-2 text-sm font-bold disabled:opacity-50"
              >
                {busy === "signout" ? "লগআউট হচ্ছে…" : "লগআউট"}
              </button>
              {sync.guestDataCount > 0 && (
                <div className="mt-3 rounded-xl bg-[var(--surface)] px-3.5 py-3">
                  <p className="text-sm leading-6">
                    এই ডিভাইসে লগইন ছাড়া লোকালে সেভ করা {bn(sync.guestDataCount)}টি ডেটা আছে
                    (পড়ার জায়গা, টিকা, মুখস্ত, টপিকস)। চাইলে সেগুলো আপনার অ্যাকাউন্টে সিঙ্ক করে
                    নিতে পারেন।
                  </p>
                  <button
                    type="button"
                    disabled={!sync.online || busy !== null}
                    onClick={() => {
                      setBusy("migrate");
                      setNotice(null);
                      void sync
                        .onMigrateGuest()
                        .then(() => setNotice("লোকাল ডেটা আপনার অ্যাকাউন্টে সিঙ্ক হয়ে গেছে।"))
                        .catch(() =>
                          setNotice("সিঙ্ক করা যায়নি — ইন্টারনেট সংযোগ দেখে আবার চেষ্টা করুন।"),
                        )
                        .finally(() => setBusy(null));
                    }}
                    className="mt-2 rounded-full bg-[var(--gold-bright)] px-4 py-2 text-sm font-bold text-[var(--on-gold)] disabled:opacity-50"
                  >
                    {busy === "migrate" ? "সিঙ্ক হচ্ছে…" : "লোকাল ডেটা অ্যাকাউন্টে সিঙ্ক করুন"}
                  </button>
                </div>
              )}
            </>
          ) : (
            <>
              <p className="flex items-center gap-2 font-bold">
                <span className="text-[var(--accent)]">
                  <Icon d={I.repeat} size={18} />
                </span>
                লগইন ও সিঙ্ক
              </p>
              <p className="mt-1 text-sm leading-6 text-[var(--dim)]">
                লগইন না করলেও সবকিছু — সেটিংস, প্রতি সূরায় থামার জায়গা, সেভ করা টিকা, মুখস্ত,
                টপিকস — এই ডিভাইসের ব্রাউজারেই লোকালে সেভ থাকে। লগইন করলে অনলাইনে সিঙ্ক হবে,
                অন্য ডিভাইসেও একই ডেটা পাওয়া যাবে।
              </p>
              <button
                type="button"
                onClick={() => setShowLogin(true)}
                className="mt-2.5 rounded-full bg-[var(--accent)] px-4 py-2 text-sm font-bold text-[var(--on-accent)]"
              >
                লগইন করে সিঙ্ক করুন
              </button>
            </>
          )}
          {notice && (
            <p className="mt-2 text-sm font-semibold text-[var(--accent)]" role="status">
              {notice}
            </p>
          )}
        </div>
        {showLogin && (
          <LoginSheet
            identified={identified}
            onRecheckLogin={sync.onRecheckLogin}
            onClose={() => setShowLogin(false)}
          />
        )}

        <p className="mb-2 text-sm font-semibold text-[var(--dim)]">অনুবাদ</p>
        <div className="mb-5 space-y-1.5">
          {TRANSLATION_OPTIONS.map((opt) => (
            <button
              key={opt.value}
              type="button"
              aria-pressed={settings.translation === opt.value}
              onClick={() => onChange({ translation: opt.value })}
              className={`flex w-full items-center justify-between rounded-xl border px-4 py-3 text-left ${
                settings.translation === opt.value
                  ? "border-[var(--accent)] bg-[var(--tafsir-bg)]"
                  : "border-[var(--border)]"
              }`}
            >
              <span>
                <span className="block font-semibold">{opt.label}</span>
                <span className="block text-sm text-[var(--dim)]">{opt.hint}</span>
              </span>
              {settings.translation === opt.value && (
                <span className="text-[var(--accent)]"><Icon d={I.check} /></span>
              )}
            </button>
          ))}
        </div>

        <p className="mb-2 text-sm font-semibold text-[var(--dim)]">তিলাওয়াতের কারি</p>
        <div className="mb-5">
          <select
            value={settings.reciter}
            onChange={(e) => onChange({ reciter: Number(e.target.value) })}
            aria-label="তিলাওয়াতের কারি বাছুন"
            className="w-full rounded-xl border border-[var(--border)] bg-[var(--surface)] px-4 py-3 text-[16px] font-semibold text-[var(--text)] outline-none"
          >
            {RECITERS.map((r) => (
              <option key={r.id} value={r.id}>
                {r.name}
              </option>
            ))}
          </select>
          <p className="mt-1.5 text-sm text-[var(--dim)]">
            অডিও চালু থাকলে এখান থেকে বা প্লেয়ার থেকেও কারি বদলানো যাবে।
          </p>
          <label className="mt-3 flex items-center gap-3 text-[14px] font-semibold text-[var(--text)]">
            <input
              type="checkbox"
              checked={settings.wordHighlight !== false}
              onChange={(e) => onChange({ wordHighlight: e.target.checked })}
              className="h-[18px] w-[18px] accent-[var(--accent)]"
            />
            শব্দে শব্দে বাজানোর সময় বাজছে শব্দটা হাইলাইট করুন
          </label>
          <p className="mt-1.5 text-sm text-[var(--dim)]">
            বন্ধ করলে শব্দে শব্দে তিলাওয়াত শুধু শোনা যাবে, কোনো শব্দ হাইলাইট হবে না।
          </p>
        </div>

        <p className="mb-2 text-sm font-semibold text-[var(--dim)]">আরবি লেখার আকার</p>
        <div className="mb-5 flex items-center gap-3">
          <button
            type="button"
            aria-label="আরবি লেখা ছোট করুন"
            className="rounded-full border border-[var(--border)] px-4 py-2 font-semibold"
            onClick={() => onChange({ arabicScale: Math.max(0.8, Math.round((settings.arabicScale - 0.1) * 10) / 10) })}
          >
            অ−
          </button>
          <span className="min-w-16 text-center font-semibold">{bn(Math.round(settings.arabicScale * 100))}%</span>
          <button
            type="button"
            aria-label="আরবি লেখা বড় করুন"
            className="rounded-full border border-[var(--border)] px-4 py-2 font-semibold"
            onClick={() => onChange({ arabicScale: Math.min(1.6, Math.round((settings.arabicScale + 0.1) * 10) / 10) })}
          >
            অ+
          </button>
          <span className="font-arabic text-2xl" dir="rtl" lang="ar">بِسْمِ ٱللَّهِ</span>
        </div>

        <p className="mb-2 text-sm font-semibold text-[var(--dim)]">থিম</p>
        {/* থিমের দুই গ্রুপ: ডিজাইন (সবুজ-সোনালি, টেক্সচারসহ) আর
            নন-ডিজাইন (মিনিমাল — টেক্সচার নেই; অটোর জায়গায় নিজের রঙ
            বাছাই: গাঢ় রঙে ডার্কার, হালকা রঙে লাইটার ডিজাইন)।
            পছন্দটা প্রতিটি ইউজারের নিজের সেটিং হিসেবে সেভ হয়। */}
        {(
          [
            {
              group: "ডিজাইন",
              hint: "সবুজ-সোনালি রঙ ও ব্যাকগ্রাউন্ড টেক্সচারসহ",
              options: [
                { value: "system", label: "অটো" },
                { value: "light", label: "দিন" },
                { value: "dark", label: "রাত" },
              ],
            },
            {
              group: "নন-ডিজাইন",
              hint: "মিনিমাল — ব্যাকগ্রাউন্ড টেক্সচার নেই; নিজের রঙ বাছুন, অথবা সাদামাটা দিন/রাত",
              options: [
                { value: "minimal-color", label: "রঙ বাছুন" },
                { value: "minimal-light", label: "মিনিমাল দিন" },
                { value: "minimal-dark", label: "মিনিমাল রাত" },
              ],
            },
          ] as Array<{
            group: string;
            hint: string;
            options: Array<{ value: Settings["theme"]; label: string }>;
          }>
        ).map((g) => (
          <div key={g.group} className="mb-3">
            <p className="font-semibold">{g.group}</p>
            <p className="mb-1.5 text-sm text-[var(--dim)]">{g.hint}</p>
            <div className="grid grid-cols-3 gap-1.5" role="group" aria-label={`${g.group} থিম`}>
              {g.options.map((t) => (
                <button
                  key={t.value}
                  type="button"
                  aria-pressed={settings.theme === t.value}
                  aria-label={`${g.group} থিম ${t.label}`}
                  onClick={() => onChange({ theme: t.value })}
                  className={`flex items-center justify-center gap-1.5 rounded-xl border px-2 py-2.5 text-sm font-semibold ${
                    settings.theme === t.value
                      ? "border-[var(--accent)] bg-[var(--tafsir-bg)]"
                      : "border-[var(--border)]"
                  }`}
                >
                  {t.value === "minimal-color" && (
                    <span
                      aria-hidden="true"
                      className="h-4 w-4 shrink-0 rounded-full border border-[var(--border)]"
                      style={{
                        backgroundColor: isHexColor(settings.minimalColor)
                          ? settings.minimalColor
                          : DEFAULT_MINIMAL_COLOR,
                      }}
                    />
                  )}
                  {t.label}
                </button>
              ))}
            </div>
            {g.group === "নন-ডিজাইন" && settings.theme === "minimal-color" && (
              <MinimalColorPicker
                color={settings.minimalColor}
                onChange={(minimalColor) => onChange({ theme: "minimal-color", minimalColor })}
              />
            )}
          </div>
        ))}
        <div className="mb-2" />

        <p className="mb-2 text-sm font-semibold text-[var(--dim)]">বাংলা ফন্ট</p>
        <div className="mb-5 grid grid-cols-2 gap-1.5" role="group" aria-label="বাংলা ফন্ট">
          {(
            [
              { value: "hind", label: "হিন্দ শিলিগুড়ি", family: '"Hind Siliguri", sans-serif' },
              { value: "tiro", label: "টিরো বাংলা", family: '"Tiro Bangla", serif' },
              { value: "anek", label: "আনেক বাংলা", family: '"Anek Bangla", sans-serif' },
              { value: "solaiman", label: "সোলায়মান লিপি", family: '"SolaimanLipi", sans-serif' },
              { value: "kalpurush", label: "কালপুরুষ", family: '"Kalpurush", sans-serif' },
              { value: "baloo", label: "বালু দা ২", family: '"Baloo Da 2", sans-serif' },
              { value: "noto-sans", label: "নোটো সান্স বাংলা", family: '"Noto Sans Bengali", sans-serif' },
              { value: "noto-serif", label: "নোটো সেরিফ বাংলা", family: '"Noto Serif Bengali", serif' },
            ] as Array<{ value: Settings["bengaliFont"]; label: string; family: string }>
          ).map((f) => (
            <button
              key={f.value}
              type="button"
              aria-pressed={settings.bengaliFont === f.value}
              aria-label={`বাংলা ফন্ট ${f.label}`}
              onClick={() => onChange({ bengaliFont: f.value })}
              className={`rounded-xl border px-3 py-2.5 text-left ${
                settings.bengaliFont === f.value
                  ? "border-[var(--accent)] bg-[var(--tafsir-bg)]"
                  : "border-[var(--border)]"
              }`}
            >
              <span className="block text-[17px] font-semibold leading-6" style={{ fontFamily: f.family }}>
                কুরআন পড়ুন
              </span>
              <span className="block text-[13px] text-[var(--dim)]">{f.label}</span>
            </button>
          ))}
        </div>

        <p className="mb-2 text-sm font-semibold text-[var(--dim)]">আরবি ফন্ট</p>
        <div className="mb-5 grid grid-cols-2 gap-1.5" role="group" aria-label="আরবি ফন্ট">
          {(
            [
              { value: "amiri", label: "আমিরি", family: '"Amiri", serif' },
              { value: "scheherazade", label: "শেহেরাজাদ", family: '"Scheherazade New", serif' },
              { value: "noto-naskh", label: "নোটো নাসখ আরবি", family: '"Noto Naskh Arabic", serif' },
              { value: "lateef", label: "লাতিফ", family: '"Lateef", serif' },
              { value: "markazi", label: "মারকাজি টেক্সট", family: '"Markazi Text", serif' },
              { value: "harmattan", label: "হারমাত্তান", family: '"Harmattan", serif' },
              {
                value: "uthmanic",
                label: "উসমানি স্ক্রিপ্ট · মদিনা মুসহাফ",
                family: '"KFGQPC HAFS Uthmanic Script", "Scheherazade New", serif',
              },
            ] as Array<{ value: Settings["arabicFont"]; label: string; family: string }>
          ).map((f) => (
            <button
              key={f.value}
              type="button"
              aria-pressed={settings.arabicFont === f.value}
              aria-label={`আরবি ফন্ট ${f.label}`}
              onClick={() => onChange({ arabicFont: f.value })}
              className={`rounded-xl border px-3 py-2.5 text-left ${
                settings.arabicFont === f.value
                  ? "border-[var(--accent)] bg-[var(--tafsir-bg)]"
                  : "border-[var(--border)]"
              }`}
            >
              <span
                className="block text-right text-[22px] leading-8"
                dir="rtl"
                lang="ar"
                style={{ fontFamily: f.family }}
              >
                بِسْمِ ٱللَّهِ
              </span>
              <span className="block text-[13px] text-[var(--dim)]">{f.label}</span>
            </button>
          ))}
        </div>

        <label className="flex cursor-pointer items-center justify-between gap-3 rounded-xl border border-[var(--border)] px-4 py-3">
          <span>
            <span className="block font-semibold">সব তাফসীর খোলা রাখুন</span>
            <span className="block text-sm text-[var(--dim)]">প্রতিটি আয়াতের নিচে তাফহীমুল কুরআনের টীকা দেখাবে</span>
          </span>
          <input
            type="checkbox"
            className="h-6 w-6 shrink-0 accent-[var(--accent)]"
            checked={settings.showAllTafsir}
            onChange={(e) => onChange({ showAllTafsir: e.target.checked })}
            aria-label="সব তাফসীর খোলা রাখুন"
          />
        </label>

        <label className="mt-1.5 flex cursor-pointer items-center justify-between gap-3 rounded-xl border border-[var(--border)] px-4 py-3">
          <span>
            <span className="block font-semibold">তাজভীদ রঙ</span>
            <span className="block text-sm text-[var(--dim)]">
              আরবি লেখার ভিতরেই গুন্না, মাদ, ক্বলক্বলা, ইখফা, ইদগাম রঙে চিহ্নিত থাকবে। রঙের অর্থ ও
              মাখরাজ নিচের ‘তাজভীদ’ ট্যাবে আছে।
            </span>
          </span>
          <input
            type="checkbox"
            className="h-6 w-6 shrink-0 accent-[var(--accent)]"
            checked={settings.tajweed}
            onChange={(e) => onChange({ tajweed: e.target.checked })}
            aria-label="তাজভীদ রঙ চালু করুন"
          />
        </label>

        <p className="mb-2 mt-4 text-sm font-semibold text-[var(--dim)]">তাজভীদ রঙের সেট</p>
        <TajweedColorSetSwitch
          value={settings.tajweedColorSet}
          onChange={(v) => onChange({ tajweedColorSet: v })}
        />

        {/* উপরের বারের লেবেলের লেখা শো/হাইড — আইকন সবসময় থাকে,
            বন্ধ করলে শুধু লেখাগুলো হাইড হয়ে বারটা ছোট হয়ে যায়। */}
        <p className="mb-2 mt-5 text-sm font-semibold text-[var(--dim)]">স্ক্রিন</p>
        <label className="flex cursor-pointer items-center justify-between gap-3 rounded-xl border border-[var(--border)] px-4 py-3">
          <span>
            <span className="block font-semibold">স্ক্রিন অন রাখুন</span>
            <span className="block text-sm text-[var(--dim)]">
              চালু থাকলে অ্যাপ খোলা থাকা অবস্থায় স্ক্রিন ডিম হবে না, লকও হবে না —
              পড়তে পড়তে স্ক্রিন বন্ধ হয়ে যাবে না।
            </span>
          </span>
          <input
            type="checkbox"
            className="h-6 w-6 shrink-0 accent-[var(--accent)]"
            checked={settings.keepScreenOn}
            onChange={(e) => onChange({ keepScreenOn: e.target.checked })}
            aria-label="স্ক্রিন অন রাখুন"
          />
        </label>

        <p className="mb-2 mt-5 text-sm font-semibold text-[var(--dim)]">উপরের বার</p>
        <label className="flex min-h-[52px] cursor-pointer items-center justify-between gap-3 rounded-xl border border-[var(--border)] px-4 py-3">
          <span>
            <span className="block font-semibold">লেবেলের লেখা দেখান</span>
            <span className="block text-sm text-[var(--dim)]">
              বন্ধ করলে ‘সব সূরা’, ‘চলছে’, ‘শেষ’, ‘শুরু হয়নি’, ‘সেটিংস’ লেখাগুলো হাইড হয়ে যাবে —
              আইকনগুলো আগের মতোই থাকবে ও কাজ করবে।
            </span>
          </span>
          <input
            type="checkbox"
            className="h-6 w-6 shrink-0 accent-[var(--accent)]"
            checked={settings.topBarLabels}
            onChange={(e) => onChange({ topBarLabels: e.target.checked })}
            aria-label="উপরের বারের লেবেলের লেখা দেখান"
          />
        </label>
        </div>
      </div>
    </div>
  );
}

// ---------- Footnote marker rendering ----------
// Tafhim translation carries markers like [১] [২]; each is a tappable button
// that opens that footnote's explanation.
function TafhimTranslation({
  text,
  onNote,
}: {
  text: string;
  onNote: (noteNo: number) => void;
}) {
  const parts = text.split(/(\[[০-৯]+\])/g);
  return (
    <p className="text-[17px] leading-8 text-[var(--text)]">
      {parts.map((part, i) => {
        const m = part.match(/^\[([০-৯]+)\]$/);
        if (!m) return <span key={i}>{part}</span>;
        const noteNo = fromBn(m[1] ?? "০");
        return (
          <button
            key={i}
            type="button"
            aria-label={`টিকা ${bn(noteNo)}-এর ব্যাখ্যা দেখুন`}
            onClick={() => onNote(noteNo)}
            className="mx-0.5 inline-flex min-h-0 -translate-y-1 items-center justify-center rounded-full bg-[var(--accent)] px-1.5 py-0 text-[12px] font-bold leading-5 text-[var(--on-accent)]"
            style={{ minHeight: 20, minWidth: 20 }}
          >
            {bn(noteNo)}
          </button>
        );
      })}
    </p>
  );
}

interface NoteRef {
  ayah: number;
  noteNo: number;
  text: string;
}

// Category picker used on saved tika and memorization items.
function CategorySelect({
  categories,
  value,
  onChange,
  label,
}: {
  categories: Category[];
  value: number | null;
  onChange: (categoryId: number | null) => void;
  label: string;
}) {
  return (
    <label className="flex items-center gap-1.5 text-sm font-semibold text-[var(--dim)]">
      <Icon d={I.tag} size={15} />
      <select
        aria-label={label}
        value={value === null ? "" : String(value)}
        onChange={(e) => onChange(e.target.value === "" ? null : Number(e.target.value))}
        className="max-w-44 rounded-full border border-[var(--border)] bg-[var(--bg)] px-2.5 py-1 text-sm font-semibold text-[var(--text)]"
      >
        <option value="">টপিক নেই</option>
        {categories.map((c) => (
          <option key={c.id} value={c.id}>
            {c.name}
          </option>
        ))}
      </select>
    </label>
  );
}

function NoteSheet({
  note,
  surah,
  surahName,
  saved,
  hasPrev,
  hasNext,
  onPrev,
  onNext,
  onToggleSave,
  onClose,
}: {
  note: NoteRef;
  surah: number;
  surahName: string;
  saved: boolean;
  hasPrev: boolean;
  hasNext: boolean;
  onPrev: () => void;
  onNext: () => void;
  onToggleSave: () => void;
  onClose: () => void;
}) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const scrollTimerRef = useRef<number | null>(null);
  const [resumed, setResumed] = useState(false);
  const scrollKey = `noteScroll:${surah}:${note.ayah}:${note.noteNo}`;
  // Some footnote numbers in the translation have no text in the source
  // at all — say so plainly instead of opening a blank sheet.
  const hasContent = noteHasContent(note.text);

  // Reference navigation: tapping an ayah/tika reference inside the
  // tika opens it inline, on a stack — back returns to the previous
  // view (ultimately the original tika). Read-only: nothing here
  // touches the saved reading place.
  const [refStack, setRefStack] = useState<TikaRef[]>([]);
  const topRef = refStack.length > 0 ? refStack[refStack.length - 1] : null;
  const openRef = (ref: TikaRef) => setRefStack((s) => [...s, ref]);
  const stackLenRef = useRef(0);
  useEffect(() => {
    if (refStack.length > stackLenRef.current) scrollRef.current?.scrollTo({ top: 0 });
    stackLenRef.current = refStack.length;
  }, [refStack.length]);
  // A different tika means a fresh sheet: drop any open reference panel.
  useEffect(() => {
    setRefStack([]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [surah, note.ayah, note.noteNo]);

  // A long tika reopens where reading stopped inside it (per user, on this
  // device); the strip offers a jump back to its start.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const ratio = cacheGet<number>(scrollKey) ?? 0;
    if (ratio > 0.02) {
      requestAnimationFrame(() => {
        el.scrollTop = ratio * (el.scrollHeight - el.clientHeight);
        setResumed(true);
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scrollKey]);

  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    if (scrollTimerRef.current) window.clearTimeout(scrollTimerRef.current);
    scrollTimerRef.current = window.setTimeout(() => {
      const max = el.scrollHeight - el.clientHeight;
      cacheSet(scrollKey, max > 0 ? el.scrollTop / max : 0);
    }, 250);
  };

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center sm:items-center" role="dialog" aria-modal="true" aria-label={`টিকা ${bn(note.noteNo)}`}>
      <button type="button" aria-label="বাইরে ট্যাপ করে বন্ধ করুন" className="absolute inset-0 bg-black/55" onClick={onClose} />
      <div className="relative flex max-h-[85%] w-full max-w-lg flex-col rounded-t-3xl bg-[var(--surface)] text-[var(--text)] shadow-2xl sm:rounded-3xl">
        <div className="star-pattern rounded-t-3xl bg-[var(--header)] px-5 py-4 text-[var(--on-header)] sm:rounded-t-3xl">
          {/* Save icon beside the tika number only; the surah/ayah line
              below stands on its own, from the left edge. */}
          <div className="flex items-center gap-1">
            {topRef ? (
              <button
                type="button"
                aria-label="টিকায় ফিরুন"
                onClick={() => setRefStack((s) => s.slice(0, -1))}
                className="-ml-1 flex min-h-[30px] min-w-[28px] shrink-0 items-center justify-center rounded-full"
              >
                <Icon d={I.back} size={20} />
              </button>
            ) : (
              hasContent && (
              <button
                type="button"
                aria-label={saved ? "টিকাটি সেভ করা আছে — সেভ তুলে নিন" : "টিকাটি সেভ করুন"}
                aria-pressed={saved}
                onClick={onToggleSave}
                className={`-ml-1 flex min-h-[30px] min-w-[28px] shrink-0 items-center justify-center rounded-full ${saved ? "text-[var(--gold-bright)]" : ""}`}
              >
                <svg width="22" height="22" viewBox="0 0 24 24" fill={saved ? "currentColor" : "none"} stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" aria-hidden="true">
                  <path d={I.bookmark} />
                </svg>
              </button>
              )
            )}
            <p className="min-w-0 flex-1 text-lg font-bold leading-6">
              {topRef
                ? topRef.kind === "tika"
                  ? `টিকা ${bn(topRef.noteNo)}`
                  : `আয়াত ${bn(topRef.ayah)}`
                : `টিকা ${bn(note.noteNo)}`}
            </p>
            <button type="button" aria-label="বন্ধ করুন" onClick={onClose} className="-mr-1 flex min-h-[32px] min-w-[32px] shrink-0 items-center justify-center rounded-full">
              <Icon d={I.x} />
            </button>
          </div>
          <p className="text-sm font-medium text-[var(--header-dim)]">
            {topRef ? (
              <>
                সূরা <span className="font-bold text-[var(--gold-bright)]">{bn(topRef.surah)}</span> · {bengaliSurahName(topRef.surah)} ·{" "}
                {topRef.kind === "tika" ? `টীকা ${bn(topRef.noteNo)}` : `আয়াত ${bn(topRef.ayah)}`}
              </>
            ) : (
              <>
                সূরা <span className="font-bold text-[var(--gold-bright)]">{bn(surah)}</span> · {surahName} · আয়াত {bn(note.ayah)}
              </>
            )}
          </p>
        </div>
        {resumed && !topRef && (
          <div className="flex items-center gap-2 border-b border-[var(--border)] bg-[var(--saved-bg)] px-5 py-2 text-sm font-semibold" role="status">
            <span className="flex-1">যেখানে থেমেছিলেন, টিকার সেখান থেকেই দেখানো হচ্ছে</span>
            <button
              type="button"
              className="shrink-0 rounded-full bg-[var(--accent)] px-3 py-1 text-[13px] font-bold text-[var(--on-accent)]"
              onClick={() => {
                scrollRef.current?.scrollTo({ top: 0, behavior: "smooth" });
                cacheSet(scrollKey, 0);
                setResumed(false);
              }}
            >
              শুরু থেকে
            </button>
          </div>
        )}
        <div ref={scrollRef} onScroll={onScroll} className="overflow-y-auto px-5 py-4">
          {topRef ? (
            topRef.kind === "ayah" ? (
              <RefAyahPanel
                key={`ayah-${topRef.surah}-${topRef.ayah}`}
                surah={topRef.surah}
                ayah={topRef.ayah}
              />
            ) : (
              <RefTikaPanel
                key={`tika-${topRef.surah}-${topRef.noteNo}`}
                surah={topRef.surah}
                noteNo={topRef.noteNo}
                onOpenRef={openRef}
              />
            )
          ) : hasContent ? (
            note.text.split(/\n+/).map((para, i) => (
              <p key={i} className="mb-3 text-[16px] leading-8">
                <TikaTextWithRefs text={para} currentSurah={surah} onOpenRef={openRef} />
              </p>
            ))
          ) : (
            <p className="py-6 text-center font-semibold text-[var(--dim)]" role="status">
              এই টিকায় কোনো কন্টেন্ট নেই।
            </p>
          )}
        </div>
        <div className="border-t border-[var(--border)] px-5 py-3 pb-safe">
          {/* No save/topic row here: the bookmark icon beside the tika
              number shows and changes the saved state; a topic is
              picked from the saved-tika list. */}
          <div className="flex items-center justify-between">
            <button
              type="button"
              disabled={!hasPrev}
              onClick={() => { setRefStack([]); onPrev(); }}
              className="flex items-center gap-1 rounded-full border border-[var(--border)] px-4 py-2 font-semibold disabled:opacity-35"
            >
              <Icon d={I.chevL} size={18} /> আগের টিকা
            </button>
            <button
              type="button"
              disabled={!hasNext}
              onClick={() => { setRefStack([]); onNext(); }}
              className="flex items-center gap-1 rounded-full border border-[var(--border)] px-4 py-2 font-semibold disabled:opacity-35"
            >
              পরের টিকা <Icon d={I.chevR} size={18} />
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}



// টিকার লেখা: আরবি অংশ (উৎসে যা আছে, আর রেফারেন্স ধরে সার্ভার যা ফিরিয়ে
// দিয়েছে — restoreTikaArabic) পাঠকের আরবি ফন্টে বড় করে, ডান-থেকে-বামে।
// ডিজিটাল উৎসে যেখানে আরবির জায়গায় "আরবী----------------" ড্যাশ আছে আর
// টিকা নিজে কোনো আয়াতের রেফারেন্স দেয়নি (হাদীসের উদ্ধৃতি, একক আরবি শব্দ),
// সেখানে ড্যাশের বদলে ছোট্ট সৎ চিহ্ন — অনুমান করে আরবি বসানো হয় না।
const TIKA_TOKEN =
  /(\{audio\}[^{]*\{\/audio\})|(আরবী\s*-{4,}|(?<!-)-{6,}(?!-)|\(\s*-{4,}\s*\))|([\u0600-\u06FF\uFB50-\uFEFF]+(?:[ \u00a0]+[\u0600-\u06FF\uFB50-\uFEFF]+)*)/g;

function RichTikaText({ text }: { text: string }) {
  const out: ReactNode[] = [];
  let last = 0;
  let m: RegExpExecArray | null;
  TIKA_TOKEN.lastIndex = 0;
  while ((m = TIKA_TOKEN.exec(text)) !== null) {
    if (m.index > last) out.push(text.slice(last, m.index));
    if (m[2]) {
      out.push(
        <span
          key={m.index}
          className="mx-0.5 inline-block rounded-full border border-[var(--border)] bg-[var(--tafsir-bg)] px-2 py-0.5 align-middle text-[12px] font-bold leading-5 text-[var(--dim)]"
          title="এই জায়গার আরবি মূল পাঠ ডিজিটাল উৎসে নেই — ছাপা বইয়ে আছে"
        >
          আরবি মূল উৎসে নেই
        </span>,
      );
    } else if (m[3]) {
      out.push(
        <span
          key={m.index}
          dir="rtl"
          lang="ar"
          className="font-arabic text-[1.3em] leading-[1.9] text-[var(--accent)] [unicode-bidi:isolate]"
        >
          {m[3]}
        </span>,
      );
    }
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return <>{out}</>;
}

// Tika text with clickable references: plain stretches keep the
// Arabic-span / dash-chip rendering of RichTikaText; a resolved
// ayah/tika reference becomes a tappable link that opens inline
// inside the tika sheet (never a navigation, never a place save).
function TikaTextWithRefs({
  text,
  currentSurah,
  onOpenRef,
}: {
  text: string;
  currentSurah: number;
  onOpenRef: (ref: TikaRef) => void;
}) {
  const segments = useMemo(() => parseReferences(text, currentSurah), [text, currentSurah]);
  return (
    <>
      {segments.map((seg, i) =>
        seg.ref ? (
          <button
            key={i}
            type="button"
            onClick={() => onOpenRef(seg.ref)}
            className="font-bold text-[var(--accent)] underline"
            aria-label={
              seg.ref.kind === "ayah"
                ? `আয়াতটি দেখুন: সূরা ${bengaliSurahName(seg.ref.surah)} ${bn(seg.ref.ayah)}`
                : `টিকাটি দেখুন: সূরা ${bengaliSurahName(seg.ref.surah)} টীকা ${bn(seg.ref.noteNo)}`
            }
          >
            {seg.text}
          </button>
        ) : (
          <RichTikaText key={i} text={seg.text} />
        ),
      )}
    </>
  );
}

// The ayah a reference points to, opened inline inside the tika
// sheet: Arabic text + Bengali translation, as in the reader
// (ayah 1 keeps its Bismillah on its own line above it).
// Read-only — it never touches the saved reading place.
function RefAyahPanel({ surah, ayah }: { surah: number; ayah: number }) {
  const q = useQuery({
    queryKey: ["surah", surah],
    queryFn: () => fetchSurahData(surah),
    placeholderData: () => cacheGet<SurahData>(`surah:${surah}`) ?? undefined,
    staleTime: Infinity,
  });
  const a = q.data?.ayahs.find((x) => x.number === ayah);
  if (q.isPending && !q.data) {
    return <p className="py-6 text-center font-semibold text-[var(--dim)]">আয়াতটি লোড হচ্ছে…</p>;
  }
  if (!a) {
    return (
      <p className="py-6 text-center font-semibold text-[var(--dim)]" role="status">
        আয়াতটি পাওয়া যায়নি।
      </p>
    );
  }
  return (
    <div>
      {q.data?.bismillah && ayah === 1 ? (
        <p dir="rtl" lang="ar" className="font-arabic mb-3 text-center text-[24px] leading-[1.9]">
          {q.data.bismillah}
        </p>
      ) : null}
      <p dir="rtl" lang="ar" className="font-arabic mb-3 text-right text-[28px] leading-[2.2]">
        <AlefSafe text={a.arabic} />
      </p>
      {a.bengali ? <p className="text-[16px] leading-8">{a.bengali}</p> : null}
    </div>
  );
}

// The tika a reference points to, opened inline inside the tika
// sheet, with its own references tappable (nested refs push onto
// the same stack). The context line says which ayah it belongs to.
function RefTikaPanel({
  surah,
  noteNo,
  onOpenRef,
}: {
  surah: number;
  noteNo: number;
  onOpenRef: (ref: TikaRef) => void;
}) {
  const q = useQuery({
    queryKey: ["tafsir", surah],
    queryFn: () => fetchTafsirData(surah),
    placeholderData: () => cacheGet<TafsirData>(`tafsir:${surah}`) ?? undefined,
    staleTime: Infinity,
    retry: 1,
  });
  const data = q.data ? cleanTafsirData(q.data) : undefined;
  let found: { ayah: number; text: string } | null = null;
  if (data) {
    for (const a of data.ayahs) {
      const n = a.notes.find((x) => x.noteNo === noteNo);
      if (n) {
        found = { ayah: a.number, text: n.text };
        break;
      }
    }
  }
  if (q.isPending && !data) {
    return <p className="py-6 text-center font-semibold text-[var(--dim)]">টিকাটি লোড হচ্ছে…</p>;
  }
  if (!found || !noteHasContent(found.text)) {
    return (
      <p className="py-6 text-center font-semibold text-[var(--dim)]" role="status">
        টিকাটি পাওয়া যায়নি।
      </p>
    );
  }
  return (
    <div>
      <p className="mb-3 text-sm font-semibold text-[var(--dim)]">আয়াত {bn(found.ayah)}-এর টীকা</p>
      {found.text.split(/\n+/).map((para, i) => (
        <p key={i} className="mb-3 text-[16px] leading-8">
          <TikaTextWithRefs text={para} currentSurah={surah} onOpenRef={onOpenRef} />
        </p>
      ))}
    </div>
  );
}

// A tika whose text is empty — or punctuation alone, like the ")" the
// source leaves behind — has no content to show.
function noteHasContent(text: string): boolean {
  return /[\p{L}\p{N}]/u.test(text);
}

// The source sprinkles bogus টিকা ০ entries (text ")") through some surahs
// (৪৫, ৩৫, …), and an on-phone offline cache may still hold them: drop
// note ০ everywhere, so আগের/পরের টিকা steps between real tikas only.
function cleanTafsirData(data: TafsirData): TafsirData {
  return {
    ...data,
    ayahs: data.ayahs.map((a) => ({ ...a, notes: a.notes.filter((n) => n.noteNo > 0) })),
  };
}


// তাফহীমের সূরা-পরিচিতির হেডিং (নামকরণ, নাযিলের সময়-কাল, ঐতিহাসিক
// পটভূমি, বিষয়বস্তু ও মূল বক্তব্য …) ডিজিটাল উৎসে কোনো লাইন-ব্রেক বা
// মার্কআপ ছাড়াই একটানা লেখার ভেতরে মিশে আছে — তাই আগে পুরো পরিচিতি
// একটা লম্বা ব্লক দেখাত, হেডিং চেনা যেত না। ছাপা বইয়ের পরিচিত হেডিংগুলো
// বাক্য শেষের (।) পরে বসলে সেগুলো চিনে আলাদা হেডিং হিসেবে দেখানো হয়;
// লেখা হুবহু উৎসেরই থাকে, শুধু ভাগ আর সাজ বদলায়। শানে নুযূল তাফহীমে
// আলাদা হেডিংয়ে নেই — নাযিলের সময়-কাল / ঐতিহাসিক পটভূমির ভেতরেই
// আলোচিত; ‘সংক্ষিপ্ত ব্যাখ্যা ও শিক্ষা’ নামে কোনো অংশও এই উৎসে নেই,
// তাই বানিয়ে হেডিং বসানো হয় না।
const INTRO_HEADINGS = [
  "নাযিলের সময়কাল ও সূরার অংশসমূহ",
  "নাযিলের সময়-কাল ও সূরার অংশসমূহ",
  "বিসমিল্লাহ না লেখার কারণ",
  "আলোচ্য বিষয় ও মূল বক্তব্য",
  "বিষয়বস্তু ও কেন্দ্রীয় বিষয়",
  "বিষয়বস্তু ও আলোচ্য বিষয়",
  "বিষয়বস্তু ও আলোচ্য বিষয়",
  "বিষয়বস্তু ও মূল বক্তব্য",
  "বিষয়বস্তু ও মুল বক্তব্য",
  "নাযিল হওয়ার সময়-কাল",
  "নাযিল হওয়ার সময়কাল",
  "নাযিলের সময়-কাল",
  "নাযিলের সময়কাল",
  "ঐতিহাসিক পটভূমি",
  "ঐতিহাসিক প্রেক্ষাপট",
  "নাযিলের প্রেক্ষাপট",
  "নাযিলের উপলক্ষ",
  "সূরার বিষয়বস্তু",
  "কেন্দ্রীয় বিষয়",
  "আলোচ্য বিষয়",
  "শানে নুযূল",
  "শানে নুযুল",
  "মূল বক্তব্য",
  "নামকরণ",
  "বিষয়বস্তু",
];

function introHeadingPattern(heading: string): string {
  // উৎসে য় কখনো য+়, হাইফেন কখনো – : দুটোই ধরবে।
  return heading
    .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    .replace(/(?:\u09DF|\u09AF\u09BC)/g, "(?:\u09DF|\u09AF\u09BC)")
    .replace(/(?:\u09DC|\u09A1\u09BC)/g, "(?:\u09DC|\u09A1\u09BC)")
    .replace(/-/g, "[-\u2013]");
}

function splitIntroSections(intro: string): { heading?: string; body: string }[] {
  const text = intro.trim();
  const re = new RegExp(
    `(^|[।?!]\\s+)(${INTRO_HEADINGS.map(introHeadingPattern).join("|")})(?=\\s)`,
    "g",
  );
  const family = (h: string) =>
    h.includes("বিষ") || h.includes("বক্তব্য") || h.includes("কেন্দ্র") || h.includes("আলোচ্য") || h.includes("আলোচ্য")
      ? "subject"
      : h.includes("সম")
        ? "time"
        : h;
  const seen = new Set<string>();
  const cuts: { start: number; heading: string; bodyStart: number }[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const heading = m[2] ?? "";
    const fam = family(heading);
    if (seen.has(fam)) continue;
    seen.add(fam);
    cuts.push({
      start: m.index + (m[1]?.length ?? 0),
      heading,
      bodyStart: m.index + m[0].length,
    });
  }
  if (cuts.length === 0) return [{ body: text }];
  const out: { heading?: string; body: string }[] = [];
  const first = cuts[0];
  if (first && first.start > 0) out.push({ body: text.slice(0, first.start).trim() });
  cuts.forEach((cut, i) => {
    const end = cuts[i + 1]?.start ?? text.length;
    out.push({ heading: cut.heading, body: text.slice(cut.bodyStart, end).trim() });
  });
  return out.filter((sec) => sec.heading || sec.body);
}

// Surah introduction / নাযিলের প্রেক্ষাপট, shown as a popup sheet like a tika.
function IntroSheet({
  surah,
  surahName,
  intro,
  onClose,
}: {
  surah: number;
  surahName: string;
  intro: string;
  onClose: () => void;
}) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const scrollTimerRef = useRef<number | null>(null);
  const [resumed, setResumed] = useState(false);
  const scrollKey = `noteScroll:intro:${surah}`;

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const ratio = cacheGet<number>(scrollKey) ?? 0;
    if (ratio > 0.02) {
      requestAnimationFrame(() => {
        el.scrollTop = ratio * (el.scrollHeight - el.clientHeight);
        setResumed(true);
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scrollKey]);

  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    if (scrollTimerRef.current) window.clearTimeout(scrollTimerRef.current);
    scrollTimerRef.current = window.setTimeout(() => {
      const max = el.scrollHeight - el.clientHeight;
      cacheSet(scrollKey, max > 0 ? el.scrollTop / max : 0);
    }, 250);
  };

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center sm:items-center" role="dialog" aria-modal="true" aria-label={`সূরা ${bn(surah)} · ${surahName} পরিচিতি ও নাযিলের প্রেক্ষাপট`}>
      <button type="button" aria-label="বাইরে ট্যাপ করে বন্ধ করুন" className="absolute inset-0 bg-black/55" onClick={onClose} />
      <div className="relative flex max-h-[85%] w-full max-w-lg flex-col rounded-t-3xl bg-[var(--surface)] text-[var(--text)] shadow-2xl sm:rounded-3xl">
        <div className="star-pattern rounded-t-3xl bg-[var(--header)] px-5 py-4 text-[var(--on-header)] sm:rounded-t-3xl">
          <div className="flex items-center justify-between gap-3">
            <div className="min-w-0">
              <p className="text-lg font-bold leading-6">
                সূরা <span className="text-[var(--gold-bright)]">{bn(surah)}</span> · {surahName}
              </p>
              <p className="mt-0.5 text-sm font-medium leading-5 text-[var(--header-dim)]">
                সূরা পরিচিতি ও নাযিলের প্রেক্ষাপট
              </p>
            </div>
            <button type="button" aria-label="বন্ধ করুন" onClick={onClose} className="shrink-0 rounded-full p-2">
              <Icon d={I.x} />
            </button>
          </div>
        </div>
        {resumed && (
          <div className="flex items-center gap-2 border-b border-[var(--border)] bg-[var(--saved-bg)] px-5 py-2 text-sm font-semibold" role="status">
            <span className="flex-1">যেখানে থেমেছিলেন, সেখান থেকেই দেখানো হচ্ছে</span>
            <button
              type="button"
              className="shrink-0 rounded-full bg-[var(--accent)] px-3 py-1 text-[13px] font-bold text-[var(--on-accent)]"
              onClick={() => {
                scrollRef.current?.scrollTo({ top: 0, behavior: "smooth" });
                cacheSet(scrollKey, 0);
                setResumed(false);
              }}
            >
              শুরু থেকে
            </button>
          </div>
        )}
        <div ref={scrollRef} onScroll={onScroll} className="overflow-y-auto px-5 py-4 pb-safe">
          {splitIntroSections(intro).map((sec, i) => (
            <section key={i} className="mb-5 last:mb-1">
              {sec.heading && (
                <h3 className="mb-2 flex items-center gap-2 text-[17px] font-bold text-[var(--accent)]">
                  <span className="h-5 w-1 shrink-0 rounded-full bg-[var(--gold-bright)]" aria-hidden="true" />
                  {sec.heading}
                </h3>
              )}
              {sec.body
                .split(/\n+/)
                .flatMap((para) => para.split(/(?<=।)\s+(?=[(（][০-৯0-9]+[)）])/))
                .filter(Boolean)
                .map((para, j) => (
                  <p key={j} className="mb-3 text-[16px] leading-8 last:mb-0"><RichTikaText text={para} /></p>
                ))}
            </section>
          ))}
        </div>
        <div className="border-t border-[var(--border)] px-4 py-3 pb-safe">
          <button
            type="button"
            onClick={onClose}
            aria-label={`সূরা ${bn(surah)} · ${surahName} পড়ুন`}
            className="flex w-full items-center justify-center gap-2 rounded-2xl bg-[var(--gold-bright)] px-5 py-3.5 text-base font-bold text-[var(--on-gold)] shadow-md"
          >
            <Icon d={I.bookOpen} size={18} /> এই সূরা পড়ুন
          </button>
        </div>
      </div>
    </div>
  );
}

// Tap the yellow ayah pill in the reader header: jump to any surah:ayah.
// One clear flow (the old sheet had two competing forms — a typed reference
// AND a dropdown — so it read as clutter): the destination surah up top in
// the green header, two big number boxes (সূরা : আয়াত) under it, an ayah
// slider for scrubbing, and the surah list folded away until asked for.
function GoToSheet({
  surahs,
  currentSurah,
  currentAyah,
  historyItems,
  onJumpHistory,
  onGo,
  onClose,
}: {
  surahs: SurahMeta[];
  currentSurah: number;
  currentAyah: number;
  // Older saved places in this surah (newest excluded — that is where
  // the reader already is): one tap jumps straight there.
  historyItems: { key: string; label: string; ayah: number; page?: number }[];
  onJumpHistory: (item: { key: string; label: string; ayah: number; page?: number }) => void;
  onGo: (surah: number, ayah: number) => void;
  onClose: () => void;
}) {
  const [surahText, setSurahText] = useState(bn(currentSurah));
  const [ayahText, setAyahText] = useState(bn(currentAyah));
  const [listOpen, setListOpen] = useState(false);
  const [query, setQuery] = useState("");
  const listRef = useRef<HTMLDivElement | null>(null);

  const toEn = (v: string) =>
    v
      .replace(/[০-৯]/g, (d) => String(BN_DIGITS.indexOf(d)))
      .replace(/[٠-٩]/g, (d) => String(AR_DIGITS.indexOf(d)));
  const surahNo = Number(toEn(surahText));
  const ayahNo = Number(toEn(ayahText));
  const meta = surahs.find((x) => x.number === surahNo);
  const ayahValid =
    !!meta && Number.isInteger(ayahNo) && ayahNo >= 1 && ayahNo <= meta.ayahCount;
  const valid = !!meta && ayahValid;
  const problem = !surahText
    ? null
    : !meta
      ? "সূরার নম্বর ১ থেকে ১১৪-এর মধ্যে দিন।"
      : ayahText && !ayahValid
        ? `সূরা ${meta.bengaliName || meta.englishName}-এ মোট ${bn(meta.ayahCount)} আয়াত — ১ থেকে ${bn(meta.ayahCount)}-এর মধ্যে দিন।`
        : null;

  // Typing or pasting a whole reference (২:২৫৫, সূরা ২ আয়াত ২৫৫) into
  // either box fills both; otherwise the box keeps digits only, shown in
  // Bengali numerals however they were typed.
  const onNumber = (value: string, set: (v: string) => void) => {
    const clean = toEn(value);
    const m =
      clean.match(/সূরা\s*(\d{1,3})[^\d]*আয়াত\s*(\d{1,3})/) ??
      clean.match(/(\d{1,3})\s*[:/]\s*(\d{1,3})/);
    if (m) {
      setSurahText(bn(m[1] ?? ""));
      setAyahText(bn(m[2] ?? ""));
      return;
    }
    set(bn(clean.replace(/\D/g, "").slice(0, 3)));
  };

  const setAyah = (n: number) => {
    if (!meta) return;
    setAyahText(bn(Math.min(meta.ayahCount, Math.max(1, n))));
  };

  const pickSurah = (n: number) => {
    if (n !== surahNo) setAyahText("১");
    setSurahText(bn(n));
    setListOpen(false);
    setQuery("");
  };

  const q = query.trim();
  const filtered = q
    ? surahs.filter(
        (x) =>
          (x.bengaliName || "").includes(q) ||
          x.englishName.toLowerCase().includes(q.toLowerCase()) ||
          x.arabicName.includes(q) ||
          String(x.number) === toEn(q) ||
          bn(x.number).startsWith(q),
      )
    : surahs;

  // Opening the list lands on the surah already in the box, not at সূরা ১.
  useEffect(() => {
    if (!listOpen || query) return;
    const el = listRef.current?.querySelector<HTMLElement>(`[data-goto-surah="${surahNo}"]`);
    if (el && listRef.current) listRef.current.scrollTop = Math.max(0, el.offsetTop - 56);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [listOpen]);

  const submit = () => {
    if (valid && meta) onGo(meta.number, ayahNo);
  };
  const enterToGo = (e: { key: string }) => {
    if (e.key === "Enter") submit();
  };
  const numberBox =
    "h-16 w-full rounded-2xl border border-[var(--border)] bg-[var(--bg)] text-center text-[34px] font-bold leading-none text-[var(--text)] outline-none focus:border-[var(--accent)] focus:ring-2 focus:ring-[var(--accent)]/25";

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center sm:items-center" role="dialog" aria-modal="true" aria-label="সূরা ও আয়াতে যান">
      <button type="button" aria-label="বাইরে ট্যাপ করে বন্ধ করুন" className="absolute inset-0 bg-black/55" onClick={onClose} />
      <div className="relative flex max-h-[92%] w-full max-w-lg flex-col overflow-hidden rounded-t-3xl bg-[var(--surface)] text-[var(--text)] shadow-2xl sm:rounded-3xl">
        {/* Destination, in the same green header as the tika sheets: it
            follows the numbers below as they change, so the reader always
            sees which surah they are about to land in. */}
        <div className="star-pattern bg-[var(--header)] px-5 pb-4 pt-3 text-[var(--on-header)]">
          <div className="flex items-center justify-between">
            <p className="text-[13px] font-bold tracking-wide text-[var(--gold-bright)]">আয়াতে যান</p>
            <button type="button" aria-label="বন্ধ করুন" onClick={onClose} className="-mr-2 flex min-h-10 min-w-10 items-center justify-center rounded-full">
              <Icon d={I.x} />
            </button>
          </div>
          <div className="flex min-h-[52px] items-center gap-3">
            {meta ? (
              <>
                <div className="min-w-0 flex-1">
                  <p className="truncate text-[21px] font-bold leading-7">
                    {meta.bengaliName || meta.englishName}
                  </p>
                  <p className="flex items-center gap-1.5 text-[13px] text-[var(--header-dim)]">
                    <span>
                      সূরা <span className="font-bold text-[var(--gold-bright)]">{bn(meta.number)}</span>
                    </span>
                    <RevelationIcon revelation={meta.revelation} size={15} />
                    <span>মোট {bn(meta.ayahCount)} আয়াত</span>
                  </p>
                </div>
                <p className="font-arabic shrink-0 text-[30px] leading-none text-[var(--gold-bright)]" dir="rtl" lang="ar">
                  {meta.arabicName}
                </p>
              </>
            ) : (
              <p className="text-[17px] font-semibold text-[var(--header-dim)]">
                সূরার নম্বর দিন — ১ থেকে ১১৪
              </p>
            )}
          </div>
        </div>

        <div className="overflow-y-auto px-5 pb-safe pt-4">
          <div className="grid grid-cols-[1fr_auto_1fr] items-end gap-2.5">
            <label className="block">
              <span className="mb-1.5 block text-center text-[13px] font-bold text-[var(--dim)]">সূরা</span>
              <input
                value={surahText}
                onChange={(e) => onNumber(e.target.value, setSurahText)}
                onKeyDown={enterToGo}
                onFocus={(e) => e.target.select()}
                inputMode="numeric"
                aria-label="সূরার নম্বর"
                className={numberBox}
              />
            </label>
            <span className="flex h-16 items-center text-[30px] font-bold text-[var(--dim)]" aria-hidden="true">:</span>
            <label className="block">
              <span className="mb-1.5 block text-center text-[13px] font-bold text-[var(--dim)]">আয়াত</span>
              <input
                value={ayahText}
                onChange={(e) => onNumber(e.target.value, setAyahText)}
                onKeyDown={enterToGo}
                onFocus={(e) => e.target.select()}
                inputMode="numeric"
                aria-label="আয়াত নম্বর"
                className={numberBox}
              />
            </label>
          </div>

          {meta && (
            <div className="mt-4">
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  aria-label="এক আয়াত পেছনে"
                  onClick={() => setAyah((ayahValid ? ayahNo : 1) - 1)}
                  className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full border border-[var(--border)] text-[20px] font-bold text-[var(--dim)]"
                >
                  −
                </button>
                <input
                  type="range"
                  min={1}
                  max={meta.ayahCount}
                  value={ayahValid ? ayahNo : 1}
                  onChange={(e) => setAyah(Number(e.target.value))}
                  aria-label={`আয়াত বাছুন, ১ থেকে ${bn(meta.ayahCount)}`}
                  className="min-w-0 flex-1 accent-[var(--accent)]"
                />
                <button
                  type="button"
                  aria-label="এক আয়াত সামনে"
                  onClick={() => setAyah((ayahValid ? ayahNo : 1) + 1)}
                  className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full border border-[var(--border)] text-[var(--dim)]"
                >
                  <Icon d={I.plus} size={18} />
                </button>
              </div>
              <div className="mt-1 flex items-center justify-between">
                <button type="button" onClick={() => setAyah(1)} className="rounded-full px-2 py-1 text-[13px] font-semibold text-[var(--dim)]">
                  প্রথম আয়াত
                </button>
                <button type="button" onClick={() => setAyah(meta.ayahCount)} className="rounded-full px-2 py-1 text-[13px] font-semibold text-[var(--dim)]">
                  শেষ আয়াত · {bn(meta.ayahCount)}
                </button>
              </div>
            </div>
          )}

          {problem && (
            <p className="mt-3 rounded-2xl border border-[var(--gold-bright)] bg-[var(--saved-bg)] px-4 py-2.5 text-center text-sm font-semibold" role="alert">
              {problem}
            </p>
          )}

          {historyItems.length > 0 && (
            <div className="mt-4">
              <p className="mb-2 text-[13px] font-bold text-[var(--dim)]">আগের জায়গা</p>
              <div className="flex flex-wrap gap-2">
                {historyItems.map((item) => (
                  <button
                    key={item.key}
                    type="button"
                    onClick={() => onJumpHistory(item)}
                    className="min-h-0 shrink-0 rounded-full border border-[var(--border)] px-3 py-1 text-[13px] font-bold text-[var(--dim)]"
                  >
                    {item.label}
                  </button>
                ))}
              </div>
            </div>
          )}

          <button
            type="button"
            aria-expanded={listOpen}
            onClick={() => setListOpen((v) => !v)}
            className="mt-4 flex w-full items-center gap-2.5 rounded-2xl border border-[var(--border)] px-4 py-3 text-left font-bold"
          >
            <span className="text-[var(--accent)]"><Icon d={I.list} size={19} /></span>
            <span className="flex-1">সূরার তালিকা থেকে বাছুন</span>
            <span className={`text-[var(--dim)] transition-transform ${listOpen ? "rotate-180" : ""}`}>
              <Icon d={I.chevD} size={19} />
            </span>
          </button>

          {listOpen && (
            <div className="mt-2 overflow-hidden rounded-2xl border border-[var(--border)]">
              <div className="flex items-center gap-2 border-b border-[var(--border)] bg-[var(--bg)] px-3.5">
                <span className="shrink-0 text-[var(--dim)]"><Icon d={I.search} size={18} /></span>
                <input
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="সূরার নাম বা নম্বর"
                  aria-label="সূরা খুঁজুন"
                  className="qr-search-input min-w-0 flex-1 bg-transparent py-2.5 font-semibold outline-none placeholder:font-medium placeholder:text-[var(--dim)]"
                />
                {query && (
                  <button type="button" aria-label="খোঁজা মুছুন" onClick={() => setQuery("")} className="shrink-0 rounded-full p-1.5 text-[var(--dim)]">
                    <Icon d={I.x} size={17} />
                  </button>
                )}
              </div>
              <div ref={listRef} className="relative max-h-60 overflow-y-auto p-1.5">
                {filtered.map((x) => {
                  const selected = x.number === surahNo;
                  return (
                    <button
                      key={x.number}
                      type="button"
                      data-goto-surah={x.number}
                      aria-pressed={selected}
                      onClick={() => pickSurah(x.number)}
                      className="flex w-full items-center gap-2.5 rounded-xl px-2 py-1.5 text-left"
                    >
                      <StarBadge
                        label={bn(x.number)}
                        size={36}
                        filled={selected}
                        tone={selected ? "var(--gold-bright)" : MEDALLION_TONES[x.number % MEDALLION_TONES.length]}
                        labelColor={selected ? "#2a2003" : undefined}
                      />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate font-bold leading-6">
                          {x.bengaliName || x.englishName}
                          {x.number === currentSurah && (
                            <span className="ml-2 text-[12px] font-bold text-[var(--accent)]">এখন পড়ছেন</span>
                          )}
                        </span>
                        <span className="block text-[12.5px] leading-4 text-[var(--dim)]">
                          {bn(x.ayahCount)} আয়াত
                        </span>
                      </span>
                      <span className="font-arabic shrink-0 text-[20px] leading-none text-[var(--accent)]" dir="rtl" lang="ar">
                        {x.arabicName}
                      </span>
                      {selected && (
                        <span className="shrink-0 text-[var(--gold)]"><Icon d={I.check} size={19} /></span>
                      )}
                    </button>
                  );
                })}
                {filtered.length === 0 && (
                  <p className="py-8 text-center text-sm font-semibold text-[var(--dim)]">
                    কোনো সূরা মিলল না — নাম বা নম্বর বদলে দেখুন।
                  </p>
                )}
              </div>
            </div>
          )}

          <button
            type="button"
            onClick={submit}
            disabled={!valid}
            className="mb-4 mt-4 flex w-full items-center justify-center gap-2 rounded-full bg-[var(--accent)] px-5 py-3.5 text-[17px] font-bold text-[var(--on-accent)] disabled:opacity-40"
          >
            {valid && meta ? `সূরা ${bn(meta.number)} · আয়াত ${bn(ayahNo)}-এ যান` : "সেই আয়াতে যান"}
            <Icon d={I.chevR} size={19} />
          </button>
        </div>
      </div>
    </div>
  );
}

// মুসহাফের নির্দিষ্ট পৃষ্ঠায় যান: পৃষ্ঠা নম্বরে ট্যাপ করলেই এই শিট —
// পুরো মুসহাফের ১–৬০৪ যেকোনো পৃষ্ঠা, আর এই সূরার পৃষ্ঠাগুলো এক ট্যাপে।
function PageGoSheet({
  currentPage,
  surahPages,
  onGo,
  onClose,
}: {
  currentPage: number;
  surahPages: number[];
  onGo: (page: number) => Promise<void>;
  onClose: () => void;
}) {
  const [text, setText] = useState(bn(currentPage));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const toEn = (v: string) =>
    v
      .replace(/[০-৯]/g, (d) => String(BN_DIGITS.indexOf(d)))
      .replace(/[٠-٩]/g, (d) => String(AR_DIGITS.indexOf(d)));
  const page = Number(toEn(text));
  const valid = Number.isInteger(page) && page >= 1 && page <= 604;
  const setPage = (n: number) => {
    setError(null);
    setText(bn(Math.min(604, Math.max(1, n))));
  };
  const submit = async (target: number) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await onGo(target);
    } catch {
      setBusy(false);
      setError("পৃষ্ঠাটা খোলা যায়নি — ইন্টারনেট সংযোগ দেখে আবার চেষ্টা করুন।");
    }
  };
  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center sm:items-center" role="dialog" aria-modal="true" aria-label="মুসহাফের পৃষ্ঠায় যান">
      <button type="button" aria-label="বাইরে ট্যাপ করে বন্ধ করুন" className="absolute inset-0 bg-black/55" onClick={onClose} />
      <div className="relative flex max-h-[92%] w-full max-w-lg flex-col overflow-hidden rounded-t-3xl bg-[var(--surface)] text-[var(--text)] shadow-2xl sm:rounded-3xl">
        <div className="star-pattern bg-[var(--header)] px-5 pb-4 pt-3 text-[var(--on-header)]">
          <div className="flex items-center justify-between">
            <p className="text-[13px] font-bold tracking-wide text-[var(--gold-bright)]">পৃষ্ঠায় যান</p>
            <button type="button" aria-label="বন্ধ করুন" onClick={onClose} className="-mr-2 flex min-h-10 min-w-10 items-center justify-center rounded-full">
              <Icon d={I.x} />
            </button>
          </div>
          <p className="text-[21px] font-bold leading-7">
            মুসহাফের পৃষ্ঠা <span className="text-[var(--gold-bright)]">{valid ? bn(page) : "—"}</span>
            <span className="text-[15px] font-semibold text-[var(--header-dim)]"> / {bn(604)}</span>
          </p>
          <p className="text-[13px] text-[var(--header-dim)]">মাদানি মুসহাফের ছাপা পৃষ্ঠা নম্বর ধরে</p>
        </div>
        <div className="overflow-y-auto px-5 pb-safe pt-4">
          <label className="mx-auto block max-w-[220px]">
            <span className="mb-1.5 block text-center text-[13px] font-bold text-[var(--dim)]">পৃষ্ঠা নম্বর</span>
            <input
              value={text}
              onChange={(e) => {
                setError(null);
                setText(bn(toEn(e.target.value).replace(/\D/g, "").slice(0, 3)));
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" && valid) void submit(page);
              }}
              onFocus={(e) => e.target.select()}
              inputMode="numeric"
              aria-label="পৃষ্ঠা নম্বর"
              className="h-16 w-full rounded-2xl border border-[var(--border)] bg-[var(--bg)] text-center text-[34px] font-bold leading-none text-[var(--text)] outline-none focus:border-[var(--accent)] focus:ring-2 focus:ring-[var(--accent)]/25"
            />
          </label>
          {text && !valid && (
            <p className="mt-2 text-center text-sm font-semibold text-[var(--gold)]" role="status">
              পৃষ্ঠা নম্বর ১ থেকে ৬০৪-এর মধ্যে দিন।
            </p>
          )}
          <div className="mt-4 flex items-center gap-2">
            <button type="button" aria-label="এক পৃষ্ঠা পেছনে" onClick={() => setPage((valid ? page : currentPage) - 1)} className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full border border-[var(--border)] text-[20px] font-bold text-[var(--dim)]">
              −
            </button>
            <input
              type="range"
              min={1}
              max={604}
              value={valid ? page : currentPage}
              onChange={(e) => setPage(Number(e.target.value))}
              aria-label="পৃষ্ঠা বাছুন"
              className="min-w-0 flex-1 accent-[var(--accent)]"
            />
            <button type="button" aria-label="এক পৃষ্ঠা সামনে" onClick={() => setPage((valid ? page : currentPage) + 1)} className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full border border-[var(--border)] text-[20px] font-bold text-[var(--dim)]">
              +
            </button>
          </div>
          {surahPages.length > 1 && (
            <div className="mt-5">
              <p className="mb-2 text-[13px] font-bold text-[var(--dim)]">এই সূরার পৃষ্ঠা</p>
              <div className="flex flex-wrap gap-1.5">
                {surahPages.map((p) => (
                  <button
                    key={p}
                    type="button"
                    aria-pressed={p === currentPage}
                    aria-label={`পৃষ্ঠা ${bn(p)}-এ যান`}
                    onClick={() => void submit(p)}
                    className={`min-h-10 min-w-11 rounded-full px-2.5 text-[15px] font-bold ${
                      p === currentPage
                        ? "bg-[var(--gold-bright)] text-[var(--on-gold)]"
                        : "border border-[var(--border)] text-[var(--text)]"
                    }`}
                  >
                    {bn(p)}
                  </button>
                ))}
              </div>
            </div>
          )}
          {error && (
            <p className="mt-3 text-center text-sm font-semibold text-[var(--gold)]" role="status">{error}</p>
          )}
          <button
            type="button"
            onClick={() => valid && void submit(page)}
            disabled={!valid || busy}
            className="mb-4 mt-5 flex w-full items-center justify-center gap-2 rounded-full bg-[var(--accent)] px-5 py-3.5 text-[17px] font-bold text-[var(--on-accent)] disabled:opacity-40"
          >
            {busy ? "পৃষ্ঠা খোলা হচ্ছে…" : valid ? `পৃষ্ঠা ${bn(page)}-এ যান` : "সেই পৃষ্ঠায় যান"}
          </button>
        </div>
      </div>
    </div>
  );
}

// ---------- Reader ----------
function Reader({
  surah,
  surahs,
  initialAyah,
  initialNote,
  initialCovered,
  initialCoveredAt,
  settings,
  sync,
  savedNotes,
  memorizeItems,
  placeHistory,
  hifzHistory,
  navTab,
  navTikaCount,
  navMemorizeCount,
  onNavigateTab,
  onSettingsChange,
  onBack,
  onOpenSurah,
  onPlaceSaved,
  onCoverSaved,
  onToggleSaveNote,
  onToggleMemorize,
  onNoteRead,
  audioSurah,
  audioCurrentAyah,
  audioPlaying,
  audioActive,
  audioSpokenWord,
  onPlayAyah,
  onOpenAudio,
}: {
  surah: SurahMeta;
  surahs: SurahMeta[];
  initialAyah?: number | null;
  initialNote?: { ayah: number; noteNo: number } | null;
  // কভার — how far the reader has covered in this surah. Same nature
  // as the automatic last-read place: reading forward advances both;
  // scrolling back moves only last-read, and only a force tap on the
  // cover tag moves the cover back. initialCoveredAt says when the
  // home value was set, so the newer of it and the on-device
  // mirror wins.
  initialCovered: number | null;
  initialCoveredAt: number | null;
  settings: Settings;
  sync: SyncInfo;
  savedNotes: SavedNote[];
  memorizeItems: MemorizeItem[];
  // Saved-place histories for this surah, newest first (tafsir: ayah
  // numbers; Hifz: mushaf pages). The reader shows the older entries
  // as small jump options.
  placeHistory: PlaceHistoryEntry[];
  hifzHistory: HifzHistoryEntry[];
  // Main bottom menu, rendered above the surah bar in the reader:
  // which tab is active, the badge counts, and where a tap navigates
  // (the App closes the reader and switches tabs).
  navTab: Tab;
  navTikaCount: number;
  navMemorizeCount: number;
  onNavigateTab: (tab: Tab) => void;
  onSettingsChange: (patch: Partial<Settings>) => void;
  onBack: () => void;
  onOpenSurah: (n: number, ayah?: number) => void;
  onPlaceSaved: (
    surah: number,
    ayah: number,
    furthestAyah?: number,
    mode?: "tafsir" | "hifz",
    page?: number,
  ) => void;
  onCoverSaved: (surah: number, ayah: number, at: number) => void;
  onToggleSaveNote: (note: NoteTarget, saved: boolean) => void;
  onToggleMemorize: (surah: number, ayah: number, present: boolean) => void;
  onNoteRead: (note: NoteTarget) => void;
  // তিলাওয়াত (App-এর প্লেয়ার থেকে): এই সূরায় বাজছে কিনা
  // (audioSurah), কোন আয়াত বাজছে, বাজছে কিনা, প্লেয়ার চালু আছে
  // কিনা (অন্য সূরায় বাজলেও), শব্দে শব্দে মোডে কোন শব্দটা বাজছে,
  // আর আয়াতের ‘শুনুন’ বোতাম ও নিচের মেনুর ‘শুনুন’ হ্যান্ডলার।
  audioSurah: number | null;
  audioCurrentAyah: number | null;
  audioPlaying: boolean;
  audioActive: boolean;
  audioSpokenWord: { ayah: number; index: number } | null;
  onPlayAyah: (surah: number, ayah: number) => void;
  onOpenAudio: () => void;
}) {
  const [showSettings, setShowSettings] = useState(false);
  const [showGoTo, setShowGoTo] = useState(false);
  // Surah dropdown from the header name: lists all 114 surahs; tapping
  // one opens it at its saved place. The list scrolls the current
  // surah into view when it opens.
  const [showSurahList, setShowSurahList] = useState(false);
  const surahListRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!showSurahList) return;
    surahListRef.current?.querySelector<HTMLElement>('[data-current="true"]')?.scrollIntoView({ block: "center" });
  }, [showSurahList]);
  // মুসহাফ স্লাইডিং: এক স্ক্রিনে এক পৃষ্ঠা। স্লাইডটা আসল পেজার — আগের,
  // চলতি আর পরের পৃষ্ঠা পাশাপাশি এক ট্র্যাকে, আঙুল টানলে ট্র্যাকটা
  // সরাসরি DOM-এ সরে (প্রতি মুভে রি-রেন্ডার নেই, তাই স্মুথ)।
  const [pageIdx, setPageIdx] = useState<number | null>(null);
  const [showPageGo, setShowPageGo] = useState(false);
  const [swipeHint, setSwipeHint] = useState(() => !cacheGet<boolean>("mushaf-swiped"));
  const swipeStartRef = useRef<{ x: number; y: number; id: number; t: number; locked: boolean } | null>(null);
  const pageBoxRef = useRef<HTMLDivElement | null>(null);
  const pageTrackRef = useRef<HTMLDivElement | null>(null);
  const pageAnimatingRef = useRef(false);
  const [showIntro, setShowIntro] = useState(false);
  const [wordSel, setWordSel] = useState<{ ayah: number; index: number } | null>(null);
  const [currentAyah, setCurrentAyah] = useState(1);
  const [savedAyah, setSavedAyah] = useState<number | null>(null);
  const [banner, setBanner] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [noteIndex, setNoteIndex] = useState<number | null>(null);
  const [emptyNote, setEmptyNote] = useState<NoteRef | null>(null);
  const [downloaded, setDownloaded] = useState<boolean>(
    () => (cacheGet<number[]>("downloaded") ?? []).includes(surah.number),
  );

  // কভার: how far reading has covered. The NEWEST known value wins
  // (home payload vs on-device mirror, by timestamp) — not the
  // furthest, because a force tap may legitimately have moved it back.
  const [coveredAyah, setCoveredAyah] = useState<number | null>(() => {
    const mirror = mirroredCovered(surah.number);
    const mirrorAt = mirroredCoveredAt(surah.number);
    const homeAt = initialCoveredAt ?? 0;
    if (mirror !== null && mirrorAt >= homeAt) return mirror;
    return initialCovered ?? mirror;
  });
  const coveredRef = useRef<number | null>(null);
  coveredRef.current = coveredAyah;
  const pendingCoverRef = useRef<number | null>(null);

  // Auto-save / background download may land this surah while reading.
  useEffect(() => {
    const onDownloaded = (e: Event) => {
      const detail = (e as CustomEvent<{ number: number; on: boolean }>).detail;
      if (detail?.number === surah.number) setDownloaded(detail.on);
    };
    window.addEventListener("qr-downloaded", onDownloaded);
    return () => window.removeEventListener("qr-downloaded", onDownloaded);
  }, [surah.number]);

  const userScrolledRef = useRef(false);
  const programmaticRef = useRef(false);
  const resumedRef = useRef(false);
  const saveTimerRef = useRef<number | null>(null);
  const pendingAyahRef = useRef<number | null>(null);
  const savedAyahRef = useRef<number | null>(null);
  savedAyahRef.current = savedAyah;
  const atBottomRef = useRef(false);
  const headerRef = useRef<HTMLElement | null>(null);

  const surahQuery = useQuery({
    queryKey: ["surah", surah.number],
    queryFn: () => fetchSurahData(surah.number),
    placeholderData: () => cacheGet<SurahData>(`surah:${surah.number}`) ?? undefined,
    staleTime: Infinity,
  });

  const tafsirQuery = useQuery({
    queryKey: ["tafsir", surah.number],
    queryFn: () => fetchTafsirData(surah.number),
    placeholderData: () => cacheGet<TafsirData>(`tafsir:${surah.number}`) ?? undefined,
    staleTime: Infinity,
    retry: 1,
  });

  const tajweedQuery = useQuery({
    queryKey: ["tajweed", surah.number],
    enabled: settings.tajweed,
    queryFn: () => fetchTajweedData(surah.number),
    placeholderData: () =>
      cacheGet<{ ayahs: Array<{ number: number; text: string }> }>(`tajweed:${surah.number}`) ??
      undefined,
    staleTime: Infinity,
    retry: 1,
  });
  const tajweedByAyah = useMemo(
    () => new Map((tajweedQuery.data?.ayahs ?? []).map((a) => [a.number, a.text])),
    [tajweedQuery.data],
  );

  // শব্দে শব্দে বাংলা অর্থ — শুধু সাধারণ মোডে (মুসহাফে নয়)।
  const wordsQuery = useQuery({
    queryKey: ["word-meanings", surah.number],
    enabled: !settings.arabicOnly,
    queryFn: () => fetchWordsData(surah.number),
    staleTime: Infinity,
    retry: 1,
  });
  const wordsByAyah = useMemo(
    () => new Map((wordsQuery.data?.ayahs ?? []).map((a) => [a.number, a.words])),
    [wordsQuery.data],
  );

  // মাদানি মুসহাফের পৃষ্ঠা — হিফজ মোড পেজ বাই পেজ।
  const pagesQuery = useQuery({
    queryKey: ["mushaf-pages", surah.number],
    enabled: settings.arabicOnly,
    queryFn: () => fetchPagesData(surah.number),
    placeholderData: () =>
      cacheGet<{ ayahs: Array<{ number: number; page: number; juz: number }> }>(
        `pages:${surah.number}`,
      ) ?? undefined,
    staleTime: Infinity,
    retry: 1,
  });
  const pageByAyah = useMemo(
    () => new Map((pagesQuery.data?.ayahs ?? []).map((a) => [a.number, a])),
    [pagesQuery.data],
  );

  const data = surahQuery.data;
  // এই সূরার আয়াত মাদানি মুসহাফের পৃষ্ঠা ধরে ভাগ করা (স্লাইডিং মোডে
  // এর একটাই একবারে সামনে থাকে)। পৃষ্ঠার তথ্য না এলে একটাই দল।
  const mushafGroups = useMemo(() => {
    const groups: Array<{ page: number | null; juz: number | null; ayahs: SurahData["ayahs"] }> = [];
    for (const ayah of data?.ayahs ?? []) {
      const meta = pageByAyah.get(ayah.number);
      const page = meta?.page ?? null;
      const last = groups[groups.length - 1];
      if (last && last.page === page) last.ayahs.push(ayah);
      else groups.push({ page, juz: meta?.juz ?? null, ayahs: [ayah] });
    }
    return groups;
  }, [data, pageByAyah]);
  const tafsir = useMemo(
    () => (tafsirQuery.data ? cleanTafsirData(tafsirQuery.data) : undefined),
    [tafsirQuery.data],
  );
  const tafsirByAyah = useMemo(
    () => new Map((tafsir?.ayahs ?? []).map((a) => [a.number, a])),
    [tafsir],
  );
  const allNotes = useMemo<NoteRef[]>(
    () =>
      (tafsir?.ayahs ?? []).flatMap((a) =>
        a.notes.map((n) => ({ ayah: a.number, noteNo: n.noteNo, text: n.text })),
      ),
    [tafsir],
  );

  // সূরা খুললেই ডিভাইসে অটোমেটিক সেভ: যা যা লোড হয়েছে (আরবি +
  // অনুবাদ, তাফসীর/টিকা, তাজভীদ, শব্দার্থ, মুসহাফ পৃষ্ঠা) সব IndexedDB-তে
  // মার্জ হয়ে যায়, যাতে পরের বার ইন্টারনেট ছাড়াই seamlessly খোলে।
  // বাকি অংশ ব্যাকগ্রাউন্ড ডাউনলোডার পূরণ করে দেয়।
  const autoSavedRef = useRef("");
  useEffect(() => {
    if (!data) return;
    const signature = [
      surah.number,
      tafsirQuery.data ? (tafsirIsComplete(tafsirQuery.data) ? "T" : "t") : "-",
      tajweedQuery.data ? "j" : "-",
      wordsQuery.data ? "w" : "-",
      pagesQuery.data ? "p" : "-",
    ].join(":");
    if (autoSavedRef.current === signature) return;
    autoSavedRef.current = signature;
    void mergeOfflineSurah({
      number: surah.number,
      surah: data,
      tafsir: tafsirQuery.data ?? null,
      tajweed: tajweedQuery.data ?? null,
      words: wordsQuery.data ?? null,
      pages: pagesQuery.data ?? null,
    }).then((meta) => {
      if (meta) markDownloaded(surah.number, true);
    });
  }, [
    data,
    surah.number,
    tafsirQuery.data,
    tajweedQuery.data,
    wordsQuery.data,
    pagesQuery.data,
  ]);

  // Browser back closes the open sheet/panel instead of leaving the app
  // (see useSheetHistory). Each entry mirrors one rendered sheet below;
  // the close handler is the sheet's own.
  useSheetHistory("note", noteIndex !== null && !!allNotes[noteIndex], () =>
    setNoteIndex(null),
  );
  useSheetHistory("empty-note", !!emptyNote, () => setEmptyNote(null));
  useSheetHistory("settings-reader", showSettings, () => setShowSettings(false));
  useSheetHistory("intro", showIntro && !!tafsir?.intro, () => setShowIntro(false));
  useSheetHistory("word", !!wordSel && !!wordsByAyah.get(wordSel.ayah), () =>
    setWordSel(null),
  );
  useSheetHistory("goto", showGoTo, () => setShowGoTo(false));
  useSheetHistory(
    "page-go",
    showPageGo && pageIdx !== null && !!mushafGroups[pageIdx]?.page,
    () => setShowPageGo(false),
  );
  useSheetHistory("surah-list", showSurahList, () => setShowSurahList(false));

  const savedNoteByKey = useMemo(
    () => new Map(savedNotes.map((n) => [`${n.ayah}:${n.noteNo}`, n])),
    [savedNotes],
  );
  const memorizeCovering = useCallback(
    (ayah: number) => memorizeItems.find((i) => ayah >= i.ayah && ayah <= i.ayahEnd),
    [memorizeItems],
  );

  // Opened from the saved / last-read tika menu: open that exact tika once
  // the tafsir text is in.
  const initialNoteOpenedRef = useRef(false);
  useEffect(() => {
    if (!initialNote || initialNoteOpenedRef.current || allNotes.length === 0) return;
    const idx = allNotes.findIndex(
      (n) => n.ayah === initialNote.ayah && n.noteNo === initialNote.noteNo,
    );
    const fallback = allNotes.findIndex((n) => n.noteNo === initialNote.noteNo);
    const target = idx >= 0 ? idx : fallback;
    if (target >= 0) {
      initialNoteOpenedRef.current = true;
      setNoteIndex(target);
    }
  }, [initialNote, allNotes]);

  // Whichever tika is open becomes this user's last-read tika.
  useEffect(() => {
    if (noteIndex === null) return;
    const n = allNotes[noteIndex];
    if (n) onNoteRead({ surah: surah.number, ayah: n.ayah, noteNo: n.noteNo, text: n.text });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [noteIndex, surah.number]);

  // কভার বসানো: state + on-device mirror + home, exactly at this
  // ayah (either direction). Never touches the last-read place.
  const applyCover = useCallback(
    (ayah: number, at: number = Date.now()) => {
      setCoveredAyah(ayah);
      coveredRef.current = ayah;
      mirrorCovered(surah.number, ayah, at);
      onCoverSaved(surah.number, ayah, at);
    },
    [surah.number, onCoverSaved],
  );
  const syncCover = useCallback(
    (ayah: number) => {
      api.setCovered({ surah: surah.number, ayah }).catch(() => {
        queueOp("setCovered", { surah: surah.number, ayah });
      });
    },
    [surah.number],
  );

  // Save the current place: tafsir mode records the ayah number, Hifz
  // mode records the mushaf page (+ its first ayah). Both go through
  // the same local-first path — on-device mirror first, Firestore when
  // reachable, queued when not.
  const persistPlace = useCallback(
    (ayah: number, explicit = false) => {
      setSavedAyah(ayah);
      const hifz = settings.arabicOnly;
      const page = hifz
        ? (pageByAyah.get(ayah)?.page ??
          mushafGroups.find((g) => g.ayahs.some((a) => a.number === ayah))?.page ??
          null)
        : null;
      mirrorPlace(surah.number, ayah);
      onPlaceSaved(surah.number, ayah, undefined, hifz ? "hifz" : "tafsir", page ?? undefined);
      // Reading forward advances the cover with the last-read place;
      // moving back (or jumping back) leaves the cover where it is.
      const prevPlace = savedAyahRef.current;
      if (ayah > (prevPlace ?? 0) && ayah > (coveredRef.current ?? 0)) {
        applyCover(ayah);
        syncCover(ayah);
        pendingCoverRef.current = null;
      }
      if (explicit) {
        setToast(`জায়গা সংরক্ষিত · ${surah.bengaliName || surah.englishName} আয়াত ${bn(ayah)}`);
        window.setTimeout(() => setToast(null), 2600);
      }
      const save =
        hifz && page !== null
          ? api.saveHifzPlace({ surah: surah.number, page, ayah })
          : api.savePlace({ surah: surah.number, ayah });
      save.catch(() => {
        queuePlace({ surah: surah.number, ayah, page: page ?? undefined });
      });
    },
    [surah, onPlaceSaved, settings.arabicOnly, pageByAyah, mushafGroups, applyCover, syncCover],
  );

  // Cover re-sync: the surah payload carries this account's cover
  // (Firestore). The newer of it and the on-device mirror wins — a
  // forced-back cover on another device is adopted exactly, and a
  // newer forced-back cover on this device that never synced is
  // pushed up.
  const coverResyncedRef = useRef(false);
  useEffect(() => {
    const serverCovered = data?.coveredAyah ?? null;
    if (serverCovered === null || serverCovered <= 0) return;
    const serverAt = data?.coveredUpdatedAt ?? 0;
    const localAt = mirroredCoveredAt(surah.number);
    if (serverAt > localAt) {
      // Newer cover from the account (maybe forced back on another
      // device): adopt it exactly, even if it is behind ours.
      applyCover(serverCovered, serverAt);
    } else if (
      localAt > serverAt &&
      coveredRef.current !== null &&
      coveredRef.current !== serverCovered &&
      !coverResyncedRef.current
    ) {
      // This device forced the cover (e.g. back) while offline and it
      // never reached the server: push the newer local value up.
      coverResyncedRef.current = true;
      syncCover(coveredRef.current);
    }
  }, [data, surah.number, applyCover, syncCover]);

  // ডানদিকের ট্যাগ (কভার): সামনে পড়তে পড়তে কভার নিজে নিজেই
  // লাস্ট-রিডের সাথে এগোয়; পেছনে স্ক্রল করলে শুধু লাস্ট-রিড বদলায়,
  // কভার বদলায় না। পেছনে এসে এই ট্যাগে ফোর্স করে ট্যাপ করলেই
  // কেবল কভারটা ওই আয়াতে সরে আসে — লাস্ট-রিড তখনো একই থাকে,
  // ট্যাপে লাস্ট-রিড কোনোভাবেই বদলায় না।
  const setCover = useCallback(
    (ayah: number, message?: string) => {
      if (ayah === coveredRef.current) {
        setToast(`কভার এখানেই আছে · আয়াত ${bn(ayah)} পর্যন্ত পড়েছেন`);
        window.setTimeout(() => setToast(null), 3000);
        return;
      }
      const forcedBack = coveredRef.current !== null && ayah < coveredRef.current;
      pendingCoverRef.current = null;
      applyCover(ayah);
      syncCover(ayah);
      setToast(
        message ??
          (forcedBack
            ? `কভার আয়াত ${bn(ayah)} পর্যন্ত করা হয়েছে`
            : `কভার সেভ হয়েছে · আয়াত ${bn(ayah)} পর্যন্ত পড়েছেন`),
      );
      window.setTimeout(() => setToast(null), 3000);
    },
    [applyCover, syncCover],
  );

  // Initial saved place: server value, with the on-phone mirror winning if
  // it is newer (e.g. saved offline).
  useEffect(() => {
    if (!data || resumedRef.current) return;
    const mirror = mirroredPlace(surah.number);
    const place = mirror ?? data.savedAyah;
    setSavedAyah(place);
    if (place && place > 1) setCurrentAyah(place);
  }, [data, surah.number]);

  // Resume: scroll to the exact ayah where reading stopped in THIS surah.
  // Wait for tafsir when the Tafhim translation is showing, so ayah heights
  // are final before scrolling.
  const readyToResume =
    !!data &&
    (settings.arabicOnly || settings.translation !== "tafhim" || !!tafsir || tafsirQuery.isError);
  useEffect(() => {
    if (!readyToResume || resumedRef.current) return;
    resumedRef.current = true;
    const savedPlace = mirroredPlace(surah.number) ?? data?.savedAyah ?? null;
    // A searched ayah (e.g. ২:২৫৫) opens exactly there without overwriting
    // the saved place; otherwise resume where reading stopped.
    const place = initialAyah ?? savedPlace;
    if (place && (place > 1 || initialAyah)) {
      setCurrentAyah(place);
      // মুসহাফ স্লাইডিং মোডে স্ক্রল/ব্যানার নেই — সেই আয়াতের পৃষ্ঠাটাই খোলে।
      if (settings.arabicOnly) return;
      programmaticRef.current = true;
      requestAnimationFrame(() => {
        document
          .getElementById(`ayah-${place}`)
          ?.scrollIntoView({ block: "start", behavior: "instant" as ScrollBehavior });
        window.setTimeout(() => {
          programmaticRef.current = false;
        }, 600);
      });
      setBanner(
        initialAyah
          ? savedPlace && savedPlace !== initialAyah
            ? `খুঁজে পাওয়া আয়াত ${bn(initialAyah)} দেখানো হচ্ছে · যেখানে থেমেছেন আয়াত ${bn(savedPlace)}`
            : `খুঁজে পাওয়া আয়াত ${bn(initialAyah)}`
          : (coveredRef.current ?? 0) >= surah.ayahCount
            ? `এই সূরা শেষ করেছেন — আয়াত ${bn(place)} থেকে দেখানো হচ্ছে`
            : `যেখানে থেমেছিলেন সেখান থেকে — আয়াত ${bn(place)}`,
      );
    }
  }, [readyToResume, data, surah, initialAyah]);

  // Bookmark rule (reader's own, refined ২১ ডিসেম্বর): an ayah becomes
  // active — and is saved as this surah's place — as soon as the TOP of
  // the ayah rises above 50% of the screen. It never has to reach the
  // very top, and going back up works the same way: whichever ayah's top
  // is the last one above the middle of the screen is the active one, so
  // an earlier ayah brought back above the middle is bookmarked again
  // even if a later ayah was saved before. At the very bottom the last
  // ayah counts (a short final ayah may never reach the middle), and at
  // the very top the first. The bookmark/history move instantly; only
  // the server write is debounced, flushed when the page hides/unmounts.
  useEffect(() => {
    if (!data) return;
    let raf = 0;
    const update = () => {
      raf = 0;
      if (!userScrolledRef.current || programmaticRef.current) return;
      const els = Array.from(document.querySelectorAll<HTMLElement>("[data-ayah]"));
      if (els.length === 0) return;
      const mid = window.innerHeight / 2;
      let active = Number(els[0]?.dataset.ayah ?? 1);
      for (const el of els) {
        if (el.getBoundingClientRect().top <= mid) active = Number(el.dataset.ayah);
        else break;
      }
      if (atBottomRef.current) active = Number(els[els.length - 1]?.dataset.ayah ?? active);
      setCurrentAyah(active);
      if (active === savedAyahRef.current && pendingAyahRef.current === null) return;
      setSavedAyah(active);
      mirrorPlace(surah.number, active);
      onPlaceSaved(surah.number, active, undefined, "tafsir");
      // সামনে গেলে কভারও লাস্ট-রিডের সাথে এগোবে; পেছনে গেলে শুধু
      // লাস্ট-রিড বদলাবে, কভার আগের জায়গাতেই থাকবে।
      if (active > (savedAyahRef.current ?? 0) && active > (coveredRef.current ?? 0)) {
        applyCover(active);
        pendingCoverRef.current = active;
      }
      pendingAyahRef.current = active;
      if (saveTimerRef.current) window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = window.setTimeout(() => {
        if (pendingAyahRef.current !== null) {
          persistPlace(pendingAyahRef.current);
          pendingAyahRef.current = null;
        }
        if (pendingCoverRef.current !== null) {
          syncCover(pendingCoverRef.current);
          pendingCoverRef.current = null;
        }
      }, 900);
    };
    const onScroll = (e: Event) => {
      // Only the scroller that holds the reader counts, not a sheet's own
      // inner scroll (same guard as the reader-header scroll listener).
      if (
        e.target instanceof HTMLElement &&
        headerRef.current &&
        !e.target.contains(headerRef.current)
      ) {
        return;
      }
      if (!raf) raf = requestAnimationFrame(update);
    };
    window.addEventListener("scroll", onScroll, { passive: true, capture: true });
    window.addEventListener("resize", onScroll);
    return () => {
      window.removeEventListener("scroll", onScroll, { capture: true });
      window.removeEventListener("resize", onScroll);
      if (raf) cancelAnimationFrame(raf);
    };
  }, [data, persistPlace, surah.number, onPlaceSaved, applyCover, syncCover]);

  useEffect(() => {
    const mark = () => {
      userScrolledRef.current = true;
    };
    window.addEventListener("wheel", mark, { passive: true });
    window.addEventListener("touchmove", mark, { passive: true });
    window.addEventListener("keydown", mark);
    const flush = () => {
      if (pendingAyahRef.current !== null) {
        persistPlace(pendingAyahRef.current);
        pendingAyahRef.current = null;
      }
      if (pendingCoverRef.current !== null) {
        syncCover(pendingCoverRef.current);
        pendingCoverRef.current = null;
      }
    };
    const onVis = () => {
      if (document.visibilityState === "hidden") flush();
    };
    document.addEventListener("visibilitychange", onVis);
    return () => {
      window.removeEventListener("wheel", mark);
      window.removeEventListener("touchmove", mark);
      window.removeEventListener("keydown", mark);
      document.removeEventListener("visibilitychange", onVis);
      flush();
    };
  }, [persistPlace, syncCover]);

  // The sticky header stays visible while reading — scrolling down no
  // longer slides it away, so the surah name, ayah pill and settings
  // are always in reach inside a surah (the bottom menu already stays
  // visible the same way). This listener now only tracks whether the
  // reader is at the bottom, which the bookmark scroll-spy reads.
  useEffect(() => {
    // Capture phase: the shell may scroll an inner container rather than
    // the window, and element scroll events don't bubble. Only the
    // scroller that actually contains the header counts (a sheet's own
    // inner scroll must not move it).
    const onScroll = (e: Event) => {
      const target = e.target;
      let y: number;
      let nearBottom: boolean;
      if (target instanceof HTMLElement) {
        if (headerRef.current && !target.contains(headerRef.current)) return;
        y = target.scrollTop;
        nearBottom = y + target.clientHeight >= target.scrollHeight - 80;
      } else {
        y = window.scrollY;
        nearBottom =
          y + window.innerHeight >= document.documentElement.scrollHeight - 80;
      }
      atBottomRef.current = nearBottom;
    };
    window.addEventListener("scroll", onScroll, { passive: true, capture: true });
    return () => window.removeEventListener("scroll", onScroll, { capture: true });
  }, []);

  const scrollToAyah = useCallback(
    (ayah: number) => {
      setCurrentAyah(ayah);
      // স্লাইডিং মুসহাফে স্ক্রলের বদলে সেই আয়াতের পৃষ্ঠাটা সামনে আসে।
      if (settings.arabicOnly) {
        const idx = mushafGroups.findIndex((g) => g.ayahs.some((a) => a.number === ayah));
        if (idx >= 0) setPageIdx(idx);
        return;
      }
      programmaticRef.current = true;
      document
        .getElementById(`ayah-${ayah}`)
        ?.scrollIntoView({ block: "start", behavior: "smooth" });
      window.setTimeout(() => {
        programmaticRef.current = false;
      }, 800);
    },
    [settings.arabicOnly, mushafGroups],
  );

  // তিলাওয়াত চললে বাজছে আয়াতটা নিজে নিজে সামনে আসে (শুধু এই সূরায়)।
  // আয়াত বদলালেই শুধু স্ক্রল হয় — নিজে স্ক্রল করলে কিছু বদলায় না।
  useEffect(() => {
    if (!audioPlaying || audioSurah !== surah.number || audioCurrentAyah == null) return;
    scrollToAyah(audioCurrentAyah);
  }, [audioPlaying, audioSurah, audioCurrentAyah, surah.number, scrollToAyah]);

  // ----- মুসহাফ স্লাইডিং: এক স্ক্রিনে এক পৃষ্ঠা -----
  // মোডে ঢুকলেই যেখানে থেমেছিলেন (বা যে আয়াত খুঁজে এসেছেন) সেই
  // আয়াতের পৃষ্ঠা খোলে; মোড ছাড়লে ভুলে যায়, ফিরলে চলতি জায়গা ধরে।
  useEffect(() => {
    if (!settings.arabicOnly) {
      setPageIdx(null);
      return;
    }
    if (pageIdx !== null || mushafGroups.length === 0) return;
    if (pageByAyah.size === 0 && !pagesQuery.isError) return;
    const place =
      initialAyah ?? mirroredPlace(surah.number) ?? data?.savedAyah ?? currentAyah;
    const idx = mushafGroups.findIndex((g) => g.ayahs.some((a) => a.number === place));
    setPageIdx(idx >= 0 ? idx : 0);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settings.arabicOnly, pageIdx, mushafGroups, pageByAyah.size, pagesQuery.isError]);

  // ট্র্যাকের সাজানো (আরবি বইয়ের দিকে): বামে পরের পৃষ্ঠা, মাঝে চলতি,
  // ডানে আগের। তাই ডানে সোয়াইপ করলে পরের পৃষ্ঠা বাম থেকে ঢোকে।
  const setTrackX = useCallback((dx: number, animateMs = 0) => {
    const box = pageBoxRef.current;
    const track = pageTrackRef.current;
    if (!box || !track) return;
    track.style.transition = animateMs
      ? `transform ${animateMs}ms cubic-bezier(0.22, 1, 0.36, 1)`
      : "none";
    track.style.transform = `translate3d(${dx - box.clientWidth}px, 0, 0)`;
  }, []);

  // নতুন পৃষ্ঠা সামনে এলেই ট্র্যাক মাঝখানে, অ্যানিমেশন ছাড়া (স্লাইডটা
  // ততক্ষণে শেষ — চোখে কোনো লাফ পড়ে না, পৃষ্ঠা একই জায়গায় থাকে)।
  useLayoutEffect(() => {
    if (!settings.arabicOnly || pageIdx === null) return;
    setTrackX(0);
    const onResize = () => setTrackX(0);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [settings.arabicOnly, pageIdx, setTrackX]);

  const commitTurn = useCallback(
    (dir: 1 | -1) => {
      if (pageIdx === null) return;
      setSwipeHint(false);
      cacheSet("mushaf-swiped", true);
      const next = pageIdx + dir;
      const group = mushafGroups[next];
      if (group) {
        setPageIdx(next);
        const first = group.ayahs[0]?.number;
        if (first) {
          setCurrentAyah(first);
          persistPlace(first);
        }
        return;
      }
      // সূরার শেষ পৃষ্ঠা পেরোলে পরের সূরা, প্রথম পৃষ্ঠার আগে গেলে আগের
      // সূরার শেষ পৃষ্ঠা — ছাপা মুসহাফ উল্টানোর মতোই টানা।
      if (dir === 1 && surah.number < 114) {
        persistPlace(surah.ayahCount);
        onOpenSurah(surah.number + 1, 1);
      } else if (dir === -1 && surah.number > 1) {
        const prev = surahs.find((s) => s.number === surah.number - 1);
        if (prev) onOpenSurah(prev.number, prev.ayahCount);
      } else {
        setTrackX(0, 260);
      }
    },
    [pageIdx, mushafGroups, persistPlace, surah, surahs, onOpenSurah, setTrackX],
  );

  // পৃষ্ঠা ওল্টানো: আগে ট্র্যাকটা পুরো এক পৃষ্ঠা স্লাইড করে (পাশের পৃষ্ঠা
  // আগে থেকেই সাজানো, তাই টানা স্মুথ), তারপর চলতি পৃষ্ঠা বদলায়।
  const turnPage = useCallback(
    (dir: 1 | -1) => {
      if (pageIdx === null || pageAnimatingRef.current) return;
      const atEdge =
        (dir === 1 && pageIdx >= mushafGroups.length - 1 && surah.number >= 114) ||
        (dir === -1 && pageIdx <= 0 && surah.number <= 1);
      if (atEdge) {
        setTrackX(0, 260);
        return;
      }
      const width = pageBoxRef.current?.clientWidth ?? 0;
      if (!width || window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
        commitTurn(dir);
        return;
      }
      pageAnimatingRef.current = true;
      setTrackX(dir === 1 ? width : -width, 340);
      window.setTimeout(() => {
        pageAnimatingRef.current = false;
        commitTurn(dir);
      }, 345);
    },
    [pageIdx, mushafGroups.length, surah.number, commitTurn, setTrackX],
  );

  // কীবোর্ডেও পৃষ্ঠা ওল্টানো যায় (আরবি বইয়ের দিকে: বাম = পরের পৃষ্ঠা)।
  useEffect(() => {
    if (!settings.arabicOnly) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
      if (e.key === "ArrowLeft") turnPage(1);
      else if (e.key === "ArrowRight") turnPage(-1);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [settings.arabicOnly, turnPage]);

  const suppressPageTapRef = useRef(false);
  const onPagePointerDown = (e: ReactPointerEvent) => {
    if (!e.isPrimary || pageAnimatingRef.current) return;
    swipeStartRef.current = { x: e.clientX, y: e.clientY, id: e.pointerId, t: performance.now(), locked: false };
    suppressPageTapRef.current = false;
  };
  const onPagePointerMove = (e: ReactPointerEvent) => {
    const start = swipeStartRef.current;
    if (!start || start.id !== e.pointerId) return;
    const dx = e.clientX - start.x;
    const dy = e.clientY - start.y;
    // একবার পাশাপাশি টানা ধরা পড়লে সেই দিকেই থাকে; উপরে-নিচে
    // স্ক্রল শুরু হলে সোয়াইপ আর ধরে না।
    if (!start.locked) {
      if (Math.abs(dy) > 14 && Math.abs(dy) >= Math.abs(dx)) {
        swipeStartRef.current = null;
        return;
      }
      if (Math.abs(dx) <= 10 || Math.abs(dx) <= Math.abs(dy)) return;
      start.locked = true;
      suppressPageTapRef.current = true;
    }
    const width = pageBoxRef.current?.clientWidth ?? 0;
    setTrackX(Math.max(-width, Math.min(width, dx)));
  };
  const onPagePointerEnd = (e: ReactPointerEvent) => {
    const start = swipeStartRef.current;
    swipeStartRef.current = null;
    if (!start || start.id !== e.pointerId || !start.locked) return;
    const dx = e.clientX - start.x;
    const dt = Math.max(1, performance.now() - start.t);
    const flick = Math.abs(dx) > 24 && Math.abs(dx) / dt > 0.35;
    if (Math.abs(dx) < 56 && !flick) {
      setTrackX(0, 280);
      return;
    }
    // আরবি বইয়ের মতো: ডানে সোয়াইপ = পরের পৃষ্ঠা, বামে = আগের পৃষ্ঠা।
    turnPage(dx > 0 ? 1 : -1);
  };
  const onPagePointerCancel = () => {
    if (swipeStartRef.current?.locked) setTrackX(0, 280);
    swipeStartRef.current = null;
  };

  // পৃষ্ঠা নম্বরে ট্যাপ করে নির্দিষ্ট পৃষ্ঠা: এই সূরার ভেতরে হলে সরাসরি
  // সেই পৃষ্ঠা, বাইরে হলে ওই পৃষ্ঠার প্রথম সূরা-আয়াত জেনে সেখানে।
  const goToMushafPage = async (page: number) => {
    const idx = mushafGroups.findIndex((g) => g.page === page);
    if (idx >= 0) {
      setPageIdx(idx);
      const first = mushafGroups[idx]?.ayahs[0]?.number;
      if (first) {
        setCurrentAyah(first);
        persistPlace(first);
      }
      setShowPageGo(false);
      return;
    }
    const start = await api.getMushafPageStart({ page });
    setShowPageGo(false);
    if (start.surah === surah.number) scrollToAyah(start.ayah);
    else onOpenSurah(start.surah, start.ayah);
  };

  const clearMutation = useMutation({
    mutationFn: async () => api.clearPlace({ surah: surah.number }),
    onError: () => {},
  });

  const startOver = () => {
    clearMutation.mutate();
    const mirror = cacheGet<Record<string, number>>("places") ?? {};
    delete mirror[String(surah.number)];
    cacheSet("places", mirror);
    // শুরু থেকে মানে কভারও নতুন করে। শুধু উপরে স্ক্রল করলে কভার
    // পেছায় না — পেছাতে হলে কভার ট্যাগে ফোর্স করে ট্যাপ করতে হয়।
    pendingCoverRef.current = null;
    clearMirroredCovered(surah.number);
    setCoveredAyah(null);
    coveredRef.current = null;
    setSavedAyah(null);
    setBanner(null);
    onPlaceSaved(surah.number, 0);
    scrollToAyah(1);
    persistPlace(1);
  };

  const downloadOffline = async () => {
    try {
      const meta = await downloadSurahOffline(surah.number);
      markDownloaded(surah.number, true);
      setDownloaded(true);
      setToast(
        meta.complete
          ? "অফলাইনে সংরক্ষিত — ইন্টারনেট ছাড়াই পড়া যাবে"
          : "যতটা এসেছে সেভ হয়েছে — বাকিটা পেছনে নিজে নিজে নেমে যাবে",
      );
    } catch {
      setToast("ডাউনলোড হয়নি — ইন্টারনেট সংযোগ দেখুন");
    }
    window.setTimeout(() => setToast(null), 3000);
  };

  const openNote = (ayah: number, noteNo: number) => {
    const idx = allNotes.findIndex((n) => n.ayah === ayah && n.noteNo === noteNo);
    const fallback = allNotes.findIndex((n) => n.noteNo === noteNo);
    const target = idx >= 0 ? idx : fallback;
    if (target >= 0) setNoteIndex(target);
    else setEmptyNote({ ayah, noteNo, text: "" });
  };

  const surahName = surah.bengaliName || surah.englishName;
  const nextSurah = surahs.find((s) => s.number === surah.number + 1);
  const progressPct = Math.round((currentAyah / surah.ayahCount) * 100);
  const note = noteIndex !== null ? allNotes[noteIndex] : undefined;

  // Older saved places in this surah as small jump options (the newest
  // is excluded — the reader is already there). Tafsir mode shows ayah
  // pills, Hifz mode mushaf page pills.
  const historyItems = useMemo(
    () =>
      settings.arabicOnly
        ? hifzHistory.slice(1).map((e) => ({
            key: `h-${e.page}`,
            label: `পৃষ্ঠা ${bn(e.page)}`,
            ayah: e.ayah,
            page: e.page,
          }))
        : placeHistory.slice(1).map((e) => ({
            key: `t-${e.ayah}`,
            label: `আয়াত ${bn(e.ayah)}`,
            ayah: e.ayah,
          })),
    [settings.arabicOnly, hifzHistory, placeHistory],
  );
  const jumpToHistory = useCallback(
    (item: { ayah: number; page?: number }) => {
      setShowGoTo(false);
      if (item.page !== undefined) {
        void goToMushafPage(item.page);
        return;
      }
      scrollToAyah(item.ayah);
      persistPlace(item.ayah);
    },
    [goToMushafPage, scrollToAyah, persistPlace],
  );

  return (
    <div
      className={
        settings.arabicOnly
          ? "flex h-full flex-col overflow-hidden bg-[var(--bg)] text-[var(--text)]"
          : "min-h-full bg-[var(--bg)] text-[var(--text)]"
      }
    >
      {/* Sticky reader header — one slim row only, so it stops eating the
          page: back, surah name with its small info line (revelation,
          ayah count, saved pin) tucked under it inside the same row,
          ayah pill, শুধু আরবি and settings. It stays visible while
          reading, never sliding away on scroll down. */}
      <header
        ref={headerRef}
        className="qr-appbar sticky top-0 z-40 translate-y-0"
      >
        <div className="mx-auto max-w-3xl px-2" style={{ paddingTop: "var(--qr-top-clear, 0px)" }}>
          <div className="flex h-14 items-center">
            <button type="button" aria-label="সূরার তালিকায় ফিরুন" onClick={onBack} className="-ml-1.5 flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-full">
              <Icon d={I.back} size={22} />
            </button>
            <div className="min-w-0 flex-1 py-1">
              {/* Surah number in the gold of the saved pin, not white.
                  The name is a button: tapping it opens the surah
                  dropdown (all 114 surahs) to switch surahs. */}
              <button
                type="button"
                onClick={() => setShowSurahList((v) => !v)}
                aria-haspopup="listbox"
                aria-expanded={showSurahList}
                aria-label={`সূরা বদলান — এখন ${surahName} খোলা আছে`}
                className="flex w-full min-w-0 items-center gap-1 text-left text-[14px] font-bold leading-[18px] sm:text-[16px] sm:leading-5"
              >
                <span className="min-w-0 truncate">
                  সূরা <span className="text-[var(--gold-bright)]">{bn(surah.number)}</span> · {surahName}
                  <span className="font-arabic ml-2 hidden text-[18px] font-normal text-[var(--gold-bright)] md:inline" dir="rtl" lang="ar">
                    {surah.arabicName}
                  </span>
                </span>
                <span className="shrink-0 text-[var(--gold-bright)]" aria-hidden="true">
                  <Icon d={I.chevD} size={16} />
                </span>
              </button>
              <div className="flex items-center gap-2.5 text-[11px] font-semibold leading-[14px] text-[var(--header-dim)]">
                <span className="flex shrink-0 items-center gap-1">
                  <span className="text-[var(--gold-bright)]">
                    <RevelationIcon revelation={surah.revelation} size={14} />
                  </span>
                  {bn(surah.ayahCount)}
                </span>
                {savedAyah ? (
                  <button
                    type="button"
                    onClick={() => scrollToAyah(savedAyah)}
                    className="-my-1 flex min-h-0 shrink-0 items-center gap-0.5 rounded-full px-1 py-1 font-bold text-[var(--gold-bright)]"
                    aria-label={`যেখানে থেমেছেন, আয়াত ${bn(savedAyah)} — সেখানে যেতে ট্যাপ করুন`}
                  >
                    <Icon d={I.pin} size={13} />
                    {bn(savedAyah)}
                  </button>
                ) : null}
              </div>
            </div>
            <button
              type="button"
              onClick={() => setShowGoTo(true)}
              className="flex min-h-[44px] shrink-0 items-center justify-center rounded-full px-0.5"
              aria-label={`এখন পড়ছেন আয়াত ${bn(currentAyah)}, মোট ${bn(surah.ayahCount)} আয়াতের মধ্যে — অন্য সূরার আয়াতে যেতে ট্যাপ করুন`}
            >
              <span className="flex h-7 items-center rounded-full bg-[var(--gold-bright)] px-2 text-[13px] font-bold leading-none text-[var(--on-gold)] shadow">
                {bn(currentAyah)}/{bn(surah.ayahCount)} ⇅
              </span>
            </button>
            {/* শুধু আরবি as an icon only: the ع highlights gold when on. */}
            <button
              type="button"
              role="switch"
              aria-checked={settings.arabicOnly}
              aria-label="শুধু আরবি — অনুবাদ ও তাফসীর লুকিয়ে শুধু আরবি আয়াত দেখান"
              title="শুধু আরবি"
              onClick={() => onSettingsChange({ arabicOnly: !settings.arabicOnly })}
              className="flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-full"
            >
              <span
                aria-hidden="true"
                className={`flex h-8 w-9 items-center justify-center rounded-full transition-colors ${
                  settings.arabicOnly
                    ? "bg-[var(--gold-bright)] font-bold text-[var(--on-gold)] shadow"
                    : "bg-white/10 text-[var(--header-dim)]"
                }`}
                lang="ar"
              >
                <span className="font-arabic -translate-y-[3px] text-[17px] leading-none">ع</span>
              </span>
              <span className="sr-only">শুধু আরবি</span>
            </button>
            <button type="button" aria-label="পাঠের সেটিংস" onClick={() => setShowSettings(true)} className="-mr-1.5 flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-full">
              <Icon d={I.sliders} size={22} />
            </button>
          </div>
        </div>
        <div className="relative h-[3px] bg-black/25" role="progressbar" aria-valuenow={progressPct} aria-valuemin={0} aria-valuemax={100} aria-label={`সূরায় অগ্রগতি${coveredAyah ? `, কভার আয়াত ${bn(coveredAyah)} পর্যন্ত` : ""}`}>
          <div className="h-full bg-[var(--gold-bright)] transition-all duration-300" style={{ width: `${progressPct}%` }} />
          {coveredAyah ? (
            <span
              aria-hidden="true"
              className="absolute top-0 h-full w-[3px] bg-[var(--on-header)]"
              style={{ left: `calc(${Math.round((coveredAyah / surah.ayahCount) * 100)}% - 1px)` }}
            />
          ) : null}
        </div>
      </header>

      {/* Surah dropdown — opened by tapping the surah name in the
          header. Lists all 114 surahs (number + name, current one
          highlighted); tapping one opens it at its saved place via
          onOpenSurah, exactly as a home-list tap does. Tapping the
          dimmed backdrop or the close button dismisses it without
          switching. The panel starts below the app bar
          (--qr-top-clear + 3.5rem, the header's height) and its list scrolls. */}
      {showSurahList ? (
        <div className="fixed inset-0 z-50" role="dialog" aria-modal="true" aria-label="সূরা বাছুন">
          <button type="button" aria-label="সূরা তালিকা বন্ধ করুন" onClick={() => setShowSurahList(false)} className="absolute inset-0 bg-black/55" />
          <div className="absolute inset-x-0 bottom-0 mx-auto flex max-w-3xl flex-col bg-[var(--surface)] text-[var(--text)] shadow-xl" style={{ top: "calc(var(--qr-top-clear, 0px) + 3.5rem)" }}>
            <div className="shrink-0">
              <div className="flex items-center justify-between border-b border-[var(--border)] px-3 py-1">
                <p className="text-[15px] font-bold">সূরা বাছুন</p>
                <button type="button" aria-label="বন্ধ করুন" onClick={() => setShowSurahList(false)} className="flex min-h-[44px] min-w-[44px] items-center justify-center rounded-full text-[var(--dim)]">
                  <Icon d={I.x} size={20} />
                </button>
              </div>
            </div>
            {/* No fixed/dvh height here (25 Dec 2026, second fix): the
                panel spans top:60 to the viewport bottom and the list
                takes the rest as flex-1, so its height is the device's
                height on any device — no assumed value. */}
            <div ref={surahListRef} className="min-h-0 flex-1 overflow-y-auto pb-safe" role="listbox" aria-label="সব সূরা">
              {surahs.map((s) => {
                const isCurrent = s.number === surah.number;
                return (
                  <button
                    key={s.number}
                    type="button"
                    role="option"
                    aria-selected={isCurrent}
                    data-current={isCurrent ? "true" : undefined}
                    onClick={() => { setShowSurahList(false); onOpenSurah(s.number); }}
                    className={`flex w-full items-center gap-2.5 border-b border-[var(--border)] px-3 py-2 text-left ${isCurrent ? "font-bold" : ""}`}
                  >
                    <StarBadge label={bn(s.number)} size={36} tone={MEDALLION_TONES[s.number % MEDALLION_TONES.length]} />
                    <span className="min-w-0 flex-1 truncate text-[15px]">{s.bengaliName || s.englishName}</span>
                    <span className="shrink-0 text-[12px] text-[var(--dim)]">{bn(s.ayahCount)} আয়াত</span>
                    {isCurrent ? (
                      <span className="shrink-0 rounded-full bg-[var(--gold-bright)] px-2 py-0.5 text-[11px] font-bold text-[var(--on-gold)]">এখন পড়ছেন</span>
                    ) : null}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      ) : null}

      {/* Bottom padding so the fixed main-menu bar at the bottom never
          covers the end of the surah: the nav's measured height
          (--qr-bottom-nav-h, published by BottomNav from its real
          offsetHeight) plus a 1rem gap. No assumed 76px, no
          safe-area inset — the nav carries no pb-safe any more, so
          its height is just its content. A fixed pb-28 left a wide
          empty band on screens with a small reserve, and too little
          clearance when the reserve is large. */}
      <main
        className={
          settings.arabicOnly
            ? "mx-auto flex min-h-0 w-full max-w-3xl flex-1 flex-col sm:px-5 sm:py-2.5"
            : "mx-auto max-w-3xl sm:px-5 sm:pt-2.5"
        }
        style={
          settings.arabicOnly
            ? undefined
            : { paddingBottom: "calc(var(--qr-bottom-nav-h, 64px) + 1rem)" }
        }
      >
        {!settings.arabicOnly && banner && (
          <div className="mx-3 mb-2.5 mt-2.5 flex items-center gap-2 rounded-xl border border-[var(--gold-bright)] bg-[var(--saved-bg)] sm:mx-0 sm:mt-0 px-3 py-1.5 text-sm" role="status">
            <span className="text-[var(--gold)]"><Icon d={I.pin} /></span>
            <p className="flex-1 font-semibold">{banner}</p>
            <button type="button" onClick={startOver} className="shrink-0 rounded-full bg-[var(--accent)] px-3 py-1.5 text-sm font-bold text-[var(--on-accent)]">
              শুরু থেকে
            </button>
            <button type="button" aria-label="বার্তা বন্ধ করুন" onClick={() => setBanner(null)} className="shrink-0 p-1 text-[var(--dim)]">
              <Icon d={I.x} size={18} />
            </button>
          </div>
        )}

        {surahQuery.isPending && !data && (
          <p className="py-16 text-center text-[var(--dim)]">সূরা {bn(surah.number)} · {surahName} লোড হচ্ছে…</p>
        )}
        {surahQuery.isError && !data && (
          <div className="py-16 text-center">
            <p className="mb-3 font-semibold">সূরাটি লোড করা যায়নি।</p>
            <p className="mb-5 text-[var(--dim)]">ইন্টারনেট সংযোগ দেখে আবার চেষ্টা করুন। আগে খোলা সূরা অফলাইনেও পড়া যায়।</p>
            <button type="button" onClick={() => void surahQuery.refetch()} className="rounded-full bg-[var(--accent)] px-5 py-2.5 font-bold text-[var(--on-accent)]">
              আবার চেষ্টা করুন
            </button>
          </div>
        )}

        {/* No gold frame and no side space on the phone: the yellow bars
            down the left and right are gone and the paper runs flush to
            both walls — the page's own padding keeps the text off the
            edge. Larger screens keep the centred sheet. */}
        {data && (
          <div
            className={
              settings.arabicOnly
                ? "flex min-h-0 flex-1 flex-col overflow-hidden bg-[var(--surface)] sm:rounded-2xl"
                : "bg-[var(--surface)] px-4 pb-5 pt-3.5 sm:rounded-2xl sm:px-7"
            }
          >
            {/* Compact surah header: number medallion, name and its one
                info line, Arabic name — then নাযিলের প্রেক্ষাপট, offline
                and the saved pin as small chips on a single row, so the
                ayahs start near the top of the page instead of below a
                tall title block. মুসহাফ স্লাইডিং মোডে এটা নেই — পুরো
                স্ক্রিনটাই পৃষ্ঠার, সূরার নাম উপরের হেডারেই আছে। */}
            {!settings.arabicOnly && (
            <div className="mb-4">
              <div className="flex items-center gap-2.5">
                <StarBadge label={bn(surah.number)} size={36} tone="var(--gold)" />
                <div className="min-w-0 flex-1">
                  <h1 className="truncate text-lg font-bold leading-6">
                    সূরা <span className="text-[var(--gold)]">{bn(surah.number)}</span> · {surahName}
                  </h1>
                  <p className="flex items-center gap-1.5 truncate text-[13px] leading-[18px] text-[var(--dim)]">
                    {surah.bengaliMeaning ? <span className="truncate">{surah.bengaliMeaning} ·</span> : null}
                    <RevelationIcon revelation={surah.revelation} size={15} />
                    <span>{bn(surah.ayahCount)}</span>
                  </p>
                </div>
                <p className="font-arabic shrink-0 text-[24px] leading-none text-[var(--accent)]" dir="rtl" lang="ar">
                  {surah.arabicName}
                </p>
              </div>
              <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                {!settings.arabicOnly && tafsir?.intro && (
                  <button
                    type="button"
                    onClick={() => setShowIntro(true)}
                    className="flex min-h-9 min-w-0 items-center gap-1.5 rounded-full bg-[var(--tafsir-bg)] px-3 text-[13px] font-bold"
                    aria-label="সূরা পরিচিতি ও নাযিলের প্রেক্ষাপট পপআপে পড়ুন"
                  >
                    <Icon d={I.book} size={15} />
                    <span className="truncate">পরিচিতি ও নাযিলের প্রেক্ষাপট</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => void downloadOffline()}
                  className="flex min-h-9 shrink-0 items-center gap-1.5 rounded-full border border-[var(--border)] px-3 text-[13px] font-semibold"
                  aria-label={downloaded ? "এই সূরা অফলাইনে সংরক্ষিত আছে" : "এই সূরা অফলাইনে সংরক্ষণ করুন"}
                >
                  <Icon d={downloaded ? I.check : I.download} size={15} />
                  {downloaded ? "অফলাইনে আছে" : "অফলাইন"}
                </button>
                {!settings.arabicOnly && savedAyah && savedAyah > 1 && (
                  <button
                    type="button"
                    onClick={() => scrollToAyah(savedAyah)}
                    className="flex min-h-9 shrink-0 items-center gap-1 rounded-full border border-[var(--border)] px-3 text-[13px] font-bold text-[var(--gold)]"
                    aria-label={`যেখানে থেমেছেন, আয়াত ${bn(savedAyah)} — সেখানে যেতে ট্যাপ করুন`}
                  >
                    <Icon d={I.pin} size={15} /> {bn(savedAyah)}
                  </button>
                )}
                {coveredAyah ? (
                  <button
                    type="button"
                    onClick={() => scrollToAyah(coveredAyah)}
                    className="-my-1 flex min-h-0 shrink-0 items-center gap-0.5 rounded-full px-1 py-1 font-bold text-[var(--gold-bright)]"
                    aria-label={`কভার আয়াত ${bn(coveredAyah)} পর্যন্ত — সেখানে যেতে ট্যাপ করুন`}
                  >
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" aria-hidden="true">
                      <path d={I.bookmark} />
                    </svg>
                    কভার {bn(coveredAyah)}
                  </button>
                ) : null}
              </div>
            </div>
            )}

            {settings.tajweed && tajweedQuery.isError && (
              <p className={`${settings.arabicOnly ? "px-4 pt-3" : "mb-6"} text-sm font-semibold text-[var(--dim)]`} role="status">
                তাজভীদ রঙ লোড করা যায়নি — ইন্টারনেট সংযোগ দেখুন।{" "}
                <button
                  type="button"
                  className="font-bold text-[var(--accent)] underline"
                  onClick={() => void tajweedQuery.refetch()}
                >
                  আবার চেষ্টা করুন
                </button>
              </p>
            )}

            {/* Bismillah on its own line, clearly separated from ayah 1:
                its own block with a gold divider under it, so it never
                reads as the first line of the first ayah. */}
            {!settings.arabicOnly && data.bismillah && (
              <div className="mb-6 mt-2 text-center" dir="rtl" lang="ar">
                <p className="font-arabic text-[28px] leading-relaxed">{data.bismillah}</p>
                <div className="mx-auto mt-3 flex max-w-[220px] items-center gap-2" aria-hidden="true">
                  <span className="h-px flex-1 bg-[var(--gold-bright)]" />
                  <span
                    className="block bg-[var(--gold-bright)]"
                    style={{ width: 6, height: 6, transform: "rotate(45deg)" }}
                  />
                  <span className="h-px flex-1 bg-[var(--gold-bright)]" />
                </div>
              </div>
            )}

            {/* Older saved places in this surah (tafsir mode): one tap
                jumps back there. Only shows when there is something
                older than the place the reader is already at. */}
            {!settings.arabicOnly && historyItems.length > 0 && (
              <div className="mb-3 flex flex-wrap items-center justify-center gap-2 px-2">
                <span className="text-[13px] font-bold text-[var(--dim)]">আগের জায়গা</span>
                {historyItems.map((item) => (
                  <button
                    key={item.key}
                    type="button"
                    onClick={() => jumpToHistory(item)}
                    className="min-h-0 shrink-0 rounded-full border border-[var(--border)] px-3 py-1 text-[13px] font-bold text-[var(--dim)]"
                  >
                    {item.label}
                  </button>
                ))}
              </div>
            )}

            {/* Older saved Hifz pages in this surah: one tap jumps back
                to that page. Only shows when there is something older
                than the page the reader is already on. */}
            {settings.arabicOnly && historyItems.length > 0 && (
              <div className="flex flex-wrap items-center justify-center gap-2 px-2 pb-2 pt-2">
                <span className="text-[13px] font-bold text-[var(--dim)]">আগের পৃষ্ঠা</span>
                {historyItems.map((item) => (
                  <button
                    key={item.key}
                    type="button"
                    onClick={() => jumpToHistory(item)}
                    className="min-h-0 shrink-0 rounded-full border border-[var(--border)] px-3 py-1 text-[13px] font-bold text-[var(--dim)]"
                  >
                    {item.label}
                  </button>
                ))}
              </div>
            )}

            {settings.arabicOnly ? (
              /* মুসহাফ স্লাইডিং: এক স্ক্রিনে এক পৃষ্ঠা — মাদানি মুসহাফের
                 আসল পৃষ্ঠা ধরে, হাফেজরা যেভাবে পড়েন। কোনো বক্স/ফ্রেম
                 নেই, নিচে কোনো বার নেই; পৃষ্ঠা ও পারার লেবেলই পৃষ্ঠা
                 চেনায়। পৃষ্ঠার উপরে-নিচে ফাঁক সবসময় সমান (ছোট পৃষ্ঠা
                 মাঝখানে বসে, নিচে বাড়তি spacing জমে না)। ফন্ট আগের
                 মাপেই — স্ক্রিনে ধরাতে ছোট করা হয় না, ঘন পৃষ্ঠা হলে
                 পৃষ্ঠার ভেতরে একটু স্ক্রল থাকে। স্লাইড আসল পেজার:
                 আগের-চলতি-পরের পৃষ্ঠা পাশাপাশি সাজানো, আঙুলের সঙ্গে
                 টানা স্মুথ সরে — ডানে পরের, বামে আগের — আর পৃষ্ঠা
                 নম্বরে ট্যাপ করলে নির্দিষ্ট পৃষ্ঠায় যাওয়া যায়। টীকা,
                 সেভ আইকন, লাস্ট-রিড, শব্দার্থের ট্যাপ — কিছুই নেই। */
              <div
                ref={pageBoxRef}
                className="min-h-0 flex-1 select-none overflow-hidden [touch-action:pan-y]"
                onPointerDown={onPagePointerDown}
                onPointerMove={onPagePointerMove}
                onPointerUp={onPagePointerEnd}
                onPointerCancel={onPagePointerCancel}
              >
                {pageIdx === null || !mushafGroups[pageIdx] ? (
                  <p className="flex h-full items-center justify-center py-16 text-center text-[var(--dim)]">
                    {pagesQuery.isError
                      ? "মুসহাফের পৃষ্ঠা লোড করা যায়নি — ইন্টারনেট সংযোগ দেখুন।"
                      : "মুসহাফের পৃষ্ঠা লোড হচ্ছে…"}
                  </p>
                ) : (
                  <div ref={pageTrackRef} className="flex h-full w-full [will-change:transform]">
                    {[pageIdx + 1, pageIdx, pageIdx - 1].map((idx) => {
                      const group = mushafGroups[idx];
                      const isCurrent = idx === pageIdx;
                      return (
                        <div
                          key={`${surah.number}-${idx}`}
                          aria-hidden={!isCurrent}
                          inert={!isCurrent}
                          className="flex h-full w-full shrink-0 flex-col overflow-y-auto overflow-x-hidden"
                        >
                          {group ? (
                            <section
                              aria-label={isCurrent && group.page ? `মুসহাফের পৃষ্ঠা ${bn(group.page)}` : undefined}
                              className="my-auto w-full px-4 py-5 sm:px-7"
                            >
                              {group.page ? (
                                <div className="mb-2 flex items-center justify-center gap-3">
                                  <span className="h-px w-10 bg-[var(--border)]" aria-hidden="true" />
                                  <button
                                    type="button"
                                    onClick={() => {
                                      if (!suppressPageTapRef.current) setShowPageGo(true);
                                    }}
                                    aria-label={`পৃষ্ঠা ${bn(group.page)}${group.juz ? `, পারা ${bn(group.juz)}` : ""} — নির্দিষ্ট পৃষ্ঠায় যেতে ট্যাপ করুন`}
                                    className="flex min-h-11 items-center gap-1.5 rounded-full px-3 text-[14px] font-bold text-[var(--gold)]"
                                  >
                                    পৃষ্ঠা {bn(group.page)}
                                    {group.juz ? <span className="font-semibold text-[var(--dim)]">· পারা {bn(group.juz)}</span> : null}
                                  </button>
                                  <span className="h-px w-10 bg-[var(--border)]" aria-hidden="true" />
                                </div>
                              ) : null}
                              {isCurrent && swipeHint && mushafGroups.length > 1 && (
                                <p className="mb-2 text-center text-[12.5px] font-semibold text-[var(--dim)]">
                                  ডানে সোয়াইপ — পরের পৃষ্ঠা · বামে — আগের পৃষ্ঠা
                                </p>
                              )}
                              {/* Bismillah on its own line, clearly
                                  separated from the page's first ayah:
                                  its own block with a gold divider. */}
                              {idx === 0 && data.bismillah && (
                                <div className="mb-6 mt-2 text-center" dir="rtl" lang="ar">
                                  <p className="font-arabic text-[26px] leading-relaxed">
                                    {data.bismillah}
                                  </p>
                                  <div className="mx-auto mt-3 flex max-w-[220px] items-center gap-2" aria-hidden="true">
                                    <span className="h-px flex-1 bg-[var(--gold-bright)]" />
                                    <span
                                      className="block bg-[var(--gold-bright)]"
                                      style={{ width: 6, height: 6, transform: "rotate(45deg)" }}
                                    />
                                    <span className="h-px flex-1 bg-[var(--gold-bright)]" />
                                  </div>
                                </div>
                              )}
                              <p
                                className="font-arabic leading-[2.0] [text-align:justify]"
                                dir="rtl"
                                lang="ar"
                                style={{ fontSize: `${Math.round(28 * settings.arabicScale)}px` }}
                              >
                                {group.ayahs.map((ayah) => (
                                  <span
                                    key={ayah.number}
                                    id={isCurrent ? `ayah-${ayah.number}` : undefined}
                                    data-ayah={isCurrent ? ayah.number : undefined}
                                  >
                                    {settings.tajweed && tajweedByAyah.get(ayah.number) ? (
                                      <TajweedText text={tajweedByAyah.get(ayah.number) ?? ""} />
                                    ) : (
                                      ayah.arabic
                                    )}{" "}
                                    <span
                                      className="mx-0.5 whitespace-nowrap align-middle text-[0.72em] font-bold leading-none text-[var(--gold)]"
                                      aria-label={`আয়াত ${bn(ayah.number)}`}
                                    >
                                      {arNum(ayah.number)}
                                    </span>
                                    {ayah.sajda && <span className="text-[0.8em] text-[var(--gold)]" title="সিজদাহর আয়াত">{" \u06E9"}</span>}{" "}
                                  </span>
                                ))}
                              </p>
                              {isCurrent && (
                                <>
                                  <button type="button" className="sr-only" onClick={() => turnPage(1)}>
                                    পরের পৃষ্ঠা
                                  </button>
                                  <button type="button" className="sr-only" onClick={() => turnPage(-1)}>
                                    আগের পৃষ্ঠা
                                  </button>
                                </>
                              )}
                            </section>
                          ) : null}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            ) : (
            <div>
            {!settings.arabicOnly &&
              settings.translation === "tafhim" &&
              !tafsir &&
              !tafsirQuery.isError && (
                <p className="mb-4 text-sm font-semibold text-[var(--dim)]" role="status">
                  তাফহীমুল কুরআনের অনুবাদ ও টিকা লোড হচ্ছে — ততক্ষণ বাংলা অনুবাদ দেখানো হচ্ছে।
                </p>
              )}
            {!settings.arabicOnly && tafsirQuery.isError && settings.translation === "tafhim" && (
              <p className="mb-4 text-sm font-semibold text-[var(--dim)]" role="status">
                তাফসীর লোড হয়নি — বাংলা অনুবাদ দেখানো হচ্ছে।{" "}
                <button
                  type="button"
                  className="font-bold text-[var(--accent)] underline"
                  onClick={() => void tafsirQuery.refetch()}
                >
                  আবার চেষ্টা করুন
                </button>
              </p>
            )}
              {data.ayahs.map((ayah) => {
                const t = tafsirByAyah.get(ayah.number);
                const isSaved = savedAyah === ayah.number;
                const isCurrent = currentAyah === ayah.number;
                const tafsirOpen = settings.showAllTafsir;
                // App-এর প্লেয়ারে এই আয়াতটাই বাজছে কিনা।
                const isPlayingAyah = audioSurah === surah.number && audioCurrentAyah === ayah.number;
                return (
                  <article
                    key={ayah.number}
                    id={`ayah-${ayah.number}`}
                    data-ayah={ayah.number}
                    className={`scroll-mt-16 border-b border-[var(--border)] px-2 py-3.5 last:border-b-0 ${
                      isPlayingAyah ? "bg-[var(--saved-bg)]" : ""
                    }`}
                    aria-label={`আয়াত ${bn(ayah.number)}`}
                  >
                    <div className="mb-1 flex items-center gap-1.5">
                      {/* Saved ayah carries no background (reader's ask) —
                          only the gold badge and filled bookmark mark it.
                          Gold fill, with the number
                          in dark text instead of white. No ‘এখানে থেমেছেন’
                          label above the ayah — the filled gold bookmark
                          icon on the right already shows the saved place. */}
                      <StarBadge
                        label={bn(ayah.number)}
                        size={30}
                        filled={isCurrent || isSaved}
                        tone={isSaved ? "var(--gold-bright)" : "var(--accent)"}
                        labelColor={isSaved ? "#2a2003" : undefined}
                      />
                      {ayah.sajda && (
                        <span className="text-[13px] font-semibold text-[var(--dim)]">সিজদাহ</span>
                      )}
                      {isPlayingAyah && (
                        <span className="rounded-full bg-[var(--gold-bright)] px-2 py-0.5 text-[11px] font-bold leading-4 text-[var(--on-gold)]">
                          বাজছে
                        </span>
                      )}
                      <span className="flex-1" />
                      <button
                        type="button"
                        aria-pressed={memorizeCovering(ayah.number) !== undefined}
                        aria-label={
                          memorizeCovering(ayah.number) !== undefined
                            ? `আয়াত ${bn(ayah.number)} মুখস্ত তালিকায় আছে — তুলে নিন`
                            : `আয়াত ${bn(ayah.number)} মুখস্ত তালিকায় যোগ করুন`
                        }
                        onClick={() => {
                          const covering = memorizeCovering(ayah.number);
                          onToggleMemorize(
                            surah.number,
                            covering ? covering.ayah : ayah.number,
                            covering !== undefined,
                          );
                        }}
                        className={`flex min-h-0 shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[12px] leading-4 font-bold ${
                          memorizeCovering(ayah.number) !== undefined
                            ? "bg-[var(--accent)] text-[var(--on-accent)]"
                            : "border border-[var(--border)] text-[var(--dim)]"
                        }`}
                      >
                        <Icon d={I.grad} size={13} />
                        {memorizeCovering(ayah.number) !== undefined ? "মুখস্ত ✓" : "মুখস্ত +"}
                      </button>
                      {/* ডানদিকের ট্যাগ = কভার। সামনে পড়লে কভার
                          লাস্ট-রিডের সাথে নিজে নিজেই এগোয়; পেছনে
                          গেলে শুধু লাস্ট-রিড বদলায়। এই ট্যাগে
                          ফোর্স করে ট্যাপ করলেই কেবল কভার ওই
                          আয়াতে সরে — লাস্ট-রিড বদলায় না। কভারের
                          আয়াতে ভরা সোনালি, কভারের আগের আয়াতে ✓,
                          পরের আয়াতে খালি ট্যাগ। */}
                      <button
                        type="button"
                        aria-label={
                          coveredAyah === ayah.number
                            ? `কভার আয়াত ${bn(ayah.number)} পর্যন্ত আছে`
                            : coveredAyah !== null && ayah.number < coveredAyah
                              ? `কভার আয়াত ${bn(coveredAyah)} পর্যন্ত — ট্যাপ করলে কভার আয়াত ${bn(ayah.number)} পর্যন্ত সরে আসবে, শেষ পড়ার জায়গা বদলাবে না`
                              : `আয়াত ${bn(ayah.number)} পর্যন্ত কভার করুন`
                        }
                        aria-pressed={coveredAyah !== null && ayah.number <= coveredAyah}
                        onClick={() => setCover(ayah.number)}
                        className={`flex min-h-0 shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[12px] leading-4 font-bold ${
                          coveredAyah === ayah.number
                            ? "bg-[var(--gold-bright)] text-[var(--on-gold)]"
                            : coveredAyah !== null && ayah.number < coveredAyah
                              ? "border border-[var(--gold-bright)] text-[var(--gold)]"
                              : "border border-[var(--border)] text-[var(--dim)]"
                        }`}
                      >
                        <svg width="12" height="12" viewBox="0 0 24 24" fill={coveredAyah !== null && ayah.number <= coveredAyah ? "currentColor" : "none"} stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" aria-hidden="true">
                          <path d={I.bookmark} />
                        </svg>
                        {coveredAyah !== null && ayah.number <= coveredAyah ? "কভার ✓" : "কভার"}
                      </button>
                      {/* এই আয়াতটা শুধু শুনুন — বাজছে থাকলে থামান। */}
                      <button
                        type="button"
                        aria-label={
                          isPlayingAyah && audioPlaying
                            ? `আয়াত ${bn(ayah.number)} বাজছে — থামান`
                            : `আয়াত ${bn(ayah.number)} শুনুন`
                        }
                        aria-pressed={isPlayingAyah && audioPlaying}
                        onClick={() => onPlayAyah(surah.number, ayah.number)}
                        className={`flex min-h-0 shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[12px] leading-4 font-bold ${
                          isPlayingAyah && audioPlaying
                            ? "bg-[var(--accent)] text-[var(--on-accent)]"
                            : "border border-[var(--border)] text-[var(--dim)]"
                        }`}
                      >
                        <Icon d={isPlayingAyah && audioPlaying ? I.pause : I.play} size={13} />
                        {isPlayingAyah && audioPlaying ? "থামান" : "শুনুন"}
                      </button>
                    </div>

                    <p
                      className="font-arabic text-right leading-[2.1]"
                      dir="rtl"
                      lang="ar"
                      style={{ fontSize: `${Math.round(30 * settings.arabicScale)}px` }}
                    >
                      <ClickableArabic
                        text={
                          settings.tajweed && tajweedByAyah.get(ayah.number)
                            ? (tajweedByAyah.get(ayah.number) ?? ayah.arabic)
                            : ayah.arabic
                        }
                        tajweed={settings.tajweed && !!tajweedByAyah.get(ayah.number)}
                        words={wordsByAyah.get(ayah.number)}
                        selected={wordSel?.ayah === ayah.number ? wordSel.index : null}
                        spoken={audioSpokenWord?.ayah === ayah.number ? audioSpokenWord.index : null}
                        onWord={(index) => setWordSel({ ayah: ayah.number, index })}
                      />{" "}
                      <span
                        className="mx-0.5 whitespace-nowrap align-middle text-[0.72em] font-bold leading-none text-[var(--gold)]"
                        aria-label={`আয়াত ${bn(ayah.number)}`}
                      >
                        {arNum(ayah.number)}
                      </span>
                    </p>

                    {!settings.arabicOnly && (
                    <div className="mt-2 space-y-1.5">
                      {settings.translation === "tafhim" &&
                        (t?.translation ? (
                          <TafhimTranslation text={t.translation} onNote={(n) => openNote(ayah.number, n)} />
                        ) : (
                          // তাফহীম অনুবাদ আসার আগ পর্যন্ত (বা কোনো
                          // আয়াতে অনুবাদ খালি থাকলে) বাংলা অনুবাদটাই
                          // তাৎক্ষণিক দেখায় — বড় সূরায় "অনুবাদ লোড
                          // হচ্ছে…" আটকে থাকে না; তাফসীর এলেই তাফহীম
                          // অনুবাদ দিয়ে বদলে যায়।
                          <p className="text-[17px] leading-8">{ayah.bengali}</p>
                        ))}
                      {(settings.translation === "bn" || settings.translation === "bn-en") && (
                        <p className="text-[17px] leading-8">{ayah.bengali}</p>
                      )}
                      {(settings.translation === "en" || settings.translation === "bn-en") && (
                        <p className="text-[16px] leading-7 text-[var(--dim)]">{ayah.english}</p>
                      )}
                    </div>
                    )}

                    {!settings.arabicOnly && t && t.notes.length > 0 && tafsirOpen && (
                      <div className="mt-3">
                        {/* ‘তাফসীর ও টীকা (সংখ্যা)’ স্ট্রিপ নেই — টীকা অনুবাদের নম্বরে ট্যাপে, আর সেটিংসে ‘সব তাফসীর খোলা’ থাকলে তাফসীর নিচেই দেখায়। */}
                        {tafsirOpen && (
                          <div className="mt-3 space-y-4 rounded-xl bg-[var(--tafsir-bg)] px-4 py-4">
                            <p className="text-[13px] font-semibold text-[var(--dim)]">
                              তাফহীমুল কুরআন — সাইয়েদ আবুল আ'লা মওদূদী (রহ.)
                            </p>
                            {t.notes.map((n) => {
                              const noteSaved = savedNoteByKey.has(`${ayah.number}:${n.noteNo}`);
                              const target: NoteTarget = {
                                surah: surah.number,
                                ayah: ayah.number,
                                noteNo: n.noteNo,
                                text: n.text,
                              };
                              return (
                                <div key={n.noteNo} className="flex gap-3">
                                  <button
                                    type="button"
                                    aria-label={`টিকা ${bn(n.noteNo)} পপআপে পড়ুন`}
                                    onClick={() => openNote(ayah.number, n.noteNo)}
                                    className="mt-1 flex h-6 min-w-6 shrink-0 items-center justify-center rounded-full bg-[var(--accent)] px-1 text-[13px] font-bold text-[var(--on-accent)]"
                                    style={{ minHeight: 24 }}
                                  >
                                    {bn(n.noteNo)}
                                  </button>
                                  <div className="min-w-0 flex-1">
                                    {noteHasContent(n.text) ? (
                                      n.text.split(/\n+/).map((para, i) => (
                                        <p key={i} className="mb-2 text-[16px] leading-8 last:mb-0"><RichTikaText text={para} /></p>
                                      ))
                                    ) : (
                                      <p className="font-semibold text-[var(--dim)]">এই টিকায় কোনো কন্টেন্ট নেই।</p>
                                    )}
                                    {noteHasContent(n.text) && (
                                    <button
                                      type="button"
                                      aria-pressed={noteSaved}
                                      aria-label={
                                        noteSaved
                                          ? `টিকা ${bn(n.noteNo)} সেভ করা আছে — সেভ তুলে নিন`
                                          : `টিকা ${bn(n.noteNo)} সেভ করুন`
                                      }
                                      onClick={() => onToggleSaveNote(target, noteSaved)}
                                      className={`mt-1.5 flex items-center gap-1 rounded-full px-3 py-1 text-[13px] font-bold ${
                                        noteSaved
                                          ? "bg-[var(--gold-bright)] text-[var(--on-gold)]"
                                          : "border border-[var(--border)] bg-[var(--surface)] text-[var(--accent)]"
                                      }`}
                                    >
                                      <Icon d={noteSaved ? I.check : I.bookmark} size={14} />
                                      {noteSaved ? "সেভ করা আছে" : "টিকা সেভ করুন"}
                                    </button>
                                    )}
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    )}
                    {!settings.arabicOnly && tafsirQuery.isError && settings.translation !== "tafhim" && (
                      <p className="mt-2 text-sm text-[var(--dim)]">
                        তাফসীর লোড হয়নি —{" "}
                        <button type="button" className="font-bold text-[var(--accent)] underline" onClick={() => void tafsirQuery.refetch()}>
                          আবার চেষ্টা করুন
                        </button>
                      </p>
                    )}
                  </article>
                );
              })}
            </div>
            )}

            {/* সূরা-শেষের ব্লক শুধু সাধারণ মোডে — স্লাইডিং মুসহাফে শেষ
                পৃষ্ঠা পেরিয়ে সোয়াইপ করলেই পরের সূরা আসে। */}
            {!settings.arabicOnly && (
            <div className="mt-6 text-center">
              <p className="font-arabic text-2xl text-[var(--gold)]" dir="rtl" lang="ar">صَدَقَ ٱللَّهُ ٱلْعَظِيمُ</p>
              <p className="mt-1 text-sm text-[var(--dim)]">সূরা {bn(surah.number)} · {surahName} শেষ · {bn(surah.ayahCount)} আয়াত</p>
              <button
                type="button"
                onClick={() => {
                  persistPlace(surah.ayahCount);
                  setCover(
                    surah.ayahCount,
                    `সূরা শেষ · কভার আয়াত ${bn(surah.ayahCount)} পর্যন্ত`,
                  );
                }}
                className="mt-3 rounded-full bg-[var(--accent)] px-5 py-2.5 font-bold text-[var(--on-accent)]"
              >
                এই সূরা শেষ হিসেবে রাখুন
              </button>
              <button
                type="button"
                onClick={() => scrollToAyah(1)}
                aria-label={`সূরা ${bn(surah.number)} · ${surahName} শুরু থেকে আবার পড়ুন`}
                className="mt-4 flex w-full items-center justify-center gap-2 rounded-2xl bg-[var(--gold-bright)] px-5 py-3.5 text-base font-bold text-[var(--on-gold)] shadow-md"
              >
                <Icon d={I.bookOpen} size={18} /> এই সূরা আবার পড়ুন
              </button>
              {/* Switch straight to the next surah from the very bottom. */}
              {nextSurah ? (
                <button
                  type="button"
                  onClick={() => onOpenSurah(nextSurah.number)}
                  aria-label={`পরের সূরা: ${nextSurah.bengaliName || nextSurah.englishName} — খুলুন`}
                  className="star-pattern mt-5 flex w-full items-center gap-3 rounded-2xl bg-[var(--header)] px-5 py-4 text-left text-[var(--on-header)] shadow-md"
                >
                  <span className="min-w-0 flex-1">
                    <span className="block text-[13px] font-semibold text-[var(--header-dim)]">পরের সূরা</span>
                    <span className="block text-base font-bold leading-6">
                      {nextSurah.bengaliName || nextSurah.englishName}
                    </span>
                    <span className="block text-[13px] font-semibold text-[var(--header-dim)]">
                      {bn(nextSurah.ayahCount)} আয়াত
                    </span>
                  </span>
                  <span className="font-arabic shrink-0 text-2xl text-[var(--gold-bright)]" dir="rtl" lang="ar">
                    {nextSurah.arabicName}
                  </span>
                  <span className="shrink-0 text-[var(--gold-bright)]">
                    <Icon d={I.chevR} size={26} />
                  </span>
                </button>
              ) : (
                <p className="mt-5 text-sm font-semibold text-[var(--dim)]">এটাই কুরআনের শেষ সূরা</p>
              )}
            </div>
            )}
          </div>
        )}
      </main>

      {/* The main bottom menu, inside the reader too: always visible
          while reading, never hiding on scroll. It is the reader's
          sole bottom bar — the surah-switch bar is gone; surah
          switching now lives in the dropdown on the header name.
          The mushaf view keeps its clean layout with no bottom bar. */}
      {!settings.arabicOnly && (
        <BottomNav
          tab={navTab}
          onNavigate={onNavigateTab}
          audioPlaying={audioPlaying}
          audioActive={audioActive}
          onPlay={onOpenAudio}
          tikaCount={navTikaCount}
          memorizeCount={navMemorizeCount}
          shown
          elevated={showSettings}
        />
      )}

      {toast && (
        <div
          className="fixed inset-x-0 z-50 flex justify-center px-4"
          style={{ bottom: "calc(var(--qr-bottom-nav-h, 4rem) + 0.75rem)" }}
          role="status"
        >
          <p className="rounded-full bg-[var(--header)] px-4 py-2.5 font-semibold text-[var(--on-header)] shadow-xl">{toast}</p>
        </div>
      )}

      {note && noteIndex !== null && (
        <NoteSheet
          note={note}
          surah={surah.number}
          surahName={surahName}
          saved={savedNoteByKey.has(`${note.ayah}:${note.noteNo}`)}
          hasPrev={noteIndex > 0}
          hasNext={noteIndex < allNotes.length - 1}
          onPrev={() => setNoteIndex(noteIndex - 1)}
          onNext={() => setNoteIndex(noteIndex + 1)}
          onToggleSave={() =>
            onToggleSaveNote(
              { surah: surah.number, ayah: note.ayah, noteNo: note.noteNo, text: note.text },
              savedNoteByKey.has(`${note.ayah}:${note.noteNo}`),
            )
          }
          onClose={() => setNoteIndex(null)}
        />
      )}
      {emptyNote && (
        <NoteSheet
          note={emptyNote}
          surah={surah.number}
          surahName={surahName}
          saved={false}
          hasPrev={false}
          hasNext={false}
          onPrev={() => {}}
          onNext={() => {}}
          onToggleSave={() => {}}
          onClose={() => setEmptyNote(null)}
        />
      )}
      {showSettings && (
        <SettingsSheet settings={settings} sync={sync} onChange={onSettingsChange} onClose={() => setShowSettings(false)} />
      )}
      {showIntro && tafsir?.intro && (
        <IntroSheet
          surah={surah.number}
          surahName={surahName}
          intro={tafsir.intro}
          onClose={() => setShowIntro(false)}
        />
      )}
      {wordSel && wordsByAyah.get(wordSel.ayah) && (
        <WordSheet
          surah={surah.number}
          surahName={surahName}
          ayah={wordSel.ayah}
          words={wordsByAyah.get(wordSel.ayah) ?? []}
          index={wordSel.index}
          onIndex={(index) => setWordSel({ ayah: wordSel.ayah, index })}
          onClose={() => setWordSel(null)}
        />
      )}
      {showGoTo && (
        <GoToSheet
          surahs={surahs}
          currentSurah={surah.number}
          currentAyah={currentAyah}
          historyItems={historyItems}
          onJumpHistory={jumpToHistory}
          onGo={(n, ayah) => {
            setShowGoTo(false);
            if (n === surah.number) scrollToAyah(ayah);
            else onOpenSurah(n, ayah);
          }}
          onClose={() => setShowGoTo(false)}
        />
      )}
      {showPageGo && pageIdx !== null && mushafGroups[pageIdx]?.page && (
        <PageGoSheet
          currentPage={mushafGroups[pageIdx]?.page ?? 1}
          surahPages={mushafGroups.flatMap((g) => (g.page ? [g.page] : []))}
          onGo={goToMushafPage}
          onClose={() => setShowPageGo(false)}
        />
      )}
    </div>
  );
}

// ---------- Menus: টিকা / মুখস্ত / টপিক ----------
// নিচের মেইন মেনু — পড়ুন, টিকা, মুখস্ত, শুনুন, তারপর আরও
// (আরও-তে থাকে তাজভীদ, অফলাইন, টপিকস): কোনো আইকন বাদ যায় না,
// ৬৫px ক্যানভাসই মেনুর সত্যিকারের উচ্চতা (সে কারণেই মেনুর হাইট
// ৬৫px-এ বাঁধা)। মেনুর তলায় ফাঁকা জায়গা থাকে না — মেনুর নিচে
// প্যাডিং নেই (পাঠকের নির্দেশ, 2026-12-25): প্যাডিং দিলেই
// লেবেলের নিচে ফাঁকা সাদা জায়গা থেকে যায়।
function BottomNav({
  tab,
  onNavigate,
  tikaCount,
  memorizeCount,
  shown,
  elevated = false,
  audioPlaying,
  audioActive,
  onPlay,
}: {
  tab: Tab;
  onNavigate: (tab: Tab) => void;
  tikaCount: number;
  memorizeCount: number;
  shown: boolean;
  elevated?: boolean;
  audioPlaying: boolean;
  audioActive: boolean;
  onPlay: () => void;
}) {
  const entries = [
    { kind: "tab" as const, value: "read" as Tab, label: "পড়ুন", icon: I.book },
    { kind: "tab" as const, value: "tika" as Tab, label: "টিকা", icon: I.bookmark, count: tikaCount },
    { kind: "tab" as const, value: "memorize" as Tab, label: "মুখস্ত", icon: I.grad, count: memorizeCount },
    { kind: "play" as const, label: audioPlaying ? "বিরতি" : "শুনুন" },
    { kind: "tab" as const, value: "tajweed" as Tab, label: "তাজভীদ", icon: I.sound, hint: "রঙের অর্থ ও মাখরাজ" },
    { kind: "tab" as const, value: "offline" as Tab, label: "অফলাইন", icon: I.download, hint: "সূরা ডাউনলোড" },
  ];
  const topicsEntry = {
    kind: "tab" as const,
    value: "categories" as Tab,
    label: "টপিকস",
    icon: I.layers,
    hint: "বিষয়ভিত্তিক আয়াত ও নিজের টপিক",
  };
  const [moreOpen, setMoreOpen] = useState(false);
  const navRef = useRef<HTMLElement | null>(null);
  const [barWidth, setBarWidth] = useState(() =>
    typeof window === "undefined" ? 768 : Math.min(window.innerWidth, 768),
  );
  // ভিউটা যত চওড়াই হোক, নিচের মেনু সর্বোচ্চ এক লাইনে পাঁচটা
  // আইকনই দেখায় (মাঝে আরও); বাকিগুলো ‘আরও’ মেনুতে থাকে।
  const slots = Math.max(3, Math.floor(barWidth / 76));
  const visible = entries.slice(0, Math.max(2, slots - 1));
  const hidden = [topicsEntry, ...entries.slice(visible.length)];
  // সক্রিয় আইটেম ‘আরও’র ভেতরে থাকলে আরও বোতামটাও সক্রিয় দেখায়।
  const hiddenActive = hidden.some(
    (it) => it.kind === "tab" && tab === it.value,
  );
  useEffect(() => {
    if (!shown) setMoreOpen(false);
  }, [shown]);
  // নিচের মেনুর আসল উচ্চতা মাপা হয় — শিট/অডিও প্লেয়ার সেই
  // উচ্চতার ওপর বসে। মেনুর উচ্চতা মাপতে বসা হয় মেনুর ভেতরের
  // <nav> থেকেই। হোস্টের নিচের বারের জায়গাটাও ধরা হয় (যদি থাকে)
  // যাতে মেনুটা আসল উচ্চতায় ঠিকমতো বসে।
  useEffect(() => {
    if (moreOpen) return;
    const el = navRef.current;
    if (!el) return;
    const hostBottom = parseFloat(
      getComputedStyle(document.documentElement).getPropertyValue("--bottom-padding"),
    ) || 0;
    document.documentElement.style.setProperty(
      "--qr-bottom-nav-h",
      `${el.offsetHeight + hostBottom}px`,
    );
    const ro = new ResizeObserver(() => {
      document.documentElement.style.setProperty(
        "--qr-bottom-nav-h",
        `${el.offsetHeight + hostBottom}px`,
      );
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [moreOpen]);
  function go(next: Tab) {
    setMoreOpen(false);
    onNavigate(next);
  }
  return (
    <>
      {/* হোস্টের নিচের বারের জায়গা: একই রঙের ফালি, যাতে মেনুর
          নিচে কোনো ফাঁকা ক্রিম/সাদা ফালি না থাকে। */}
      <div
        aria-hidden
        className="pointer-events-none fixed inset-x-0 bottom-0 z-30 bg-[var(--header)]"
        style={{ height: "var(--qr-host-bottom, 0px)" }}
      />
      {moreOpen ? (
        <button
          type="button"
          aria-label="মেনু বন্ধ করুন"
          onClick={() => setMoreOpen(false)}
          className={`fixed inset-0 bg-black/35 ${elevated ? "z-[55]" : "z-30"}`}
        />
      ) : null}
      <nav
        ref={navRef}
        style={{ bottom: "var(--qr-host-bottom, 0px)" }}
        className={`qr-bottombar fixed inset-x-0 motion-safe:transition-transform motion-safe:duration-300 ${elevated ? "z-[60]" : "z-40"} ${shown ? "translate-y-0" : "pointer-events-none translate-y-full"}`}
        inert={!shown}
        aria-hidden={!shown}
        aria-label="প্রধান মেনু"
      >
        {moreOpen ? (
          <div className="mx-auto max-w-3xl px-3 pb-1 pt-3">
            <div className="grid grid-cols-2 gap-2">
              {hidden.map((it) => {
                if (it.kind !== "tab") return null;
                return (
                  <button
                    key={it.value}
                    type="button"
                    onClick={() => go(it.value)}
                    className="flex items-center gap-3 rounded-2xl border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-left"
                  >
                    <span className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-full ${tab === it.value ? "bg-[var(--tafsir-bg)] text-[var(--accent)]" : "bg-[var(--tafsir-bg)] text-[var(--dim)]"}`}>
                      <Icon d={it.icon} size={19} />
                    </span>
                    <span className="min-w-0">
                      <span className="block text-[14px] font-bold leading-5">{it.label}</span>
                      {it.hint ? <span className="block truncate text-[12px] leading-4 text-[var(--dim)]">{it.hint}</span> : null}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        ) : null}
        <div
          className="mx-auto grid max-w-3xl px-1 pb-1 pt-1.5 sm:px-2"
          style={{ gridTemplateColumns: `repeat(${visible.length + 1}, minmax(0, 1fr))` }}
        >
          {visible.map((it) =>
            it.kind === "play" ? (
              <button
                key="play"
                type="button"
                aria-label={audioPlaying ? "তিলাওয়াত বিরতি দিন" : "তিলাওয়াত শুনুন"}
                aria-pressed={audioPlaying}
                onClick={onPlay}
                className={`relative flex min-w-0 flex-col items-center gap-0.5 whitespace-nowrap px-0.5 py-0.5 text-[12px] font-bold leading-4 sm:px-2 sm:text-[13px] ${audioActive ? "text-[var(--gold-bright)]" : "text-[var(--header-dim)]"}`}
              >
                <span className={`flex h-7 w-11 items-center justify-center rounded-full ${audioActive ? "qr-nav-pill" : ""}`}>
                  <span className="flex h-[22px] w-[22px] items-center justify-center rounded-full bg-[var(--gold-bright)] text-[var(--on-gold)]">
                    <Icon d={audioPlaying ? I.pause : I.play} size={13} />
                  </span>
                </span>
                <span>{it.label}</span>
              </button>
            ) : (
              <button
                key={it.value}
                type="button"
                onClick={() => go(it.value)}
                className={`relative flex min-w-0 flex-col items-center gap-0.5 whitespace-nowrap px-0.5 py-0.5 text-[12px] font-bold leading-4 sm:px-2 sm:text-[13px] ${tab === it.value ? "text-[var(--gold-bright)]" : "text-[var(--header-dim)]"}`}
              >
                <span className={`flex h-7 w-11 items-center justify-center rounded-full ${tab === it.value ? "qr-nav-pill" : ""}`}>
                  <Icon d={it.icon} size={21} />
                </span>
                <span>{it.label}</span>
                {typeof it.count === "number" && it.count > 0 ? (
                  <span className="absolute right-1/2 top-0 translate-x-7 rounded-full bg-[var(--gold-bright)] px-1.5 text-[11px] font-bold leading-4 text-[var(--on-gold)]">{bn(it.count)}</span>
                ) : null}
              </button>
            ),
          )}
          <button
            type="button"
            onClick={() => setMoreOpen((v) => !v)}
            aria-expanded={moreOpen}
            aria-label="আরও মেনু"
            className={`relative flex min-w-0 flex-col items-center gap-0.5 whitespace-nowrap px-0.5 py-0.5 text-[12px] font-bold leading-4 sm:px-2 sm:text-[13px] ${moreOpen || hiddenActive ? "text-[var(--gold-bright)]" : "text-[var(--header-dim)]"}`}
          >
            <span className={`flex h-7 w-11 items-center justify-center rounded-full ${moreOpen || hiddenActive ? "qr-nav-pill" : ""}`}>
              <Icon d={I.more} size={21} />
            </span>
            <span>আরও</span>
            {hiddenActive && !moreOpen ? (
              <span className="absolute right-1/2 top-0.5 h-2 w-2 translate-x-6 rounded-full bg-[var(--gold-bright)]" />
            ) : null}
          </button>
        </div>
      </nav>
    </>
  );
}

// ---------- অফলাইন: IndexedDB-তে সূরা ডাউনলোড ----------
// Its own bottom tab. Opening a surah auto-saves it, and behind the
// scene everything downloads on its own (App's background downloader)
// — Arabic, translations, Tafhimul Quran tafsir with its tika,
// tajweed colouring, word meanings and mushaf pages, stored in
// IndexedDB (offlineDb.ts) so reading needs no network afterwards.
// This page shows the state and still allows manual download/delete.
function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${bn((bytes / (1024 * 1024)).toFixed(1))} MB`;
  return `${bn(Math.max(1, Math.round(bytes / 1024)))} KB`;
}

type OfflineFilter = "all" | "done" | "missing";

function OfflineView({
  surahs,
  online,
  autoDl,
  autoPaused,
  onOpenSurah,
  onOpenSettings,
}: {
  surahs: SurahMeta[];
  online: boolean;
  autoDl: { done: number; total: number } | null;
  autoPaused: boolean;
  onOpenSurah: (n: number, ayah?: number) => void;
  onOpenSettings: () => void;
}) {
  const [metas, setMetas] = useState<OfflineMeta[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState<ReadonlySet<number>>(new Set());
  const [bulk, setBulk] = useState<{ done: number; total: number } | null>(null);
  const [failed, setFailed] = useState<number[]>([]);
  const [notice, setNotice] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<OfflineFilter>("all");
  const [confirmClear, setConfirmClear] = useState(false);
  const cancelRef = useRef(false);

  useEffect(() => {
    let alive = true;
    loadOfflineMeta()
      .then((rows) => {
        if (alive) setMetas(rows);
      })
      .catch(() => {
        if (alive) {
          setMetas([]);
          setLoadError(
            "এই ব্রাউজারে IndexedDB খোলা যায়নি — অফলাইন ডাউনলোড এখানে সেভ করা যাবে না। অন্য ব্রাউজারে বা অ্যাপ ইনস্টল করে চেষ্টা করুন।",
          );
        }
      });
    return () => {
      alive = false;
    };
  }, []);

  // Background auto-download lands surahs while this page is open.
  useEffect(() => {
    const refresh = () => {
      void listOfflineMeta()
        .then((rows) => setMetas(rows))
        .catch(() => undefined);
    };
    window.addEventListener("qr-downloaded", refresh);
    return () => window.removeEventListener("qr-downloaded", refresh);
  }, []);

  const metaByNumber = useMemo(
    () => new Map((metas ?? []).map((m) => [m.number, m])),
    [metas],
  );
  const downloadedCount = metas?.length ?? 0;
  const completeCount = (metas ?? []).filter((m) => m.complete).length;
  const totalBytes = (metas ?? []).reduce((sum, m) => sum + m.bytes, 0);
  // "বাকি" = not yet complete on the device (missing or partial).
  const missing = surahs.filter((s) => !metaByNumber.get(s.number)?.complete);

  const setBusyFor = (n: number, on: boolean) =>
    setBusy((prev) => {
      const next = new Set(prev);
      if (on) next.add(n);
      else next.delete(n);
      return next;
    });

  const downloadOne = async (n: number): Promise<boolean> => {
    setBusyFor(n, true);
    try {
      const meta = await downloadSurahOffline(n);
      markDownloaded(n, true);
      setMetas((prev) =>
        [...(prev ?? []).filter((m) => m.number !== n), meta].sort(
          (a, b) => a.number - b.number,
        ),
      );
      setFailed((prev) => prev.filter((x) => x !== n));
      return true;
    } catch {
      setFailed((prev) => [...new Set([...prev, n])]);
      return false;
    } finally {
      setBusyFor(n, false);
    }
  };

  const downloadAll = async () => {
    const targets = missing.map((s) => s.number);
    if (targets.length === 0 || bulk) return;
    cancelRef.current = false;
    setAutoDownloadPaused(false);
    setNotice(null);
    setFailed([]);
    setConfirmClear(false);
    let done = 0;
    let failedCount = 0;
    let index = 0;
    setBulk({ done: 0, total: targets.length });
    // Three surahs at a time: fast on a good connection, gentle enough
    // that a slow one does not drown in parallel requests.
    const worker = async () => {
      while (!cancelRef.current) {
        const n = targets[index];
        index += 1;
        if (n === undefined) return;
        const ok = await downloadOne(n);
        if (!ok) failedCount += 1;
        done += 1;
        setBulk({ done, total: targets.length });
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    setBulk(null);
    if (cancelRef.current) {
      setNotice("ডাউনলোড থামানো হয়েছে — যেগুলো নেমেছে সেগুলো অফলাইনে আছে, বাকিগুলো পরে আবার নামানো যাবে।");
    } else if (failedCount > 0) {
      setNotice(
        `${bn(targets.length - failedCount)}টি সূরা নেমেছে, ${bn(failedCount)}টি নামেনি — ইন্টারনেট দেখে “বাকিগুলো আবার চেষ্টা করুন” চাপুন।`,
      );
    } else {
      setNotice("সব সূরা ডাউনলোড হয়ে গেছে — এখন ইন্টারনেট ছাড়াই পুরো কুরআন তাফসীরসহ পড়া যাবে।");
    }
  };

  const removeOne = async (n: number) => {
    // Deleting is the reader's choice: pause the background
    // downloader so it does not immediately bring it back.
    setAutoDownloadPaused(true);
    try {
      await deleteOfflineSurah(n);
    } catch {
      // The mirror/list update below still reflects the reader's intent;
      // a stuck row would reappear on the next load and can be retried.
    }
    markDownloaded(n, false);
    cacheRemove(`surah:${n}`);
    cacheRemove(`tafsir:${n}`);
    cacheRemove(`tajweed:${n}`);
    cacheRemove(`words:${n}`);
    cacheRemove(`pages:${n}`);
    setMetas((prev) => (prev ?? []).filter((m) => m.number !== n));
  };

  const removeAll = async () => {
    const numbers = (metas ?? []).map((m) => m.number);
    try {
      await clearOfflineSurahs();
    } catch {
      // Same as removeOne: clear the local view either way.
    }
    setAutoDownloadPaused(true);
    cacheSet("downloaded", []);
    for (const n of numbers) {
      cacheRemove(`surah:${n}`);
      cacheRemove(`tafsir:${n}`);
      cacheRemove(`tajweed:${n}`);
      cacheRemove(`words:${n}`);
      cacheRemove(`pages:${n}`);
    }
    setMetas([]);
    setConfirmClear(false);
    setNotice("সব অফলাইন ডাউনলোড মোছা হয়েছে। পড়ার জায়গা, টিকা আর সেটিংস আগের মতোই আছে।");
  };

  const q = query.trim().toLowerCase();
  const visible = surahs.filter((s) => {
    const isDone = metaByNumber.get(s.number)?.complete === true;
    if (filter === "done" && !isDone) return false;
    if (filter === "missing" && isDone) return false;
    if (!q) return true;
    return (
      String(s.number) === q ||
      bn(s.number) === q ||
      (s.bengaliName ?? "").toLowerCase().includes(q) ||
      s.englishName.toLowerCase().includes(q) ||
      (s.bengaliMeaning ?? "").toLowerCase().includes(q)
    );
  });

  const chip = (value: OfflineFilter, label: string, count: number) => (
    <button
      key={value}
      type="button"
      aria-pressed={filter === value}
      onClick={() => setFilter(value)}
      className={`min-h-11 rounded-full px-3.5 py-1.5 text-sm font-bold ${
        filter === value
          ? "bg-[var(--accent)] text-[var(--on-accent)]"
          : "border border-[var(--border)] bg-[var(--surface)] text-[var(--dim)]"
      }`}
    >
      {label} {bn(count)}
    </button>
  );

  return (
    <div className="min-h-full bg-[var(--bg)] text-[var(--text)]">
      <TopSafeBand />
      <ViewHeader
        title="অফলাইন ডাউনলোড"
        subtitle="সূরা খুললেই ডিভাইসে অটোমেটিক সেভ হয়, আর পেছনে সব সূরাই নিজে নিজে নেমে যায় — তারপর ইন্টারনেট ছাড়াই তাফসীরসহ পড়া যাবে।"
        onOpenSettings={onOpenSettings}
      />
      <main className="mx-auto max-w-3xl px-4 pt-5 sm:px-6" style={{ paddingBottom: "calc(var(--qr-bottom-nav-h, 64px) + 1rem)" }}>
        <section
          aria-label="অফলাইন ডাউনলোডের অবস্থা"
          className="rounded-3xl border border-[var(--border)] bg-[var(--surface)] px-5 py-5 shadow-sm"
        >
          {metas === null ? (
            <p className="py-2 text-[15px] text-[var(--dim)]" role="status">
              ডিভাইসে কী কী ডাউনলোড করা আছে দেখা হচ্ছে…
            </p>
          ) : (
            <>
              <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                <p className="text-2xl font-bold">
                  {bn(completeCount)}/{bn(surahs.length)} সূরা
                </p>
                <p className="text-[15px] font-semibold text-[var(--dim)]">
                  {completeCount > 0
                    ? `সম্পূর্ণ অফলাইনে আছে · মোট ${formatBytes(totalBytes)}`
                    : downloadedCount > 0
                      ? `আংশিক নেমেছে · মোট ${formatBytes(totalBytes)}`
                      : "এখনো কিছু ডাউনলোড করা হয়নি"}
                </p>
              </div>
              <div
                className="mt-3 h-2.5 overflow-hidden rounded-full bg-[var(--surface-2)]"
                role="progressbar"
                aria-label="ডাউনলোড করা সূরার অংশ"
                aria-valuenow={completeCount}
                aria-valuemin={0}
                aria-valuemax={surahs.length}
              >
                <div
                  className="h-full rounded-full bg-[var(--gold-bright)] motion-safe:transition-all"
                  style={{ width: `${(completeCount / Math.max(1, surahs.length)) * 100}%` }}
                />
              </div>
              <p className="mt-3 text-[15px] leading-7 text-[var(--dim)]">
                প্রতিটি সূরায় আরবি, বাংলা অনুবাদ, তাফহীমুল কুরআন তাফসীর ও
                টিকা, তাজভীদ রঙ, শব্দে শব্দে অর্থ আর মুসহাফের পৃষ্ঠা — সবই
                ডিভাইসে সেভ হয়। কোনো সূরা খুললেই সেটা অটোমেটিক সেভ হয়ে
                যায়, আর বাকিগুলো পেছনে নিজে নিজে নেমে যায়।
              </p>
              {autoDl && !bulk && (
                <p className="mt-3 text-[15px] font-bold text-[var(--accent)]" role="status">
                  পেছনে অটো-ডাউনলোড চলছে — {bn(autoDl.done)}/{bn(autoDl.total)} সূরা
                </p>
              )}
              {autoPaused && missing.length > 0 && (
                <div className="mt-3 flex flex-wrap items-center gap-2">
                  <p className="text-[15px] font-semibold" role="status">
                    অটো-ডাউনলোড থামানো আছে।
                  </p>
                  <button
                    type="button"
                    onClick={() => setAutoDownloadPaused(false)}
                    className="min-h-11 rounded-full bg-[var(--accent)] px-4 py-1.5 text-sm font-bold text-[var(--on-accent)]"
                  >
                    অটো-ডাউনলোড চালু করুন
                  </button>
                </div>
              )}
              {!autoPaused && missing.length > 0 && !autoDl && online && (
                <p className="mt-3 text-[15px] font-semibold text-[var(--dim)]" role="status">
                  বাকি সূরাগুলো পেছনে নিজে নিজেই নেমে যাবে।
                </p>
              )}

              {loadError && (
                <p className="mt-3 text-[15px] font-semibold text-[#b3261e]" role="alert">
                  {loadError}
                </p>
              )}
              {!online && !bulk && (
                <p className="mt-3 flex items-center gap-2 text-[15px] font-semibold" role="status">
                  <Icon d={I.wifiOff} size={16} /> এখন অফলাইন — ডাউনলোড করতে
                  ইন্টারনেট লাগবে, তবে নামানো সূরাগুলো এখনই পড়া যাবে।
                </p>
              )}

              {bulk ? (
                <div className="mt-4">
                  <p className="text-[15px] font-bold" role="status">
                    ডাউনলোড চলছে — {bn(bulk.done)}/{bn(bulk.total)} সূরা
                    {failed.length > 0 ? ` · ${bn(failed.length)}টি নামেনি` : ""}
                  </p>
                  <div
                    className="mt-2 h-2.5 overflow-hidden rounded-full bg-[var(--surface-2)]"
                    role="progressbar"
                    aria-label="সব সূরা ডাউনলোডের অগ্রগতি"
                    aria-valuenow={bulk.done}
                    aria-valuemin={0}
                    aria-valuemax={bulk.total}
                  >
                    <div
                      className="h-full rounded-full bg-[var(--accent)] motion-safe:transition-all"
                      style={{ width: `${(bulk.done / Math.max(1, bulk.total)) * 100}%` }}
                    />
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      cancelRef.current = true;
                    }}
                    className="mt-3 min-h-11 rounded-full border border-[var(--border)] px-5 py-2 text-[15px] font-bold"
                  >
                    ডাউনলোড থামান
                  </button>
                </div>
              ) : missing.length > 0 ? (
                <button
                  type="button"
                  disabled={loadError !== null}
                  onClick={() => void downloadAll()}
                  className="mt-4 flex min-h-12 w-full items-center justify-center gap-2 rounded-full bg-[var(--accent)] px-5 py-3 text-[16px] font-bold text-[var(--on-accent)] shadow-sm disabled:opacity-45"
                >
                  <Icon d={I.download} size={18} />
                  {failed.length > 0
                    ? `বাকিগুলো আবার চেষ্টা করুন (${bn(missing.length)}টি সূরা)`
                    : downloadedCount > 0
                      ? `বাকি সব সূরা ডাউনলোড করুন (${bn(missing.length)}টি)`
                      : `সবগুলো সূরা ডাউনলোড করুন (${bn(surahs.length)}টি)`}
                </button>
              ) : (
                <p className="mt-4 flex items-center gap-2 text-[16px] font-bold text-[var(--accent)]" role="status">
                  <Icon d={I.checkCircle} size={19} /> সব সূরা অফলাইনে আছে — পুরো
                  কুরআন তাফসীরসহ ইন্টারনেট ছাড়াই পড়া যাবে।
                </p>
              )}

              {notice && !bulk && (
                <p className="mt-3 text-[15px] leading-7" role="status">
                  {notice}
                </p>
              )}

              {downloadedCount > 0 && !bulk && (
                <div className="mt-4 border-t border-[var(--border)] pt-3">
                  {confirmClear ? (
                    <div className="flex flex-wrap items-center gap-2">
                      <p className="text-[15px] font-semibold">
                        সব {bn(downloadedCount)}টি ডাউনলোড মুছে ফেলবেন?
                      </p>
                      <button
                        type="button"
                        onClick={() => void removeAll()}
                        className="min-h-11 rounded-full bg-[#b3261e] px-4 py-1.5 text-sm font-bold text-white"
                      >
                        হ্যাঁ, সব মুছুন
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmClear(false)}
                        className="min-h-11 rounded-full border border-[var(--border)] px-4 py-1.5 text-sm font-bold"
                      >
                        না, থাক
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setConfirmClear(true)}
                      className="flex min-h-11 items-center gap-2 text-sm font-bold text-[var(--dim)]"
                    >
                      <Icon d={I.trash} size={15} /> সব ডাউনলোড মুছুন
                    </button>
                  )}
                </div>
              )}
            </>
          )}
        </section>

        <div className="mt-5">
          <label className="flex items-center gap-2 rounded-full border border-[var(--border)] bg-[var(--surface)] px-4 py-1 shadow-sm">
            <span className="text-[var(--dim)]">
              <Icon d={I.search} size={17} />
            </span>
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="সূরার নাম বা নম্বর খুঁজুন"
              aria-label="ডাউনলোডের তালিকায় সূরা খুঁজুন"
              className="qr-search-input min-h-11 min-w-0 flex-1 bg-transparent text-[15px] outline-none placeholder:text-[var(--dim)]"
            />
          </label>
          <div className="mt-3 flex flex-wrap gap-1.5" role="group" aria-label="ডাউনলোড অনুযায়ী ছাঁকুন">
            {chip("all", "সব সূরা", surahs.length)}
            {chip("done", "ডাউনলোড করা", completeCount)}
            {chip("missing", "বাকি", missing.length)}
          </div>
        </div>

        <div className="mt-4 space-y-2">
          {visible.map((s) => {
            const name = s.bengaliName || s.englishName;
            const meta = metaByNumber.get(s.number);
            const isBusy = busy.has(s.number);
            const hasFailed = failed.includes(s.number);
            return (
              <div
                key={s.number}
                className="flex items-center gap-1 rounded-2xl border border-[var(--border)] bg-[var(--surface)] shadow-sm"
              >
                <button
                  type="button"
                  onClick={() => onOpenSurah(s.number)}
                  aria-label={`সূরা ${name} পড়ুন`}
                  className="flex min-w-0 flex-1 items-center gap-3 px-4 py-3 text-left"
                >
                  <StarBadge
                    label={bn(s.number)}
                    size={46}
                    filled={meta?.complete === true}
                    tone={MEDALLION_TONES[s.number % MEDALLION_TONES.length]}
                  />
                  <span className="min-w-0 flex-1">
                    <span className="flex flex-wrap items-baseline gap-x-2">
                      <span className="text-[17px] font-bold">{name}</span>
                      <span
                        className="font-arabic text-[19px] text-[var(--accent)]"
                        dir="rtl"
                        lang="ar"
                      >
                        {s.arabicName}
                      </span>
                    </span>
                    <span className="mt-0.5 flex flex-wrap items-center gap-1.5 text-sm text-[var(--dim)]">
                      <RevelationIcon revelation={s.revelation} size={17} />
                      <span>{bn(s.ayahCount)} আয়াত</span>
                      {meta &&
                        (meta.complete ? (
                          <span className="font-semibold text-[var(--accent)]">
                            · অফলাইনে আছে ✓ · {formatBytes(meta.bytes)}
                          </span>
                        ) : (
                          <span className="font-semibold text-[var(--gold)]">
                            · আংশিক নেমেছে · বাকিটা নিজে নিজে নামবে
                          </span>
                        ))}
                      {!meta && hasFailed && !isBusy && (
                        <span className="font-semibold text-[#b3261e]">· নামেনি, আবার চেষ্টা করুন</span>
                      )}
                    </span>
                  </span>
                </button>
                <span className="flex shrink-0 items-center gap-1 pr-2">
                  {isBusy ? (
                    <span
                      className="flex min-h-11 items-center gap-2 rounded-full bg-[var(--tafsir-bg)] px-3.5 py-1.5 text-sm font-bold text-[var(--accent)]"
                      role="status"
                      aria-label={`সূরা ${name} ডাউনলোড হচ্ছে`}
                    >
                      <span className="motion-safe:animate-spin">
                        <Icon d={I.repeat} size={15} />
                      </span>
                      নামছে…
                    </span>
                  ) : meta ? (
                    <>
                      <button
                        type="button"
                        onClick={() => onOpenSurah(s.number)}
                        aria-label={`সূরা ${name} অফলাইনে পড়ুন`}
                        className="min-h-11 rounded-full bg-[var(--tafsir-bg)] px-3.5 py-1.5 text-sm font-bold text-[var(--accent)]"
                      >
                        পড়ুন
                      </button>
                      <button
                        type="button"
                        disabled={bulk !== null}
                        onClick={() => void removeOne(s.number)}
                        aria-label={`সূরা ${name}-এর অফলাইন ডাউনলোড মুছুন`}
                        className="flex h-11 w-11 items-center justify-center rounded-full text-[var(--dim)] disabled:opacity-40"
                      >
                        <Icon d={I.trash} size={17} />
                      </button>
                      {!meta.complete && (
                        <button
                          type="button"
                          disabled={loadError !== null}
                          onClick={() => void downloadOne(s.number)}
                          aria-label={`সূরা ${name}-এর বাকি অংশ এখনই ডাউনলোড করুন`}
                          className="flex h-11 w-11 items-center justify-center rounded-full bg-[var(--accent)] text-[var(--on-accent)] disabled:opacity-45"
                        >
                          <Icon d={I.download} size={16} />
                        </button>
                      )}
                    </>
                  ) : (
                    <button
                      type="button"
                      disabled={loadError !== null}
                      onClick={() => void downloadOne(s.number)}
                      aria-label={`সূরা ${name} অফলাইনে ডাউনলোড করুন`}
                      className="flex min-h-11 items-center gap-1.5 rounded-full bg-[var(--accent)] px-3.5 py-1.5 text-sm font-bold text-[var(--on-accent)] disabled:opacity-45"
                    >
                      <Icon d={I.download} size={15} /> ডাউনলোড
                    </button>
                  )}
                </span>
              </div>
            );
          })}
          {visible.length === 0 && metas !== null && (
            <p className="py-10 text-center text-[var(--dim)]">
              {filter === "done" && completeCount === 0
                ? "এখনো কোনো সূরা সম্পূর্ণ ডাউনলোড হয়নি — পেছনে অটো-ডাউনলোড চলছে, বা উপরে থেকে এখনই নামান।"
                : filter === "missing" && missing.length === 0
                  ? "বাকি কিছু নেই — সব সূরাই অফলাইনে আছে।"
                  : "কোনো সূরা মিলল না — নাম বা নম্বর বদলে দেখুন।"}
            </p>
          )}
        </div>
      </main>
    </div>
  );
}

// ---------- তাজভীদ: রঙের অর্থ ও মাখরাজ ----------
// Its own bottom tab; the on/off switch stays in the settings bottom panel.
function TajweedView({
  colorSet,
  onColorSetChange,
  onOpenSettings,
}: {
  colorSet: Settings["tajweedColorSet"];
  onColorSetChange: (value: Settings["tajweedColorSet"]) => void;
  onOpenSettings: () => void;
}) {
  const set2 = colorSet === "set2";
  return (
    <div className="min-h-full bg-[var(--bg)] text-[var(--text)]">
      <ViewHeader
        title="তাজভীদ"
        subtitle="পড়ার সময় আরবি হরফে যে রঙগুলো দেখা যায়, কোন রঙে কোন নিয়ম — আর প্রতিটি হরফ মুখের কোথা থেকে বের হয় (মাখরাজ)।"
        onOpenSettings={onOpenSettings}
      />
      <main className="mx-auto max-w-3xl px-4 pt-5 sm:px-6" style={{ paddingBottom: "calc(var(--qr-bottom-nav-h, 64px) + 1rem)" }}>
        <section
          aria-label="তাজভীদ রঙের সেট বেছে নিন"
          className="mb-4 rounded-3xl border border-[var(--border)] bg-[var(--surface)] px-5 py-5 shadow-sm"
        >
          <h2 className="mb-1 text-lg font-bold">রঙের সেট</h2>
          <p className="mb-3 text-[15px] leading-7 text-[var(--dim)]">
            দুটি রঙের সেট আছে — যেটিতে পড়তে অভ্যস্ত সেটি বেছে নিন। সুইচ করলে
            রিডারের আরবি লেখার রঙ আর নিচের ব্যাখ্যা একসঙ্গে বদলে যাবে।
          </p>
          <TajweedColorSetSwitch value={colorSet} onChange={onColorSetChange} />
        </section>
        {/* Intro first: one short read and the colours make sense while
            reading — each colour family is one kind of rule. */}
        <section
          key={`guide-${colorSet}`}
          aria-label="রঙ দেখে কী বুঝবেন"
          className="mb-4 rounded-3xl border border-[var(--border)] bg-[var(--surface)] px-5 py-5 shadow-sm"
        >
          <h2 className="mb-2 text-lg font-bold">রঙ দেখে কী বুঝবেন</h2>
          <p className="mb-2 text-sm font-semibold text-[var(--dim)]" role="status">
            বর্তমান সেট: {set2 ? "স্ট্যান্ডার্ড" : "সেট ১"} — নিচের গাইড এই সেটের রঙ অনুযায়ী সাজানো।
          </p>
          <p className="text-[15px] leading-7">
            পড়ার সময় সাধারণ রঙের হরফ স্বাভাবিকভাবেই পড়ুন। কোনো হরফ{" "}
            <strong>রঙিন</strong> দেখলেই বুঝবেন সেখানে তাজভীদের বিশেষ নিয়ম
            আছে — আর রঙটাই বলে দেয় কোন নিয়ম। নিচের ছোট তালিকাটা একবার
            পড়লেই রঙ দেখে নিয়ম চেনা যাবে।
          </p>
          <ul className="mt-3 space-y-2.5">
            {[
              {
                dots: ["var(--tj-ghunnah)"],
                text: <><strong>কমলা — গুন্নাহ:</strong> নাক দিয়ে গুঞ্জন করে টানুন।</>,
              },
              {
                dots: ["var(--tj-madda-normal)", "var(--tj-madda-obligatory)", "var(--tj-madda-necessary)"],
                text: <><strong>নীল — মাদ্দ (টান):</strong> নীল যত গাঢ়, টান তত লম্বা — হালকা নীলে ২ হরকত, গাঢ় নীলে ৪–৫, সবচেয়ে গাঢ় নীলে ৬ হরকত।</>,
              },
              {
                dots: ["var(--tj-qalqalah)"],
                text: set2 ? (
                  <><strong>সবুজ — ক্বলক্বলা:</strong> ধ্বনিতে হালকা ঝাঁকুনি বা প্রতিধ্বনি দিন।</>
                ) : (
                  <><strong>লাল — ক্বলক্বলা:</strong> ধ্বনিতে হালকা ঝাঁকুনি বা প্রতিধ্বনি দিন।</>
                ),
              },
              {
                dots: ["var(--tj-ikhafa)", "var(--tj-ikhafa-shafawi)"],
                text: set2 ? (
                  <><strong>লাল — ইখফা:</strong> হরফটি গুন্নাসহ লুকিয়ে পড়ুন।</>
                ) : (
                  <><strong>বেগুনি — ইখফা:</strong> হরফটি গুন্নাসহ লুকিয়ে পড়ুন।</>
                ),
              },
              {
                dots: ["var(--tj-iqlab)"],
                text: set2 ? (
                  <><strong>নীল — ইক্বলাব:</strong> নূন বদলে মীম হয়ে গুন্না হবে।</>
                ) : (
                  <><strong>আকাশি — ইক্বলাব:</strong> নূন বদলে মীম হয়ে গুন্না হবে।</>
                ),
              },
              {
                dots: ["var(--tj-idgham-ghunnah)", "var(--tj-idgham-no-ghunnah)", "var(--tj-idgham-shafawi)"],
                text: set2 ? (
                  <><strong>বেগুনি — ইদগাম:</strong> হরফটি পরের হরফের সাথে মিলিয়ে পড়ুন। গুন্না ছাড়া ইদগাম ধূসর।</>
                ) : (
                  <><strong>সবুজ — ইদগাম:</strong> হরফটি পরের হরফের সাথে মিলিয়ে পড়ুন।</>
                ),
              },
              {
                dots: ["var(--tj-silent)"],
                text: <><strong>ধূসর — নীরব:</strong> এই হরফ লেখা থাকলেও উচ্চারণে পড়া হয় না, মিলিয়ে যায়।</>,
              },
            ].map((row, i) => (
              <li key={i} className="flex items-start gap-2.5 text-[15px] leading-7">
                <span aria-hidden="true" className="mt-2 flex shrink-0 gap-1">
                  {row.dots.map((c) => (
                    <span key={c} className="h-3.5 w-3.5 rounded-full" style={{ backgroundColor: c }} />
                  ))}
                </span>
                <span>{row.text}</span>
              </li>
            ))}
          </ul>
          <p className="mt-3 text-[15px] leading-7 text-[var(--dim)]">
            এরপর নিচে প্রতিটি রঙের নিয়ম আলাদা করে দেওয়া আছে — নিয়মের নাম,
            রঙের নাম, কী করতে হবে, আর প্লে বাটনে আসল উদাহরণ শোনা যাবে।
          </p>
        </section>
        <section
          key={`legend-${colorSet}`}
          aria-label="তাজভীদ রঙের অর্থ ও মাখরাজ"
          className="rounded-3xl border border-[var(--border)] bg-[var(--surface)] px-5 py-5 shadow-sm"
        >
          <h2 className="mb-3 text-lg font-bold">রঙের অর্থ — প্রতিটি নিয়ম</h2>
          <TajweedLegend key={colorSet} colorSet={colorSet} />
        </section>
      </main>
    </div>
  );
}

function TopSafeBand() {
  return (
    <div
      aria-hidden
      className="pointer-events-none fixed inset-x-0 top-0 z-40 bg-[var(--header)]"
      style={{ height: "var(--qr-top-clear, 0px)" }}
    />
  );
}

/* The one flat solid app bar, used everywhere (BJI OMS style): logo +
   তাফহীম বাংলা, any extra controls, settings button. Top clearance
   (status bar + host bar) is padding INSIDE the bar, so the header
   colour starts at the screen edge — no gradient wash, no gap. */
function AppBar({
  onOpenSettings,
  settingsButton = true,
  children,
}: {
  onOpenSettings?: () => void;
  settingsButton?: boolean;
  children?: ReactNode;
}) {
  return (
    <header className="qr-appbar sticky top-0 z-40">
      <div
        className="mx-auto max-w-3xl px-4 sm:px-6"
        style={{ paddingTop: "var(--qr-top-clear, 0px)" }}
      >
        <div className="flex h-14 items-center gap-2.5">
          <img
            src="./tafhim-bangla-logo-192.png"
            alt=""
            className="h-10 w-10 shrink-0 rounded-[10px]"
          />
          <p className="min-w-0 flex-1 truncate text-[17px] font-bold leading-6">তাফহীম বাংলা</p>
          {children}
          {settingsButton && onOpenSettings ? (
            <button
              type="button"
              onClick={onOpenSettings}
              className="-mr-2 flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-full text-[var(--header-dim)]"
              aria-label="সেটিংস খুলুন"
            >
              <Icon d={I.sliders} size={21} />
            </button>
          ) : null}
        </div>
      </div>
    </header>
  );
}

function ViewHeader({
  title,
  subtitle,
  onOpenSettings,
}: {
  title: string;
  subtitle: string;
  onOpenSettings: () => void;
}) {
  return (
    <>
      <AppBar onOpenSettings={onOpenSettings} />
      {/* Title just below the app bar (pt-4): BJI OMS has its title
          close under its solid header; no 60px clearance band, no
          star pattern, no shadow — the title sits on the page colour. */}
      <div className="mx-auto max-w-3xl px-4 pt-4 sm:px-6">
        <h1 className="text-[24px] font-bold leading-tight">{title}</h1>
        <p className="mt-1 max-w-md text-[15px] leading-6 text-[var(--dim)]">{subtitle}</p>
      </div>
    </>
  );
}

function snippet(text: string, max = 150): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

function LastNoteCard({
  note,
  surahName,
  saved,
  onOpen,
  onToggleSave,
}: {
  note: SavedNote;
  surahName: string;
  saved: boolean;
  onOpen: () => void;
  onToggleSave: () => void;
}) {
  return (
    <div className="star-pattern rounded-3xl bg-[var(--accent)] text-[var(--on-accent)] shadow-lg">
      <button
        type="button"
        onClick={onOpen}
        className="w-full px-5 py-4 text-left"
        aria-label={`শেষ পড়া টিকা ${bn(note.noteNo)}, সূরা ${surahName} আয়াত ${bn(note.ayah)} — আবার খুলুন`}
      >
        <span className="flex items-center gap-2 text-sm font-bold text-[var(--gold-bright)]">
          <Icon d={I.bookmark} size={16} /> শেষ পড়া টিকা · {relativeTime(note.updatedAt)}
        </span>
        <span className="mt-1 block text-lg font-bold">
          সূরা {surahName} · আয়াত {bn(note.ayah)} · টিকা {bn(note.noteNo)}
        </span>
        <span className="mt-1 block text-[15px] leading-6 opacity-90">{snippet(note.text)}</span>
      </button>
      <div className="flex items-center gap-2 px-5 pb-4">
        <button
          type="button"
          onClick={onOpen}
          className="rounded-full bg-[var(--gold-bright)] px-4 py-1.5 text-sm font-bold text-[var(--on-gold)]"
        >
          টিকাটা আবার পড়ুন
        </button>
        <button
          type="button"
          aria-pressed={saved}
          onClick={onToggleSave}
          className="rounded-full bg-white/15 px-4 py-1.5 text-sm font-bold"
        >
          {saved ? "সেভ করা আছে ✓" : "টিকা সেভ করুন"}
        </button>
      </div>
    </div>
  );
}

function ayahRangeLabel(item: { ayah: number; ayahEnd: number }): string {
  return item.ayahEnd > item.ayah
    ? `আয়াত ${bn(item.ayah)}–${bn(item.ayahEnd)}`
    : `আয়াত ${bn(item.ayah)}`;
}

function CategoryFilterChips({
  categories,
  filter,
  onFilter,
  allLabel,
}: {
  categories: Category[];
  filter: "all" | "none" | number;
  onFilter: (f: "all" | "none" | number) => void;
  allLabel: string;
}) {
  if (categories.length === 0) return null;
  const chip = (value: "all" | "none" | number, label: string) => (
    <button
      key={String(value)}
      type="button"
      aria-pressed={filter === value}
      onClick={() => onFilter(value)}
      className={`rounded-full px-3.5 py-1.5 text-sm font-bold ${
        filter === value
          ? "bg-[var(--accent)] text-[var(--on-accent)]"
          : "border border-[var(--border)] bg-[var(--surface)]"
      }`}
    >
      {label}
    </button>
  );
  return (
    <div className="mb-3 flex flex-wrap gap-1.5" role="group" aria-label="টপিক অনুযায়ী ছাঁকুন">
      {chip("all", allLabel)}
      {categories.map((c) => chip(c.id, c.name))}
      {chip("none", "টপিক ছাড়া")}
    </div>
  );
}

function UndoToast({
  message,
  onUndo,
  onClose,
}: {
  message: string;
  onUndo: () => void;
  onClose: () => void;
}) {
  return (
    <div
      className="fixed inset-x-0 z-50 flex justify-center px-4"
      style={{ bottom: "calc(var(--qr-bottom-nav-h, 4rem) + 0.75rem)" }}
      role="status"
    >
      <div className="flex items-center gap-3 rounded-full bg-[var(--header)] py-2 pl-5 pr-2 text-[var(--on-header)] shadow-2xl">
        <p className="font-semibold">{message}</p>
        <button
          type="button"
          onClick={onUndo}
          className="flex shrink-0 items-center gap-1.5 rounded-full bg-[var(--gold-bright)] px-4 py-2 font-bold text-[var(--on-gold)]"
        >
          <Icon d={I.undo} size={17} /> ফিরিয়ে আনুন
        </button>
        <button type="button" aria-label="বার্তা বন্ধ করুন" onClick={onClose} className="shrink-0 rounded-full p-2">
          <Icon d={I.x} size={17} />
        </button>
      </div>
    </div>
  );
}

// ---------- সেভ করা টিকা ----------
function TikaView({
  home,
  onOpenNote,
  onToggleSaveNote,
  onSetNoteCategory,
  onNavigate,
  onOpenSettings,
}: {
  home: Home;
  onOpenNote: (note: NoteTarget) => void;
  onToggleSaveNote: (note: NoteTarget, saved: boolean) => void;
  onSetNoteCategory: (note: NoteTarget, categoryId: number | null) => void;
  onNavigate: (tab: Tab) => void;
  onOpenSettings: () => void;
}) {
  const [filter, setFilter] = useState<"all" | "none" | number>("all");
  const [removed, setRemoved] = useState<SavedNote | null>(null);
  const removedTimerRef = useRef<number | null>(null);
  const surahByNumber = useMemo(() => new Map(home.surahs.map((s) => [s.number, s])), [home.surahs]);
  const nameOf = (n: number) => {
    const s = surahByNumber.get(n);
    return s ? s.bengaliName || s.englishName : "";
  };
  const savedKeys = new Set(home.savedNotes.map((n) => `${n.surah}:${n.ayah}:${n.noteNo}`));
  const visible = home.savedNotes.filter((n) =>
    filter === "all" ? true : filter === "none" ? n.categoryId === null : n.categoryId === filter,
  );

  const handleRemove = (note: SavedNote) => {
    onToggleSaveNote(note, true);
    setRemoved(note);
    if (removedTimerRef.current) window.clearTimeout(removedTimerRef.current);
    removedTimerRef.current = window.setTimeout(() => setRemoved(null), 7000);
  };

  return (
    <div className="min-h-full bg-[var(--bg)] text-[var(--text)]">
      <TopSafeBand />
      <ViewHeader
        title="সেভ করা টিকা"
        subtitle="যে টিকা পড়ছিলেন তা এখানে থাকবে — শেষ পড়া টিকা আর নিজে সেভ করা টিকাগুলো, টপিক অনুযায়ী সাজানো যাবে।"
        onOpenSettings={onOpenSettings}
      />
      <main className="mx-auto max-w-3xl px-4 pt-5 sm:px-6" style={{ paddingBottom: "calc(var(--qr-bottom-nav-h, 64px) + 1rem)" }}>
        {home.lastNote && (
          <section aria-label="শেষ পড়া টিকা" className="mb-6">
            <LastNoteCard
              note={home.lastNote}
              surahName={nameOf(home.lastNote.surah)}
              saved={savedKeys.has(
                `${home.lastNote.surah}:${home.lastNote.ayah}:${home.lastNote.noteNo}`,
              )}
              onOpen={() => home.lastNote && onOpenNote(home.lastNote)}
              onToggleSave={() =>
                home.lastNote &&
                onToggleSaveNote(
                  home.lastNote,
                  savedKeys.has(
                    `${home.lastNote.surah}:${home.lastNote.ayah}:${home.lastNote.noteNo}`,
                  ),
                )
              }
            />
          </section>
        )}

        <h2 className="mb-1 text-lg font-bold">
          আমার সেভ করা টিকা{home.savedNotes.length > 0 ? ` (${bn(home.savedNotes.length)})` : ""}
        </h2>
        <p className="mb-3 text-sm text-[var(--dim)]">
          বাঁয়ে স্লাইড করলেই টিকাটি তালিকা থেকে মুছে যাবে। ট্যাপ করলে সূরার সেই আয়াতে গিয়ে টিকাটি খুলবে।
        </p>
        <CategoryFilterChips
          categories={home.categories}
          filter={filter}
          onFilter={setFilter}
          allLabel="সব টিকা"
        />

        {home.savedNotes.length === 0 ? (
          <div className="rounded-3xl border border-[var(--border)] bg-[var(--surface)] px-5 py-8 text-center shadow-sm">
            <p className="font-bold">এখনো কোনো টিকা সেভ করা হয়নি</p>
            <p className="mx-auto mt-1.5 max-w-sm text-[15px] leading-6 text-[var(--dim)]">
              পড়ার সময় অনুবাদের টিকা নম্বরে ট্যাপ করে টিকা খুলুন, তারপর উপরের বুকমার্ক আইকনে ট্যাপ করলেই সেটি এখানে থাকবে।
            </p>
            <button
              type="button"
              onClick={() => onNavigate("read")}
              className="mt-4 rounded-full bg-[var(--accent)] px-5 py-2.5 font-bold text-[var(--on-accent)]"
            >
              পড়তে যান
            </button>
          </div>
        ) : visible.length === 0 ? (
          <p className="py-8 text-center text-[var(--dim)]">এই টপিকে কোনো টিকা নেই।</p>
        ) : (
          <div className="space-y-2.5">
            {visible.map((note) => (
              <div
                key={`${note.surah}:${note.ayah}:${note.noteNo}`}
                className="overflow-hidden rounded-2xl border border-[var(--border)] bg-[var(--surface)] shadow-sm"
              >
                <SwipeToRemove
                  label={`টিকা ${bn(note.noteNo)} সেভ করা তালিকা থেকে মুছুন`}
                  onRemove={() => handleRemove(note)}
                >
                  <button
                    type="button"
                    onClick={() => onOpenNote(note)}
                    className="w-full bg-[var(--surface)] px-4 py-3.5 text-left"
                    aria-label={`সূরা ${nameOf(note.surah)} আয়াত ${bn(note.ayah)} টিকা ${bn(note.noteNo)} খুলুন`}
                  >
                    <span className="flex items-center gap-2 font-bold">
                      <span className="flex h-6 min-w-6 items-center justify-center rounded-full bg-[var(--accent)] px-1 text-[13px] text-[var(--on-accent)]">
                        {bn(note.noteNo)}
                      </span>
                      সূরা {nameOf(note.surah)} · আয়াত {bn(note.ayah)} · টিকা {bn(note.noteNo)}
                    </span>
                    <span className="mt-1.5 block text-[15px] leading-6 text-[var(--dim)]">
                      {snippet(note.text, 180)}
                    </span>
                  </button>
                </SwipeToRemove>
                <div className="flex flex-wrap items-center gap-2 border-t border-[var(--border)] px-4 py-2">
                  <CategorySelect
                    categories={home.categories}
                    value={note.categoryId}
                    onChange={(categoryId) => onSetNoteCategory(note, categoryId)}
                    label={`টিকা ${bn(note.noteNo)}-এর টপিক`}
                  />
                  <span className="text-[13px] text-[var(--dim)]">
                    সেভ করেছেন {relativeTime(note.updatedAt)}
                  </span>
                  <span className="flex-1" />
                  <button
                    type="button"
                    onClick={() => onNavigate("categories")}
                    className="text-[13px] font-bold text-[var(--accent)] underline"
                  >
                    টপিক বানান
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </main>
      {removed && (
        <UndoToast
          message={`টিকা ${bn(removed.noteNo)} মোছা হয়েছে`}
          onUndo={() => {
            onToggleSaveNote(removed, false);
            setRemoved(null);
          }}
          onClose={() => setRemoved(null)}
        />
      )}
    </div>
  );
}

// ---------- মুখস্ত (হেফজ পৃষ্ঠার লেআউট) ----------
function MemorizeView({
  home,
  onOpenAyah,
  onToggleMemorize,
  onRestoreMemorize,
  onSetMemorizeCategory,
  onSetMemorizeStatus,
  onRecordPractice,
  onNavigate,
  onOpenSettings,
}: {
  home: Home;
  onOpenAyah: (surah: number, ayah: number) => void;
  onToggleMemorize: (surah: number, ayah: number, present: boolean, ayahEnd?: number) => void;
  onRestoreMemorize: (item: MemorizeItem) => void;
  onSetMemorizeCategory: (item: MemorizeItem, categoryId: number | null) => void;
  onSetMemorizeStatus: (item: MemorizeItem, status: MemorizeItem["status"]) => void;
  onRecordPractice: (item: MemorizeItem, remembered: boolean) => void;
  onNavigate: (tab: Tab) => void;
  onOpenSettings: () => void;
}) {
  const [filter, setFilter] = useState<"all" | "none" | number>("all");
  const [hidden, setHidden] = useState<Set<string>>(new Set());
  const [removed, setRemoved] = useState<MemorizeItem | null>(null);
  const [addSurah, setAddSurah] = useState(1);
  const [addAyah, setAddAyah] = useState("");
  const [addAyahEnd, setAddAyahEnd] = useState("");
  const [addError, setAddError] = useState<string | null>(null);
  const removedTimerRef = useRef<number | null>(null);

  const surahByNumber = useMemo(() => new Map(home.surahs.map((s) => [s.number, s])), [home.surahs]);
  const nameOf = (n: number) => {
    const s = surahByNumber.get(n);
    return s ? s.bengaliName || s.englishName : "";
  };
  const items = home.memorize
    .filter((i) =>
      filter === "all" ? true : filter === "none" ? i.categoryId === null : i.categoryId === filter,
    )
    .slice()
    .sort((a, b) => a.surah - b.surah || a.ayah - b.ayah);
  const memorizedCount = home.memorize.filter((i) => i.status === "memorized").length;

  // Arabic text for the hifz page, from the same cached surah payloads.
  const surahNumbers = [...new Set(items.map((i) => i.surah))];
  const surahQueries = useQueries({
    queries: surahNumbers.map((n) => ({
      queryKey: ["surah", n],
      queryFn: () => fetchSurahData(n),
      placeholderData: () => cacheGet<SurahData>(`surah:${n}`) ?? undefined,
      staleTime: Infinity,
    })),
  });
  const arabicByKey = new Map<string, string>();
  surahQueries.forEach((q, idx) => {
    const n = surahNumbers[idx];
    if (n === undefined || !q.data) return;
    for (const a of q.data.ayahs) arabicByKey.set(`${n}:${a.number}`, a.arabic);
  });
  // Bismillah per surah (already split out of ayah 1 by the surah
  // payload): shown on its own line above the page's first ayah when a
  // memorized range starts at ayah 1.
  const bismillahBySurah = new Map<number, string>();
  surahQueries.forEach((q, idx) => {
    const n = surahNumbers[idx];
    if (n === undefined || !q.data?.bismillah) return;
    bismillahBySurah.set(n, q.data.bismillah);
  });
  const groups = surahNumbers.map((n) => ({
    surah: n,
    items: items.filter((i) => i.surah === n),
  }));

  const keyOf = (i: MemorizeItem) => `${i.surah}:${i.ayah}`;
  const handleRemove = (item: MemorizeItem) => {
    onToggleMemorize(item.surah, item.ayah, true);
    setRemoved(item);
    if (removedTimerRef.current) window.clearTimeout(removedTimerRef.current);
    removedTimerRef.current = window.setTimeout(() => setRemoved(null), 7000);
  };

  const submitAdd = () => {
    const meta = surahByNumber.get(addSurah);
    const parse = (v: string) =>
      Number(v.replace(/[০-৯]/g, (d) => String(BN_DIGITS.indexOf(d))));
    const ayah = parse(addAyah);
    const ayahEnd = addAyahEnd.trim() ? parse(addAyahEnd) : ayah;
    if (
      !meta ||
      !Number.isInteger(ayah) ||
      !Number.isInteger(ayahEnd) ||
      ayah < 1 ||
      ayahEnd < ayah ||
      ayahEnd > meta.ayahCount
    ) {
      setAddError(
        meta
          ? `সূরা ${nameOf(addSurah)}-এ মোট ${bn(meta.ayahCount)} আয়াত — সীমা ১ থেকে ${bn(meta.ayahCount)}-এর মধ্যে, শুরু থেকে শেষ পর্যন্ত ঠিকমতো দিন।`
          : "আয়াতের সীমা ঠিকমতো দিন।",
      );
      return;
    }
    if (home.memorize.some((i) => i.surah === addSurah && i.ayah === ayah)) {
      setAddError("এই আয়াত থেকে মুখস্ত তালিকায় আগেই একটি সীমা আছে।");
      return;
    }
    setAddError(null);
    setAddAyah("");
    setAddAyahEnd("");
    onToggleMemorize(addSurah, ayah, false, ayahEnd);
  };

  // যোগ করার ফর্মের জীবন্ত হিসাব: বাছাই করা সূরা আর সীমাটা ঠিক থাকলে
  // বাটনের উপরে সারসংক্ষেপ দেখায় (কোন সূরার কতটি আয়াত যোগ হচ্ছে)।
  const addMeta = surahByNumber.get(addSurah);
  const parseAdd = (v: string) =>
    Number(v.replace(/[০-৯]/g, (d) => String(BN_DIGITS.indexOf(d))));
  const addStart = addAyah.trim() ? parseAdd(addAyah) : NaN;
  const addEnd = addAyahEnd.trim() ? parseAdd(addAyahEnd) : addStart;
  const addValid =
    !!addMeta &&
    Number.isInteger(addStart) &&
    Number.isInteger(addEnd) &&
    addStart >= 1 &&
    addEnd >= addStart &&
    addEnd <= addMeta.ayahCount;
  const addCount = addValid ? addEnd - addStart + 1 : 0;
  const setRange = (from: number, to: number) => {
    setAddAyah(bn(from));
    setAddAyahEnd(to > from ? bn(to) : "");
    setAddError(null);
  };
  const addNumberBox =
    "h-16 w-full rounded-2xl border border-[var(--border)] bg-[var(--bg)] text-center text-[30px] font-bold leading-none text-[var(--text)] outline-none focus:border-[var(--accent)] focus:ring-2 focus:ring-[var(--accent)]/25";

  return (
    <div className="min-h-full bg-[var(--bg)] text-[var(--text)]">
      <TopSafeBand />
      <ViewHeader
        title="মুখস্ত"
        subtitle="হেফজ কুরআনের পৃষ্ঠার মতো সাজানো — আয়াত লুকিয়ে নিজে নিজে যাচাই করুন, ট্যাপ করলেই আবার দেখা যাবে।"
        onOpenSettings={onOpenSettings}
      />
      <main className="mx-auto max-w-3xl px-4 pt-5 sm:px-6" style={{ paddingBottom: "calc(var(--qr-bottom-nav-h, 64px) + 1rem)" }}>
        {home.memorize.length > 0 && (
          <div className="mb-4 flex flex-wrap items-center gap-2">
            <span className="rounded-full bg-[var(--surface)] px-3.5 py-1.5 text-sm font-bold shadow-sm">
              মোট {bn(home.memorize.length)} আয়াত
            </span>
            <span className="rounded-full bg-[var(--accent)] px-3.5 py-1.5 text-sm font-bold text-[var(--on-accent)]">
              মুখস্ত হয়েছে {bn(memorizedCount)}
            </span>
            <span className="rounded-full bg-[var(--surface)] px-3.5 py-1.5 text-sm font-bold shadow-sm">
              শিখছেন {bn(home.memorize.length - memorizedCount)}
            </span>
            <span className="flex-1" />
            <button
              type="button"
              onClick={() =>
                setHidden(
                  new Set(
                    items.flatMap((i) =>
                      Array.from({ length: i.ayahEnd - i.ayah + 1 }, (_, k) => `${i.surah}:${i.ayah + k}`),
                    ),
                  ),
                )
              }
              className="flex items-center gap-1.5 rounded-full bg-[var(--gold-bright)] px-4 py-1.5 text-sm font-bold text-[var(--on-gold)]"
            >
              <Icon d={I.eye} size={16} /> সব লুকিয়ে অনুশীলন
            </button>
            {hidden.size > 0 && (
              <button
                type="button"
                onClick={() => setHidden(new Set())}
                className="rounded-full border border-[var(--border)] bg-[var(--surface)] px-4 py-1.5 text-sm font-bold"
              >
                সব দেখান
              </button>
            )}
          </div>
        )}

        <CategoryFilterChips
          categories={home.categories}
          filter={filter}
          onFilter={setFilter}
          allLabel="সব আয়াত"
        />

        {home.memorize.length === 0 ? (
          <div className="rounded-3xl border border-[var(--border)] bg-[var(--surface)] px-5 py-8 text-center shadow-sm">
            <p className="font-bold">মুখস্ত তালিকা এখনো খালি</p>
            <p className="mx-auto mt-1.5 max-w-sm text-[15px] leading-6 text-[var(--dim)]">
              পড়ার সময় যেকোনো আয়াতের পাশে “মুখস্ত +” চাপলেই সেই আয়াত এখানে হেফজ পৃষ্ঠায় আসবে। নিচ থেকেও সরাসরি যোগ করা যায়।
            </p>
            <button
              type="button"
              onClick={() => onNavigate("read")}
              className="mt-4 rounded-full bg-[var(--accent)] px-5 py-2.5 font-bold text-[var(--on-accent)]"
            >
              পড়তে যান
            </button>
          </div>
        ) : items.length === 0 ? (
          <p className="py-8 text-center text-[var(--dim)]">এই টপিকে কোনো আয়াত নেই।</p>
        ) : (
          groups.map((group) => {
            const meta = surahByNumber.get(group.surah);
            return (
              <section key={group.surah} aria-label={`সূরা ${nameOf(group.surah)} মুখস্ত পৃষ্ঠা`} className="mb-6">
                {/* Hifz mushaf page: framed, cartouche title, flowing Arabic */}
                <div className="page-frame rounded-md bg-[var(--surface)] px-4 py-5 sm:px-7">
                  <div className="mb-4 text-center">
                    <div className="mx-auto flex max-w-md items-center gap-3" aria-hidden="true">
                      <span className="h-px flex-1 bg-[var(--gold-bright)]" />
                      <StarBadge label={bn(group.surah)} size={40} tone="var(--gold)" />
                      <span className="h-px flex-1 bg-[var(--gold-bright)]" />
                    </div>
                    <h2 className="mt-2 text-xl font-bold">সূরা {nameOf(group.surah)}</h2>
                    {meta && (
                      <p className="font-arabic text-2xl leading-relaxed text-[var(--accent)]" dir="rtl" lang="ar">
                        سُورَةُ {meta.arabicName}
                      </p>
                    )}
                  </div>
                  {/* Bismillah on its own line above the first ayah
                      when the memorized range starts at ayah 1 — never
                      joined with it. Surah 9 has none. */}
                  {group.items.some((i) => i.ayah === 1) &&
                    bismillahBySurah.get(group.surah) && (
                      <div className="mb-6 mt-2 text-center" dir="rtl" lang="ar">
                        <p className="font-arabic text-[28px] leading-relaxed">
                          {bismillahBySurah.get(group.surah)}
                        </p>
                        <div className="mx-auto mt-3 flex max-w-[220px] items-center gap-2" aria-hidden="true">
                          <span className="h-px flex-1 bg-[var(--gold-bright)]" />
                          <span
                            className="block bg-[var(--gold-bright)]"
                            style={{ width: 6, height: 6, transform: "rotate(45deg)" }}
                          />
                          <span className="h-px flex-1 bg-[var(--gold-bright)]" />
                        </div>
                      </div>
                    )}
                  <p className="font-arabic text-right text-[28px] leading-[2.2]" dir="rtl" lang="ar">
                    {group.items.flatMap((item) =>
                      Array.from(
                        { length: item.ayahEnd - item.ayah + 1 },
                        (_, k) => item.ayah + k,
                      ).map((ayahNo) => {
                        const key = `${item.surah}:${ayahNo}`;
                        const text = arabicByKey.get(key);
                        const isHidden = hidden.has(key);
                        return (
                          <button
                            key={key}
                            type="button"
                            onClick={() =>
                              setHidden((prev) => {
                                const next = new Set(prev);
                                if (next.has(key)) next.delete(key);
                                else next.add(key);
                                return next;
                              })
                            }
                            aria-label={
                              isHidden
                                ? `আয়াত ${bn(ayahNo)} লুকানো আছে — দেখতে ট্যাপ করুন`
                                : `আয়াত ${bn(ayahNo)} — লুকাতে ট্যাপ করুন`
                            }
                            aria-pressed={isHidden}
                            className="inline text-right align-baseline"
                            style={{ minHeight: 0 }}
                          >
                            <span
                              className="transition-[filter,opacity] duration-300"
                              style={
                                isHidden
                                  ? { filter: "blur(7px)", opacity: 0.45, userSelect: "none" }
                                  : undefined
                              }
                            >
                              <AlefSafe text={text ?? "…"} />
                            </span>{" "}
                            <span
                              className={`whitespace-nowrap text-[0.7em] ${
                                item.status === "memorized" ? "text-[var(--accent)]" : "text-[var(--gold)]"
                              }`}
                            >
                              ﴿{arNum(ayahNo)}﴾
                            </span>{" "}
                          </button>
                        );
                      }),
                    )}
                  </p>
                  <p className="mt-3 text-center text-[13px] text-[var(--dim)]">
                    আয়াতে ট্যাপ করলে লুকিয়ে যাবে / আবার দেখা যাবে · সবুজ নম্বর মানে মুখস্ত হয়েছে
                  </p>
                </div>

                {/* Per-ayah controls */}
                <div className="mt-3 space-y-2.5">
                  {group.items.map((item) => (
                    <div
                      key={keyOf(item)}
                      className="overflow-hidden rounded-2xl border border-[var(--border)] bg-[var(--surface)] shadow-sm"
                    >
                      <SwipeToRemove
                        label={`সূরা ${nameOf(item.surah)} ${ayahRangeLabel(item)} মুখস্ত তালিকা থেকে মুছুন`}
                        onRemove={() => handleRemove(item)}
                      >
                        <div className="flex items-center gap-2 bg-[var(--surface)] px-4 py-3">
                          <button
                            type="button"
                            onClick={() => onOpenAyah(item.surah, item.ayah)}
                            className="min-w-0 flex-1 text-left"
                            aria-label={`সূরা ${nameOf(item.surah)} ${ayahRangeLabel(item)} পড়ুন`}
                          >
                            <span className="block font-bold">
                              সূরা {nameOf(item.surah)} · {ayahRangeLabel(item)}
                            </span>
                            <span className="block text-sm text-[var(--dim)]">
                              {item.status === "memorized" ? "মুখস্ত হয়েছে ✓" : "শিখছেন"}
                              {item.reps > 0 ? ` · ${bn(item.reps)} বার অনুশীলন` : ""}
                              {item.lastPracticedAt
                                ? ` · শেষ অনুশীলন ${relativeTime(item.lastPracticedAt)}`
                                : ""}
                            </span>
                          </button>
                          <button
                            type="button"
                            aria-pressed={item.status === "memorized"}
                            onClick={() =>
                              onSetMemorizeStatus(
                                item,
                                item.status === "memorized" ? "learning" : "memorized",
                              )
                            }
                            className={`shrink-0 rounded-full px-3.5 py-1.5 text-sm font-bold ${
                              item.status === "memorized"
                                ? "bg-[var(--accent)] text-[var(--on-accent)]"
                                : "border border-[var(--border)]"
                            }`}
                          >
                            {item.status === "memorized" ? "মুখস্ত ✓" : "মুখস্ত হয়েছে"}
                          </button>
                        </div>
                      </SwipeToRemove>
                      <div className="flex flex-wrap items-center gap-2 border-t border-[var(--border)] px-4 py-2">
                        <CategorySelect
                          categories={home.categories}
                          value={item.categoryId}
                          onChange={(categoryId) => onSetMemorizeCategory(item, categoryId)}
                          label={`${ayahRangeLabel(item)}-এর টপিক`}
                        />
                        <span className="flex-1" />
                        <button
                          type="button"
                          onClick={() => onRecordPractice(item, false)}
                          className="flex items-center gap-1 rounded-full border border-[var(--border)] px-3 py-1.5 text-sm font-bold"
                        >
                          <Icon d={I.repeat} size={15} /> আবার পড়ব
                        </button>
                        <button
                          type="button"
                          onClick={() => onRecordPractice(item, true)}
                          className="flex items-center gap-1 rounded-full bg-[var(--accent)] px-3 py-1.5 text-sm font-bold text-[var(--on-accent)]"
                        >
                          <Icon d={I.check} size={15} /> পেরেছি
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              </section>
            );
          })
        )}

        {/* আয়াত যোগ করা — ‘আয়াতে যান’ ডায়ালগের ভাষায়: সবুজ হেডার,
            মেডেলিয়নসহ সূরা বাছাই, বড় দুটো আয়াতের ঘর, তৈরি সীমার
            চিপ, আর যোগ করার আগে জীবন্ত সারসংক্ষেপ। */}
        <section
          aria-label="মুখস্ত তালিকায় আয়াত যোগ করুন"
          className="mt-6 overflow-hidden rounded-3xl border border-[var(--border)] bg-[var(--surface)] shadow-sm"
        >
          <div className="star-pattern bg-[var(--header)] px-5 py-4 text-[var(--on-header)]">
            <div className="flex items-center gap-3">
              <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-[var(--gold-bright)] text-[var(--on-gold)]">
                <Icon d={I.grad} size={21} />
              </span>
              <div className="min-w-0">
                <h2 className="text-[17px] font-bold leading-6">মুখস্ত তালিকায় আয়াত যোগ করুন</h2>
                <p className="text-[13px] leading-5 text-[var(--header-dim)]">
                  একটা আয়াত, অথবা আয়াতের সীমা — যেমন ১ থেকে ৫ পর্যন্ত
                </p>
              </div>
            </div>
          </div>

          <div className="px-5 py-4">
            <span className="mb-1.5 block text-[13px] font-bold text-[var(--dim)]">সূরা</span>
            <div className="flex items-center gap-3">
              <StarBadge
                label={bn(addSurah)}
                size={50}
                tone={MEDALLION_TONES[addSurah % MEDALLION_TONES.length]}
              />
              <div className="relative min-w-0 flex-1">
                <select
                  aria-label="সূরা বাছুন"
                  value={addSurah}
                  onChange={(e) => {
                    setAddSurah(Number(e.target.value));
                    setAddError(null);
                  }}
                  className="h-14 w-full appearance-none truncate rounded-2xl border border-[var(--border)] bg-[var(--bg)] pl-4 pr-10 text-[17px] font-bold text-[var(--text)] outline-none focus:border-[var(--accent)]"
                >
                  {home.surahs.map((x) => (
                    <option key={x.number} value={x.number}>
                      {bn(x.number)}. {x.bengaliName || x.englishName}
                    </option>
                  ))}
                </select>
                <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-[var(--dim)]">
                  <Icon d={I.chevD} size={19} />
                </span>
              </div>
            </div>
            {addMeta && (
              <div className="mt-2 flex min-h-7 items-center gap-1.5 pl-[62px] text-[13px] text-[var(--dim)]">
                <RevelationIcon revelation={addMeta.revelation} size={15} />
                <span>
                  মোট <span className="font-bold text-[var(--text)]">{bn(addMeta.ayahCount)}</span> আয়াত
                </span>
                <span className="flex-1" />
                <span className="font-arabic text-[24px] leading-none text-[var(--gold)]" dir="rtl" lang="ar">
                  {addMeta.arabicName}
                </span>
              </div>
            )}

            <div className="mt-3 grid grid-cols-[1fr_auto_1fr] items-end gap-2.5">
              <label className="block">
                <span className="mb-1.5 block text-center text-[13px] font-bold text-[var(--dim)]">
                  শুরুর আয়াত
                </span>
                <input
                  value={addAyah}
                  onChange={(e) => {
                    setAddAyah(e.target.value);
                    setAddError(null);
                  }}
                  onFocus={(e) => e.target.select()}
                  inputMode="numeric"
                  aria-label="শুরুর আয়াত নম্বর"
                  className={addNumberBox}
                />
              </label>
              <span className="flex h-16 items-center text-[24px] font-bold text-[var(--dim)]" aria-hidden="true">
                —
              </span>
              <label className="block">
                <span className="mb-1.5 block text-center text-[13px] font-bold text-[var(--dim)]">
                  শেষ আয়াত <span className="font-semibold">(ঐচ্ছিক)</span>
                </span>
                <input
                  value={addAyahEnd}
                  onChange={(e) => {
                    setAddAyahEnd(e.target.value);
                    setAddError(null);
                  }}
                  onFocus={(e) => e.target.select()}
                  inputMode="numeric"
                  aria-label="শেষ আয়াত নম্বর (সীমা)"
                  className={addNumberBox}
                />
              </label>
            </div>

            {addMeta && (
              <div className="mt-3 flex flex-wrap justify-center gap-1.5">
                {(
                  [
                    { label: "পুরো সূরা", from: 1, to: addMeta.ayahCount },
                    { label: `প্রথম ${bn(Math.min(5, addMeta.ayahCount))} আয়াত`, from: 1, to: Math.min(5, addMeta.ayahCount) },
                    {
                      label: `শেষ ${bn(Math.min(5, addMeta.ayahCount))} আয়াত`,
                      from: Math.max(1, addMeta.ayahCount - 4),
                      to: addMeta.ayahCount,
                    },
                  ] as Array<{ label: string; from: number; to: number }>
                )
                  .filter((c, i, all) => all.findIndex((x) => x.from === c.from && x.to === c.to) === i)
                  .map((c) => {
                    const active = addValid && addStart === c.from && addEnd === c.to;
                    return (
                      <button
                        key={c.label}
                        type="button"
                        aria-pressed={active}
                        onClick={() => setRange(c.from, c.to)}
                        className={`min-h-9 rounded-full px-3.5 text-sm font-bold ${
                          active
                            ? "bg-[var(--accent)] text-[var(--on-accent)]"
                            : "border border-[var(--border)] bg-[var(--bg)] text-[var(--dim)]"
                        }`}
                      >
                        {c.label}
                      </button>
                    );
                  })}
              </div>
            )}

            {addValid && addMeta && !addError && (
              <p className="mt-4 rounded-2xl bg-[var(--tafsir-bg)] px-4 py-2.5 text-center text-sm font-semibold" role="status">
                সূরা {addMeta.bengaliName || addMeta.englishName} ·{" "}
                {addCount === 1 ? `আয়াত ${bn(addStart)}` : `আয়াত ${bn(addStart)}–${bn(addEnd)}`} · মোট{" "}
                <span className="font-bold text-[var(--accent)]">{bn(addCount)}টি</span> আয়াত
              </p>
            )}
            {addError && (
              <p className="mt-4 rounded-2xl border border-[var(--gold-bright)] bg-[var(--saved-bg)] px-4 py-2.5 text-center text-sm font-semibold" role="alert">
                {addError}
              </p>
            )}

            <button
              type="button"
              onClick={submitAdd}
              className="mt-4 flex h-12 w-full items-center justify-center gap-1.5 rounded-full bg-[var(--gold-bright)] text-[16px] font-bold text-[var(--on-gold)] shadow-sm"
            >
              <Icon d={I.plus} size={18} />
              {addValid ? `${bn(addCount)}টি আয়াত মুখস্ত তালিকায় যোগ করুন` : "যোগ করুন"}
            </button>
          </div>
        </section>
      </main>
      {removed && (
        <UndoToast
          message={`${ayahRangeLabel(removed)} মুখস্ত তালিকা থেকে মোছা হয়েছে`}
          onUndo={() => {
            onRestoreMemorize(removed);
            setRemoved(null);
          }}
          onClose={() => setRemoved(null)}
        />
      )}
    </div>
  );
}

// ---------- টপিক ----------
const CATEGORY_SUGGESTIONS = ["দোয়া", "আকীদা", "পরিবার", "ধৈর্য", "নামাজ", "আখিরাত"];

// Built-in বিষয়ভিত্তিক টপিকস: ayahs arranged by topic, ready in the build.
// References checked against the Bengali translation text.
const THEMATIC_TOPICS: Array<{
  name: string;
  refs: Array<{
    surah: number;
    ayah: number;
    ayahEnd?: number;
    group?: string;
    opening?: string;
    label?: string;
  }>;
}> = [
  // সব দোয়া: কুরআনের সব দোয়া এক টপিকে (মূল ৮০টি + সীমান্তের আরও ১১টি),
  // প্রতিটি আয়াত যাচাই করা — তালিকা ও উৎস allDuas.ts-এ।
  { name: "সব দোয়া", refs: ALL_DUAS },
  {
    name: "নামাজ",
    refs: [
      { surah: 2, ayah: 43 },
      { surah: 2, ayah: 238 },
      { surah: 4, ayah: 103 },
      { surah: 11, ayah: 114 },
      { surah: 20, ayah: 14 },
      { surah: 29, ayah: 45 },
    ],
  },
  {
    name: "ধৈর্য",
    refs: [
      { surah: 2, ayah: 153 },
      { surah: 2, ayah: 155, ayahEnd: 157 },
      { surah: 3, ayah: 200 },
      { surah: 8, ayah: 46 },
      { surah: 39, ayah: 10 },
    ],
  },
  {
    name: "দান-সদকা",
    refs: [
      { surah: 2, ayah: 261 },
      { surah: 2, ayah: 274 },
      { surah: 3, ayah: 92 },
      { surah: 57, ayah: 18 },
      { surah: 63, ayah: 10 },
    ],
  },
  {
    name: "তওবা",
    refs: [
      { surah: 2, ayah: 222 },
      { surah: 3, ayah: 135, ayahEnd: 136 },
      { surah: 4, ayah: 110 },
      { surah: 24, ayah: 31 },
      { surah: 39, ayah: 53 },
      { surah: 66, ayah: 8 },
    ],
  },
  {
    name: "মা-বাবা",
    refs: [
      { surah: 17, ayah: 23, ayahEnd: 24 },
      { surah: 31, ayah: 14 },
      { surah: 46, ayah: 15 },
      { surah: 29, ayah: 8 },
      { surah: 4, ayah: 36 },
    ],
  },
  {
    name: "জান্নাত-জাহান্নাম",
    refs: [
      { surah: 3, ayah: 133 },
      { surah: 9, ayah: 72 },
      { surah: 47, ayah: 15 },
      { surah: 3, ayah: 131 },
      { surah: 66, ayah: 6 },
    ],
  },
  {
    name: "দাওয়াত",
    refs: [
      { surah: 16, ayah: 125 },
      { surah: 41, ayah: 33 },
      { surah: 3, ayah: 104 },
      { surah: 12, ayah: 108 },
      { surah: 9, ayah: 71 },
    ],
  },
  {
    name: "সংগঠন",
    refs: [
      { surah: 3, ayah: 103 },
      { surah: 8, ayah: 46 },
      { surah: 61, ayah: 4 },
      { surah: 49, ayah: 10 },
      { surah: 3, ayah: 159 },
      { surah: 4, ayah: 59 },
    ],
  },
  {
    name: "ঈমান",
    refs: [
      { surah: 49, ayah: 15 },
      { surah: 8, ayah: 2 },
      { surah: 23, ayah: 1, ayahEnd: 2 },
      { surah: 2, ayah: 177 },
      { surah: 2, ayah: 285 },
    ],
  },
  {
    name: "আখলাক",
    refs: [
      { surah: 68, ayah: 4 },
      { surah: 33, ayah: 21 },
      { surah: 41, ayah: 34 },
      { surah: 25, ayah: 63 },
      { surah: 49, ayah: 11 },
    ],
  },
  {
    name: "রিজিক",
    refs: [
      { surah: 11, ayah: 6 },
      { surah: 51, ayah: 58 },
      { surah: 65, ayah: 2, ayahEnd: 3 },
      { surah: 29, ayah: 60 },
      { surah: 2, ayah: 172 },
    ],
  },
  {
    name: "বিপদ-মুসিবত",
    refs: [
      { surah: 94, ayah: 5, ayahEnd: 6 },
      { surah: 65, ayah: 2, ayahEnd: 3 },
      { surah: 21, ayah: 83, ayahEnd: 84 },
      { surah: 12, ayah: 86 },
      { surah: 40, ayah: 44 },
    ],
  },
  {
    name: "হেদায়াত",
    refs: [
      { surah: 1, ayah: 6, ayahEnd: 7 },
      { surah: 3, ayah: 8 },
      { surah: 18, ayah: 10 },
      { surah: 28, ayah: 56 },
      { surah: 2, ayah: 2 },
    ],
  },
  {
    name: "শিফা",
    refs: [
      { surah: 26, ayah: 80 },
      { surah: 17, ayah: 82 },
      { surah: 10, ayah: 57 },
      { surah: 41, ayah: 44 },
      { surah: 21, ayah: 83 },
    ],
  },
  {
    name: "সন্তান ও পরিবার",
    refs: [
      { surah: 25, ayah: 74 },
      { surah: 3, ayah: 38 },
      { surah: 14, ayah: 40 },
      { surah: 37, ayah: 100 },
      { surah: 30, ayah: 21 },
      { surah: 66, ayah: 6 },
    ],
  },
  {
    name: "ইতিহাস ও ঘটনা",
    refs: [
      { surah: 2, ayah: 30, ayahEnd: 39 },
      { surah: 11, ayah: 42, ayahEnd: 44 },
      { surah: 18, ayah: 9, ayahEnd: 26 },
      { surah: 19, ayah: 16, ayahEnd: 33 },
      { surah: 20, ayah: 9, ayahEnd: 14 },
      { surah: 28, ayah: 3, ayahEnd: 13 },
      { surah: 85, ayah: 4, ayahEnd: 8 },
      { surah: 105, ayah: 1, ayahEnd: 5 },
    ],
  },
  {
    name: "আদেশ",
    refs: [
      { surah: 16, ayah: 90 },
      { surah: 4, ayah: 58 },
      { surah: 5, ayah: 8 },
      { surah: 4, ayah: 135 },
      { surah: 2, ayah: 83 },
      { surah: 17, ayah: 26 },
    ],
  },
  {
    name: "নিষেধ",
    refs: [
      { surah: 17, ayah: 32 },
      { surah: 6, ayah: 151 },
      { surah: 49, ayah: 11, ayahEnd: 12 },
      { surah: 5, ayah: 90 },
      { surah: 2, ayah: 188 },
      { surah: 31, ayah: 18 },
    ],
  },
];

// Thematic topic items all show the same layout: reference on the left,
// memorize button on the right, and below them the ayah's Bengali
// meaning in full, spanning the full width. The meaning comes from the
// same surah data the reader uses (offline-first, cached under the same
// ["surah", n] query key), so opening a topic costs at most one fetch
// per surah, and a surah the reader already opened costs nothing.
function TopicAyahMeaning({
  surah,
  ayah,
  ayahEnd,
}: {
  surah: number;
  ayah: number;
  ayahEnd?: number;
}) {
  const q = useQuery({
    queryKey: ["surah", surah],
    queryFn: () => fetchSurahData(surah),
    placeholderData: () => cacheGet<SurahData>(`surah:${surah}`) ?? undefined,
    staleTime: Infinity,
  });
  const end = ayahEnd && ayahEnd > ayah ? ayahEnd : ayah;
  const texts = (q.data?.ayahs ?? [])
    .filter((a) => a.number >= ayah && a.number <= end)
    .map((a) => ({ n: a.number, text: a.bengali }));
  if (texts.length === 0) {
    if (q.isPending)
      return (
        <p className="pt-1 text-[15px] leading-7 text-[var(--dim)]">অর্থ লোড হচ্ছে…</p>
      );
    return null;
  }
  return (
    <div className="space-y-1 pt-1">
      {texts.map((t) => (
        <p key={t.n} className="text-[16px] leading-7">
          {end > ayah && (
            <span className="font-bold text-[var(--dim)]">আয়াত {bn(t.n)}: </span>
          )}
          {t.text}
        </p>
      ))}
    </div>
  );
}

function CategoriesView({
  home,
  onOpenNote,
  onOpenAyah,
  onCreateCategory,
  onAdoptTheme,
  onAddMemorize,
  onRenameCategory,
  onDeleteCategory,
  onNavigate,
  onOpenSettings,
}: {
  home: Home;
  onOpenNote: (note: NoteTarget) => void;
  onOpenAyah: (surah: number, ayah: number) => void;
  onCreateCategory: (name: string) => Promise<string | null>;
  onAdoptTheme: (
    name: string,
    refs: Array<{ surah: number; ayah: number; ayahEnd?: number }>,
  ) => Promise<string | null>;
  onAddMemorize: (surah: number, ayah: number, ayahEnd?: number) => void;
  onRenameCategory: (id: number, name: string) => Promise<string | null>;
  onDeleteCategory: (id: number) => void;
  onNavigate: (tab: Tab) => void;
  onOpenSettings: () => void;
}) {
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<number | null>(null);
  const [editing, setEditing] = useState<number | null>(null);
  const [draft, setDraft] = useState("");
  const [confirmDelete, setConfirmDelete] = useState<number | null>(null);
  const [openTheme, setOpenTheme] = useState<string | null>(null);
  const [adopted, setAdopted] = useState<string | null>(null);
  const [duaQuery, setDuaQuery] = useState("");

  const surahByNumber = useMemo(() => new Map(home.surahs.map((s) => [s.number, s])), [home.surahs]);
  const nameOf = (n: number) => {
    const s = surahByNumber.get(n);
    return s ? s.bengaliName || s.englishName : "";
  };
  const notesIn = (id: number | null) => home.savedNotes.filter((n) => n.categoryId === id);
  const memorizeIn = (id: number | null) => home.memorize.filter((i) => i.categoryId === id);

  const create = async (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed) {
      setError("টপিকের নাম লিখুন।");
      return;
    }
    if (home.categories.some((c) => c.name === trimmed)) {
      setError("এই নামে টপিক আগেই আছে।");
      return;
    }
    const err = await onCreateCategory(trimmed);
    setError(err);
    if (!err) setName("");
  };

  const saveRename = async (id: number) => {
    const trimmed = draft.trim();
    if (!trimmed) {
      setError("টপিকের নাম লিখুন।");
      return;
    }
    const err = await onRenameCategory(id, trimmed);
    setError(err);
    if (!err) setEditing(null);
  };

  return (
    <div className="min-h-full bg-[var(--bg)] text-[var(--text)]">
      <TopSafeBand />
      <ViewHeader
        title="টপিকস"
        subtitle="সেভ করা টিকা আর মুখস্ত আয়াত নিজের মতো করে ভাগ করে রাখুন — যেমন দোয়া, আকীদা, পরিবার।"
        onOpenSettings={onOpenSettings}
      />
      <main className="mx-auto max-w-3xl px-4 pt-5 sm:px-6" style={{ paddingBottom: "calc(var(--qr-bottom-nav-h, 64px) + 1rem)" }}>
        <section aria-label="নতুন টপিক বানান" className="rounded-3xl border border-[var(--border)] bg-[var(--surface)] px-5 py-4 shadow-sm">
          <h2 className="font-bold">নতুন টপিক বানান</h2>
          <form
            className="mt-3 flex gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              void create(name);
            }}
          >
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="টপিকের নাম — যেমন দোয়া"
              aria-label="নতুন টপিকের নাম"
              maxLength={60}
              className="min-w-0 flex-1 rounded-full border border-[var(--border)] bg-[var(--bg)] px-4 py-2.5 outline-none placeholder:text-[var(--dim)]"
            />
            <button
              type="submit"
              className="flex shrink-0 items-center gap-1 rounded-full bg-[var(--accent)] px-4 py-2.5 font-bold text-[var(--on-accent)]"
            >
              <Icon d={I.plus} size={16} /> বানান
            </button>
          </form>
          {error && (
            <p className="mt-2 text-sm font-semibold text-[#b3261e]" role="alert">
              {error}
            </p>
          )}
          <div className="mt-3 flex flex-wrap gap-1.5">
            {CATEGORY_SUGGESTIONS.filter(
              (sug) => !home.categories.some((c) => c.name === sug),
            ).map((sug) => (
              <button
                key={sug}
                type="button"
                onClick={() => void create(sug)}
                className="rounded-full border border-[var(--border)] px-3.5 py-1.5 text-sm font-bold"
                aria-label={`${sug} টপিক বানান`}
              >
                + {sug}
              </button>
            ))}
          </div>
        </section>

        <section aria-label="বিষয়ভিত্তিক টপিকস" className="mt-6">
          <h2 className="text-lg font-bold">বিষয়ভিত্তিক টপিকস</h2>
          <p className="mb-3 text-sm text-[var(--dim)]">
            প্রতিটি টপিকে নির্বাচিত আয়াত সাজানো আছে — আয়াত পড়ুন, মুখস্তে যোগ করুন, অথবা পুরো টপিকটা নিজের টপিকে নিয়ে নিন।
          </p>
          <div className="space-y-2.5">
            {THEMATIC_TOPICS.map((theme) => {
              const isOpen = openTheme === theme.name;
              const mine = home.categories.some((c) => c.name === theme.name);
              const isAllDuas = theme.name === "সব দোয়া";
              const q = duaQuery
                .trim()
                .toLowerCase()
                .replace(/[০-৯]/g, (d) => String(BN_DIGITS.indexOf(d)));
              const visibleRefs =
                isAllDuas && q
                  ? theme.refs.filter((r) =>
                      `${r.label ?? ""} ${r.opening ?? ""} ${r.group ?? ""} ${nameOf(r.surah)} ${r.surah}:${r.ayah}`
                        .toLowerCase()
                        .includes(q),
                    )
                  : theme.refs;
              return (
                <div
                  key={theme.name}
                  className="overflow-hidden rounded-2xl border border-[var(--border)] bg-[var(--surface)] shadow-sm"
                >
                  <button
                    type="button"
                    aria-expanded={isOpen}
                    onClick={() => setOpenTheme(isOpen ? null : theme.name)}
                    className="flex w-full items-center gap-2 px-4 py-3 text-left"
                    aria-label={`${theme.name} টপিকের আয়াত ${isOpen ? "বন্ধ" : "দেখুন"}`}
                  >
                    <span className="text-[var(--gold)]">
                      <Icon d={I.tag} size={20} />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block text-[17px] font-bold">{theme.name}</span>
                      <span className="block text-sm text-[var(--dim)]">
                        {theme.name === "সব দোয়া"
                          ? `${bn(theme.refs.filter((r) => !r.group?.includes("সীমান্ত")).length)}টি দোয়া + আরও ${bn(theme.refs.filter((r) => r.group?.includes("সীমান্ত")).length)}টি`
                          : `${bn(theme.refs.length)}টি আয়াত`}
                        {mine ? " · আমার টপিকে আছে ✓" : ""}
                      </span>
                    </span>
                    <span className={isOpen ? "rotate-180 transition-transform" : "transition-transform"}>
                      <Icon d={I.chevD} size={18} />
                    </span>
                  </button>
                  {isOpen && (
                    <div className="space-y-1.5 border-t border-[var(--border)] px-4 py-3">
                      {isAllDuas && (
                        <>
                          <input
                            type="search"
                            value={duaQuery}
                            onChange={(e) => setDuaQuery(e.target.value)}
                            placeholder="দোয়া খুঁজুন — যেমন ক্ষমা, সন্তান, ২:২০১"
                            aria-label="সব দোয়ার মধ্যে খুঁজুন"
                            className="w-full rounded-full border border-[var(--border)] bg-[var(--surface)] px-4 py-2.5 outline-none focus:border-[var(--accent)]"
                          />
                          <p className="px-1 pb-1 text-[13px] leading-relaxed text-[var(--dim)]">
                            কুরআনে সরাসরি আল্লাহকে সম্বোধন করে করা আবেদনগুলো এখানে একসাথে — মূল{" "}
                            {bn(80)}টি, আর শেষে সীমান্তের আরও {bn(11)}টি আলাদা করে। “সব দোয়া”র
                            কোনো সর্বসম্মত সংখ্যা নেই (সংজ্ঞা অনুযায়ী {bn(40)}–{bn(80)} পর্যন্ত ধরা
                            হয়); প্রতিটি আয়াত AlQuran Cloud দিয়ে যাচাই করা। অনেক দোয়া আয়াতের
                            অংশবিশেষ — ট্যাপ করলে পুরো আয়াত খুলবে।
                          </p>
                          {visibleRefs.length === 0 && (
                            <p className="py-4 text-center text-[var(--dim)]">
                              এই খোঁজে কোনো দোয়া পাওয়া যায়নি।
                            </p>
                          )}
                        </>
                      )}
                      {visibleRefs.map((r, idx) => {
                        const inMemorize = home.memorize.some(
                          (i) => i.surah === r.surah && i.ayah === r.ayah,
                        );
                        const showGroup =
                          !!r.group && visibleRefs[idx - 1]?.group !== r.group;
                        return (
                          <div key={`${r.surah}:${r.ayah}`}>
                            {showGroup && (
                              <h3 className="px-1 pb-0.5 pt-3 text-[15px] font-bold text-[var(--accent)]">
                                {r.group} (
                                {bn(theme.refs.filter((x) => x.group === r.group).length)}টি)
                              </h3>
                            )}
                          <div className="rounded-xl bg-[var(--tafsir-bg)] px-3.5 py-2.5">
                            <div className="flex items-center gap-2">
                              <button
                                type="button"
                                onClick={() => onOpenAyah(r.surah, r.ayah)}
                                className="min-w-0 flex-1 text-left font-bold"
                                aria-label={`সূরা ${nameOf(r.surah)} ${ayahRangeLabel({ ayah: r.ayah, ayahEnd: r.ayahEnd ?? r.ayah })} পড়ুন`}
                              >
                                সূরা {nameOf(r.surah)} ·{" "}
                                {ayahRangeLabel({ ayah: r.ayah, ayahEnd: r.ayahEnd ?? r.ayah })}
                                <span className="block text-[13px] font-semibold text-[var(--dim)]">
                                  {bn(r.surah)}:{bn(r.ayah)}
                                  {r.ayahEnd && r.ayahEnd > r.ayah ? `–${bn(r.ayahEnd)}` : ""}
                                </span>
                              </button>
                              <button
                                type="button"
                                disabled={inMemorize}
                                aria-pressed={inMemorize}
                                onClick={() => onAddMemorize(r.surah, r.ayah, r.ayahEnd)}
                                className={`flex shrink-0 items-center gap-1 rounded-full px-3 py-1.5 text-sm font-bold ${
                                  inMemorize
                                    ? "bg-[var(--accent)] text-[var(--on-accent)]"
                                    : "border border-[var(--border)] bg-[var(--surface)]"
                                }`}
                              >
                                <Icon d={inMemorize ? I.check : I.grad} size={15} />
                                {inMemorize ? "মুখস্তে আছে" : "মুখস্তে যোগ"}
                              </button>
                            </div>
                            {r.opening && (
                              <span
                                dir="rtl"
                                className="font-arabic block pt-2 text-right text-[19px] font-normal leading-relaxed"
                              >
                                {r.opening}…
                              </span>
                            )}
                            {r.label && (
                              <span className="block pt-1 text-[13px] font-semibold leading-relaxed text-[var(--dim)]">
                                {r.label}
                              </span>
                            )}
                            <TopicAyahMeaning surah={r.surah} ayah={r.ayah} ayahEnd={r.ayahEnd} />
                          </div>
                          </div>
                        );
                      })}
                      <button
                        type="button"
                        onClick={() =>
                          void onAdoptTheme(theme.name, theme.refs).then((err) => {
                            setError(err);
                            if (!err) setAdopted(theme.name);
                          })
                        }
                        className="mt-1.5 w-full rounded-full bg-[var(--accent)] px-4 py-2.5 font-bold text-[var(--on-accent)]"
                      >
                        {adopted === theme.name || mine
                          ? "আমার টপিকে নেওয়া হয়েছে ✓"
                          : "পুরো টপিকটা আমার টপিকে নিন"}
                      </button>
                      <p className="text-center text-[13px] text-[var(--dim)]">
                        নিলে “{theme.name}” নামে আপনার টপিক তৈরি হবে আর আয়াতগুলো মুখস্ত তালিকায় সেই টপিকে সাজানো থাকবে।
                      </p>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </section>

        <h2 className="mb-3 mt-6 text-lg font-bold">আমার টপিকস</h2>
        <div className="space-y-2.5">
          {home.categories.map((cat) => {
            const notes = notesIn(cat.id);
            const mem = memorizeIn(cat.id);
            const isOpen = expanded === cat.id;
            return (
              <div
                key={cat.id}
                className="overflow-hidden rounded-2xl border border-[var(--border)] bg-[var(--surface)] shadow-sm"
              >
                <div className="flex items-center gap-2 px-4 py-3">
                  <span className="text-[var(--accent)]">
                    <Icon d={I.layers} size={20} />
                  </span>
                  {editing === cat.id ? (
                    <form
                      className="flex min-w-0 flex-1 gap-2"
                      onSubmit={(e) => {
                        e.preventDefault();
                        void saveRename(cat.id);
                      }}
                    >
                      <input
                        value={draft}
                        onChange={(e) => setDraft(e.target.value)}
                        aria-label="টপিকের নতুন নাম"
                        maxLength={60}
                        className="min-w-0 flex-1 rounded-full border border-[var(--border)] bg-[var(--bg)] px-3 py-1.5 font-bold outline-none"
                      />
                      <button type="submit" className="shrink-0 rounded-full bg-[var(--accent)] px-3.5 py-1.5 text-sm font-bold text-[var(--on-accent)]">
                        সেভ
                      </button>
                      <button
                        type="button"
                        onClick={() => setEditing(null)}
                        className="shrink-0 rounded-full border border-[var(--border)] px-3 py-1.5 text-sm font-bold"
                      >
                        বাতিল
                      </button>
                    </form>
                  ) : (
                    <>
                      <button
                        type="button"
                        aria-expanded={isOpen}
                        onClick={() => setExpanded(isOpen ? null : cat.id)}
                        className="min-w-0 flex-1 text-left"
                        aria-label={`${cat.name} টপিকের টিকা ও আয়াত ${isOpen ? "বন্ধ" : "দেখুন"}`}
                      >
                        <span className="block text-[17px] font-bold">{cat.name}</span>
                        <span className="block text-sm text-[var(--dim)]">
                          {bn(notes.length)} টিকা · {bn(mem.length)} মুখস্ত আয়াত
                        </span>
                      </button>
                      <button
                        type="button"
                        aria-label={`${cat.name} টপিকের নাম বদলান`}
                        onClick={() => {
                          setEditing(cat.id);
                          setDraft(cat.name);
                        }}
                        className="shrink-0 rounded-full p-2 text-[var(--dim)]"
                      >
                        <Icon d={I.pencil} size={18} />
                      </button>
                      {confirmDelete === cat.id ? (
                        <>
                          <button
                            type="button"
                            onClick={() => {
                              onDeleteCategory(cat.id);
                              setConfirmDelete(null);
                              if (expanded === cat.id) setExpanded(null);
                            }}
                            className="shrink-0 rounded-full bg-[#b3261e] px-3.5 py-1.5 text-sm font-bold text-white"
                          >
                            মুছুন
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmDelete(null)}
                            className="shrink-0 rounded-full border border-[var(--border)] px-3 py-1.5 text-sm font-bold"
                          >
                            বাতিল
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          aria-label={`${cat.name} টপিক মুছুন`}
                          onClick={() => setConfirmDelete(cat.id)}
                          className="shrink-0 rounded-full p-2 text-[var(--dim)]"
                        >
                          <Icon d={I.trash} size={18} />
                        </button>
                      )}
                      <span className={isOpen ? "rotate-180 transition-transform" : "transition-transform"}>
                        <Icon d={I.chevD} size={18} />
                      </span>
                    </>
                  )}
                </div>
                {confirmDelete === cat.id && (
                  <p className="border-t border-[var(--border)] bg-[var(--saved-bg)] px-4 py-2 text-sm font-semibold">
                    টপিক মুছলেও টিকা ও আয়াত থাকবে — শুধু টপিক ছাড়া হয়ে যাবে।
                  </p>
                )}
                {isOpen && (
                  <div className="space-y-1 border-t border-[var(--border)] px-4 py-3">
                    {notes.length === 0 && mem.length === 0 && (
                      <p className="py-2 text-sm text-[var(--dim)]">
                        এই টপিকে এখনো কিছু নেই — টিকা বা মুখস্ত আয়াতের পাশের টপিক তালিকা থেকে এখানে রাখুন।
                      </p>
                    )}
                    {notes.map((note) => (
                      <button
                        key={`n${note.surah}:${note.ayah}:${note.noteNo}`}
                        type="button"
                        onClick={() => onOpenNote(note)}
                        className="flex w-full items-center gap-2 rounded-xl bg-[var(--tafsir-bg)] px-3.5 py-2.5 text-left"
                        aria-label={`সূরা ${nameOf(note.surah)} আয়াত ${bn(note.ayah)} টিকা ${bn(note.noteNo)} খুলুন`}
                      >
                        <Icon d={I.bookmark} size={16} />
                        <span className="min-w-0">
                          <span className="block font-bold">
                            টিকা {bn(note.noteNo)} · সূরা {nameOf(note.surah)} আয়াত {bn(note.ayah)}
                          </span>
                          <span className="block truncate text-sm text-[var(--dim)]">{snippet(note.text, 90)}</span>
                        </span>
                      </button>
                    ))}
                    {mem.map((item) => (
                      <button
                        key={`m${item.surah}:${item.ayah}`}
                        type="button"
                        onClick={() => onOpenAyah(item.surah, item.ayah)}
                        className="flex w-full items-center gap-2 rounded-xl bg-[var(--tafsir-bg)] px-3.5 py-2.5 text-left"
                        aria-label={`সূরা ${nameOf(item.surah)} ${ayahRangeLabel(item)} পড়ুন`}
                      >
                        <Icon d={I.grad} size={16} />
                        <span className="font-bold">
                          মুখস্ত · সূরা {nameOf(item.surah)} {ayahRangeLabel(item)}
                          {item.status === "memorized" ? " ✓" : ""}
                        </span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            );
          })}
          {home.categories.length === 0 && (
            <p className="py-6 text-center text-[var(--dim)]">
              এখনো কোনো টপিক বানানো হয়নি — উপরে নাম লিখে বা সাজেশন থেকে বানান।
            </p>
          )}
        </div>

        {(notesIn(null).length > 0 || memorizeIn(null).length > 0) && (
          <div className="mt-5 rounded-2xl border border-[var(--border)] bg-[var(--surface)] px-4 py-3.5 shadow-sm">
            <p className="font-bold">টপিক ছাড়া</p>
            <p className="mt-0.5 text-sm text-[var(--dim)]">
              {bn(notesIn(null).length)} টিকা · {bn(memorizeIn(null).length)} মুখস্ত আয়াত এখনো কোনো
              টপিকে রাখা হয়নি।
            </p>
            <div className="mt-2.5 flex gap-2">
              <button
                type="button"
                onClick={() => onNavigate("tika")}
                className="rounded-full border border-[var(--border)] px-4 py-1.5 text-sm font-bold"
              >
                টিকা সাজান
              </button>
              <button
                type="button"
                onClick={() => onNavigate("memorize")}
                className="rounded-full border border-[var(--border)] px-4 py-1.5 text-sm font-bold"
              >
                মুখস্ত সাজান
              </button>
            </div>
          </div>
        )}
      </main>
    </div>
  );
}

// ---------- Home ----------
type Filter = "all" | "reading" | "finished" | "new";

function HomeView({
  home,
  online,
  canInstall,
  onInstall,
  onOpenSurah,
  onOpenSettings,
  barsVisible,
}: {
  home: Home;
  online: boolean;
  canInstall: boolean;
  onInstall: () => void;
  onOpenSurah: (n: number, ayah?: number) => void;
  onOpenSettings: () => void;
  // নিচে স্ক্রলে ছাঁকনি+সেটিংস বার লুকায়; সার্চ স্টিকি থাকেই।
  barsVisible: boolean;
}) {
  const topBarRef = useRef<HTMLDivElement | null>(null);
  const [topBarH, setTopBarH] = useState(0);
  useEffect(() => {
    const el = topBarRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => setTopBarH(el.offsetHeight));
    observer.observe(el);
    setTopBarH(el.offsetHeight);
    return () => observer.disconnect();
  }, []);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [downloaded, setDownloaded] = useState(
    () => new Set(cacheGet<number[]>("downloaded") ?? []),
  );
  useEffect(() => {
    const refresh = () =>
      setDownloaded(new Set(cacheGet<number[]>("downloaded") ?? []));
    window.addEventListener("qr-downloaded", refresh);
    return () => window.removeEventListener("qr-downloaded", refresh);
  }, []);
  const progressBySurah = useMemo(
    () => new Map(home.progress.map((p) => [p.surah, p])),
    [home.progress],
  );
  const surahByNumber = useMemo(
    () => new Map(home.surahs.map((s) => [s.number, s])),
    [home.surahs],
  );

  // দুই হিসাব, একই স্বভাবের: লাস্ট-রিড আর কভার — সামনে পড়লে দুটোই
  // নিজে নিজে এগোয়; পেছনে গেলে শুধু লাস্ট-রিড বদলায়, কভার বদলায়
  // শুধু ট্যাগে ফোর্স করে ট্যাপ করলে। ‘শেষ’ কভার দিয়েই ঠিক হয়:
  // কভার শেষ আয়াতে পৌঁছালেই সূরা শেষ।
  const coveredOf = (s: SurahMeta): number | null => home.covered?.[s.number] ?? null;

  const stateOf = (s: SurahMeta): Filter => {
    const p = progressBySurah.get(s.number);
    const covered = coveredOf(s);
    if (!p && !covered) return "new";
    if ((covered ?? 0) >= s.ayahCount) return "finished";
    return "reading";
  };

  const finishedCount = home.surahs.filter((s) => stateOf(s) === "finished").length;
  const readingCount = home.surahs.filter((s) => stateOf(s) === "reading").length;
  const newCount = home.surahs.length - finishedCount - readingCount;

  // Search by surah + ayah number: "২:২৫৫", "2:255", "2/255", "2 255" or
  // "সূরা ২ আয়াত ২৫৫" jumps straight to that ayah.
  const parsedRef = useMemo<{ surah: number; ayah: number } | null>(() => {
    const q = query
      .trim()
      .replace(/[০-৯]/g, (d) => String(BN_DIGITS.indexOf(d)))
      .replace(/[٠-٩]/g, (d) => String(AR_DIGITS.indexOf(d)));
    const patterns = [
      /সূরা\s*(\d{1,3})[^\d]*আয়াত\s*(\d{1,3})/,
      /(\d{1,3})\s*[:/]\s*(\d{1,3})/,
      /^(\d{1,3})[\s,]+(\d{1,3})$/,
    ];
    for (const re of patterns) {
      const m = q.match(re);
      if (m) return { surah: Number(m[1]), ayah: Number(m[2]) };
    }
    return null;
  }, [query]);
  const refSurah = parsedRef ? surahByNumber.get(parsedRef.surah) : undefined;
  const refValid =
    !!parsedRef && !!refSurah && parsedRef.ayah >= 1 && parsedRef.ayah <= refSurah.ayahCount;

  const showLabels = home.settings.topBarLabels;

  const filtered = home.surahs.filter((s) => {
    if (parsedRef) return s.number === parsedRef.surah;
    if (filter !== "all" && stateOf(s) !== filter) return false;
    const q = query.trim().toLowerCase();
    if (!q) return true;
    const qNum = q.replace(/[০-৯]/g, (d) => String(BN_DIGITS.indexOf(d)));
    return (
      s.bengaliName.includes(query.trim()) ||
      s.bengaliMeaning.includes(query.trim()) ||
      s.englishName.toLowerCase().includes(q) ||
      s.englishMeaning.toLowerCase().includes(q) ||
      s.arabicName.includes(query.trim()) ||
      String(s.number) === qNum
    );
  });

  // শেষ-পড়া ক্রম — শুধু ‘চলছে’ ট্যাবে: সবচেয়ে শেষে পড়া সূরা
  // সবার উপরে, তারপর আগের পড়াগুলো শেষ-পড়ার ক্রমে। ‘সব সূরা’,
  // ‘শেষ’ আর ‘শুরু হয়নি’ ট্যাবে সিরিয়াল সবসময় ১–১১৪, কখনো
  // বদলায় না (২৫ ডিসেম্বর ২০২৬-এর সিদ্ধান্ত — ২২ ডিসেম্বরের
  // ‘সবচেয়ে শেষে পড়া সূরা সবার উপরে’ নিয়মটা মূল লিস্টে আর
  // নেই)। সময়টা progress.updatedAt থেকে (server: সংখ্যা epoch
  // ms, local: ISO স্ট্রিং — দুটোই বোঝা হয়)। টীকা পড়ে ফিরলেও
  // lastNote-এর updatedAt সেই সূরাকে ‘চলছে’-তে উপরে তোলে।
  // সার্চের ফলাফল যে ট্যাবের, সেই ট্যাবের ক্রমই মানে।
  const lastReadAt = useMemo(() => {
    const map = new Map<number, number>();
    const toMs = (v: unknown) => (typeof v === "number" ? v : Date.parse(String(v)) || 0);
    for (const p of home.progress) {
      const t = toMs(p.updatedAt);
      if (t > 0) map.set(p.surah, Math.max(map.get(p.surah) ?? 0, t));
    }
    const ln = home.lastNote;
    if (ln) {
      const t = toMs(ln.updatedAt);
      if (t > 0) map.set(ln.surah, Math.max(map.get(ln.surah) ?? 0, t));
    }
    return map;
  }, [home.progress, home.lastNote]);

  const ordered = [...filtered].sort((a, b) => {
    if (filter === "reading") {
      const ta = lastReadAt.get(a.number) ?? 0;
      const tb = lastReadAt.get(b.number) ?? 0;
      if (ta > 0 && tb > 0) return tb - ta;
      if (ta > 0) return -1;
      if (tb > 0) return 1;
    }
    return a.number - b.number;
  });

  // সবচেয়ে শেষে পড়া সূরা — ডানদিকে শুধু ট্যাগ আইকন দিয়ে চিহ্নিত;
  // কারেন্ট আইটেমে কোনো ব্যাকগ্রাউন্ড হাইলাইট নেই।
  let mostRecentSurah = 0;
  let mostRecentT = 0;
  for (const [surah, t] of lastReadAt) {
    if (t > mostRecentT) {
      mostRecentT = t;
      mostRecentSurah = surah;
    }
  }

  return (
    <div className="min-h-full bg-[var(--bg)] text-[var(--text)]">
      <TopSafeBand />
      <AppBar
        onOpenSettings={onOpenSettings}
        settingsButton={false}
      >
        {!online && (
          <span className="flex shrink-0 items-center gap-1 rounded-full bg-[var(--gold-bright)] px-1.5 text-[11px] font-bold leading-4 text-[var(--on-gold)]">
            <Icon d={I.wifiOff} size={12} /> অফলাইন
          </span>
        )}
        {canInstall && (
          <button
            type="button"
            onClick={onInstall}
            className="flex min-h-[36px] shrink-0 items-center gap-1.5 rounded-full bg-[var(--gold-bright)] px-3 text-sm font-bold text-[var(--on-gold)]"
          >
            <Icon d={I.download} size={15} /> অ্যাপ ইনস্টল করুন
          </button>
        )}
      </AppBar>
      {/* Title just below the app bar (pt-4): BJI OMS has its title
          close under its solid header; no 60px clearance band, no
          star pattern, no shadow. */}
      <div className="mx-auto max-w-3xl px-4 pt-4 sm:px-6">
        <p className="text-[13px] font-semibold leading-4 tracking-wide text-[var(--gold)] sm:text-sm sm:leading-5">
          তাফহীমুল কুরআন তাফসীরসহ
        </p>
        <h1 className="mt-1 text-[22px] font-bold leading-7 sm:text-[24px] sm:leading-8">
          অর্থসহ কোরআন পড়ুন, অনুধাবন করুন
        </h1>
      </div>

      {/* স্টিকি: ট্যাব বার আর সার্চ অ্যাপ বারের ঠিক নিচে আটকে থাকে
          (top: --qr-top-clear + 3.5rem); স্ক্রলে লুকায় না, দুটোই
          সবসময় দেখা যায়। সেকশনটা পেজের রঙেই (bg) থাকে — সবুজ
          সেকশন আর স্লাইড করে লুকানোর নিয়মটা তুলে দেওয়া হয়েছে। */}
      <div className="sticky z-30" style={{ top: "calc(var(--qr-top-clear, 0px) + 3.5rem)" }}>
        <div
          className="bg-[var(--bg)] motion-safe:transition-transform motion-safe:duration-300"
          style={{ transform: barsVisible ? undefined : `translateY(-${topBarH + 8}px)` }}
        >
          <div className="mx-auto max-w-3xl px-4 py-2 sm:px-6">
          {/* সব অবস্থা আর সেটিংস এক বারেই, উপরে — সার্চ নিচের অংশে।
              নিচের ট্যাব বারের মতোই হালকা বর্ডার, আইকন বড় আর লেখা
              ছোট, সংখ্যা ব্যাজে। ‘সব’-এ ব্যাজ নেই (১১৪ সবাই জানে)। */}
          <div
            ref={topBarRef}
            inert={!barsVisible}
            aria-hidden={!barsVisible}
            className={`grid grid-cols-5 rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-1 ${barsVisible ? "shadow-sm opacity-100" : "pointer-events-none opacity-0"}`}
            role="group"
            aria-label="সূরা ছাঁকুন ও সেটিংস"
          >
            {(
              [
                { value: "all", label: "সব সূরা", icon: I.list, aria: "সব সূরা" },
                {
                  value: "reading",
                  label: "চলছে",
                  icon: I.bookOpen,
                  badge: readingCount,
                  aria: `পড়া চলছে — ${bn(readingCount)}টি সূরা`,
                },
                {
                  value: "finished",
                  label: "শেষ",
                  icon: I.checkCircle,
                  badge: finishedCount,
                  aria: `শেষ হয়েছে — ${bn(finishedCount)}টি সূরা`,
                },
                {
                  value: "new",
                  label: "শুরু হয়নি",
                  icon: I.circle,
                  badge: newCount,
                  aria: `শুরু হয়নি — ${bn(newCount)}টি সূরা`,
                },
              ] as Array<{
                value: Filter;
                label: string;
                icon: string;
                badge?: number;
                aria: string;
              }>
            ).map((f) => (
              <button
                key={f.value}
                type="button"
                aria-label={f.aria}
                aria-pressed={filter === f.value}
                onClick={() => setFilter(f.value)}
                className={`relative flex ${showLabels ? "min-h-[52px]" : "min-h-[44px]"} flex-col items-center justify-center gap-0.5 rounded-xl px-0.5 py-1.5 text-[12px] font-bold leading-4 ${
                  filter === f.value
                    ? "bg-[var(--tafsir-bg)] text-[var(--accent)]"
                    : "text-[var(--dim)]"
                }`}
              >
                <Icon d={f.icon} size={23} />
                {showLabels && <span className="whitespace-nowrap">{f.label}</span>}
                {f.badge !== undefined && f.badge > 0 && (
                  <span className="absolute right-1/2 top-0.5 translate-x-7 rounded-full bg-[var(--gold-bright)] px-1.5 text-[11px] font-bold leading-4 text-[var(--on-gold)]">
                    {bn(f.badge)}
                  </span>
                )}
              </button>
            ))}
            {/* সেটিংস বারের ভেতরেই — হেডারে আলাদা আইকন আর নেই */}
            <button
              type="button"
              aria-label="পাঠের সেটিংস"
              onClick={onOpenSettings}
              className={`flex ${showLabels ? "min-h-[52px]" : "min-h-[44px]"} flex-col items-center justify-center gap-0.5 rounded-xl px-0.5 py-1.5 text-[12px] font-bold leading-4 text-[var(--dim)]`}
            >
              <Icon d={I.sliders} size={23} />
              {showLabels && <span className="whitespace-nowrap">সেটিংস</span>}
            </button>
          </div>
          {/* সার্চও উপরের সবুজ সেকশনেই, বারের ঠিক নিচে */}
          <div className="mt-2 flex items-center gap-2 rounded-full border border-[var(--border)] bg-[var(--surface)] px-4 py-0.5">
            <span className="text-[var(--dim)]"><Icon d={I.search} size={19} /></span>
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="সূরা খুঁজুন — নাম, নম্বর বা ২:২৫৫"
              aria-label="সূরা খুঁজুন"
              className="qr-search-input min-w-0 flex-1 bg-transparent py-2.5 outline-none placeholder:text-[var(--dim)]"
            />
            {query && (
              <button type="button" aria-label="খোঁজ মুছুন" onClick={() => setQuery("")} className="p-1 text-[var(--dim)]">
                <Icon d={I.x} size={18} />
              </button>
            )}
          </div>
          {parsedRef && refValid && refSurah && (
            <button
              type="button"
              onClick={() => onOpenSurah(refSurah.number, parsedRef.ayah)}
              className="star-pattern mt-2 flex w-full items-center gap-3 rounded-2xl border border-[var(--gold-bright)] bg-[var(--accent)] px-4 py-3 text-left text-[var(--on-accent)] shadow-md"
              aria-label={`সূরা ${refSurah.bengaliName || refSurah.englishName} আয়াত ${bn(parsedRef.ayah)} খুলুন`}
            >
              <StarBadge label={bn(refSurah.number)} size={44} tone="var(--gold-bright)" />
              <span className="min-w-0 flex-1">
                <span className="block text-[17px] font-bold">
                  সূরা {refSurah.bengaliName || refSurah.englishName} · আয়াত {bn(parsedRef.ayah)}
                </span>
                <span className="block text-sm opacity-90">
                  {bn(refSurah.number)}:{bn(parsedRef.ayah)} — ট্যাপ করলে সরাসরি এই আয়াতে যাবে
                </span>
              </span>
              <Icon d={I.chevR} size={24} />
            </button>
          )}
          {parsedRef && !refValid && (
            <p className="mt-2 rounded-2xl border border-[var(--gold-bright)] bg-[var(--saved-bg)] px-4 py-2.5 font-semibold" role="status">
              {refSurah
                ? `সূরা ${refSurah.bengaliName || refSurah.englishName}-এ মোট ${bn(refSurah.ayahCount)} আয়াত আছে — আয়াত ${bn(parsedRef.ayah)} নেই।`
                : `সূরার নম্বর ১ থেকে ১১৪-এর মধ্যে দিন — ${bn(parsedRef.surah)} নম্বর সূরা নেই।`}
            </p>
          )}
          </div>
        </div>
      </div>

      <main className="mx-auto max-w-3xl px-4 pt-0.5 sm:px-6" style={{ paddingBottom: "calc(var(--qr-bottom-nav-h, 64px) + 1rem)" }}>
        {/* হোমে সরাসরি পুরো সূরার তালিকা */}
        <section aria-label="সূরার তালিকা">
          <div className="mt-1 space-y-2">
            {ordered.map((s) => {
              const p = progressBySurah.get(s.number);
              const state = stateOf(s);
              const covered = coveredOf(s);
              const row = (
                <div className="flex items-center gap-1 rounded-2xl border border-[var(--border)] bg-[var(--surface)] shadow-sm">
                  <button
                    type="button"
                    onClick={() => onOpenSurah(s.number)}
                    className="flex min-w-0 flex-1 items-center gap-3 px-4 py-3 text-left"
                  aria-label={`সূরা ${s.bengaliName || s.englishName}, ${s.revelation === "Meccan" ? "মাক্কী" : "মাদানী"}, ${bn(s.ayahCount)} আয়াত${
                    p ? `, যেখানে থেমেছেন আয়াত ${bn(p.ayah)}` : ""
                  }${covered ? `, কভার আয়াত ${bn(covered)} পর্যন্ত` : ""}`}
                >
                  <StarBadge
                    label={bn(s.number)}
                    size={46}
                    filled={state === "finished"}
                    tone={MEDALLION_TONES[s.number % MEDALLION_TONES.length]}
                  />
                  <span className="min-w-0 flex-1">
                    <span className="flex flex-wrap items-baseline gap-x-2">
                      <span className="text-[17px] font-bold">{s.bengaliName || s.englishName}</span>
                      {s.bengaliMeaning && (
                        <span className="text-sm text-[var(--dim)]">{s.bengaliMeaning}</span>
                      )}
                    </span>
                    <span className="mt-0.5 flex items-center gap-1.5 text-sm text-[var(--dim)]">
                      <RevelationIcon revelation={s.revelation} size={17} />
                      <span>{bn(s.ayahCount)}</span>
                      {state === "reading" && p && (
                        <span className="flex items-center gap-1 font-semibold text-[var(--accent)]">
                          · <Icon d={I.pin} size={13} /> {bn(p.ayah)}
                        </span>
                      )}
                      {state === "finished" && (
                        <span className="flex items-center text-[var(--accent)]" title="শেষ করেছেন" aria-label="শেষ করেছেন">
                          · <Icon d={I.flag} size={15} />
                        </span>
                      )}
                      {covered && state === "reading" && (
                        <span className="flex items-center gap-1 font-semibold text-[var(--gold)]">
                          ·
                          <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" aria-hidden="true">
                            <path d={I.bookmark} />
                          </svg>
                          কভার {bn(covered)}
                        </span>
                      )}
                      {downloaded.has(s.number) && (
                        <span className="flex items-center text-[var(--accent)]" title="অফলাইনে আছে" aria-label="অফলাইনে আছে">
                          · <Icon d={I.checkCircle} size={15} />
                        </span>
                      )}
                    </span>
                    {state === "reading" && (p || covered) && (
                      <span className="relative mt-1.5 block h-1 overflow-hidden rounded-full bg-[var(--surface-2)]">
                        {/* ভরা অংশ = কভার (ফিক্সড); কভার না থাকলে লাস্ট-রিড।
                            লাস্ট-রিডের জায়গায় ছোট্ট দাগ, যাতে দুই হিসাব
                            এক বারেই আলাদা বোঝা যায়। */}
                        <span
                          className="block h-full rounded-full bg-[var(--gold-bright)]"
                          style={{
                            width: `${Math.round(((covered ?? p?.ayah ?? 0) / s.ayahCount) * 100)}%`,
                          }}
                        />
                        {covered && p && (
                          <span
                            aria-hidden="true"
                            className="absolute top-0 h-full w-[3px] bg-[var(--accent)]"
                            style={{
                              left: `calc(${Math.round((p.ayah / s.ayahCount) * 100)}% - 1px)`,
                            }}
                          />
                        )}
                      </span>
                    )}
                  </span>
                    <span className="font-arabic shrink-0 whitespace-nowrap text-[22px] text-[var(--accent)]" dir="rtl" lang="ar">
                      {s.arabicName}
                    </span>
                    {mostRecentSurah === s.number && (
                      <span
                        className="shrink-0 text-[var(--gold)]"
                        title="সর্বশেষ পড়া সূরা"
                        aria-label="সর্বশেষ পড়া সূরা"
                      >
                        <Icon d={I.tag} size={18} />
                      </span>
                    )}
                  </button>
                </div>
              );
              // Main surah list is not swipeable: slide-to-remove lives only
              // in the saved-history (continue reading) section above.
              return <div key={s.number}>{row}</div>;
            })}
            {ordered.length === 0 && (
              <p className="py-10 text-center text-[var(--dim)]">
                কোনো সূরা মিলল না — নাম বা নম্বর বদলে দেখুন।
              </p>
            )}
          </div>
        </section>
      </main>

    </div>
  );
}

// ---------- App ----------
const DEFAULT_SETTINGS: Settings = {
  translation: "tafhim",
  arabicScale: 1,
  theme: "system",
  minimalColor: DEFAULT_MINIMAL_COLOR,
  showAllTafsir: false,
  arabicOnly: false,
  tajweed: true,
  tajweedColorSet: "set1",
  topBarLabels: true,
  bengaliFont: "anek",
  arabicFont: "scheherazade",
  reciter: 7,
  wordHighlight: true,
  // স্ক্রিন অন রাখুন ডিফল্ট চালু (পাঠকের চাওয়া)।
  keepScreenOn: true,
};

// সেভ করা সেটিংসের ওপর ডিফল্ট বসানো; পুরোনো ‘মিনিমাল অটো’ পছন্দ
// (minimal-system) এখন রঙ থিম হিসেবে খোলে, আর খারাপ রঙের মান
// থাকলে ডিফল্ট রঙে ফেরে।
function mergeSettings(saved: Partial<Settings> | null | undefined): Settings {
  const merged: Settings = { ...DEFAULT_SETTINGS, ...(saved ?? {}) };
  if (merged.theme === "minimal-system") merged.theme = "minimal-color";
  if (!isHexColor(merged.minimalColor)) merged.minimalColor = DEFAULT_MINIMAL_COLOR;
  if (!RECITER_IDS.has(merged.reciter)) merged.reciter = 7;
  if (typeof merged.wordHighlight !== "boolean") merged.wordHighlight = true;
  if (typeof merged.keepScreenOn !== "boolean") merged.keepScreenOn = true;
  // ২৫ ডিসেম্বর ২০২৬: ডিফল্ট ফন্ট বদলেছে — বাংলা হিন্দ শিলিগুড়ি
  // → আনেক বাংলা, আরবি আমিরি → শেহেরাজাদ। পুরোনো সেভ করা ফন্ট
  // পছন্দ একবার নতুন ডিফল্টে ফিরবে; এরপর বদলালে সেটাই থাকবে
  // (fontDefaultsVersion চিহ্নটা সেভ হয়ে যায়)।
  if (merged.fontDefaultsVersion !== 2) {
    merged.bengaliFont = "anek";
    merged.arabicFont = "scheherazade";
    merged.fontDefaultsVersion = 2;
  }
  return merged;
}


// উৎস সাইটের নামে HTML এনটিটি থেকে যেতে পারে (যেমন আশ-শু&#x27;আরা) —
// দেখানোর আগে আসল অক্ষরে ফেরানো হয়।
function decodeEntities(s: string): string {
  return s
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h: string) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d: string) => String.fromCodePoint(Number(d)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

// Older cached home payloads lack the newer fields; fill them in.
function normalizeHome(data: Home): Home {
  return {
    ...data,
    // ডিভাইসে ক্যাশ করা পুরোনো নামেও এনটিটি থাকতে পারে (আশ-শু&#x27;আরা)।
    surahs: data.surahs.map((s) => ({
      ...s,
      arabicName: decodeEntities(s.arabicName),
      englishName: decodeEntities(s.englishName),
      englishMeaning: decodeEntities(s.englishMeaning),
      bengaliName: decodeEntities(s.bengaliName),
      bengaliMeaning: decodeEntities(s.bengaliMeaning),
    })),
    // A bogus টিকা ০ saved or last-read before that fix never shows again.
    // Null entries in any list (e.g. a poisoned on-device mirror) are
    // dropped too — a null category used to white-screen the Topics tab.
    savedNotes: (data.savedNotes ?? []).filter((n) => n && n.noteNo > 0),
    // Cached home from before the cover account has no covered field.
    covered: Object.fromEntries(
      Object.entries(data.covered ?? {}).filter(
        ([, v]) => typeof v === "number" && v > 0,
      ),
    ),
    coveredUpdatedAt: Object.fromEntries(
      Object.entries(data.coveredUpdatedAt ?? {}).filter(
        ([, v]) => typeof v === "number" && v > 0,
      ),
    ),
    lastNote: data.lastNote && data.lastNote.noteNo > 0 ? data.lastNote : null,
    categories: (data.categories ?? []).filter(
      (c) => c && typeof c.id === "number" && typeof c.name === "string",
    ),
    memorize: (data.memorize ?? [])
      .filter((i) => i && typeof i.surah === "number" && typeof i.ayah === "number")
      .map((i) => ({ ...i, ayahEnd: i.ayahEnd ?? i.ayah })),
    settings: mergeSettings(data.settings),
  };
}

// ---------- তিলাওয়াত (অডিও) ----------
// AudioState lives in App() so playback keeps going across navigation
// (home tabs and the reader share one player). The audio element itself
// is rendered at the App root; the driver effect there sets its src and
// plays it whenever the current ayah/word changes.
// - playMode "ayah": one MP3 per ayah (Quran.com recitation audio).
// - playMode "word": each word's own wbw MP3, one after another;
//   the word being spoken is highlighted in the reader (see
//   ClickableArabic `spoken`), unless settings.wordHighlight is off.
// - repeatCount 0 = অনবরত (infinite).
type AudioPlayMode = "ayah" | "word";
type AudioRepeatMode = "none" | "ayah" | "set";
type AudioRepeatCount = 0 | 1 | 2 | 3 | 5 | 10;
interface AudioState {
  surah: number;
  from: number;
  to: number;
  playMode: AudioPlayMode;
  repeatMode: AudioRepeatMode;
  repeatCount: AudioRepeatCount;
  currentAyah: number | null;
  currentWord: number | null;
  status: "idle" | "playing" | "paused" | "error";
  error: string | null;
  panelOpen: boolean;
}

// Mini player bar, fixed just above the bottom nav. Its bottom edge is
// the nav's measured height (--qr-bottom-nav-h) — the nav never hides
// on scroll any more, so the bar sits flush on the nav's top edge
// with no inset offset. All text uses theme variables so it stays
// readable in dark mode.
function AudioPlayerBar({
  audio,
  surahName,
  navShown,
  onToggle,
  onExpand,
  onClose,
}: {
  audio: AudioState;
  surahName: string;
  navShown: boolean;
  onToggle: () => void;
  onExpand: () => void;
  onClose: () => void;
}) {
  if (audio.status === "idle" || audio.currentAyah == null) return null;
  const isPlaying = audio.status === "playing";
  return (
    <div
      className="fixed inset-x-0 z-40 border-t border-[var(--border)] bg-[var(--surface)] shadow-[0_-2px_12px_rgba(0,0,0,0.08)]"
      style={{
        bottom: navShown ? "calc(var(--qr-bottom-nav-h, 64px))" : "0px",
      }}
      role="region"
      aria-label="তিলাওয়াতের প্লেয়ার"
    >
      <div className="mx-auto flex max-w-3xl items-center gap-2 px-3 py-2">
        <button
          type="button"
          onClick={onToggle}
          aria-label={isPlaying ? "তিলাওয়াত থামান" : "তিলাওয়াত চালান"}
          className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-[var(--accent)] text-[var(--on-accent)]"
        >
          <Icon d={isPlaying ? I.pause : I.play} size={18} />
        </button>
        <button type="button" onClick={onExpand} className="min-w-0 grow text-left" aria-label="প্লেয়ার বড় করুন">
          <p className="truncate text-[14px] font-bold leading-5 text-[var(--text)]">
            {surahName} · আয়াত {bn(audio.currentAyah)}
            {audio.playMode === "word" && audio.currentWord != null
              ? ` · শব্দ ${bn(audio.currentWord + 1)}`
              : ""}
          </p>
          <p className="truncate text-[12px] leading-4 text-[var(--dim)]">
            {audio.from === audio.to
              ? `শুধু আয়াত ${bn(audio.from)}`
              : `আয়াত ${bn(audio.from)}–${bn(audio.to)}`}
            {audio.repeatMode !== "none"
              ? ` · ${audio.repeatMode === "ayah" ? "প্রতি আয়াত" : "পুরো সেট"} × ${audio.repeatCount === 0 ? "∞" : bn(audio.repeatCount)}`
              : ""}
            {audio.status === "error" ? " · অডিও চালানো যায়নি" : ""}
          </p>
        </button>
        <button
          type="button"
          onClick={onClose}
          aria-label="প্লেয়ার বন্ধ করুন"
          className="shrink-0 rounded-full p-2 text-[var(--dim)]"
        >
          <Icon d={I.x} size={18} />
        </button>
      </div>
    </div>
  );
}

// Full player sheet: range pickers, repeat, reciter, play mode
// (আয়াত ধরে / শব্দে শব্দে) and the word-highlight toggle. All text
// uses theme variables — never hard-coded dark text on dark background.
function AudioPlayerPanel({
  open,
  audio,
  surahName,
  totalAyahs,
  reciter,
  wordHighlight,
  onClose,
  onToggle,
  onRange,
  onPlayMode,
  onRepeatMode,
  onRepeatCount,
  onReciter,
  onWordHighlight,
  onRetry,
}: {
  open: boolean;
  audio: AudioState;
  surahName: string;
  totalAyahs: number;
  reciter: number;
  wordHighlight: boolean;
  onClose: () => void;
  onToggle: () => void;
  onRange: (from: number, to: number) => void;
  onPlayMode: (mode: AudioPlayMode) => void;
  onRepeatMode: (mode: AudioRepeatMode) => void;
  onRepeatCount: (count: AudioRepeatCount) => void;
  onReciter: (id: number) => void;
  onWordHighlight: (on: boolean) => void;
  onRetry: () => void;
}) {
  if (!open) return null;
  const isPlaying = audio.status === "playing";
  const fromOptions = Array.from({ length: totalAyahs }, (_, i) => i + 1);
  const toOptions = Array.from({ length: totalAyahs - audio.from + 1 }, (_, i) => audio.from + i);
  const repeatModes: Array<{ value: AudioRepeatMode; label: string }> = [
    { value: "none", label: "বন্ধ" },
    { value: "ayah", label: "প্রতি আয়াত" },
    { value: "set", label: "পুরো সেট" },
  ];
  const repeatCounts: Array<{ value: AudioRepeatCount; label: string }> = [
    { value: 1, label: "১" },
    { value: 2, label: "২" },
    { value: 3, label: "৩" },
    { value: 5, label: "৫" },
    { value: 10, label: "১০" },
    { value: 0, label: "∞" },
  ];
  const chip = (on: boolean) =>
    `rounded-full border px-3 py-1.5 text-[13px] font-bold ${
      on
        ? "border-[var(--accent)] bg-[var(--tafsir-bg)] text-[var(--accent)]"
        : "border-[var(--border)] text-[var(--text)]"
    }`;
  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center sm:items-center" role="dialog" aria-modal="true" aria-label="তিলাওয়াতের প্লেয়ার">
      <button type="button" aria-label="বাইরে ট্যাপ করে বন্ধ করুন" className="absolute inset-0 bg-black/55" onClick={onClose} />
      <div className="relative flex max-h-[92%] w-full max-w-lg flex-col overflow-hidden rounded-t-3xl bg-[var(--surface)] text-[var(--text)] shadow-2xl sm:rounded-3xl">
        <div className="star-pattern shrink-0 bg-[var(--header)] px-5 py-3.5 text-[var(--on-header)]">
          <div className="flex items-center justify-between gap-3">
            <div className="min-w-0">
              <p className="truncate text-[15px] font-bold leading-5">
                সূরা <span className="text-[var(--gold-bright)]">{bn(audio.surah)}</span> · {surahName}
              </p>
              <p className="text-[13px] leading-5 text-[var(--header-dim)]">
                {audio.currentAyah != null
                  ? `আয়াত ${bn(audio.currentAyah)} · ${audio.from === audio.to ? `শুধু আয়াত ${bn(audio.from)}` : `আয়াত ${bn(audio.from)}–${bn(audio.to)}`}`
                  : `আয়াত ${bn(audio.from)}–${bn(audio.to)}`}
              </p>
            </div>
            <button type="button" aria-label="বন্ধ করুন" onClick={onClose} className="shrink-0 rounded-full p-2">
              <Icon d={I.x} />
            </button>
          </div>
        </div>
        <div className="grow overflow-y-auto px-5 py-4">
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={onToggle}
              aria-label={isPlaying ? "তিলাওয়াত থামান" : "তিলাওয়াত চালান"}
              className="flex h-14 w-14 shrink-0 items-center justify-center rounded-full bg-[var(--accent)] text-[var(--on-accent)]"
            >
              <Icon d={isPlaying ? I.pause : I.play} size={24} />
            </button>
            <div className="min-w-0">
              <p className="text-[15px] font-bold leading-5 text-[var(--text)]">
                {audio.status === "error"
                  ? "অডিও চালানো যায়নি"
                  : isPlaying
                    ? audio.playMode === "word" && audio.currentWord != null
                      ? `বাজছে — আয়াত ${bn(audio.currentAyah ?? audio.from)}, শব্দ ${bn(audio.currentWord + 1)}`
                      : `বাজছে — আয়াত ${bn(audio.currentAyah ?? audio.from)}`
                    : audio.currentAyah != null
                      ? `থেমে আছে — আয়াত ${bn(audio.currentAyah)}`
                      : "শুনতে চালান চাপুন"}
              </p>
              <p className="text-[13px] leading-5 text-[var(--dim)]">
                {RECITERS.find((r) => r.id === reciter)?.name ?? ""}
              </p>
            </div>
          </div>

          {audio.status === "error" && (
            <div className="mt-4 rounded-2xl border border-[var(--border)] bg-[var(--surface-2)] px-4 py-3">
              <p className="text-[14px] font-semibold leading-6 text-[var(--text)]">
                {audio.error ?? "অডিও আনা যায়নি — ইন্টারনেট সংযোগ দেখে আবার চেষ্টা করুন।"}
              </p>
              <button
                type="button"
                onClick={onRetry}
                className="mt-2 rounded-full bg-[var(--accent)] px-4 py-2 text-[13px] font-bold text-[var(--on-accent)]"
              >
                আবার চেষ্টা করুন
              </button>
            </div>
          )}

          <div className="mt-5">
            <p className="mb-2 text-[13px] font-bold text-[var(--dim)]">কীভাবে বাজবে</p>
            <div className="grid grid-cols-2 gap-1.5" role="group" aria-label="তিলাওয়াতের ধরন">
              {(
                [
                  { value: "ayah", label: "আয়াত ধরে" },
                  { value: "word", label: "শব্দে শব্দে" },
                ] as Array<{ value: AudioPlayMode; label: string }>
              ).map((o) => (
                <button
                  key={o.value}
                  type="button"
                  aria-pressed={audio.playMode === o.value}
                  onClick={() => onPlayMode(o.value)}
                  className={`rounded-xl border px-3 py-2.5 text-[14px] font-bold ${
                    audio.playMode === o.value
                      ? "border-[var(--accent)] bg-[var(--tafsir-bg)] text-[var(--accent)]"
                      : "border-[var(--border)] text-[var(--text)]"
                  }`}
                >
                  {o.label}
                </button>
              ))}
            </div>
            {audio.playMode === "word" && (
              <>
                <p className="mt-2 text-[12px] leading-5 text-[var(--dim)]">
                  প্রতিটি শব্দের অডিও একে একে বাজবে; আয়াত শেষ হলে রেঞ্জের পরের আয়াতে যাবে।
                </p>
                <label className="mt-2 flex items-center gap-3 text-[14px] font-semibold text-[var(--text)]">
                  <input
                    type="checkbox"
                    checked={wordHighlight}
                    onChange={(e) => onWordHighlight(e.target.checked)}
                    className="h-[18px] w-[18px] accent-[var(--accent)]"
                  />
                  বাজছে শব্দটা হাইলাইট করুন
                </label>
              </>
            )}
          </div>

          <div className="mt-5">
            <p className="mb-2 text-[13px] font-bold text-[var(--dim)]">আয়াতের রেঞ্জ</p>
            <div className="grid grid-cols-2 gap-2">
              <label className="block">
                <span className="mb-1 block text-[12px] font-bold text-[var(--dim)]">থেকে</span>
                <select
                  value={audio.from}
                  onChange={(e) => onRange(Number(e.target.value), Math.max(Number(e.target.value), audio.to))}
                  aria-label="শুরুর আয়াত"
                  className="w-full rounded-xl border border-[var(--border)] bg-[var(--surface)] px-3 py-2.5 text-[15px] font-semibold text-[var(--text)] outline-none"
                >
                  {fromOptions.map((n) => (
                    <option key={n} value={n}>
                      আয়াত {bn(n)}
                    </option>
                  ))}
                </select>
              </label>
              <label className="block">
                <span className="mb-1 block text-[12px] font-bold text-[var(--dim)]">পর্যন্ত</span>
                <select
                  value={audio.to}
                  onChange={(e) => onRange(audio.from, Number(e.target.value))}
                  aria-label="শেষ আয়াত"
                  className="w-full rounded-xl border border-[var(--border)] bg-[var(--surface)] px-3 py-2.5 text-[15px] font-semibold text-[var(--text)] outline-none"
                >
                  {toOptions.map((n) => (
                    <option key={n} value={n}>
                      আয়াত {bn(n)}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <button
              type="button"
              onClick={() => onRange(1, totalAyahs)}
              className="mt-2 rounded-full border border-[var(--border)] px-3 py-1.5 text-[13px] font-bold text-[var(--text)]"
            >
              পুরো সূরা
            </button>
          </div>

          <div className="mt-5">
            <p className="mb-2 text-[13px] font-bold text-[var(--dim)]">পুনরাবৃত্তি (repeat)</p>
            <div className="flex flex-wrap gap-1.5" role="group" aria-label="পুনরাবৃত্তির ধরন">
              {repeatModes.map((m) => (
                <button
                  key={m.value}
                  type="button"
                  aria-pressed={audio.repeatMode === m.value}
                  onClick={() => onRepeatMode(m.value)}
                  className={chip(audio.repeatMode === m.value)}
                >
                  {m.label}
                </button>
              ))}
            </div>
            {audio.repeatMode !== "none" && (
              <div className="mt-2 flex flex-wrap gap-1.5" role="group" aria-label="কতবার পুনরাবৃত্তি">
                {repeatCounts.map((c) => (
                  <button
                    key={c.value}
                    type="button"
                    aria-pressed={audio.repeatCount === c.value}
                    onClick={() => onRepeatCount(c.value)}
                    className={chip(audio.repeatCount === c.value)}
                  >
                    {c.label === "∞" ? "অনবরত" : `${c.label} বার`}
                  </button>
                ))}
              </div>
            )}
          </div>

          <div className="mt-5 pb-safe">
            <p className="mb-2 text-[13px] font-bold text-[var(--dim)]">তিলাওয়াতের কারি</p>
            <select
              value={reciter}
              onChange={(e) => onReciter(Number(e.target.value))}
              aria-label="তিলাওয়াতের কারি"
              className="w-full rounded-xl border border-[var(--border)] bg-[var(--surface)] px-4 py-3 text-[16px] font-semibold text-[var(--text)] outline-none"
            >
              {RECITERS.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.name}
                </option>
              ))}
            </select>
          </div>
        </div>
      </div>
    </div>
  );
}

export function App() {
  const queryClient = useQueryClient();
  const online = useOnline();
  const { canInstall, install } = useInstallPrompt();
  // Personal data follows the user: history, saved tika, memorization and
  // categories are keyed server-side by the verified viewer, and the
  // on-device mirror is namespaced the same way. The server reports this
  // user's scope in getHome; until then the last known scope is used only
  // for offline cache, never shown as another user's data.
  const [scope, setScope] = useState<string>(() => {
    try {
      return localStorage.getItem("qr1:lastScope") ?? "guest";
    } catch {
      return "guest";
    }
  });
  const scopeRef = useRef(scope);
  scopeRef.current = scope;
  setCacheScope(scope, scope === "owner");

  const [tab, setTab] = useState<Tab>("read");
  const [openTarget, setOpenTarget] = useState<{
    surah: number;
    ayah: number | null;
    note: { ayah: number; noteNo: number } | null;
  } | null>(null);
  const [showSettings, setShowSettings] = useState(false);
  // Browser back closes the topmost open sheet instead of leaving the
  // app (one popstate listener for all sheets; each sheet registers
  // itself with useSheetHistory where it is rendered).
  useSheetBackButton();
  useSheetHistory("settings-home", showSettings, () => setShowSettings(false));
  // উপরের বার (ছাঁকনি + সার্চ) আর নিচের বটম মেনু সবসময় দেখা যায় —
  // স্ক্রলে লুকানোর নিয়মটা তুলে দেওয়া হয়েছে: লুকানো অবস্থায়
  // পাঠকের ফোনে ট্যাব আর মেনু দুটোই নেই মনে হচ্ছিল, নিচে ফাঁকা
  // ক্রিম ফালি থেকে যাচ্ছিল (2026-12-25, পঞ্চমবারের অভিযোগ)।
  // BJI OMS-এর মতো দুটো বারই সবসময় জায়গায় থাকে।
  const barsVisible = true;
  const appRootRef = useRef<HTMLDivElement | null>(null);
  const [localSettings, setLocalSettings] = useState<Settings | null>(null);
  const [localProgress, setLocalProgress] = useState<Record<number, number>>({});

  // When the user identity resolves (or changes), reload that user's cached
  // settings and flush their queued offline saves.
  useEffect(() => {
    setLocalSettings(cacheGet<Settings>("settings"));
    setLocalProgress({});
    void flushPending().then(() =>
      queryClient.invalidateQueries({ queryKey: ["home", scopeRef.current] }),
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scope]);

  const homeQuery = useQuery({
    queryKey: ["home", scope],
    queryFn: async (): Promise<Home> => {
      try {
        let data = normalizeHome(await api.getHome({}));
        if (data.userScope === "guest") {
          // Guest personal state lives only on this device: keep the
          // locally cached history/tika/memorization/topics/settings.
          const cached = cacheGet<Home>("home");
          if (cached) {
            const local = normalizeHome(cached);
            data = {
              ...data,
              progress: local.progress,
              placeHistory: local.placeHistory ?? {},
              hifzHistory: local.hifzHistory ?? {},
              covered: local.covered ?? {},
              coveredUpdatedAt: local.coveredUpdatedAt ?? {},
              savedNotes: local.savedNotes,
              lastNote: local.lastNote,
              categories: local.categories,
              memorize: local.memorize,
              settings: local.settings,
            };
          }
        }
        if (data.userScope && data.userScope !== scopeRef.current) {
          setCacheScope(data.userScope, data.userScope === "owner");
          try {
            localStorage.setItem("qr1:lastScope", data.userScope);
          } catch {
            // scope persistence is best-effort
          }
          setScope(data.userScope);
        }
        cacheSet("home", data);
        return data;
      } catch (e) {
        const cached = cacheGet<Home>("home");
        if (cached) return normalizeHome(cached);
        throw e;
      }
    },
    staleTime: 60_000,
  });

  const home = homeQuery.data;
  const settings: Settings = mergeSettings(localSettings ?? home?.settings);

  const updateHome = useCallback(
    (fn: (old: Home) => Home) => {
      queryClient.setQueryData<Home>(["home", scopeRef.current], (old) => {
        if (!old) return old;
        const next = fn(normalizeHome(old));
        cacheSet("home", next);
        return next;
      });
    },
    [queryClient],
  );

  // Fire a personal-data action; if it fails (offline), queue it under this
  // user's scope and sync when the connection returns.
  const runOp = useCallback((action: string, args: unknown) => {
    runAction(action, args).catch(() => queueOp(action, args));
  }, []);

  const saveSettingsMutation = useMutation({
    mutationFn: async (patch: Partial<Settings>) => api.saveSettings(patch),
    onError: (_e, patch) => queueOp("saveSettings", patch),
  });

  const changeSettings = useCallback(
    (patch: Partial<Settings>) => {
      const base = mergeSettings(localSettings ?? home?.settings);
      const next = { ...base, ...patch };
      setLocalSettings(next);
      cacheSet("settings", next);
      // Send the full merged settings so a guest's other choices survive.
      saveSettingsMutation.mutate(next);
    },
    [home, localSettings, saveSettingsMutation],
  );

  // ---------- তিলাওয়াত (অডিও) ----------
  const [audio, setAudio] = useState<AudioState>({
    surah: 1,
    from: 1,
    to: 1,
    playMode: "ayah",
    repeatMode: "none",
    repeatCount: 1,
    currentAyah: null,
    currentWord: null,
    status: "idle",
    error: null,
    panelOpen: false,
  });
  const audioElRef = useRef<HTMLAudioElement | null>(null);
  const audioStateRef = useRef(audio);
  useEffect(() => {
    audioStateRef.current = audio;
  }, [audio]);
  const audioRepeatDoneRef = useRef(0);
  const audioSrcRef = useRef<string | null>(null);
  const audioPlayTokenRef = useRef(0);
  const wordListRef = useRef<WordMeaningsData["ayahs"] | null>(null);

  const surahAyahCount = (surah: number) =>
    home?.surahs.find((s) => s.number === surah)?.ayahCount ?? 7;
  const audioSurahName =
    home?.surahs.find((s) => s.number === audio.surah)?.bengaliName ?? `সূরা ${bn(audio.surah)}`;

  // Per-ayah MP3 URLs for the current surah + reciter.
  const ayahAudioQuery = useQuery({
    queryKey: ["ayah-audio", audio.surah, settings.reciter],
    enabled: audio.status !== "idle" && audio.playMode === "ayah",
    queryFn: async () => {
      try {
        const data = await api.getAyahAudio({ surah: audio.surah, reciter: settings.reciter });
        cacheSet(`audio:${audio.surah}:${settings.reciter}`, data);
        return data;
      } catch (e) {
        const cached = cacheGet<AyahAudioData>(`audio:${audio.surah}:${settings.reciter}`);
        if (cached) return cached;
        throw e;
      }
    },
    staleTime: Infinity,
    retry: 1,
  });
  // Word-by-word audio: the same query the reader uses (same key, so the
  // two share one fetch). Each word carries its own wbw MP3 URL.
  const wordAudioQuery = useQuery({
    queryKey: ["word-meanings", audio.surah],
    enabled: audio.status !== "idle" && audio.playMode === "word",
    queryFn: async () => {
      try {
        const data = await api.getWordMeanings({ surah: audio.surah });
        cacheSet(`words:${audio.surah}`, data);
        return data;
      } catch (e) {
        const cached = cacheGet<WordMeaningsData>(`words:${audio.surah}`);
        if (cached) return cached;
        throw e;
      }
    },
    staleTime: Infinity,
    retry: 1,
  });
  useEffect(() => {
    wordListRef.current = wordAudioQuery.data?.ayahs ?? null;
  }, [wordAudioQuery.data]);

  // First word of an ayah that has its own audio (from `fromIdx` on).
  // -1 when the words haven't loaded yet or none has audio.
  const firstWordWithAudio = (ayah: number, fromIdx = 0): number => {
    const list = wordListRef.current?.find((a) => a.number === ayah)?.words ?? [];
    for (let i = fromIdx; i < list.length; i++) if (list[i]?.audio) return i;
    return -1;
  };

  // One audio clip ends — move on: next word (word mode), same ayah
  // again (repeat প্রতি আয়াত), next ayah in the range, whole set again
  // (repeat পুরো সেট), or stop. Reads everything from refs so the
  // element's `ended` listener (registered once) never goes stale.
  const advanceAudioRef = useRef<() => void>(() => {});
  const advanceAudio = () => {
    const s = audioStateRef.current;
    if (s.status !== "playing" || s.currentAyah == null) return;
    // শব্দে শব্দে মোড: একই আয়াতের পরের শব্দ (অডিও আছে এমন)।
    if (s.playMode === "word" && s.currentWord != null) {
      const next = firstWordWithAudio(s.currentAyah, s.currentWord + 1);
      if (next >= 0) {
        setAudio((prev) => ({ ...prev, currentWord: next }));
        return;
      }
    }
    // একই আয়াত আবার (repeat প্রতি আয়াত)।
    if (s.repeatMode === "ayah") {
      audioRepeatDoneRef.current += 1;
      if (s.repeatCount === 0 || audioRepeatDoneRef.current < s.repeatCount) {
        const w = s.playMode === "word" ? Math.max(0, firstWordWithAudio(s.currentAyah, 0)) : null;
        setAudio((prev) => ({ ...prev, currentWord: w }));
        return;
      }
      audioRepeatDoneRef.current = 0;
    }
    // রেঞ্জের পরের আয়াত।
    if (s.currentAyah < s.to) {
      const nextAyah = s.currentAyah + 1;
      const w = s.playMode === "word" ? Math.max(0, firstWordWithAudio(nextAyah, 0)) : null;
      setAudio((prev) => ({ ...prev, currentAyah: nextAyah, currentWord: w }));
      return;
    }
    // রেঞ্জ শেষ — পুরো সেট আবার (repeat পুরো সেট)।
    if (s.repeatMode === "set") {
      audioRepeatDoneRef.current += 1;
      if (s.repeatCount === 0 || audioRepeatDoneRef.current < s.repeatCount) {
        const w = s.playMode === "word" ? Math.max(0, firstWordWithAudio(s.from, 0)) : null;
        setAudio((prev) => ({ ...prev, currentAyah: prev.from, currentWord: w }));
        return;
      }
    }
    audioRepeatDoneRef.current = 0;
    setAudio((prev) => ({ ...prev, status: "paused" }));
  };
  useEffect(() => {
    advanceAudioRef.current = advanceAudio;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  });

  useEffect(() => {
    const el = audioElRef.current;
    if (!el) return;
    const onEnded = () => advanceAudioRef.current();
    const onError = () => {
      const s = audioStateRef.current;
      if (s.status !== "playing") return;
      setAudio((prev) => ({
        ...prev,
        status: "error",
        error: "অডিও ফাইলটি চালানো যায়নি — আবার চেষ্টা করুন।",
      }));
    };
    el.addEventListener("ended", onEnded);
    el.addEventListener("error", onError);
    return () => {
      el.removeEventListener("ended", onEnded);
      el.removeEventListener("error", onError);
    };
  }, []);

  // The URL the element should be playing right now (null while loading).
  const currentAudioUrl = useMemo(() => {
    if (audio.status === "idle" || audio.currentAyah == null) return null;
    if (audio.playMode === "word") {
      if (audio.currentWord == null) return null;
      return (
        wordAudioQuery.data?.ayahs.find((a) => a.number === audio.currentAyah)?.words[audio.currentWord]?.audio || null
      );
    }
    return ayahAudioQuery.data?.ayahs.find((a) => a.number === audio.currentAyah)?.audio || null;
  }, [audio.status, audio.playMode, audio.currentAyah, audio.currentWord, ayahAudioQuery.data, wordAudioQuery.data]);

  // Driver: whenever the URL changes (or playback resumes), point the
  // element at it and play. While the URL is still loading, the element
  // keeps whatever it had — it never goes silent by mistake.
  useEffect(() => {
    const el = audioElRef.current;
    if (!el) return;
    if (audio.status !== "playing") {
      el.pause();
      return;
    }
    if (!currentAudioUrl) return;
    if (audioSrcRef.current !== currentAudioUrl) {
      audioSrcRef.current = currentAudioUrl;
      el.src = currentAudioUrl;
      el.currentTime = 0;
    }
    const token = ++audioPlayTokenRef.current;
    el.play().catch(() => {
      if (token !== audioPlayTokenRef.current) return;
      setAudio((s) => ({
        ...s,
        status: "error",
        error: "অডিও চালানো যায়নি — ইন্টারনেট সংযোগ দেখে আবার চেষ্টা করুন।",
      }));
    });
  }, [audio.status, currentAudioUrl]);

  // Fetch failures become an honest error with retry, never silent.
  useEffect(() => {
    if (audio.status === "playing" && (ayahAudioQuery.isError || wordAudioQuery.isError)) {
      setAudio((s) =>
        s.status === "playing"
          ? { ...s, status: "error", error: "অডিও তালিকা আনা যায়নি — ইন্টারনেট সংযোগ দেখে আবার চেষ্টা করুন।" }
          : s,
      );
    }
  }, [ayahAudioQuery.isError, wordAudioQuery.isError, audio.status]);

  // Words without audio are skipped as soon as the word list arrives.
  useEffect(() => {
    const s = audioStateRef.current;
    if (s.playMode !== "word" || s.status !== "playing" || s.currentAyah == null || s.currentWord == null) return;
    const list = wordAudioQuery.data?.ayahs.find((a) => a.number === s.currentAyah)?.words ?? [];
    if (list.length > 0 && !list[s.currentWord]?.audio) {
      const next = firstWordWithAudio(s.currentAyah, s.currentWord + 1);
      if (next >= 0) setAudio((prev) => ({ ...prev, currentWord: next }));
      else advanceAudioRef.current();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wordAudioQuery.data]);

  // BottomNav ‘শুনুন’ (or the reader's): open the player for a surah,
  // paused at the start — no autoplay (iOS needs a gesture to play).
  // Same surah while active just opens the panel, state untouched.
  const openAudioForSurah = (surah: number) => {
    const s = audioStateRef.current;
    const total = surahAyahCount(surah);
    if (s.surah === surah && s.status !== "idle") {
      setAudio((prev) => ({ ...prev, panelOpen: true }));
      return;
    }
    audioRepeatDoneRef.current = 0;
    setAudio((prev) => ({
      ...prev,
      surah,
      from: 1,
      to: total,
      currentAyah: 1,
      currentWord:
        prev.playMode === "word" ? (prev.surah === surah ? Math.max(0, firstWordWithAudio(1, 0)) : 0) : null,
      status: "paused",
      error: null,
      panelOpen: true,
    }));
  };

  // An ayah's ‘শুনুন’ button: play just that ayah (range becomes
  // [ayah, ayah]). Tapping the ayah that is already playing pauses it.
  const playAyah = (surah: number, ayah: number) => {
    const s = audioStateRef.current;
    if (s.surah === surah && s.currentAyah === ayah && s.status === "playing") {
      setAudio((prev) => ({ ...prev, status: "paused" }));
      return;
    }
    audioRepeatDoneRef.current = 0;
    setAudio((prev) => ({
      ...prev,
      surah,
      from: ayah,
      to: ayah,
      currentAyah: ayah,
      currentWord:
        prev.playMode === "word" ? (prev.surah === surah ? Math.max(0, firstWordWithAudio(ayah, 0)) : 0) : null,
      status: "playing",
      error: null,
    }));
  };

  const toggleAudioPlay = () => {
    const s = audioStateRef.current;
    if (s.status === "playing") {
      setAudio((prev) => ({ ...prev, status: "paused" }));
      return;
    }
    if (s.status === "paused") {
      setAudio((prev) => ({ ...prev, status: "playing" }));
      return;
    }
    if (s.status === "error") {
      if (s.playMode === "word") void wordAudioQuery.refetch();
      else void ayahAudioQuery.refetch();
      setAudio((prev) => ({ ...prev, status: "playing", error: null }));
    }
  };

  const setAudioRange = (from: number, to: number) => {
    audioRepeatDoneRef.current = 0;
    setAudio((prev) => ({
      ...prev,
      from,
      to,
      currentAyah: from,
      currentWord: prev.playMode === "word" ? Math.max(0, firstWordWithAudio(from, 0)) : null,
    }));
  };

  const setAudioPlayMode = (mode: AudioPlayMode) => {
    audioRepeatDoneRef.current = 0;
    setAudio((prev) => ({
      ...prev,
      playMode: mode,
      currentWord: mode === "word" ? Math.max(0, firstWordWithAudio(prev.currentAyah ?? prev.from, 0)) : null,
    }));
  };

  const setAudioRepeatMode = (mode: AudioRepeatMode) => {
    audioRepeatDoneRef.current = 0;
    setAudio((prev) => ({ ...prev, repeatMode: mode }));
  };

  const setAudioRepeatCount = (count: AudioRepeatCount) => {
    audioRepeatDoneRef.current = 0;
    setAudio((prev) => ({ ...prev, repeatCount: count }));
  };

  const stopAudio = () => {
    const el = audioElRef.current;
    if (el) {
      el.pause();
      el.removeAttribute("src");
      el.load();
    }
    audioSrcRef.current = null;
    audioRepeatDoneRef.current = 0;
    setAudio((prev) => ({
      ...prev,
      status: "idle",
      currentAyah: null,
      currentWord: null,
      error: null,
      panelOpen: false,
    }));
  };

  const retryAudio = () => {
    const s = audioStateRef.current;
    if (s.playMode === "word") void wordAudioQuery.refetch();
    else void ayahAudioQuery.refetch();
    setAudio((prev) => ({ ...prev, status: "playing", error: null }));
  };

  // Browser back closes the player panel like any other sheet.
  useSheetHistory("audio", audio.panelOpen, () => setAudio((s) => ({ ...s, panelOpen: false })));

  // The word the reader highlights while word-by-word play runs: only
  // when the highlight setting is on, and only while playing/paused on
  // a word (never while idle or in error).
  const audioSpokenWord =
    audio.playMode === "word" &&
    settings.wordHighlight !== false &&
    audio.currentAyah != null &&
    audio.currentWord != null &&
    (audio.status === "playing" || audio.status === "paused")
      ? { ayah: audio.currentAyah, index: audio.currentWord }
      : null;

  const onPlaceSaved = useCallback(
    (
      surah: number,
      ayah: number,
      furthestAyah?: number,
      mode?: "tafsir" | "hifz",
      page?: number,
    ) => {
      setLocalProgress((prev) => ({ ...prev, [surah]: ayah }));
      updateHome((old) => {
        const rest = old.progress.filter((p) => p.surah !== surah);
        const prevRow = old.progress.find((p) => p.surah === surah);
        const now = Date.now();
        // Clearing the place (ayah 0, "start over") drops both modes'
        // histories for the surah along with the progress row — and
        // the cover with them.
        if (ayah <= 0) {
          const clearedPlace = { ...(old.placeHistory ?? {}) };
          delete clearedPlace[surah];
          const clearedHifz = { ...(old.hifzHistory ?? {}) };
          delete clearedHifz[surah];
          const clearedCovered = { ...(old.covered ?? {}) };
          delete clearedCovered[surah];
          const clearedCoveredAt = { ...(old.coveredUpdatedAt ?? {}) };
          delete clearedCoveredAt[surah];
          return {
            ...old,
            progress: rest,
            covered: clearedCovered,
            coveredUpdatedAt: clearedCoveredAt,
            placeHistory: clearedPlace,
            hifzHistory: clearedHifz,
          };
        }
        const placeHistory = { ...(old.placeHistory ?? {}) };
        const hifzHistory = { ...(old.hifzHistory ?? {}) };
        if (mode === "hifz" && page !== undefined) {
          hifzHistory[surah] = pushHifzHistory(hifzHistory[surah] ?? [], page, ayah, now);
        } else if (mode === "tafsir") {
          // Defensive seed: a progress row from before histories
          // existed contributes its single place as the first entry.
          const seed: PlaceHistoryEntry[] =
            !placeHistory[surah] && prevRow && prevRow.ayah > 0
              ? [{ ayah: prevRow.ayah, updatedAt: Number(prevRow.updatedAt) || 0 }]
              : [];
          placeHistory[surah] = pushTafsirHistory(placeHistory[surah] ?? seed, ayah, now);
        }
        const progress = [
          {
            surah,
            ayah,
            furthestAyah: Math.max(ayah, furthestAyah ?? 0, prevRow?.furthestAyah ?? 0),
            updatedAt: new Date().toISOString(),
          },
          ...rest,
        ];
        return { ...old, progress, placeHistory, hifzHistory };
      });
    },
    [updateHome],
  );

  // কভার সেভ — ঠিক ওই আয়াতেই বসে (সামনে অটো-অ্যাডভান্স হোক বা
  // পেছনে ফোর্স ট্যাপ); লাস্ট-রিডের হিসাব এতে বদলায় না।
  const onCoverSaved = useCallback(
    (surah: number, ayah: number, at: number) => {
      updateHome((old) => ({
        ...old,
        covered: { ...(old.covered ?? {}), [surah]: ayah },
        coveredUpdatedAt: { ...(old.coveredUpdatedAt ?? {}), [surah]: at },
      }));
    },
    [updateHome],
  );

  // ---- Saved / last-read tika ----
  const toggleSaveNote = useCallback(
    (note: NoteTarget, saved: boolean) => {
      updateHome((old) => ({
        ...old,
        savedNotes: saved
          ? old.savedNotes.filter(
              (n) => !(n.surah === note.surah && n.ayah === note.ayah && n.noteNo === note.noteNo),
            )
          : [
              {
                surah: note.surah,
                ayah: note.ayah,
                noteNo: note.noteNo,
                categoryId:
                  old.savedNotes.find(
                    (n) =>
                      n.surah === note.surah && n.ayah === note.ayah && n.noteNo === note.noteNo,
                  )?.categoryId ?? null,
                text: note.text,
                updatedAt: new Date().toISOString(),
              },
              ...old.savedNotes.filter(
                (n) =>
                  !(n.surah === note.surah && n.ayah === note.ayah && n.noteNo === note.noteNo),
              ),
            ],
      }));
      runOp(saved ? "removeSavedNote" : "saveNote", {
        surah: note.surah,
        ayah: note.ayah,
        noteNo: note.noteNo,
      });
    },
    [updateHome, runOp],
  );

  const setNoteCategory = useCallback(
    (note: NoteTarget, categoryId: number | null) => {
      updateHome((old) => ({
        ...old,
        savedNotes: old.savedNotes.map((n) =>
          n.surah === note.surah && n.ayah === note.ayah && n.noteNo === note.noteNo
            ? { ...n, categoryId }
            : n,
        ),
      }));
      runOp("setNoteCategory", {
        surah: note.surah,
        ayah: note.ayah,
        noteNo: note.noteNo,
        categoryId,
      });
    },
    [updateHome, runOp],
  );

  const markNoteRead = useCallback(
    (note: NoteTarget) => {
      updateHome((old) => ({
        ...old,
        lastNote: {
          surah: note.surah,
          ayah: note.ayah,
          noteNo: note.noteNo,
          categoryId: null,
          text: note.text,
          updatedAt: new Date().toISOString(),
        },
      }));
      runOp("markNoteRead", { surah: note.surah, ayah: note.ayah, noteNo: note.noteNo });
    },
    [updateHome, runOp],
  );

  // ---- Categories ----
  const createCategory = useCallback(
    async (name: string): Promise<string | null> => {
      const tempId = -Date.now();
      updateHome((old) => ({ ...old, categories: [...old.categories, { id: tempId, name }] }));
      try {
        const category = await api.createCategory({ name });
        updateHome((old) => ({
          ...old,
          categories: old.categories.map((c) => (c.id === tempId ? category : c)),
        }));
        return null;
      } catch {
        // Offline: stays saved locally under its temporary id and syncs
        // when online (flush re-points everything filed under it).
        queueOp("createCategory", { name, tempId });
        return null;
      }
    },
    [updateHome],
  );

  const renameCategory = useCallback(
    async (id: number, name: string): Promise<string | null> => {
      // Local first, always.
      updateHome((old) => ({
        ...old,
        categories: old.categories.map((c) => (c.id === id ? { ...c, name } : c)),
      }));
      if (id < 0) {
        // Not synced yet: rename the queued creation itself, so it is
        // created online under the new name.
        renameQueuedCategory(id, name);
        return null;
      }
      try {
        await api.renameCategory({ id, name });
      } catch (e) {
        const message = e instanceof Error ? e.message : "";
        if (message.includes("আগেই")) return message;
        queueOp("renameCategory", { id, name });
      }
      return null;
    },
    [updateHome],
  );

  const deleteCategory = useCallback(
    (id: number) => {
      updateHome((old) => ({
        ...old,
        categories: old.categories.filter((c) => c.id !== id),
        savedNotes: old.savedNotes.map((n) =>
          n.categoryId === id ? { ...n, categoryId: null } : n,
        ),
        memorize: old.memorize.map((i) => (i.categoryId === id ? { ...i, categoryId: null } : i)),
      }));
      if (id > 0) runOp("deleteCategory", { id });
      else purgeQueuedCategory(id);
    },
    [updateHome, runOp],
  );

  // ---- মুখস্ত ----
  const toggleMemorize = useCallback(
    (surah: number, ayah: number, present: boolean, ayahEnd?: number) => {
      updateHome((old) => ({
        ...old,
        memorize: present
          ? old.memorize.filter((i) => !(i.surah === surah && i.ayah === ayah))
          : old.memorize.some((i) => i.surah === surah && i.ayah === ayah)
            ? old.memorize
            : [
                {
                  surah,
                  ayah,
                  ayahEnd: ayahEnd ?? ayah,
                  categoryId: null,
                  status: "learning" as const,
                  reps: 0,
                  lastPracticedAt: null,
                  updatedAt: new Date().toISOString(),
                },
                ...old.memorize,
              ],
      }));
      runOp(
        present ? "removeMemorize" : "addMemorize",
        present ? { surah, ayah } : { surah, ayah, ayahEnd: ayahEnd ?? ayah },
      );
    },
    [updateHome, runOp],
  );

  const restoreMemorize = useCallback(
    (item: MemorizeItem) => {
      updateHome((old) => ({
        ...old,
        memorize: old.memorize.some((i) => i.surah === item.surah && i.ayah === item.ayah)
          ? old.memorize
          : [item, ...old.memorize],
      }));
      runOp("addMemorize", {
        surah: item.surah,
        ayah: item.ayah,
        ayahEnd: item.ayahEnd,
        categoryId: item.categoryId,
      });
      if (item.status === "memorized") {
        runOp("updateMemorize", { surah: item.surah, ayah: item.ayah, status: item.status });
      }
    },
    [updateHome, runOp],
  );

  // Adopt a ready-made thematic category: create it as the user's own
  // category and file its ayahs into the memorization list under it.
  const adoptTheme = useCallback(
    async (
      name: string,
      refs: Array<{ surah: number; ayah: number; ayahEnd?: number }>,
    ): Promise<string | null> => {
      // Local first (works offline / logged out): the topic and its ayahs
      // are saved on this device under a temporary category id, queued,
      // and synced online when possible.
      const tempId = -Date.now();
      updateHome((old) => ({
        ...old,
        categories: old.categories.some((c) => c.name === name)
          ? old.categories
          : [...old.categories, { id: tempId, name }],
        memorize: [
          ...refs
            .filter(
              (r) => !old.memorize.some((i) => i.surah === r.surah && i.ayah === r.ayah),
            )
            .map((r) => ({
              surah: r.surah,
              ayah: r.ayah,
              ayahEnd: r.ayahEnd ?? r.ayah,
              categoryId: tempId,
              status: "learning" as const,
              reps: 0,
              lastPracticedAt: null,
              updatedAt: new Date().toISOString(),
            })),
          ...old.memorize.map((i) =>
            refs.some((r) => r.surah === i.surah && r.ayah === i.ayah)
              ? { ...i, categoryId: tempId }
              : i,
          ),
        ],
      }));
      queueOp("createCategory", { name, tempId });
      for (const r of refs) {
        queueOp("addMemorize", {
          surah: r.surah,
          ayah: r.ayah,
          ayahEnd: r.ayahEnd ?? r.ayah,
          categoryId: tempId,
        });
      }
      if (navigator.onLine) {
        void flushPending().then(() =>
          queryClient.invalidateQueries({ queryKey: ["home"] }),
        );
      }
      return null;
    },
    [updateHome, queryClient],
  );

  const setMemorizeCategory = useCallback(
    (item: MemorizeItem, categoryId: number | null) => {
      updateHome((old) => ({
        ...old,
        memorize: old.memorize.map((i) =>
          i.surah === item.surah && i.ayah === item.ayah ? { ...i, categoryId } : i,
        ),
      }));
      runOp("updateMemorize", { surah: item.surah, ayah: item.ayah, categoryId });
    },
    [updateHome, runOp],
  );

  const setMemorizeStatus = useCallback(
    (item: MemorizeItem, status: MemorizeItem["status"]) => {
      updateHome((old) => ({
        ...old,
        memorize: old.memorize.map((i) =>
          i.surah === item.surah && i.ayah === item.ayah ? { ...i, status } : i,
        ),
      }));
      runOp("updateMemorize", { surah: item.surah, ayah: item.ayah, status });
    },
    [updateHome, runOp],
  );

  const recordPractice = useCallback(
    (item: MemorizeItem, remembered: boolean) => {
      const now = new Date().toISOString();
      updateHome((old) => ({
        ...old,
        memorize: old.memorize.map((i) =>
          i.surah === item.surah && i.ayah === item.ayah
            ? {
                ...i,
                reps: i.reps + 1,
                status: remembered ? ("memorized" as const) : ("learning" as const),
                lastPracticedAt: now,
                updatedAt: now,
              }
            : i,
        ),
      }));
      runOp("recordPractice", { surah: item.surah, ayah: item.ayah, remembered });
    },
    [updateHome, runOp],
  );

  const openSurah = useCallback((n: number, ayah?: number) => {
    setOpenTarget({ surah: n, ayah: ayah ?? null, note: null });
    window.scrollTo({ top: 0 });
  }, []);
  const openNote = useCallback((note: NoteTarget) => {
    setOpenTarget({
      surah: note.surah,
      ayah: note.ayah,
      note: { ayah: note.ayah, noteNo: note.noteNo },
    });
    window.scrollTo({ top: 0 });
  }, []);
  // মেনুতে চাপ দিলে সেটিংস খোলা থাকলেও তা বন্ধ হয়ে সেই ট্যাবে যায়
  // (সেটিংস শিট মেনুর উপরে শেষ হয়, তাই মেনু চাপ দেওয়া যায়)।
  const navigate = useCallback((next: Tab) => {
    setShowSettings(false);
    setTab(next);
    window.scrollTo({ top: 0 });
  }, []);

  // ---- Local-first sync ----
  // Everything is saved on this device first; whenever the connection is
  // back (or the app returns to the foreground online), queued changes sync
  // to the logged-in account and fresh server state is pulled in.
  const syncNow = useCallback(async () => {
    await flushPending();
    await queryClient.invalidateQueries({ queryKey: ["home"] });
    if (pendingCount() > 0) throw new Error("sync incomplete");
  }, [queryClient]);

  useEffect(() => {
    if (!online) return;
    void flushPending().then(() =>
      queryClient.invalidateQueries({ queryKey: ["home"] }),
    );
  }, [online, queryClient]);

  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === "visible" && navigator.onLine) {
        void flushPending().then(() =>
          queryClient.invalidateQueries({ queryKey: ["home"] }),
        );
      }
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onVisible);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onVisible);
    };
  }, [queryClient]);

  // Re-check who is logged in (after logging in with Google).
  const recheckLogin = useCallback(async () => {
    await queryClient.invalidateQueries({ queryKey: ["home"] });
  }, [queryClient]);

  // Sign out of Google (Firebase Auth), then reload home as a guest.
  // Local data stays on this device; the account's synced data stays
  // in Firestore.
  const signOut = useCallback(async () => {
    await signOutUser();
    await queryClient.invalidateQueries({ queryKey: ["home"] });
  }, [queryClient]);

  // Data saved locally while not logged in (guest scope on this device).
  const guestHome = useMemo<Home | null>(() => {
    if (scope === "guest") return null;
    try {
      if (localStorage.getItem("qr1:guest:migratedTo") === scope) return null;
      const raw = localStorage.getItem("qr1:guest:home");
      return raw ? normalizeHome(JSON.parse(raw) as Home) : null;
    } catch {
      return null;
    }
    // Re-read when settings open / home changes so the offer stays current.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scope, showSettings, home]);
  const guestDataCount = guestHome
    ? guestHome.progress.length +
      Object.keys(guestHome.covered ?? {}).length +
      guestHome.savedNotes.length +
      guestHome.memorize.length +
      guestHome.categories.length
    : 0;

  // Move guest-local data into the logged-in account, only when the user
  // taps the button in Settings (never silently: a shared device's guest
  // data might be someone else's).
  const migrateGuestData = useCallback(async () => {
    if (!guestHome) return;
    const categoryMap = new Map<number, number>();
    for (const c of guestHome.categories) {
      const category = await api.createCategory({ name: c.name });
      categoryMap.set(c.id, category.id);
    }
    const mapCategory = (id: number | null) =>
      id !== null && categoryMap.has(id) ? (categoryMap.get(id) ?? null) : null;
    for (const p of guestHome.progress) {
      await api.restorePlace({ surah: p.surah, ayah: p.ayah, furthestAyah: p.furthestAyah });
      mirrorPlace(p.surah, p.ayah);
    }
    for (const [surah, ayah] of Object.entries(guestHome.covered ?? {})) {
      await api.setCovered({ surah: Number(surah), ayah });
      mirrorCovered(Number(surah), ayah);
    }
    for (const n of guestHome.savedNotes) {
      await api.saveNote({ surah: n.surah, ayah: n.ayah, noteNo: n.noteNo });
      const categoryId = mapCategory(n.categoryId);
      if (categoryId !== null) {
        await api.setNoteCategory({
          surah: n.surah,
          ayah: n.ayah,
          noteNo: n.noteNo,
          categoryId,
        });
      }
    }
    if (guestHome.lastNote) {
      await api.markNoteRead({
        surah: guestHome.lastNote.surah,
        ayah: guestHome.lastNote.ayah,
        noteNo: guestHome.lastNote.noteNo,
      });
    }
    for (const item of guestHome.memorize) {
      await api.addMemorize({
        surah: item.surah,
        ayah: item.ayah,
        ayahEnd: item.ayahEnd,
        categoryId: mapCategory(item.categoryId),
      });
      if (item.status === "memorized") {
        await api.updateMemorize({
          surah: item.surah,
          ayah: item.ayah,
          status: item.status,
        });
      }
    }
    try {
      const rawSettings = localStorage.getItem("qr1:guest:settings");
      if (rawSettings) {
        const guestSettings = JSON.parse(rawSettings) as Settings;
        await api.saveSettings(guestSettings);
        setLocalSettings(guestSettings);
        cacheSet("settings", guestSettings);
      }
      localStorage.setItem("qr1:guest:migratedTo", scopeRef.current);
    } catch {
      // Settings migration is best-effort; the data above already synced.
    }
    await queryClient.invalidateQueries({ queryKey: ["home"] });
  }, [guestHome, queryClient]);

  const syncInfo: SyncInfo = {
    scope,
    online,
    pending: pendingCount(),
    guestDataCount,
    onSyncNow: syncNow,
    onRecheckLogin: recheckLogin,
    onSignOut: signOut,
    onMigrateGuest: migrateGuestData,
  };

  // রঙ থিম: বাছাই করা রঙ থেকে পুরো প্যালেট (গাঢ় হলে ডার্কার, হালকা
  // হলে লাইটার)। গাঢ় হলে qr-minimal-dark ক্লাসটাও থাকে, যাতে
  // তাজভীদের রঙগুলো গভীর পৃষ্ঠার উপযোগী হালকা থাকে; ইনলাইন
  // ভ্যারিয়েবলগুলো ক্লাসের সাদা-কালো প্যালেটকে ছাপিয়ে যায়।
  const colorPalette =
    settings.theme === "minimal-color" ? minimalColorPalette(settings.minimalColor) : null;
  const themeClass = `${
    settings.theme === "dark"
      ? "qr-dark"
      : settings.theme === "light"
        ? ""
        : settings.theme === "minimal-dark"
          ? "qr-minimal qr-minimal-dark"
          : settings.theme === "minimal-light"
            ? "qr-minimal"
            : colorPalette
              ? colorPalette.dark
                ? "qr-minimal qr-minimal-dark"
                : "qr-minimal"
              : "qr-system"
  } qr-bn-${settings.bengaliFont} qr-ar-${settings.arabicFont} qr-tj-${settings.tajweedColorSet}`;
  const themeStyle: CSSProperties | undefined = colorPalette
    ? ({ ...colorPalette.vars, colorScheme: colorPalette.dark ? "dark" : "light" } as CSSProperties)
    : undefined;

  // Keep the browser chrome and the space chrome the same colour as
  // the page's top/bottom bars: the bars and the page behind them
  // share one header colour (BJI OMS style), so the status bar and
  // the area below the bottom nav never show a white/cream band.
  // The space root (Muse shell) gets the same colour — it is the
  // page behind the app there. Reads the resolved variables off
  // the themed root, so any theme change — light ↔ dark, the
  // system dark switch, a custom minimal colour — updates them too.
  // The status-bar style follows the header colour (the header is
  // what sits behind the status bar); the page colour-scheme
  // follows the background colour.
  useLayoutEffect(() => {
    const root = appRootRef.current;
    if (!root) return;
    const apply = () => {
      const cs = getComputedStyle(root);
      const bg = (cs.getPropertyValue("--bg") || "#f6efdc").trim();
      const header = (cs.getPropertyValue("--header") || "#07382a").trim();
      const spaceRoot = document.querySelector(
        ".hatch-space-root[data-hatch-space-root]",
      ) as HTMLElement | null;
      document.documentElement.style.backgroundColor = header;
      document.body.style.backgroundColor = header;
      if (spaceRoot) spaceRoot.style.backgroundColor = header;
      document.documentElement.style.colorScheme = cssColorIsDark(bg)
        ? "dark"
        : "light";
      let meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
      if (!meta) {
        meta = document.createElement("meta");
        meta.name = "theme-color";
        document.head.appendChild(meta);
      }
      meta.content = header;
      let sb = document.querySelector<HTMLMetaElement>(
        'meta[name="apple-mobile-web-app-status-bar-style"]',
      );
      if (!sb) {
        sb = document.createElement("meta");
        sb.name = "apple-mobile-web-app-status-bar-style";
        document.head.appendChild(sb);
      }
      sb.content = cssColorIsDark(header) ? "black-translucent" : "default";
    };
    apply();
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    mq.addEventListener("change", apply);
    return () => mq.removeEventListener("change", apply);
  }, [themeClass, themeStyle]);

  // স্ক্রিন অন রাখুন (Screen Wake Lock, ডিফল্ট চালু): অ্যাপ খোলা
  // থাকলে স্ক্রিন ডিম/লক হবে না। পেজ লুকালে ব্রাউজার লক ছেড়ে দেয়,
  // তাই আবার visible হলেই লক আবার ধরা হয়। সেটিংসে বন্ধ করলে
  // লক ছেড়ে দেওয়া হয়। যেই ব্রাউজারে API নেই, সেখানে চুপচাপ বাদ।
  useEffect(() => {
    if (!settings.keepScreenOn) return;
    let sentinel: { release: () => Promise<void> } | null = null;
    let cancelled = false;
    const acquire = async () => {
      try {
        const wakeLock = (
          navigator as Navigator & {
            wakeLock?: {
              request: (type: "screen") => Promise<{ release: () => Promise<void> }>;
            };
          }
        ).wakeLock;
        if (!wakeLock || document.visibilityState !== "visible") return;
        const next = await wakeLock.request("screen");
        if (cancelled) {
          await next.release().catch(() => undefined);
          return;
        }
        sentinel = next;
      } catch {
        // Denied / unsupported / not visible: reading continues as-is.
      }
    };
    const onVisibility = () => {
      if (document.visibilityState === "visible") void acquire();
    };
    void acquire();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", onVisibility);
      void sentinel?.release().catch(() => undefined);
      sentinel = null;
    };
  }, [settings.keepScreenOn]);

  // ---- পেছনে সব সূরা অটো-ডাউনলোড ----
  // Behind the scene everything downloads to the device — every
  // surah's text, tafsir/tika, tajweed, word meanings and mushaf
  // pages — so the whole app works offline, seamlessly. One surah at
  // a time (most recently read first), skipping complete ones,
  // resuming where it left off. Deleting downloads pauses it (the
  // reader's choice is respected); the অফলাইন page can resume it.
  const [autoPaused, setAutoPaused] = useState<boolean>(() => autoDownloadPaused());
  const [autoDl, setAutoDl] = useState<{ done: number; total: number } | null>(null);
  useEffect(() => {
    const onToggle = () => setAutoPaused(autoDownloadPaused());
    window.addEventListener("qr-auto-download", onToggle);
    return () => window.removeEventListener("qr-auto-download", onToggle);
  }, []);
  const homeRef = useRef<Home | undefined>(undefined);
  homeRef.current = home;
  const homeReady = !!home;
  useEffect(() => {
    if (!homeReady || !online || autoPaused) return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void (async () => {
        let metas: OfflineMeta[];
        try {
          metas = await loadOfflineMeta();
        } catch {
          return; // No IndexedDB here; the অফলাইন page explains.
        }
        if (cancelled) return;
        const complete = new Set(
          metas.filter((m) => m.complete).map((m) => m.number),
        );
        const snapshot = homeRef.current;
        if (!snapshot) return;
        // Progress timestamps are epoch ms from the server and ISO
        // strings from this app's own saves — both compare as ms.
        const toMs = (v: unknown) =>
          typeof v === "number" ? v : Date.parse(String(v)) || 0;
        const recentRank = new Map(
          [...snapshot.progress]
            .sort((a, b) => toMs(b.updatedAt) - toMs(a.updatedAt))
            .map((row, i) => [row.surah, i]),
        );
        const targets = snapshot.surahs
          .map((row) => row.number)
          .filter((n) => !complete.has(n))
          .sort(
            (a, b) =>
              (recentRank.get(a) ?? Number.MAX_SAFE_INTEGER) -
                (recentRank.get(b) ?? Number.MAX_SAFE_INTEGER) || a - b,
          );
        if (targets.length === 0) return;
        setAutoDl({ done: 0, total: targets.length });
        let done = 0;
        for (const n of targets) {
          if (cancelled || autoDownloadPaused() || !navigator.onLine) break;
          try {
            await downloadSurahOffline(n);
            markDownloaded(n, true);
          } catch {
            // One surah failing does not stop the rest; it is retried
            // on the next open / reconnect.
          }
          done += 1;
          if (!cancelled) setAutoDl({ done, total: targets.length });
          // Gentle pace: reading stays smooth, sources are not hammered.
          await new Promise((resolve) => window.setTimeout(resolve, 250));
        }
        if (!cancelled) setAutoDl(null);
      })();
    }, 2000);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      setAutoDl(null);
    };
  }, [homeReady, online, autoPaused]);

  let body: ReactNode;
  if (homeQuery.isPending && !home) {
    body = (
      <div className="flex min-h-full flex-col items-center justify-center gap-4 bg-[var(--bg)] px-6 text-center">
        <img src="./tafhim-bangla-logo-512.png" alt="" className="h-24 w-24 rounded-3xl shadow-lg" />
        <p className="font-semibold text-[var(--dim)]">Tafhim Bangla লোড হচ্ছে…</p>
      </div>
    );
  } else if (homeQuery.isError && !home) {
    body = (
      <div className="flex min-h-full flex-col items-center justify-center gap-3 bg-[var(--bg)] px-6 text-center">
        <img src="./tafhim-bangla-logo-512.png" alt="" className="h-24 w-24 rounded-3xl shadow-lg" />
        <p className="text-lg font-bold">লোড করা যায়নি</p>
        <p className="max-w-sm text-[var(--dim)]">
          প্রথমবার খুলতে ইন্টারনেট লাগবে। একবার খোলা সূরা পরে অফলাইনেও পড়া যাবে।
        </p>
        <button
          type="button"
          onClick={() => void homeQuery.refetch()}
          className="mt-2 rounded-full bg-[var(--accent)] px-6 py-2.5 font-bold text-[var(--on-accent)]"
        >
          আবার চেষ্টা করুন
        </button>
      </div>
    );
  } else if (home && openTarget !== null) {
    const meta = home.surahs.find((s) => s.number === openTarget.surah);
    body = meta ? (
      <Reader
        key={`${meta.number}-${openTarget.ayah ?? "resume"}-${openTarget.note?.noteNo ?? ""}`}
        surah={meta}
        surahs={home.surahs}
        initialAyah={openTarget.ayah}
        initialNote={openTarget.note}
        initialCovered={home.covered?.[meta.number] ?? null}
        initialCoveredAt={home.coveredUpdatedAt?.[meta.number] ?? null}
        settings={settings}
        sync={syncInfo}
        savedNotes={home.savedNotes.filter((n) => n.surah === meta.number)}
        memorizeItems={home.memorize.filter((i) => i.surah === meta.number)}
        placeHistory={home.placeHistory?.[meta.number] ?? []}
        hifzHistory={home.hifzHistory?.[meta.number] ?? []}
        navTab={tab}
        navTikaCount={home.savedNotes.length}
        navMemorizeCount={home.memorize.length}
        onNavigateTab={(next) => {
          setOpenTarget(null);
          navigate(next);
        }}
        onSettingsChange={changeSettings}
        onBack={() => {
          setOpenTarget(null);
          window.scrollTo({ top: 0 });
        }}
        onOpenSurah={openSurah}
        onPlaceSaved={onPlaceSaved}
        onCoverSaved={onCoverSaved}
        onToggleSaveNote={toggleSaveNote}
        onToggleMemorize={toggleMemorize}
        onNoteRead={markNoteRead}
        audioSurah={audio.surah}
        audioCurrentAyah={audio.surah === meta.number ? audio.currentAyah : null}
        audioPlaying={audio.status === "playing"}
        audioActive={audio.status !== "idle"}
        audioSpokenWord={audio.surah === meta.number ? audioSpokenWord : null}
        onPlayAyah={playAyah}
        onOpenAudio={() => openAudioForSurah(meta.number)}
      />
    ) : null;
  } else if (home) {
    const merged: Home = {
      ...home,
      progress: home.progress
        .map((p) =>
          localProgress[p.surah] !== undefined
            ? { ...p, ayah: localProgress[p.surah] ?? p.ayah }
            : p,
        )
        .filter((p) => p.ayah > 0),
    };
    body = (
      <>
        {tab === "read" && (
          <HomeView
            home={merged}
            online={online}
            canInstall={canInstall}
            onInstall={() => void install()}
            onOpenSurah={openSurah}
            onOpenSettings={() => setShowSettings(true)}
            barsVisible={barsVisible}
          />
        )}
        {tab === "tika" && (
          <TikaView
            home={merged}
            onOpenNote={openNote}
            onToggleSaveNote={toggleSaveNote}
            onSetNoteCategory={setNoteCategory}
            onNavigate={navigate}
            onOpenSettings={() => setShowSettings(true)}
          />
        )}
        {tab === "memorize" && (
          <MemorizeView
            home={merged}
            onOpenAyah={openSurah}
            onToggleMemorize={toggleMemorize}
            onRestoreMemorize={restoreMemorize}
            onSetMemorizeCategory={setMemorizeCategory}
            onSetMemorizeStatus={setMemorizeStatus}
            onRecordPractice={recordPractice}
            onNavigate={navigate}
            onOpenSettings={() => setShowSettings(true)}
          />
        )}
        {tab === "categories" && (
          <CategoriesView
            home={merged}
            onOpenNote={openNote}
            onOpenAyah={openSurah}
            onCreateCategory={createCategory}
            onAdoptTheme={adoptTheme}
            onAddMemorize={(surah, ayah, ayahEnd) => toggleMemorize(surah, ayah, false, ayahEnd)}
            onRenameCategory={renameCategory}
            onDeleteCategory={deleteCategory}
            onNavigate={navigate}
            onOpenSettings={() => setShowSettings(true)}
          />
        )}
        {tab === "tajweed" && (
          <TajweedView
            colorSet={settings.tajweedColorSet}
            onColorSetChange={(v) => changeSettings({ tajweedColorSet: v })}
            onOpenSettings={() => setShowSettings(true)}
          />
        )}
        {tab === "offline" && (
          <OfflineView
            surahs={merged.surahs}
            online={online}
            autoDl={autoDl}
            autoPaused={autoPaused}
            onOpenSurah={openSurah}
            onOpenSettings={() => setShowSettings(true)}
          />
        )}
        <BottomNav
          tab={tab}
          onNavigate={navigate}
          audioPlaying={audio.status === "playing"}
          audioActive={audio.status !== "idle"}
          onPlay={() => openAudioForSurah(merged.progress[0]?.surah ?? 1)}
          tikaCount={home.savedNotes.length}
          memorizeCount={home.memorize.length}
          shown={barsVisible || showSettings}
          elevated={showSettings}
        />
      </>
    );
  }

  return (
    <div ref={appRootRef} className={`${themeClass} h-full`} style={themeStyle}>
      {body}
      {/* তিলাওয়াতের অডিও এলিমেন্ট — একটাই, App-এর রুটে; ড্রাইভার
          effect (উপরে) এর src বদলায় আর চালায়। */}
      <audio ref={audioElRef} preload="none" aria-hidden="true" />
      <AudioPlayerBar
        audio={audio}
        surahName={audioSurahName}
        navShown={openTarget !== null ? !settings.arabicOnly : true}
        onToggle={toggleAudioPlay}
        onExpand={() => setAudio((s) => ({ ...s, panelOpen: true }))}
        onClose={stopAudio}
      />
      <AudioPlayerPanel
        open={audio.panelOpen}
        audio={audio}
        surahName={audioSurahName}
        totalAyahs={surahAyahCount(audio.surah)}
        reciter={settings.reciter}
        wordHighlight={settings.wordHighlight !== false}
        onClose={() => setAudio((s) => ({ ...s, panelOpen: false }))}
        onToggle={toggleAudioPlay}
        onRange={setAudioRange}
        onPlayMode={setAudioPlayMode}
        onRepeatMode={setAudioRepeatMode}
        onRepeatCount={setAudioRepeatCount}
        onReciter={(id) => changeSettings({ reciter: id })}
        onWordHighlight={(on) => changeSettings({ wordHighlight: on })}
        onRetry={retryAudio}
      />
      {showSettings && (
        <SettingsSheet
          settings={settings}
          sync={syncInfo}
          onChange={changeSettings}
          onClose={() => setShowSettings(false)}
        />
      )}
    </div>
  );
}
