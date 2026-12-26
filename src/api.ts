// Static API for the GitHub Pages build of Tafhim Bangla.
//
// Same call surface as the hosted app's server actions (single args object
// per action, same response shapes), so App.tsx and offlineDb.ts work
// unchanged. Content sources:
//   - Surah index: bundled data/surahs.json (fetched once at build time)
//   - Tafsir: bundled data/tafsir/<n>.json (same-origin static files —
//     tafheembangla.com sends no CORS headers, so it cannot be fetched
//     from a browser at runtime; the JSON was parsed with the hosted
//     app's own parser, see scripts/fetch-data.mjs)
//   - Arabic/translation/tajweed: AlQuran Cloud at runtime
//     (sends Access-Control-Allow-Origin: *)
//   - Word-by-word + mushaf pages: Quran.com API v4 at runtime (CORS *)
//   - Personal data (progress, saved notes, categories, memorize,
//     settings): Cloud Firestore, one document per signed-in user
//     (users/{uid}); guest data stays on-device only.
//
// LOCAL-FIRST: getHome never throws — when Firestore is unreachable it
// returns the on-device mirror (the same localStorage the client keeps),
// and writes reject so the client's existing queue/retry machinery
// (pendingOps / pendingPlaces / pendingClears) holds them and syncs when
// the connection returns. The app never shows a blank screen or a
// blocking error just because the database can't be reached.

import SURAH_INDEX from "../data/surahs.json";
import {
  authReady,
  getCurrentUser,
  readUserDoc,
  writeUserDocFields,
} from "./firebase";
import type { DocumentData } from "https://www.gstatic.com/firebasejs/13.4.0/firebase-firestore.js";
import {
  parseHifzHistory,
  parseTafsirHistory,
  pushHifzHistory,
  pushTafsirHistory,
  type HifzHistoryEntry,
  type PlaceHistoryEntry,
} from "./placeHistory";

// ---------- Types (same shapes as the hosted app) ----------

export interface SurahMeta {
  number: number;
  arabicName: string;
  englishName: string;
  englishMeaning: string;
  bengaliName: string;
  bengaliMeaning: string;
  ayahCount: number;
  revelation: string;
}

export interface ProgressRow {
  surah: number;
  ayah: number;
  furthestAyah: number;
  updatedAt: number;
}

export interface NoteRow {
  surah: number;
  ayah: number;
  noteNo: number;
  categoryId: number;
  text: string;
  updatedAt: number;
}

export interface CategoryRow {
  id: number;
  name: string;
}

export interface MemorizeRow {
  surah: number;
  ayah: number;
  ayahEnd: number;
  categoryId: number;
  status: "not-started" | "in-progress" | "completed";
  reps: number;
  lastPracticedAt: number | null;
  updatedAt: number;
}

export interface Settings {
  translation: "tafhim" | "bn" | "en" | "bn-en" | "none";
  arabicScale: number;
  theme: string;
  minimalColor: string;
  showAllTafsir: boolean;
  arabicOnly: boolean;
  tajweed: boolean;
  tajweedColorSet: "set1" | "set2";
  topBarLabels: boolean;
  bengaliFont: string;
  arabicFont: string;
  // ডিফল্ট ফন্ট বদলের এককালীন মাইগ্রেশন চিহ্ন (২৫ ডিসেম্বর ২০২৬) —
  // mergeSettings-এ দেখুন। পুরোনো সেভ করা সেটিংসে থাকে না।
  fontDefaultsVersion?: number;
  // তিলাওয়াতের কারি — Quran.com recitation id (৭ = মিশারি রাশিদ
  // আল-আফাসি, ডিফল্ট)। পুরোনো সেভ করা সেটিংসে না থাকলে ৭ ধরা হয়।
  reciter: number;
  // শব্দে শব্দে তিলাওয়াতে বাজছে শব্দটা হাইলাইট হবে কিনা — ডিফল্ট চালু।
  wordHighlight: boolean;
  // স্ক্রিন অন রাখুন (Screen Wake Lock) — ডিফল্ট চালু।
  keepScreenOn: boolean;
}

// তিলাওয়াতের কারি — Quran.com API v4 recitations (১২ জন)।
export const RECITERS: Array<{ id: number; name: string }> = [
  { id: 7, name: "মিশারি রাশিদ আল-আফাসি" },
  { id: 1, name: "আব্দুল বাসিত আব্দুস সামাদ — মুজাওয়াদ" },
  { id: 2, name: "আব্দুল বাসিত আব্দুস সামাদ — মুরাত্তাল" },
  { id: 3, name: "আব্দুর রহমান আস-সুদাইস" },
  { id: 4, name: "আবু বকর আশ-শাত্রি" },
  { id: 5, name: "হানি আর-রিফাই" },
  { id: 6, name: "মাহমুদ খলিল আল-হুসারি" },
  { id: 8, name: "মুহাম্মদ সিদ্দিক আল-মিনশাভি — মুজাওয়াদ" },
  { id: 9, name: "মুহাম্মদ সিদ্দিক আল-মিনশাভি — মুরাত্তাল" },
  { id: 10, name: "সাউদ আশ-শুরাইম" },
  { id: 11, name: "মুহাম্মদ আত-তাবলাভি" },
  { id: 12, name: "মাহমুদ খলিল আল-হুসারি — মুআল্লিম" },
];

export const RECITER_IDS = new Set(RECITERS.map((r) => r.id));

export interface HomeData {
  userScope: string;
  surahs: SurahMeta[];
  progress: ProgressRow[];
  // Up to 3 saved places per surah, newest first (see placeHistory.ts).
  // Tafsir mode saves ayah numbers, Hifz mode saves mushaf pages.
  placeHistory: Record<number, PlaceHistoryEntry[]>;
  hifzHistory: Record<number, HifzHistoryEntry[]>;
  // কভার — প্রতি সূরায় কতদূর পড়া হয়েছে (সূরা নম্বর → আয়াত), আর
  // প্রতিটি কভার কখন বসানো হয়েছে (ms epoch), যাতে নতুন ফোর্স-করা
  // কভারকে পুরোনো মান কখনো উল্টে না দেয়।
  covered: Record<number, number>;
  coveredUpdatedAt: Record<number, number>;
  savedNotes: NoteRow[];
  lastNote: NoteRow | null;
  categories: CategoryRow[];
  memorize: MemorizeRow[];
  settings: Settings;
}

export interface SurahAyah {
  number: number;
  arabic: string;
  bengali: string;
  english: string;
  juz: number;
  page: number;
  sajda: boolean;
}

export interface SurahData {
  meta: SurahMeta;
  bismillah: string | null;
  ayahs: SurahAyah[];
  savedAyah: number | null;
  furthestAyah: number | null;
  // কভার — এই সূরায় কতদূর পড়া হয়েছে, আর কখন বসানো হয়েছে।
  coveredAyah: number | null;
  coveredUpdatedAt: number | null;
}

export interface TafsirData {
  intro: string | null;
  ayahs: {
    number: number;
    translation: string;
    notes: { noteNo: number; text: string }[];
  }[];
}

export interface TajweedData {
  ayahs: { number: number; text: string }[];
}

export interface WordMeaningsData {
  ayahs: {
    number: number;
    words: {
      arabic: string;
      meaning: string;
      transliteration: string;
      audio: string;
    }[];
  }[];
}

export interface MushafPagesData {
  ayahs: { number: number; page: number; juz: number }[];
}

// প্রতি আয়াতের তিলাওয়াত অডিও — Quran.com API v4, প্রতি আয়াতে আলাদা
// MP3 (audio.qurancdn.com)। অডিও স্ট্রিম হয়, ডাউনলোড হয় না।
export interface AyahAudioData {
  ayahs: { number: number; audio: string }[];
}

export interface MushafPageStartData {
  page: number;
  surah: number;
  ayah: number;
  juz: number;
}

export const DEFAULT_SETTINGS: Settings = {
  translation: "tafhim",
  arabicScale: 1,
  theme: "system",
  minimalColor: "#0b5a3c",
  showAllTafsir: false,
  arabicOnly: false,
  tajweed: true,
  tajweedColorSet: "set1",
  topBarLabels: true,
  bengaliFont: "anek",
  arabicFont: "scheherazade",
  reciter: 7,
  wordHighlight: true,
  keepScreenOn: true,
};

export type ApiResponse<Api, Action extends keyof Api> = Awaited<
  ReturnType<Api[Action]>
>;
export type ApiRequest<Api, Action extends keyof Api> = Parameters<
  Api[Action]
>[0];

// ---------- Small helpers ----------

const ALQURAN = "https://api.alquran.cloud/v1";
const QURANCOM = "https://api.quran.com/api/v4";

async function fetchJson(url: string, timeoutMs = 20000): Promise<unknown> {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`Failed to load ${url}: ${res.status}`);
  return res.json();
}

function metaFor(n: number): SurahMeta {
  const meta = (SURAH_INDEX as SurahMeta[]).find((s) => s.number === n);
  if (!meta) throw new Error(`সূরা ${n} পাওয়া যায়নি`);
  return meta;
}

// Bismillah lift-out, exactly like the hosted app's loadSurah: ayah 1 of
// every surah except 1 and 9 carries the Bismillah as its first 4 tokens.
// The check is diacritic-insensitive: the Uthmani text from AlQuran Cloud
// writes the sukun as ۡ (U+06E1, not ْ U+0652), the final yeh as ی
// (U+06CC, not ي U+064A), and orders shadda/fatha differently, so a
// literal string check against "سْمِ"/"رَّحِيم" fails on the live data.
function stripArabicDiacritics(s: string): string {
  return s
    .replace(/ٱ/g, "ا") // aleph wasla -> alef
    .replace(/ی/g, "ي") // farsi yeh -> yeh
    .replace(/ۡ/g, "ْ") // uthmani sukun variant -> sukun
    .replace(/[ً-ٰٓـ]/g, ""); // strip tashkeel + tatweel
}
function splitBismillah(surah: number, text: string): { bismillah: string | null; text: string } {
  if (surah === 1 || surah === 9) return { bismillah: null, text };
  const tokens = text.split(" ");
  const [t0 = "", , , t3 = ""] = tokens;
  if (
    tokens.length > 4 &&
    stripArabicDiacritics(t0).includes("بسم") &&
    stripArabicDiacritics(t3).includes("الرحيم")
  ) {
    return { bismillah: tokens.slice(0, 4).join(" "), text: tokens.slice(4).join(" ") };
  }
  return { bismillah: null, text };
}

// ---------- Personal state (Firestore + on-device mirror) ----------

interface UserState {
  progress: Record<number, { ayah: number; furthestAyah: number; updatedAt: number }>;
  placeHistory: Record<number, PlaceHistoryEntry[]>;
  hifzHistory: Record<number, HifzHistoryEntry[]>;
  // কভার (সূরা নম্বর → আয়াত) আর প্রতিটি কভার কখন বসানো হয়েছে।
  covered: Record<number, number>;
  coveredUpdatedAt: Record<number, number>;
  savedNotes: NoteRow[];
  lastNote: NoteRow | null;
  categories: CategoryRow[];
  memorize: MemorizeRow[];
  settings: Settings;
}

function emptyState(): UserState {
  return {
    progress: {},
    placeHistory: {},
    hifzHistory: {},
    covered: {},
    coveredUpdatedAt: {},
    savedNotes: [],
    lastNote: null,
    categories: [],
    memorize: [],
    settings: { ...DEFAULT_SETTINGS },
  };
}

function normalizeState(data: DocumentData | null): UserState {
  const s = emptyState();
  if (!data) return s;
  if (data.progress && typeof data.progress === "object") {
    for (const [k, v] of Object.entries(data.progress)) {
      const n = Number(k);
      const row = v as { ayah?: number; furthestAyah?: number; updatedAt?: number };
      if (Number.isFinite(n) && typeof row?.ayah === "number") {
        s.progress[n] = {
          ayah: row.ayah,
          furthestAyah: typeof row.furthestAyah === "number" ? row.furthestAyah : row.ayah,
          updatedAt: typeof row.updatedAt === "number" ? row.updatedAt : 0,
        };
      }
    }
  }
  // Reading-place histories (up to 3 per surah, newest first). Old
  // documents predate the feature: the existing single saved place
  // becomes the first history entry, so nothing is lost on upgrade.
  if (data.placeHistory && typeof data.placeHistory === "object") {
    for (const [k, v] of Object.entries(data.placeHistory)) {
      const n = Number(k);
      if (!Number.isFinite(n)) continue;
      const list = parseTafsirHistory(v);
      if (list.length > 0) s.placeHistory[n] = list;
    }
  }
  for (const [n, row] of Object.entries(s.progress)) {
    const surah = Number(n);
    if (row.ayah > 0 && !s.placeHistory[surah]) {
      s.placeHistory[surah] = [{ ayah: row.ayah, updatedAt: row.updatedAt }];
    }
  }
  if (data.hifzHistory && typeof data.hifzHistory === "object") {
    for (const [k, v] of Object.entries(data.hifzHistory)) {
      const n = Number(k);
      if (!Number.isFinite(n)) continue;
      const list = parseHifzHistory(v);
      if (list.length > 0) s.hifzHistory[n] = list;
    }
  }
  // কভার: সূরা নম্বর → আয়াত, সঙ্গে প্রতিটি কভার কখন বসানো হয়েছে।
  if (data.covered && typeof data.covered === "object") {
    const at = (data.coveredUpdatedAt && typeof data.coveredUpdatedAt === "object"
      ? data.coveredUpdatedAt
      : {}) as Record<string, unknown>;
    for (const [k, v] of Object.entries(data.covered)) {
      const n = Number(k);
      if (!Number.isFinite(n) || typeof v !== "number" || v <= 0) continue;
      s.covered[n] = v;
      const t = at[k];
      s.coveredUpdatedAt[n] = typeof t === "number" ? t : 0;
    }
  }
  if (Array.isArray(data.savedNotes)) {
    s.savedNotes = data.savedNotes.filter(
      (n): n is NoteRow =>
        n && typeof n.surah === "number" && typeof n.noteNo === "number",
    );
  }
  if (data.lastNote && typeof data.lastNote.surah === "number") {
    s.lastNote = data.lastNote as NoteRow;
  }
  if (Array.isArray(data.categories)) {
    s.categories = data.categories.filter(
      (c): c is CategoryRow => c && typeof c.id === "number" && typeof c.name === "string",
    );
  }
  if (Array.isArray(data.memorize)) {
    s.memorize = data.memorize.filter(
      (m): m is MemorizeRow => m && typeof m.surah === "number" && typeof m.ayah === "number",
    );
  }
  if (data.settings && typeof data.settings === "object") {
    s.settings = { ...DEFAULT_SETTINGS, ...(data.settings as Partial<Settings>) };
    s.settings.arabicScale = Math.min(1.8, Math.max(0.7, Number(s.settings.arabicScale) || 1));
  }
  return s;
}

// On-device mirror: the same localStorage keys the client itself uses
// (qr1:<scope>:home). Written by the client after every successful home
// load, so it is the freshest local copy of the personal data.
function readMirrorState(scope: string): UserState {
  try {
    const raw = localStorage.getItem(`qr1:${scope}:home`);
    if (!raw) return emptyState();
    const home = JSON.parse(raw) as HomeData;
    const s = emptyState();
    for (const p of home.progress ?? []) {
      s.progress[p.surah] = { ayah: p.ayah, furthestAyah: p.furthestAyah, updatedAt: p.updatedAt };
    }
    // Histories ride on the mirror; old mirrors predate them, so seed
    // the tafsir history from the single saved place (same as Firestore).
    if (home.placeHistory && typeof home.placeHistory === "object") {
      for (const [k, v] of Object.entries(home.placeHistory)) {
        const n = Number(k);
        if (!Number.isFinite(n)) continue;
        const list = parseTafsirHistory(v);
        if (list.length > 0) s.placeHistory[n] = list;
      }
    }
    for (const [n, row] of Object.entries(s.progress)) {
      const surah = Number(n);
      if (row.ayah > 0 && !s.placeHistory[surah]) {
        s.placeHistory[surah] = [{ ayah: row.ayah, updatedAt: row.updatedAt }];
      }
    }
    if (home.hifzHistory && typeof home.hifzHistory === "object") {
      for (const [k, v] of Object.entries(home.hifzHistory)) {
        const n = Number(k);
        if (!Number.isFinite(n)) continue;
        const list = parseHifzHistory(v);
        if (list.length > 0) s.hifzHistory[n] = list;
      }
    }
    // কভার rides on the mirror the same way (সূরা নম্বর → আয়াত,
    // সঙ্গে কখন বসানো হয়েছে)।
    if (home.covered && typeof home.covered === "object") {
      for (const [k, v] of Object.entries(home.covered)) {
        const n = Number(k);
        if (!Number.isFinite(n) || typeof v !== "number" || v <= 0) continue;
        s.covered[n] = v;
        const t = home.coveredUpdatedAt?.[n];
        s.coveredUpdatedAt[n] = typeof t === "number" ? t : 0;
      }
    }
    // A bogus entry (e.g. null) in the on-device mirror must never crash
    // a tab: the same shape guards as normalizeState (Firestore) apply.
    s.savedNotes = (home.savedNotes ?? []).filter(
      (n): n is NoteRow => n && typeof n.surah === "number" && typeof n.noteNo === "number",
    );
    s.lastNote =
      home.lastNote && typeof home.lastNote.surah === "number" && typeof home.lastNote.noteNo === "number"
        ? home.lastNote
        : null;
    s.categories = (home.categories ?? []).filter(
      (c): c is CategoryRow => c && typeof c.id === "number" && typeof c.name === "string",
    );
    s.memorize = (home.memorize ?? []).filter(
      (m): m is MemorizeRow => m && typeof m.surah === "number" && typeof m.ayah === "number",
    );
    s.settings = { ...DEFAULT_SETTINGS, ...(home.settings ?? {}) };
    return s;
  } catch {
    return emptyState();
  }
}

// Scope: the signed-in user's uid, or "guest" when logged out.
async function currentScope(): Promise<string> {
  await authReady();
  return getCurrentUser()?.uid ?? "guest";
}

function isGuest(scope: string): boolean {
  return scope === "guest";
}

// Load personal state: Firestore when reachable, on-device mirror when not.
async function loadState(scope: string): Promise<UserState> {
  if (isGuest(scope)) return readMirrorState("guest");
  try {
    const data = await readUserDoc(scope);
    return normalizeState(data);
  } catch {
    return readMirrorState(scope);
  }
}

// Persist a mutated state to Firestore. Throws on failure so the client's
// queue/retry machinery holds the change and syncs it later.
async function saveState(scope: string, state: UserState): Promise<void> {
  await writeUserDocFields(scope, {
    progress: state.progress,
    placeHistory: state.placeHistory,
    hifzHistory: state.hifzHistory,
    covered: state.covered,
    coveredUpdatedAt: state.coveredUpdatedAt,
    savedNotes: state.savedNotes,
    lastNote: state.lastNote,
    categories: state.categories,
    memorize: state.memorize,
    settings: state.settings,
  });
}

async function mutateState<T>(
  scope: string,
  fn: (state: UserState) => T,
): Promise<T> {
  const state = await loadState(scope);
  const result = fn(state);
  await saveState(scope, state);
  return result;
}

function toHome(scope: string, state: UserState): HomeData {
  const progress = Object.entries(state.progress)
    .map(([k, v]) => ({
      surah: Number(k),
      ayah: v.ayah,
      furthestAyah: v.furthestAyah,
      updatedAt: v.updatedAt,
    }))
    .sort((a, b) => b.updatedAt - a.updatedAt);
  return {
    userScope: scope,
    surahs: SURAH_INDEX as SurahMeta[],
    progress,
    placeHistory: state.placeHistory,
    hifzHistory: state.hifzHistory,
    covered: state.covered,
    coveredUpdatedAt: state.coveredUpdatedAt,
    savedNotes: state.savedNotes,
    lastNote: state.lastNote,
    categories: state.categories,
    memorize: state.memorize,
    settings: state.settings,
  };
}

// ---------- Bundled tafsir (same-origin JSON) ----------

const tafsirCache = new Map<number, TafsirData>();

async function loadTafsirJson(surah: number): Promise<TafsirData> {
  const cached = tafsirCache.get(surah);
  if (cached) return cached;
  const url = new URL(`../data/tafsir/${surah}.json`, import.meta.url).toString();
  const data = (await fetchJson(url)) as TafsirData & { arabicRestored?: boolean };
  const parsed: TafsirData = { intro: data.intro ?? null, ayahs: data.ayahs ?? [] };
  tafsirCache.set(surah, parsed);
  return parsed;
}

// Same semantics as the hosted app's findNoteText: exact ayah first, then
// any ayah in the surah, then any note whose number matches.
async function findNoteText(
  surah: number,
  ayah: number,
  noteNo: number,
): Promise<string | null> {
  const tafsir = await loadTafsirJson(surah);
  const exact = tafsir.ayahs.find((a) => a.number === ayah);
  const note =
    exact?.notes.find((n) => n.noteNo === noteNo) ??
    tafsir.ayahs.flatMap((a) => a.notes).find((n) => n.noteNo === noteNo);
  return note?.text ?? null;
}

function checkedCategoryId(state: UserState, categoryId: number): number {
  if (categoryId !== 0 && !state.categories.some((c) => c.id === categoryId)) {
    throw new Error("টপিকটি পাওয়া যায়নি");
  }
  return categoryId;
}

// Record a tafsir-mode place: the current place becomes the ayah, and
// the per-surah history gains the entry when it is far enough from the
// last one (see placeHistory.ts). The first save for a surah with an
// older single place seeds the history with that place.
function recordTafsirPlace(
  state: UserState,
  surah: number,
  ayah: number,
): { surah: number; ayah: number; furthestAyah: number } {
  const prev = state.progress[surah];
  const furthestAyah = Math.max(prev?.furthestAyah ?? 0, ayah);
  const now = Date.now();
  state.progress[surah] = { ayah, furthestAyah, updatedAt: now };
  const seed: PlaceHistoryEntry[] =
    prev && prev.ayah > 0 ? [{ ayah: prev.ayah, updatedAt: prev.updatedAt }] : [];
  state.placeHistory[surah] = pushTafsirHistory(
    state.placeHistory[surah] ?? seed,
    ayah,
    now,
  );
  return { surah, ayah, furthestAyah };
}

// ---------- The API ----------

export const api = {
  async getHome(): Promise<HomeData> {
    // NEVER throws: Firestore when reachable, on-device mirror when not.
    const scope = await currentScope();
    try {
      if (!isGuest(scope)) {
        const data = await readUserDoc(scope);
        return toHome(scope, normalizeState(data));
      }
    } catch {
      // Firestore unreachable — fall through to the mirror below.
    }
    return toHome(scope, readMirrorState(scope));
  },

  async getSurah(args: { surah: number }): Promise<SurahData> {
    const meta = metaFor(args.surah);
    const [uthmani, bengali, english] = await Promise.all([
      fetchJson(`${ALQURAN}/surah/${args.surah}`),
      fetchJson(`${ALQURAN}/surah/${args.surah}/bn.bengali`),
      fetchJson(`${ALQURAN}/surah/${args.surah}/en.sahih`),
    ]);
    const uAyahs = (uthmani as { data: { ayahs: { numberInSurah: number; text: string; juz: number; page: number; sajda: unknown }[] } }).data.ayahs;
    const bAyahs = (bengali as { data: { ayahs: { text: string }[] } }).data.ayahs;
    const eAyahs = (english as { data: { ayahs: { text: string }[] } }).data.ayahs;
    const scope = await currentScope();
    const state = await loadState(scope);
    const saved = state.progress[args.surah];
    let bismillah: string | null = null;
    const ayahs: SurahAyah[] = uAyahs.map((a, i) => {
      const { bismillah: b, text } =
        a.numberInSurah === 1 ? splitBismillah(args.surah, a.text) : { bismillah: null, text: a.text };
      if (b) bismillah = b;
      return {
        number: a.numberInSurah,
        arabic: text,
        bengali: bAyahs[i]?.text ?? "",
        english: eAyahs[i]?.text ?? "",
        juz: a.juz,
        page: a.page,
        sajda: a.sajda !== false,
      };
    });
    return {
      meta,
      bismillah,
      ayahs,
      savedAyah: saved?.ayah ?? null,
      furthestAyah: saved?.furthestAyah ?? null,
      coveredAyah: state.covered[args.surah] ?? null,
      coveredUpdatedAt: state.coveredUpdatedAt[args.surah] ?? null,
    };
  },

  async getTafsir(args: { surah: number }): Promise<TafsirData> {
    metaFor(args.surah);
    return loadTafsirJson(args.surah);
  },

  async getTajweed(args: { surah: number }): Promise<TajweedData> {
    const raw = (await fetchJson(`${ALQURAN}/surah/${args.surah}/quran-tajweed`)) as {
      data: { ayahs: { numberInSurah: number; text: string }[] };
    };
    return {
      ayahs: raw.data.ayahs.map((a) => ({ number: a.numberInSurah, text: a.text })),
    };
  },

  async getWordMeanings(args: { surah: number }): Promise<WordMeaningsData> {
    const raw = (await fetchJson(
      `${QURANCOM}/verses/by_chapter/${args.surah}?language=bn&words=true&word_fields=text_uthmani,translation,transliteration,audio_url&per_page=300&fields=text_uthmani`,
    )) as {
      verses: {
        verse_number: number;
        words: {
          char_type_name?: string;
          text_uthmani?: string;
          translation?: { text?: string };
          transliteration?: { text?: string };
          audio_url?: string;
        }[];
      }[];
    };
    return {
      ayahs: (raw.verses ?? []).map((v) => ({
        number: v.verse_number,
        // Quran.com appends one "end" token per ayah (the ayah-end number,
        // e.g. '١' with translation '(১)') — it is not a word. Counting it
        // made words.length exceed the displayed word count by one on every
        // ayah, so ClickableArabic's exact-match gate disabled all taps.
        words: (v.words ?? [])
          .filter((w) => w.char_type_name === "word")
          .map((w) => ({
          arabic: w.text_uthmani ?? "",
          meaning: w.translation?.text ?? "",
          transliteration: w.transliteration?.text ?? "",
          audio: w.audio_url ? `https://audio.qurancdn.com/${w.audio_url}` : "",
        })),
      })),
    };
  },

  async getAyahAudio(args: { surah: number; reciter: number }): Promise<AyahAudioData> {
    const raw = (await fetchJson(
      `${QURANCOM}/verses/by_chapter/${args.surah}?audio=${args.reciter}&fields=text_uthmani&per_page=300`,
    )) as {
      verses: {
        verse_number: number;
        audio?: { url?: string };
      }[];
    };
    return {
      ayahs: (raw.verses ?? []).map((v) => ({
        number: v.verse_number,
        audio: v.audio?.url ? `https://audio.qurancdn.com/${v.audio.url}` : "",
      })),
    };
  },

  async getMushafPages(args: { surah: number }): Promise<MushafPagesData> {
    const raw = (await fetchJson(
      `${QURANCOM}/verses/by_chapter/${args.surah}?per_page=300&fields=page_number,juz_number`,
    )) as {
      verses: { verse_number: number; page_number: number; juz_number: number }[];
    };
    return {
      ayahs: (raw.verses ?? []).map((v) => ({
        number: v.verse_number,
        page: v.page_number,
        juz: v.juz_number,
      })),
    };
  },

  async getMushafPageStart(args: { page: number }): Promise<MushafPageStartData> {
    const raw = (await fetchJson(
      `${QURANCOM}/verses/by_page/${args.page}?per_page=50`,
    )) as {
      verses: { verse_key: string; verse_number: number; juz_number: number }[];
    };
    const first = raw.verses?.[0];
    if (!first) throw new Error(`পৃষ্ঠা ${args.page} পাওয়া যায়নি`);
    // verse_key is "surah:ayah", e.g. "2:255".
    return {
      page: args.page,
      surah: Number(first.verse_key.split(":")[0]),
      ayah: first.verse_number,
      juz: first.juz_number,
    };
  },

  async savePlace(args: { surah: number; ayah: number }): Promise<{
    surah: number;
    ayah: number;
    furthestAyah: number;
  }> {
    const meta = metaFor(args.surah);
    const ayah = Math.min(Math.max(1, args.ayah), meta.ayahCount);
    const scope = await currentScope();
    if (isGuest(scope)) return { surah: args.surah, ayah, furthestAyah: ayah };
    return mutateState(scope, (state) => recordTafsirPlace(state, args.surah, ayah));
  },

  // কভার বসানো: ঠিক ওই আয়াতেই — সামনে অটো-অ্যাডভান্স হোক বা
  // পেছনে ফোর্স ট্যাপ। লাস্ট-রিডের হিসাব এতে বদলায় না। Guest-এ
  // শুধু echo — কভারটা App-এর on-device mirror-এ থাকে, savePlace-এর
  // guest পথের মতোই।
  async setCovered(args: { surah: number; ayah: number }): Promise<{
    surah: number;
    coveredAyah: number;
  }> {
    const meta = metaFor(args.surah);
    const ayah = Math.min(Math.max(1, args.ayah), meta.ayahCount);
    const scope = await currentScope();
    if (isGuest(scope)) return { surah: args.surah, coveredAyah: ayah };
    return mutateState(scope, (state) => {
      state.covered[args.surah] = ayah;
      state.coveredUpdatedAt[args.surah] = Date.now();
      return { surah: args.surah, coveredAyah: ayah };
    });
  },

  // Hifz-mode place: the mushaf page (+ its first ayah, so the page can
  // be reopened exactly). The shared progress row still tracks the ayah
  // — Hifz resume opens the page containing it — and the Hifz history
  // (separate from the tafsir history) gains the page.
  async saveHifzPlace(args: { surah: number; page: number; ayah: number }): Promise<{
    surah: number;
    page: number;
    ayah: number;
    furthestAyah: number;
  }> {
    const meta = metaFor(args.surah);
    const ayah = Math.min(Math.max(1, args.ayah), meta.ayahCount);
    const page = Math.max(1, args.page);
    const scope = await currentScope();
    if (isGuest(scope)) return { surah: args.surah, page, ayah, furthestAyah: ayah };
    return mutateState(scope, (state) => {
      const prev = state.progress[args.surah];
      const furthestAyah = Math.max(prev?.furthestAyah ?? 0, ayah);
      const now = Date.now();
      state.progress[args.surah] = { ayah, furthestAyah, updatedAt: now };
      state.hifzHistory[args.surah] = pushHifzHistory(
        state.hifzHistory[args.surah] ?? [],
        page,
        ayah,
        now,
      );
      return { surah: args.surah, page, ayah, furthestAyah };
    });
  },

  async restorePlace(args: { surah: number; ayah: number }): Promise<{
    surah: number;
    ayah: number;
    furthestAyah: number;
  }> {
    const meta = metaFor(args.surah);
    const ayah = Math.min(Math.max(1, args.ayah), meta.ayahCount);
    const scope = await currentScope();
    if (isGuest(scope)) return { surah: args.surah, ayah, furthestAyah: ayah };
    return mutateState(scope, (state) => recordTafsirPlace(state, args.surah, ayah));
  },

  async clearPlace(args: { surah: number }): Promise<{ ok: true }> {
    metaFor(args.surah);
    const scope = await currentScope();
    if (isGuest(scope)) return { ok: true };
    await mutateState(scope, (state) => {
      delete state.progress[args.surah];
      // Starting a surah over clears both modes' histories with it —
      // and the cover too (the one explicit way the cover resets).
      delete state.placeHistory[args.surah];
      delete state.hifzHistory[args.surah];
      delete state.covered[args.surah];
      delete state.coveredUpdatedAt[args.surah];
      return { ok: true as const };
    });
    return { ok: true };
  },

  async saveNote(args: {
    surah: number;
    ayah: number;
    noteNo: number;
    categoryId: number;
  }): Promise<NoteRow> {
    metaFor(args.surah);
    const scope = await currentScope();
    const text = await findNoteText(args.surah, args.ayah, args.noteNo);
    if (!text) throw new Error("টীকাটি পাওয়া যায়নি");
    if (isGuest(scope)) {
      return {
        surah: args.surah,
        ayah: args.ayah,
        noteNo: args.noteNo,
        categoryId: args.categoryId,
        text,
        updatedAt: Date.now(),
      };
    }
    return mutateState(scope, (state) => {
      const existing = state.savedNotes.find(
        (n) => n.surah === args.surah && n.ayah === args.ayah && n.noteNo === args.noteNo,
      );
      if (existing) return existing;
      const note: NoteRow = {
        surah: args.surah,
        ayah: args.ayah,
        noteNo: args.noteNo,
        categoryId: checkedCategoryId(state, args.categoryId),
        text,
        updatedAt: Date.now(),
      };
      state.savedNotes = [note, ...state.savedNotes];
      state.lastNote = note;
      return note;
    });
  },

  async removeSavedNote(args: {
    surah: number;
    ayah: number;
    noteNo: number;
  }): Promise<{ ok: true }> {
    const scope = await currentScope();
    if (isGuest(scope)) return { ok: true };
    await mutateState(scope, (state) => {
      state.savedNotes = state.savedNotes.filter(
        (n) => !(n.surah === args.surah && n.ayah === args.ayah && n.noteNo === args.noteNo),
      );
      if (
        state.lastNote &&
        state.lastNote.surah === args.surah &&
        state.lastNote.ayah === args.ayah &&
        state.lastNote.noteNo === args.noteNo
      ) {
        state.lastNote = state.savedNotes[0] ?? null;
      }
      return { ok: true as const };
    });
    return { ok: true };
  },

  async markNoteRead(args: {
    surah: number;
    ayah: number;
    noteNo: number;
  }): Promise<{ ok: true }> {
    const scope = await currentScope();
    if (isGuest(scope)) return { ok: true };
    await mutateState(scope, (state) => {
      const note = state.savedNotes.find(
        (n) => n.surah === args.surah && n.ayah === args.ayah && n.noteNo === args.noteNo,
      );
      if (note) {
        state.savedNotes = state.savedNotes.filter(
          (n) => !(n.surah === args.surah && n.ayah === args.ayah && n.noteNo === args.noteNo),
        );
        if (
          state.lastNote &&
          state.lastNote.surah === args.surah &&
          state.lastNote.ayah === args.ayah &&
          state.lastNote.noteNo === args.noteNo
        ) {
          state.lastNote = state.savedNotes[0] ?? null;
        }
      }
      return { ok: true as const };
    });
    return { ok: true };
  },

  async setNoteCategory(args: {
    surah: number;
    ayah: number;
    noteNo: number;
    categoryId: number;
  }): Promise<{ ok: true }> {
    const scope = await currentScope();
    if (isGuest(scope)) return { ok: true };
    await mutateState(scope, (state) => {
      const note = state.savedNotes.find(
        (n) => n.surah === args.surah && n.ayah === args.ayah && n.noteNo === args.noteNo,
      );
      if (note) note.categoryId = checkedCategoryId(state, args.categoryId);
      return { ok: true as const };
    });
    return { ok: true };
  },

  async createCategory(args: {
    name: string;
    tempId?: number;
  }): Promise<CategoryRow> {
    const name = args.name.trim();
    if (!name) throw new Error("টপিকের নাম দিন");
    const scope = await currentScope();
    if (isGuest(scope)) {
      // Guest ids are negative hashes of the name, exactly like the
      // hosted app's guest path — the client remaps temp ids on sync.
      let hash = 0;
      for (let i = 0; i < name.length; i++) {
        hash = (hash * 31 + name.charCodeAt(i)) >>> 0;
      }
      return { id: -(hash + 1), name };
    }
    return mutateState(scope, (state) => {
      const id = Math.max(0, ...state.categories.map((c) => c.id)) + 1;
      const category = { id, name };
      state.categories = [...state.categories, category];
      return category;
    });
  },

  async renameCategory(args: { id: number; name: string }): Promise<{ ok: true }> {
    const name = args.name.trim();
    if (!name) throw new Error("টপিকের নাম দিন");
    const scope = await currentScope();
    if (isGuest(scope)) return { ok: true };
    await mutateState(scope, (state) => {
      const category = state.categories.find((c) => c.id === args.id);
      if (category) category.name = name;
      return { ok: true as const };
    });
    return { ok: true };
  },

  async deleteCategory(args: { id: number }): Promise<{ ok: true }> {
    const scope = await currentScope();
    if (isGuest(scope)) return { ok: true };
    await mutateState(scope, (state) => {
      state.categories = state.categories.filter((c) => c.id !== args.id);
      for (const note of state.savedNotes) {
        if (note.categoryId === args.id) note.categoryId = 0;
      }
      for (const m of state.memorize) {
        if (m.categoryId === args.id) m.categoryId = 0;
      }
      return { ok: true as const };
    });
    return { ok: true };
  },

  async addMemorize(args: {
    surah: number;
    ayah: number;
    ayahEnd: number;
    categoryId: number;
  }): Promise<MemorizeRow> {
    const meta = metaFor(args.surah);
    const ayah = Math.min(Math.max(1, args.ayah), meta.ayahCount);
    const ayahEnd = Math.min(Math.max(ayah, args.ayahEnd), meta.ayahCount);
    const scope = await currentScope();
    if (isGuest(scope)) {
      return {
        surah: args.surah,
        ayah,
        ayahEnd,
        categoryId: args.categoryId,
        status: "not-started",
        reps: 0,
        lastPracticedAt: null,
        updatedAt: Date.now(),
      };
    }
    return mutateState(scope, (state) => {
      if (state.memorize.some((m) => m.surah === args.surah && m.ayah === ayah)) {
        throw new Error("ইতিমধ্যে মুখস্ত তালিকায় আছে");
      }
      const row: MemorizeRow = {
        surah: args.surah,
        ayah,
        ayahEnd,
        categoryId: checkedCategoryId(state, args.categoryId),
        status: "not-started",
        reps: 0,
        lastPracticedAt: null,
        updatedAt: Date.now(),
      };
      state.memorize = [row, ...state.memorize];
      return row;
    });
  },

  async removeMemorize(args: { surah: number; ayah: number }): Promise<{ ok: true }> {
    const scope = await currentScope();
    if (isGuest(scope)) return { ok: true };
    await mutateState(scope, (state) => {
      const before = state.memorize.length;
      state.memorize = state.memorize.filter(
        (m) => !(m.surah === args.surah && m.ayah === args.ayah),
      );
      if (state.memorize.length === before) throw new Error("মুখস্ত তালিকায় আয়াতটি নেই");
      return { ok: true as const };
    });
    return { ok: true };
  },

  async updateMemorize(args: {
    surah: number;
    ayah: number;
    ayahEnd: number;
    categoryId: number;
    status: "not-started" | "in-progress" | "completed";
  }): Promise<MemorizeRow> {
    const meta = metaFor(args.surah);
    const ayahEnd = Math.min(Math.max(args.ayah, args.ayahEnd), meta.ayahCount);
    const scope = await currentScope();
    if (isGuest(scope)) {
      return {
        surah: args.surah,
        ayah,
        ayahEnd,
        categoryId: args.categoryId,
        status: args.status,
        reps: 0,
        lastPracticedAt: null,
        updatedAt: Date.now(),
      };
    }
    return mutateState(scope, (state) => {
      const row = state.memorize.find(
        (m) => m.surah === args.surah && m.ayah === args.ayah,
      );
      if (!row) throw new Error("মুখস্ত তালিকায় আয়াতটি নেই");
      row.ayahEnd = ayahEnd;
      row.categoryId = checkedCategoryId(state, args.categoryId);
      row.status = args.status;
      row.updatedAt = Date.now();
      return row;
    });
  },

  async recordPractice(args: { surah: number; ayah: number }): Promise<MemorizeRow> {
    const scope = await currentScope();
    if (isGuest(scope)) {
      return {
        surah: args.surah,
        ayah: args.ayah,
        ayahEnd: args.ayah,
        categoryId: 0,
        status: "in-progress",
        reps: 1,
        lastPracticedAt: Date.now(),
        updatedAt: Date.now(),
      };
    }
    return mutateState(scope, (state) => {
      const row = state.memorize.find(
        (m) => m.surah === args.surah && m.ayah === args.ayah,
      );
      if (!row) throw new Error("মুখস্ত তালিকায় আয়াতটি নেই");
      row.reps += 1;
      row.status = "in-progress";
      row.lastPracticedAt = Date.now();
      row.updatedAt = Date.now();
      return row;
    });
  },

  async saveSettings(args: { settings: Settings }): Promise<{ settings: Settings }> {
    const settings: Settings = {
      ...DEFAULT_SETTINGS,
      ...args.settings,
      arabicScale: Math.min(1.8, Math.max(0.7, Number(args.settings.arabicScale) || 1)),
    };
    const scope = await currentScope();
    if (isGuest(scope)) return { settings };
    await mutateState(scope, (state) => {
      state.settings = settings;
      return { settings };
    });
    return { settings };
  },
};
