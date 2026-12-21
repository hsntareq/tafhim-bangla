// Fetch + parse the Tafhimul Quran Bengali tafsir for all 114 surahs from
// tafheembangla.com (the same source + parser the hosted app's server uses)
// and write one JSON file per surah into data/tafsir/<n>.json, plus the
// 114-surah index into data/surahs.json.
//
// Why pre-fetch: tafheembangla.com sends no CORS headers, so a browser on
// GitHub Pages cannot fetch it at runtime. The JSON files are same-origin
// static assets, so the static app (and its offline downloads) can load
// them with a plain fetch. Quran text/translation/tajweed come from
// AlQuran Cloud at runtime instead (it sends Access-Control-Allow-Origin: *).
//
// Run: bun scripts/fetch-data.mjs   (writes into data/, skips surahs whose
// JSON already exists and parses cleanly, so re-runs only fill gaps)
import { mkdirSync, writeFileSync, existsSync, readFileSync } from "node:fs";

const OUT_DIR = new URL("../data/tafsir/", import.meta.url).pathname;
const INDEX_OUT = new URL("../data/surahs.json", import.meta.url).pathname;
mkdirSync(OUT_DIR, { recursive: true });

const UA = { "user-agent": "Mozilla/5.0 (Tafhim Bangla)" };
const CONCURRENCY = 4;

async function fetchText(url, timeoutMs = 30000) {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), headers: UA });
  if (!res.ok) throw new Error(`${url} -> ${res.status}`);
  return res.text();
}
async function fetchJson(url, timeoutMs = 30000) {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), headers: UA });
  if (!res.ok) throw new Error(`${url} -> ${res.status}`);
  return res.json();
}

// ---------- shared helpers (same logic as the hosted app's server) ----------
function decodeEntities(s) {
  return s
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function flightText(html) {
  const parts = [];
  const re = /self\.__next_f\.push\(\[1,("(?:[^"\\]|\\.)*")\]\)/g;
  let m;
  while ((m = re.exec(html)) !== null) {
    try {
      parts.push(JSON.parse(m[1] ?? '""'));
    } catch {
      // skip an unparseable chunk; the ayah count check catches real damage
    }
  }
  return parts.join("");
}

function textRows(flight) {
  const rows = new Map();
  const bytes = new TextEncoder().encode(flight);
  const decoder = new TextDecoder();
  const re = /([0-9a-f]{1,4}):T([0-9a-f]+),/g;
  let m;
  while ((m = re.exec(flight)) !== null) {
    const id = m[1] ?? "";
    const byteLength = parseInt(m[2] ?? "0", 16);
    const charStart = m.index + m[0].length;
    const byteStart = new TextEncoder().encode(flight.slice(0, charStart)).length;
    rows.set(id, decoder.decode(bytes.slice(byteStart, byteStart + byteLength)));
  }
  return rows;
}

function balancedSlice(s, start) {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let j = start; j < s.length; j++) {
    const c = s[j] ?? "";
    if (inString) {
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === "[" || c === "{") depth++;
    else if (c === "]" || c === "}") {
      depth--;
      if (depth === 0) return s.slice(start, j + 1);
    }
  }
  return null;
}

function parseTafhim(html, expectedAyahs) {
  const flight = flightText(html);
  const rows = textRows(flight);
  const resolve = (v) => (/^\$[0-9a-f]+$/.test(v) ? (rows.get(v.slice(1)) ?? "") : v);
  const events = [];
  let m;
  const ayahRe = /"id":"ayah-(\d+)"/g;
  while ((m = ayahRe.exec(flight)) !== null) {
    events.push({ pos: m.index, kind: "ayah", ayah: Number(m[1]) });
  }
  const notesRe = /"notes":\[/g;
  while ((m = notesRe.exec(flight)) !== null) {
    const raw = balancedSlice(flight, m.index + m[0].length - 1);
    if (raw) events.push({ pos: m.index, kind: "notes", raw });
  }
  const transRe = /"className":"translation","children":("(?:[^"\\]|\\.)*"|\$[0-9a-f]+)/g;
  while ((m = transRe.exec(flight)) !== null) {
    events.push({ pos: m.index, kind: "translation", raw: m[1] ?? "" });
  }
  events.sort((a, b) => a.pos - b.pos);
  const byAyah = new Map();
  let current = null;
  for (const ev of events) {
    if (ev.kind === "ayah") {
      current = ev.ayah;
      if (!byAyah.has(current)) byAyah.set(current, { translation: "", notes: [] });
    } else if (current !== null) {
      const entry = byAyah.get(current);
      if (!entry) continue;
      if (ev.kind === "translation") {
        entry.translation = resolve(
          ev.raw.startsWith('"') ? JSON.parse(ev.raw) : ev.raw,
        );
      } else {
        const notes = JSON.parse(ev.raw);
        entry.notes = notes
          .map((n) => ({ noteNo: n.note_no, text: resolve(n.text) }))
          .filter((n) => n.noteNo > 0);
      }
    }
  }
  if (byAyah.size !== expectedAyahs) {
    throw new Error(`Tafsir parse incomplete: ${byAyah.size}/${expectedAyahs} ayahs`);
  }
  let intro = null;
  const introMatch = flight.match(
    /"className":"intro","children":\[\["\$","summary"[\s\S]*?\],\["\$","p",null,\{"children":("(?:[^"\\]|\\.)*"|\$[0-9a-f]+)\}\]\]/,
  );
  if (introMatch?.[1]) {
    const raw = introMatch[1];
    intro = resolve(raw.startsWith('"') ? JSON.parse(raw) : raw) || null;
  }
  return {
    intro,
    ayahs: [...byAyah.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([number, v]) => ({ number, translation: v.translation, notes: v.notes })),
  };
}

function cleanTafsir(payload) {
  return {
    ...payload,
    ayahs: payload.ayahs.map((a) => ({
      ...a,
      notes: a.notes.filter((n) => n.noteNo > 0),
    })),
  };
}

const TIKA_ARABIC_PLACEHOLDER = /আরবী\s*-{4,}|(?<!-)-{6,}(?!-)/g;
const TIKA_REF_AFTER =
  /\(([^()]{2,42}?)[,ঃ:]\s*([০-৯]+)(?:\s*[-–]\s*([০-৯]+))?\s*(?:আয়াত|আয়াত)?\s*\)/g;
const TIKA_REF_BEFORE =
  /সূরা\s+([^\s,।ঃ]{2,30}(?:\s[^\s,।ঃ]{2,20})?)\s+([০-৯]+)\s*(?:নং\s*)?আ[য়য়]া?ত/g;
const BN_DIGIT_CHARS = "০১২৩৪৫৬৭৮৯";
const bnToNumber = (s) =>
  Number(s.replace(/[০-৯]/g, (d) => String(BN_DIGIT_CHARS.indexOf(d))));

function normalizeSurahName(s) {
  return s
    .replace(/ূ/g, "ু")
    .replace(/ী/g, "ি")
    .replace(/ঈ/g, "ই")
    .replace(/ঊ/g, "উ")
    .replace(/্য/g, "য")
    .replace(/[\s\-–—\u200c\u200d’'‘`়ঁঃ,।()্]/g, "");
}
const TIKA_SURAH_ALIASES = {
  "বনীইসরাঈল": 17, "ইসরাঈল": 17, "নহ্ল": 16, "আন্নহ্ল": 16, "ক্বামার": 54,
  "ফুরকান": 25, "আম্বিয়া": 21, "সাফফাত": 37, "ইউনূস": 10, "কাহ্ফ": 18,
  "ইয়াসীন": 36, "ফাতিহা": 1, "বাকারা": 2, "ইমরান": 3, "নিসা": 4, "মায়িদা": 5,
  "আরাফ": 7, "হুদ": 11, "হিজ্র": 15, "ত্বাহা": 20, "মুমিন": 40, "গাফের": 40,
  "হামীম": 41, "সাজদা": 32, "আহযাব": 33, "সাবা": 34, "ফাতের": 35, "ছাফফাত": 37,
  "যুমার": 39, "শূরা": 42, "যুখরুফ": 43, "দুখান": 44, "জাছিয়া": 45, "আহকাফ": 46,
  "হুজুরাত": 49, "যারিয়াত": 51, "তূর": 52, "নাজম": 53, "রহমান": 55,
  "ওয়াকিয়া": 56, "হাদীদ": 57, "হাশর": 59, "সাফ": 61, "জুমুআ": 62, "তালাক": 65,
  "তাহরীম": 66, "মুলক": 67, "কলম": 68, "হাক্কা": 69, "নূহ": 71, "জিন": 72,
  "কিয়ামা": 75, "দাহর": 76, "নাবা": 78, "আবাসা": 80, "বুরুজ": 85, "আ’লা": 87,
  "ফজর": 89, "বালাদ": 90, "শামস": 91, "লাইল": 92, "দোহা": 93, "তীন": 95,
  "আলাক": 96, "কদর": 97, "যিলযাল": 99, "আসর": 103, "ফীল": 105, "কুরাইশ": 106,
  "মাউন": 107, "কাউসার": 108, "কাফেরুন": 109, "নসর": 110, "লাহাব": 111,
  "ইখলাস": 112, "ফালাক": 113, "নাস": 114,
};

function tikaSurahIndex(index) {
  const map = new Map();
  for (const s of index) {
    if (!s.bengaliName) continue;
    map.set(normalizeSurahName(s.bengaliName), s.number);
    const parts = s.bengaliName.split(/[\s-]+/);
    if (parts.length > 1) map.set(normalizeSurahName(parts.slice(1).join("")), s.number);
    const flat = normalizeSurahName(s.bengaliName);
    if (flat.startsWith("আল")) map.set(flat.slice(2), s.number);
  }
  for (const [name, n] of Object.entries(TIKA_SURAH_ALIASES)) {
    map.set(normalizeSurahName(name), n);
  }
  return map;
}

function tikaReference(text, start, end, nextStart, names, index) {
  const valid = (surah, from, to) => {
    if (surah === undefined) return null;
    const meta = index.find((s) => s.number === surah);
    if (!meta || from < 1 || to < from || to > meta.ayahCount || to - from > 9) return null;
    return { surah, from, to };
  };
  const window = text.slice(end, Math.min(nextStart, end + 900));
  TIKA_REF_AFTER.lastIndex = 0;
  let m;
  while ((m = TIKA_REF_AFTER.exec(window)) !== null) {
    const name = (m[1] ?? "").replace(/সূরা/g, "");
    const ref = valid(
      names.get(normalizeSurahName(name)),
      bnToNumber(m[2] ?? "0"),
      bnToNumber(m[3] ?? m[2] ?? "0"),
    );
    if (ref) return ref;
  }
  const before = text.slice(Math.max(0, start - 160), start);
  TIKA_REF_BEFORE.lastIndex = 0;
  let last = null;
  while ((m = TIKA_REF_BEFORE.exec(before)) !== null) last = m;
  if (last) {
    const cand = (last[1] ?? "").replace(/(ের|র)$/, "");
    const surah =
      names.get(normalizeSurahName(cand)) ??
      names.get(normalizeSurahName(cand.split(/\s+/)[0] ?? ""));
    return valid(surah, bnToNumber(last[2] ?? "0"), bnToNumber(last[2] ?? "0"));
  }
  return null;
}

// arabicBySurah: Map<surahNumber, Map<ayahNumber, arabic>> (bismillah lifted
// out of ayah 1 exactly like the hosted app's loadSurah).
function restoreTikaArabic(payload, arabicBySurah, index) {
  const texts = payload.ayahs.flatMap((a) => a.notes.map((n) => n.text));
  if (!texts.some((t) => /আরবী\s*-{4,}|-{6,}/.test(t))) return payload;
  const names = tikaSurahIndex(index);
  const jobsByText = new Map();
  for (const text of new Set(texts)) {
    const spots = [...text.matchAll(TIKA_ARABIC_PLACEHOLDER)];
    const jobs = [];
    spots.forEach((spot, i) => {
      const start = spot.index;
      const end = start + spot[0].length;
      const ref = tikaReference(
        text,
        start,
        end,
        spots[i + 1]?.index ?? text.length,
        names,
        index,
      );
      if (ref) jobs.push({ start, end, ref });
    });
    if (jobs.length > 0) jobsByText.set(text, jobs);
  }
  if (jobsByText.size === 0) return payload;
  const restore = (text) => {
    const jobs = jobsByText.get(text);
    if (!jobs) return text;
    let out = text;
    for (const job of [...jobs].reverse()) {
      const byAyah = arabicBySurah.get(job.ref.surah);
      if (!byAyah) continue;
      const parts = [];
      for (let a = job.ref.from; a <= job.ref.to; a++) {
        const arabic = byAyah.get(a);
        if (arabic) parts.push(arabic);
      }
      if (parts.length === 0) continue;
      out = `${out.slice(0, job.start)}﴿${parts.join(" ")}﴾${out.slice(job.end)}`;
    }
    return out;
  };
  return {
    ...payload,
    ayahs: payload.ayahs.map((a) => ({
      ...a,
      notes: a.notes.map((n) => ({ ...n, text: restore(n.text) })),
    })),
  };
}

// ---------- main ----------
console.log("fetching surah index (AlQuran Cloud) ...");
const rawIndex = await fetchJson("https://api.alquran.cloud/v1/surah");
const bengali = new Map();
try {
  const html = await fetchText("https://tafheembangla.com/");
  const re =
    /href="\/surah\/(\d+)"><span class="surah-number">[^<]*<\/span><span class="surah-name"><strong>([^<]+)<\/strong><small>([^<]+)<!-- --> · <!-- -->(?:মাক্কী|মাদানী)<\/small>/g;
  let m;
  while ((m = re.exec(html)) !== null) {
    bengali.set(Number(m[1]), { name: m[2] ?? "", meaning: m[3] ?? "" });
  }
} catch (e) {
  console.log("bengali names unavailable, continuing with English fallback:", e.message);
}
const index = rawIndex.data.map((s) => {
  const row = {
    number: s.number,
    arabicName: s.name.replace(/^سُورَةُ\s*/, ""),
    englishName: s.englishName,
    englishMeaning: s.englishNameTranslation,
    bengaliName: bengali.get(s.number)?.name ?? "",
    bengaliMeaning: bengali.get(s.number)?.meaning ?? "",
    ayahCount: s.numberOfAyahs,
    revelation: s.revelationType,
  };
  for (const k of ["arabicName", "englishName", "englishMeaning", "bengaliName", "bengaliMeaning"]) {
    row[k] = decodeEntities(row[k]);
  }
  return row;
});
if (index.length !== 114) throw new Error("Surah index incomplete");
writeFileSync(INDEX_OUT, JSON.stringify(index));
console.log("wrote data/surahs.json (114 surahs)");

console.log("fetching whole Uthmani Quran for tika Arabic restoration ...");
const quran = await fetchJson("https://api.alquran.cloud/v1/quran/quran-uthmani");
const arabicBySurah = new Map();
for (const s of quran.data.surahs) {
  const byAyah = new Map();
  for (const a of s.ayahs) {
    let text = a.text.replace(/^﻿/, "");
    if (s.number !== 1 && s.number !== 9 && a.numberInSurah === 1) {
      // Bismillah lift-out. The check is diacritic-insensitive: the
      // Uthmani text writes the sukun as ۡ (U+06E1, not ْ U+0652), the
      // final yeh as ی (U+06CC, not ي U+064A), and orders shadda/fatha
      // differently, so a literal check against "سْمِ"/"رَّحِيم" fails.
      const strip = (x) =>
        x
          .replace(/ٱ/g, "ا")
          .replace(/ی/g, "ي")
          .replace(/ۡ/g, "ْ")
          .replace(/[ً-ٰٓـ]/g, "");
      const tokens = text.split(" ");
      const [t0 = "", , , t3 = ""] = tokens;
      if (
        tokens.length > 4 &&
        strip(t0).includes("بسم") &&
        strip(t3).includes("الرحيم")
      ) {
        text = tokens.slice(4).join(" ");
      }
    }
    byAyah.set(a.numberInSurah, text);
  }
  arabicBySurah.set(s.number, byAyah);
}
console.log("uthmani map ready");

async function fetchOne(n) {
  const out = `${OUT_DIR}${n}.json`;
  if (existsSync(out)) {
    try {
      const existing = JSON.parse(readFileSync(out, "utf8"));
      const meta = index.find((s) => s.number === n);
      if (existing.ayahs?.length === meta.ayahCount && existing.arabicRestored) {
        return { n, skipped: true };
      }
    } catch {
      // re-fetch below
    }
  }
  const meta = index.find((s) => s.number === n);
  let lastErr = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const html = await fetchText(`https://tafheembangla.com/surah/${n}`);
      const parsed = cleanTafsir(parseTafhim(html, meta.ayahCount));
      const restored = { ...restoreTikaArabic(parsed, arabicBySurah, index), arabicRestored: true };
      writeFileSync(out, JSON.stringify(restored));
      return { n, skipped: false, bytes: Buffer.byteLength(JSON.stringify(restored)) };
    } catch (e) {
      lastErr = e;
      await new Promise((r) => setTimeout(r, 1500 * attempt));
    }
  }
  return { n, error: String(lastErr?.message ?? lastErr) };
}

const numbers = index.map((s) => s.number);
const results = [];
let done = 0;
for (let i = 0; i < numbers.length; i += CONCURRENCY) {
  const batch = numbers.slice(i, i + CONCURRENCY);
  const batchResults = await Promise.all(batch.map(fetchOne));
  results.push(...batchResults);
  done += batch.length;
  const ok = batchResults.filter((r) => !r.error).length;
  console.log(`progress ${done}/114 (batch ok ${ok}/${batch.length})`);
}
const failed = results.filter((r) => r.error);
const totalBytes = results.reduce((s, r) => s + (r.bytes ?? 0), 0);
console.log(`done: ${results.length - failed.length}/114 ok, ${failed.length} failed, ${(totalBytes / 1024 / 1024).toFixed(1)} MB total`);
if (failed.length > 0) {
  console.log("failed:", failed.map((f) => `${f.n}:${f.error}`).join(" | "));
  process.exitCode = 1;
}
