// Clickable ayah/tika references inside tika (footnote) text.
//
// A tika often points elsewhere — "(সূরা আলে ইমরান আয়াত, ৫৯)" or
// "(…সূরা যারিয়াতের তাফসীর, টীকা-৫৩)" — and the rule is: where the
// text mentions a TIKA, the reference opens that TIKA; where it
// mentions an AYAH, it opens that AYAH. This module only PARSES the
// text into plain/link segments; the UI (NoteSheet) renders the links
// and opens the inline panels. Nothing here touches the saved reading
// place.
//
// Only a reference that resolves to a real surah:ayah (ayah within
// the surah's count) or a real surah+tika (present in the bundled
// tafsir data) becomes a link; anything else stays plain text —
// never guessed or mis-linked. A span a pattern recognises is
// "claimed" even when it fails validation, so a tika mention is
// never re-read as an ayah (e.g. "সূরা বাকারার ১৭১ টীকা" must not
// become an ayah link) and a ruku ("সূরা বাকারাহ ৩২ রুকূ'তে") never
// links at all.
//
// Bengali surah names vary (আলে ইমরান, আস সাফ্ফাত, আস সিজদা,
// আল হজ্জ, যারিয়াতের, আল আ'রাফ …): names are matched by a
// skeleton — spaces, hyphens, ঃ, hasant, dependent vowel signs and
// apostrophes stripped; one trailing genitive র then one trailing হ
// stripped — indexed both in full and with the আল/আস/আন/আত/আজ/আয
// prefix dropped, since references often drop the prefix ("হজ্জ"
// for আল-হাজ্জ). A skeleton that maps to more than one surah is
// ambiguous and never links.

import surahsData from "../data/surahs.json";
import tikaIndexData from "./tikaIndex.json";

export type TikaRef =
  | { kind: "ayah"; surah: number; ayah: number }
  | { kind: "tika"; surah: number; noteNo: number };

export type TikaSegment =
  | { text: string; ref?: undefined }
  | { text: string; ref: TikaRef };

// Bengali letters (U+0980–U+09E5, U+09F0–U+09FF); the Bengali digits
// ০-৯ (U+09E6–U+09EF) are deliberately excluded so a name can never
// swallow a number.
const BL = "\\u0980-\\u09E5\\u09F0-\\u09FF";
const D = "0-9০-৯";
const WORD = `[${BL}]+(?:[-'’ʼ][${BL}]+)?`;
// Lazy 1–4 words: the shortest name that satisfies whatever follows
// ("আলে ইমরান" before "আয়াত", not "আলে" alone).
const NAME = `(${WORD}(?:\\s+${WORD}){0,3}?)`;
// "আয়াত" in either Unicode form (precomposed য়, or য + nukta).
const Y = "(?:\\u09DF|\\u09AF\\u09BC)";
const AYAT = `আ${Y}াত`;

const BN_DIGIT: Record<string, string> = {
  "০": "0", "১": "1", "২": "2", "৩": "3", "৪": "4",
  "৫": "5", "৬": "6", "৭": "7", "৮": "8", "৯": "9",
  "٠": "0", "١": "1", "٢": "2", "٣": "3", "٤": "4",
  "٥": "5", "٦": "6", "٧": "7", "٨": "8", "٩": "9",
};

function toNumber(s: string): number {
  return parseInt(s.replace(/[০-৯٠-٩]/g, (ch) => BN_DIGIT[ch] ?? ch), 10);
}

function skeleton(name: string): string {
  // The data mixes precomposed য় (U+09DF) and decomposed য+ nukta, and
  // ো (U+09CB) with ে+া — NFC makes both forms compare equal.
  let s = name.normalize("NFC")
    .replace(/[ \-\u2010-\u2015]/g, "")
    .replace(/ঃ/g, "")
    .replace(/্/g, "")
    .replace(/[ািীুূৃেৈোৌ]/g, "")
    .replace(/['’ʼ‘`]/g, "");
  if (s.length > 2 && s.endsWith("র")) s = s.slice(0, -1);
  if (s.length > 2 && s.endsWith("হ")) s = s.slice(0, -1);
  return s;
}

const PREFIXES = ["আল", "আস", "আন", "আত", "আজ", "আয"];

function prefixStripped(s: string): string | null {
  for (const p of PREFIXES) {
    if (s.startsWith(p) && s.length - p.length >= 2) return s.slice(p.length);
  }
  return null;
}

type SurahMeta = { number: number; bengaliName: string; ayahCount: number };
const SURAHS = surahsData as unknown as SurahMeta[];

const NAME_INDEX = new Map<string, number[]>();
for (const s of SURAHS) {
  const add = (key: string) => {
    const arr = NAME_INDEX.get(key);
    if (arr) {
      if (!arr.includes(s.number)) arr.push(s.number);
    } else {
      NAME_INDEX.set(key, [s.number]);
    }
  };
  const full = skeleton(s.bengaliName);
  add(full);
  const stripped = prefixStripped(full);
  if (stripped) add(stripped);
}

const TIKA_INDEX = tikaIndexData as unknown as Record<string, number[]>;

// The lenient skeleton above strips dependent vowels, which is what
// lets variant spellings match (সিজদা ~ সাজদাহ, মায়িদাহ ~ মা-য়েদাহ)
// — but it also collapses names that differ ONLY in a vowel:
// নিসা (4) ~ নাস (114) ~ নসর (110), ফাতিহা (1) ~ ফাতহ (48) ~
// ফাতির (35). The strict skeleton keeps the vowels (only the
// genitive -র/-ের and the -া suffix are dropped), so it can tell
// those apart when the lenient lookup is ambiguous.
function strictSkeleton(name: string): string {
  let s = name
    .normalize("NFC")
    .replace(/[ \-\u2010-\u2015]/g, "")
    .replace(/ঃ/g, "")
    .replace(/্/g, "")
    .replace(/['’ʼ‘`]/g, "");
  if (s.length > 3 && s.endsWith("ের")) s = s.slice(0, -2);
  else if (s.length > 2 && s.endsWith("র")) s = s.slice(0, -1);
  if (s.length > 2 && s.endsWith("া")) s = s.slice(0, -1);
  return s;
}

const STRICT_INDEX = new Map<number, string[]>();
for (const s of SURAHS) {
  const full = strictSkeleton(s.bengaliName);
  const list = [full];
  const stripped = prefixStripped(full);
  if (stripped) list.push(stripped);
  STRICT_INDEX.set(s.number, list);
}

export function resolveSurahName(name: string): number | null {
  // "আয়াত", "টীকা", "তাফসীর" are structural words, never part of a
  // surah name — a NAME group that swallowed one is a false match.
  if (/আ(?:য়|য\u09BC)াত|টীকা|তাফসীর/.test(name)) return null;
  const clean = name.replace(/^সূরা\s+/, "");
  const key = skeleton(clean);
  const hit = NAME_INDEX.get(key);
  if (!hit) return null;
  if (hit.length === 1) return hit[0];
  // Ambiguous in the lenient skeleton — disambiguate with the
  // vowel-preserving strict skeleton; still ambiguous means no link.
  const strict = strictSkeleton(clean);
  const strictHit = hit.filter((n) => (STRICT_INDEX.get(n) ?? []).includes(strict));
  return strictHit.length === 1 ? strictHit[0] : null;
}

export function isValidAyah(surah: number, ayah: number): boolean {
  const s = SURAHS[surah - 1];
  return !!s && s.number === surah && ayah >= 1 && ayah <= s.ayahCount;
}

export function isValidTika(surah: number, noteNo: number): boolean {
  return (TIKA_INDEX[String(surah)] ?? []).includes(noteNo);
}

export function bengaliSurahName(surah: number): string {
  return SURAHS[surah - 1]?.bengaliName ?? "";
}

// --- matching ---------------------------------------------------------------

type RefSpan = { start: number; end: number; ref: TikaRef };
type RawMatch = { start: number; end: number; refs: RefSpan[] };

type Adapter = (
  m: RegExpExecArray,
  base: number,
  currentSurah: number,
) => RawMatch | null;

// Position of `needle` inside the match text, as absolute offsets.
function spanOf(m: RegExpExecArray, base: number, needle: string, from = 0): { start: number; end: number } {
  const i = m[0].indexOf(needle, from);
  return { start: base + m.index + i, end: base + m.index + i + needle.length };
}

// All digit runs in `tail` (", ৪৫" / " ও ১৬" …), as absolute spans.
function tailNumbers(m: RegExpExecArray, base: number, tail: string): Array<{ start: number; end: number; value: number }> {
  const out: Array<{ start: number; end: number; value: number }> = [];
  const re = new RegExp(`[${D}]+(?![${D}])`, "g");
  let n: RegExpExecArray | null;
  const tailStart = m[0].indexOf(tail);
  while ((n = re.exec(tail)) !== null) {
    out.push({
      start: base + m.index + tailStart + n.index,
      end: base + m.index + tailStart + n.index + n[0].length,
      value: toNumber(n[0]),
    });
  }
  return out;
}

function tikaAdapter(
  nameGroup: number,
  numGroup: number,
  tailGroup?: number,
): Adapter {
  return (m, base, currentSurah) => {
    const surah = resolveSurahName(m[nameGroup]);
    if (surah === null) return { start: base + m.index, end: base + m.index + m[0].length, refs: [] };
    const refs: RefSpan[] = [];
    const first = toNumber(m[numGroup]);
    if (isValidTika(surah, first)) {
      const s = spanOf(m, base, m[numGroup]);
      refs.push({ ...s, ref: { kind: "tika", surah, noteNo: first } });
    }
    if (tailGroup !== undefined && m[tailGroup]) {
      for (const t of tailNumbers(m, base, m[tailGroup])) {
        if (isValidTika(surah, t.value)) {
          refs.push({ start: t.start, end: t.end, ref: { kind: "tika", surah, noteNo: t.value } });
        }
      }
    }
    return { start: base + m.index, end: base + m.index + m[0].length, refs };
  };
}

function ayahAdapter(
  nameGroup: number,
  numGroup: number,
  tailGroup?: number,
): Adapter {
  return (m, base) => {
    const surah = resolveSurahName(m[nameGroup]);
    if (surah === null) return { start: base + m.index, end: base + m.index + m[0].length, refs: [] };
    const refs: RefSpan[] = [];
    const first = toNumber(m[numGroup]);
    if (isValidAyah(surah, first)) {
      const s = spanOf(m, base, m[numGroup]);
      // The first link runs from the start of the reference to its
      // first number ("সূরা আলে ইমরান আয়াত, ৫৯").
      refs.push({ start: base + m.index, end: s.end, ref: { kind: "ayah", surah, ayah: first } });
    }
    if (tailGroup !== undefined && m[tailGroup]) {
      for (const t of tailNumbers(m, base, m[tailGroup])) {
        if (isValidAyah(surah, t.value)) {
          refs.push({ start: t.start, end: t.end, ref: { kind: "ayah", surah, ayah: t.value } });
        }
      }
    }
    return { start: base + m.index, end: base + m.index + m[0].length, refs };
  };
}

// Tika patterns run first, so a tika mention is never re-read as an ayah.
const PATTERNS: Array<{ re: RegExp; adapt: Adapter }> = [
  // T0: "সূরা মুজাদালার তাফসীরে ২নং টীকায়" — cross-surah tika by number.
  {
    re: new RegExp(`সূরা\\s+${NAME}(?:\\s+তাফসীরে?)?\\s*([${D}]+(?![${D}])(?![${D}]))(?![${D}])\\s*নং\\s*টীকা`, "gu"),
    adapt: tikaAdapter(1, 2),
  },
  // T1: "সূরা যারিয়াতের তাফসীর, টীকা-৫৩" — the primary test case.
  {
    re: new RegExp(`সূরা\\s+${NAME}\\s+তাফসীর\\s*,?\\s*টীকা\\s*[-–—]?\\s*([${D}]+(?![${D}])(?![${D}]))(?![${D}])`, "gu"),
    adapt: tikaAdapter(1, 2),
  },
  // T0b: "সূরা NAME NUM নম্বর টীকা" — cross-surah tika.
  {
    re: new RegExp(`সূরা\\s+${NAME}\\s*([${D}]+(?![${D}])(?![${D}]))(?![${D}])\\s*নম্বর\\s*টীকা`, "gu"),
    adapt: tikaAdapter(1, 2),
  },
  // T2: "সূরা বাকারার ১৭১ টীকা" / "সূরা ফাতহা ২ টীকা".
  {
    re: new RegExp(`সূরা\\s+${NAME}\\s*([${D}]+(?![${D}])(?![${D}]))(?![${D}])\\s*টীকা`, "gu"),
    adapt: tikaAdapter(1, 2),
  },
  // T5: "আয যুমার, টীকা ২" / "আন নামল, টীকা ২৩, ৪৫" /
  // "সূরা সাবার ব্যাখ্যা টীকা, ৬৩" / "আশশূরা, টীকা নং ৬" —
  // "টীকা"-র পরে "নং"/"নম্বর" থাকলেও চলবে।
  {
    re: new RegExp(
      `(?:সূরা\\s+)?${NAME}(?:\\s+ব্যাখ্যা)?\\s*,?\\s*টীকা\\s*,?\\s*(?:নং|নম্বর)?\\s*[-–—]?\\s*([${D}]+(?![${D}])(?![${D}]))(?![${D}])((?:\\s*,\\s*[${D}]+(?![${D}])|\\s+ও\\s+[${D}]+(?![${D}])(?![${D}]))*)`,
      "gu",
    ),
    adapt: (m, base) => {
      // The name may have swallowed preceding words ("দেখুন আশশূরা" in
      // "…দেখুন আশশূরা, টীকা নং ৬") because the pattern has no "সূরা"
      // anchor — retry with trailing words until one resolves to a surah,
      // and start the link at the resolved name, not at the swallowed words.
      const words = m[1].split(/\s+/).filter(Boolean);
      let surah: number | null = null;
      let nameStart = 0;
      for (let i = 0; i < words.length; i++) {
        const candidate = words.slice(i).join(" ");
        const s = resolveSurahName(candidate);
        if (s !== null) {
          surah = s;
          nameStart = m[0].indexOf(candidate);
          break;
        }
      }
      if (surah === null) return { start: base + m.index, end: base + m.index + m[0].length, refs: [] };
      const refs: RefSpan[] = [];
      const first = toNumber(m[2]);
      if (isValidTika(surah, first)) {
        const s = spanOf(m, base, m[2]);
        refs.push({ start: base + m.index + nameStart, end: s.end, ref: { kind: "tika", surah, noteNo: first } });
      }
      if (m[3]) {
        for (const t of tailNumbers(m, base, m[3])) {
          if (isValidTika(surah, t.value)) {
            refs.push({ start: t.start, end: t.end, ref: { kind: "tika", surah, noteNo: t.value } });
          }
        }
      }
      return { start: base + m.index, end: base + m.index + m[0].length, refs };
    },
  },
  // T3: "উপরে ১৪ নম্বর টীকায়" — same-surah tika.
  {
    re: new RegExp(`([${D}]+(?![${D}])(?![${D}]))(?![${D}])\\s*নম্বর\\s*টীকা`, "gu"),
    adapt: (m, base, currentSurah) => {
      const n = toNumber(m[1]);
      const refs: RefSpan[] = isValidTika(currentSurah, n)
        ? [{ start: base + m.index, end: base + m.index + m[0].length, ref: { kind: "tika", surah: currentSurah, noteNo: n } }]
        : [];
      return { start: base + m.index, end: base + m.index + m[0].length, refs };
    },
  },
  // T4: "২নং টীকা" — same-surah tika.
  {
    re: new RegExp(`([${D}]+(?![${D}])(?![${D}]))(?![${D}])\\s*নং\\s*টীকা`, "gu"),
    adapt: (m, base, currentSurah) => {
      const n = toNumber(m[1]);
      const refs: RefSpan[] = isValidTika(currentSurah, n)
        ? [{ start: base + m.index, end: base + m.index + m[0].length, ref: { kind: "tika", surah: currentSurah, noteNo: n } }]
        : [];
      return { start: base + m.index, end: base + m.index + m[0].length, refs };
    },
  },
  // T6: bare "টীকা-৫৩" / "টীকা ২৩, ৪৫" — same-surah tika.
  {
    re: new RegExp(`টীকা\\s*[-–—]?\\s*([${D}]+(?![${D}])(?![${D}]))(?![${D}])((?:\\s*,\\s*[${D}]+(?![${D}])|\\s+ও\\s+[${D}]+(?![${D}])(?![${D}]))*)`, "gu"),
    adapt: (m, base, currentSurah) => {
      const refs: RefSpan[] = [];
      const first = toNumber(m[1]);
      if (isValidTika(currentSurah, first)) {
        const s = spanOf(m, base, m[1]);
        refs.push({ start: base + m.index, end: s.end, ref: { kind: "tika", surah: currentSurah, noteNo: first } });
      }
      if (m[2]) {
        for (const t of tailNumbers(m, base, m[2])) {
          if (isValidTika(currentSurah, t.value)) {
            refs.push({ start: t.start, end: t.end, ref: { kind: "tika", surah: currentSurah, noteNo: t.value } });
          }
        }
      }
      return { start: base + m.index, end: base + m.index + m[0].length, refs };
    },
  },
  // A1: "সূরা আলে ইমরান আয়াত, ৫৯" / "সূরা আল হজ্জ আয়াত-৫".
  {
    re: new RegExp(
      `সূরা\\s+${NAME}\\s+${AYAT}\\s*[,\\-–—]?\\s*([${D}]+(?![${D}])(?![${D}]))(?![${D}])((?:\\s*[,;]\\s*[${D}]+(?![${D}])|\\s+ও\\s+[${D}]+(?![${D}])(?![${D}]))*)`,
      "gu",
    ),
    adapt: ayahAdapter(1, 2, 3),
  },
  // A2: "সূরা মায়েদাহ ৯৫ আয়াত" / "সূরা কাফ-১৭ আয়াত" /
  // "সূরা নিসাঃ ১৫ ও ১৬ আয়াত" / "সূরা ইনফিতার ১০-১২ আয়াত"
  // (a range links its first ayah, with the whole span as the link).
  {
    re: new RegExp(
      `সূরা\\s+${NAME}\\s*[:ঃ,\\-–—]?\\s*([${D}]+(?![${D}])(?![${D}]))(?![${D}])(?:\\s*[-–—]\\s*([${D}]+(?![${D}])(?![${D}]))(?![${D}]))?(?:\\s+ও\\s+([${D}]+(?![${D}])(?![${D}]))(?![${D}]))?\\s*${AYAT}`,
      "gu",
    ),
    adapt: (m, base) => {
      const surah = resolveSurahName(m[1]);
      const span = { start: base + m.index, end: base + m.index + m[0].length };
      if (surah === null) return { ...span, refs: [] };
      const first = toNumber(m[2]);
      if (!isValidAyah(surah, first)) return { ...span, refs: [] };
      if (m[3]) {
        return { ...span, refs: [{ ...span, ref: { kind: "ayah", surah, ayah: first } }] };
      }
      const refs: RefSpan[] = [];
      const s = spanOf(m, base, m[2]);
      refs.push({ start: span.start, end: s.end, ref: { kind: "ayah", surah, ayah: first } });
      if (m[4]) {
        const second = toNumber(m[4]);
        if (isValidAyah(surah, second)) {
          const s2 = spanOf(m, base, m[4]);
          refs.push({ start: s2.start, end: span.end, ref: { kind: "ayah", surah, ayah: second } });
        }
      }
      return { ...span, refs };
    },
  },
  // A3: "সূরা হূদ, ৩১" / "সূরা বাকারাঃ ৭৮" — no আয়াত word.
  // The lookaheads keep a ruku ("৩২ রুকূ'তে") and a tika mention
  // ("১৭১ টীকা") from ever becoming an ayah link.
  {
    re: new RegExp(
      `সূরা\\s+${NAME}\\s*[:ঃ,]?\\s*([${D}]+(?![${D}])(?![${D}]))(?![${D}])((?:\\s*[,;]\\s*[${D}]+(?![${D}])|\\s+ও\\s+[${D}]+(?![${D}])(?![${D}]))*)(?![\\s,]*টীকা)(?![\\s,]*রুকূ)`,
      "gu",
    ),
    adapt: ayahAdapter(1, 2, 3),
  },
  // A3b: "সূরা ৪০, আয়াত ২৮" — surah by number.
  {
    re: new RegExp(`সূরা\\s*([${D}]+(?![${D}])(?![${D}]))(?![${D}])\\s*,?\\s*(?:${AYAT}\\s*)?([${D}]+(?![${D}])(?![${D}]))(?![${D}])`, "gu"),
    adapt: (m, base) => {
      const span = { start: base + m.index, end: base + m.index + m[0].length };
      const surah = toNumber(m[1]);
      const ayah = toNumber(m[2]);
      const refs: RefSpan[] = isValidAyah(surah, ayah)
        ? [{ ...span, ref: { kind: "ayah", surah, ayah } }]
        : [];
      return { ...span, refs };
    },
  },
  // A4: "(আল আ'রাফ-২৭)" — name-hyphen-number in parens.
  {
    re: new RegExp(`\\(\\s*${NAME}\\s*[-–—]\\s*([${D}]+(?![${D}])(?![${D}]))(?![${D}])\\s*\\)`, "gu"),
    adapt: (m, base) => {
      const surah = resolveSurahName(m[1]);
      const span = { start: base + m.index, end: base + m.index + m[0].length };
      if (surah === null) return { ...span, refs: [] };
      const ayah = toNumber(m[2]);
      if (!isValidAyah(surah, ayah)) return { ...span, refs: [] };
      const nameSpan = spanOf(m, base, m[1]);
      const numSpan = spanOf(m, base, m[2]);
      return { ...span, refs: [{ start: nameSpan.start, end: numSpan.end, ref: { kind: "ayah", surah, ayah } }] };
    },
  },
  // A5: "X:Y" — e.g. "২:২৫৫".
  {
    re: new RegExp(`(?<![${D}:])([${D}]+(?![${D}])(?![${D}]))(?![${D}])\\s*[:：]\\s*([${D}]+(?![${D}])(?![${D}]))(?![${D}])(?![${D}:])`, "gu"),
    adapt: (m, base) => {
      const span = { start: base + m.index, end: base + m.index + m[0].length };
      const surah = toNumber(m[1]);
      const ayah = toNumber(m[2]);
      const refs: RefSpan[] = isValidAyah(surah, ayah)
        ? [{ ...span, ref: { kind: "ayah", surah, ayah } }]
        : [];
      return { ...span, refs };
    },
  },
  // A6 (bonus): bare "NAME, NUM, NUM" lists, as in Zariyat tika 53 —
  // "(আল আন'আম, ১০০, ১২৮; আল আ'রাফ, ৩৮, ১৭৯; হূদ, ১১৯; …)".
  // The lead character must be (, ; or , (or the start), so a surah
  // name mid-sentence in narrative prose never links.
  {
    re: new RegExp(`(?:^|[(;,])\\s*${NAME}\\s*,\\s*([${D}]+(?![${D}])(?![${D}]))(?![${D}])((?:\\s*,\\s*[${D}]+(?![${D}])|\\s+ও\\s+[${D}]+(?![${D}])(?![${D}]))*)`, "gu"),
    adapt: (m, base) => {
      const surah = resolveSurahName(m[1]);
      const span = { start: base + m.index, end: base + m.index + m[0].length };
      if (surah === null) return { ...span, refs: [] };
      const refs: RefSpan[] = [];
      const first = toNumber(m[2]);
      if (isValidAyah(surah, first)) {
        const nameSpan = spanOf(m, base, m[1]);
        const numSpan = spanOf(m, base, m[2]);
        refs.push({ start: nameSpan.start, end: numSpan.end, ref: { kind: "ayah", surah, ayah: first } });
      }
      if (m[3]) {
        for (const t of tailNumbers(m, base, m[3])) {
          if (isValidAyah(surah, t.value)) {
            refs.push({ start: t.start, end: t.end, ref: { kind: "ayah", surah, ayah: t.value } });
          }
        }
      }
      return { ...span, refs };
    },
  },
];

type Span = { start: number; end: number; ref?: TikaRef; locked: boolean };

export function parseReferences(text: string, currentSurah: number): TikaSegment[] {
  let spans: Span[] = [{ start: 0, end: text.length, locked: false }];
  for (const pattern of PATTERNS) {
    const next: Span[] = [];
    for (const span of spans) {
      if (span.locked || span.ref) {
        next.push(span);
        continue;
      }
      const sub = text.slice(span.start, span.end);
      const re = pattern.re;
      re.lastIndex = 0;
      const matches: RawMatch[] = [];
      let m: RegExpExecArray | null;
      while ((m = re.exec(sub)) !== null) {
        if (m[0].length === 0) {
          re.lastIndex++;
          continue;
        }
        const adapted = pattern.adapt(m, span.start, currentSurah);
        if (adapted) matches.push(adapted);
      }
      let cursor = span.start;
      for (const match of matches) {
        if (match.start > cursor) next.push({ start: cursor, end: match.start, locked: false });
        let inner = match.start;
        for (const r of match.refs) {
          if (r.start > inner) next.push({ start: inner, end: r.start, locked: true });
          next.push({ start: r.start, end: r.end, ref: r.ref, locked: true });
          inner = r.end;
        }
        if (match.end > inner) next.push({ start: inner, end: match.end, locked: true });
        cursor = match.end;
      }
      if (cursor < span.end) next.push({ start: cursor, end: span.end, locked: false });
    }
    spans = next;
  }
  return spans.map((s) =>
    s.ref ? { text: text.slice(s.start, s.end), ref: s.ref } : { text: text.slice(s.start, s.end) },
  );
}
