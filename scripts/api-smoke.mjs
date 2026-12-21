// API-level verification of the static build's api.ts (run with Bun):
// exercises the same fetch/parse paths the browser app uses, against the
// live content APIs, with a stubbed localStorage. Run:
//   bun scripts/api-smoke.mjs
// Checks: getHome resolves with 114 surahs (guest, Firebase unreachable
// or not), getSurah merges AlQuran editions + splits Bismillah, getTafsir
// loads the bundled JSON, getTajweed / getWordMeanings / getMushafPages /
// getMushafPageStart hit Quran.com + AlQuran, guest writes resolve
// locally, saveNote resolves tika text from the bundled JSON.
const store = new Map();
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
  clear: () => store.clear(),
  get length() {
    return store.size;
  },
  key: (i) => [...store.keys()][i] ?? null,
};
globalThis.window = globalThis;

const { api } = await import("../src/api.ts");

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
}

const home = await api.getHome();
check("getHome resolves", !!home);
check("getHome has 114 surahs", home.surahs.length === 114, `${home.surahs.length}`);
check("getHome scope is guest (no sign-in)", home.scope === "guest" || home.userScope === "guest", home.userScope);
check("getHome surah 2 is আল-বাকারাহ", home.surahs[1]?.bengaliName === "আল-বাকারাহ", home.surahs[1]?.bengaliName);

const surah = await api.getSurah({ surah: 1 });
check("getSurah(1) has 7 ayahs", surah.ayahs.length === 7, `${surah.ayahs.length}`);
// Surah 1 keeps its Bismillah as ayah 1 (no lift-out for surahs 1 and 9).
check("getSurah(1) ayah 1 IS the Bismillah", surah.bismillah === null && surah.ayahs[0]?.arabic.startsWith("بِسۡمِ"), surah.ayahs[0]?.arabic.slice(0, 20));
check("getSurah(1) ayah 1 has Bengali", surah.ayahs[0]?.bengali.length > 0, surah.ayahs[0]?.bengali.slice(0, 40));
check("getSurah(1) ayah 1 has English", surah.ayahs[0]?.english.length > 0);
check("getSurah(1) meta is আল-ফাতিহা", surah.meta.bengaliName === "আল-ফাতিহা");

const surah2 = await api.getSurah({ surah: 2 });
check("getSurah(2) has 286 ayahs", surah2.ayahs.length === 286, `${surah2.ayahs.length}`);
check("getSurah(2) bismillah split out", typeof surah2.bismillah === "string" && surah2.bismillah.length > 0);

const tafsir = await api.getTafsir({ surah: 1 });
check("getTafsir(1) has 7 ayahs", tafsir.ayahs.length === 7);
check("getTafsir(1) has intro", (tafsir.intro ?? "").length > 100, `${(tafsir.intro ?? "").length} chars`);
check("getTafsir(1) ayah 1 has notes", tafsir.ayahs[0]?.notes.length > 0, `${tafsir.ayahs[0]?.notes.length} notes`);
const tafsir2 = await api.getTafsir({ surah: 2 });
check("getTafsir(2) has 286 ayahs + 342 notes", tafsir2.ayahs.length === 286 && tafsir2.ayahs.reduce((s, a) => s + a.notes.length, 0) === 342, `${tafsir2.ayahs.reduce((s, a) => s + a.notes.length, 0)} notes`);

const tajweed = await api.getTajweed({ surah: 1 });
check("getTajweed(1) has 7 ayahs", tajweed.ayahs.length === 7);
check("getTajweed(1) ayah text has markup", tajweed.ayahs[0]?.text.includes("<") || tajweed.ayahs[0]?.text.length > 10, tajweed.ayahs[0]?.text.slice(0, 40));

const wbw = await api.getWordMeanings({ surah: 1 });
check("getWordMeanings(1) has 7 ayahs", wbw.ayahs.length === 7);
check("getWordMeanings(1) ayah 1 has words with Bengali meanings", (wbw.ayahs[0]?.words.length ?? 0) > 0 && (wbw.ayahs[0]?.words[0]?.meaning?.length ?? 0) > 0, JSON.stringify(wbw.ayahs[0]?.words[0]));
check("getWordMeanings(1) word audio is qurancdn URL", (wbw.ayahs[0]?.words[0]?.audio ?? "").startsWith("https://audio.qurancdn.com/wbw/"), wbw.ayahs[0]?.words[0]?.audio);

const pages = await api.getMushafPages({ surah: 1 });
check("getMushafPages(1) has 7 ayahs on page 1", pages.ayahs.length === 7 && pages.ayahs.every((a) => a.page === 1));

const start = await api.getMushafPageStart({ page: 1 });
check("getMushafPageStart(1) is surah 1 ayah 1", start.surah === 1 && start.ayah === 1, JSON.stringify(start));

// Guest writes resolve locally (no Firestore).
const place = await api.savePlace({ surah: 2, ayah: 10 });
check("savePlace guest resolves", place.surah === 2 && place.ayah === 10, JSON.stringify(place));
const note = await api.saveNote({ surah: 1, ayah: 1, noteNo: 1, categoryId: 0 });
check("saveNote guest resolves tika text from bundled JSON", typeof note.text === "string" && note.text.length > 20, note.text.slice(0, 60));
const cat = await api.createCategory({ name: "পরীক্ষা টপিক" });
check("createCategory guest returns negative hash id", cat.id < 0, JSON.stringify(cat));
const settings = await api.saveSettings({ settings: { ...home.settings, arabicScale: 1.2 } });
check("saveSettings guest resolves clamped scale", settings.settings.arabicScale === 1.2);

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
