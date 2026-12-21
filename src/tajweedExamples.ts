// One real Quran example per tajweed rule and per makhraj group, with
// word-by-word recitation audio. Words and audio files were verified
// against the Quran.com API v4 (verses/by_key with words=true:
// text_uthmani + audio_url under https://audio.qurancdn.com/wbw/).
// STATIC BUILD NOTE: the audio is no longer bundled (binary files cannot
// be pushed through the GitHub API used for this repo) — the clips stream
// from Quran.com's CDN instead, so they need internet; two-word examples
// play their two word clips back to back, which is where the rule
// actually happens (e.g. مِن شَرِّ ikhafa).
const a001001001 = "https://audio.qurancdn.com/wbw/001_001_001.mp3";
const a001002004 = "https://audio.qurancdn.com/wbw/001_002_004.mp3";
const a001006001 = "https://audio.qurancdn.com/wbw/001_006_001.mp3";
const a002001001 = "https://audio.qurancdn.com/wbw/002_001_001.mp3";
const a002011005 = "https://audio.qurancdn.com/wbw/002_011_005.mp3";
const a002030002 = "https://audio.qurancdn.com/wbw/002_030_002.mp3";
const a018002001 = "https://audio.qurancdn.com/wbw/018_002_001.mp3";
const a018002002 = "https://audio.qurancdn.com/wbw/018_002_002.mp3";
const a023093001 = "https://audio.qurancdn.com/wbw/023_093_001.mp3";
const a023093002 = "https://audio.qurancdn.com/wbw/023_093_002.mp3";
const a091001001 = "https://audio.qurancdn.com/wbw/091_001_001.mp3";
const a099007001 = "https://audio.qurancdn.com/wbw/099_007_001.mp3";
const a099007002 = "https://audio.qurancdn.com/wbw/099_007_002.mp3";
const a104004003 = "https://audio.qurancdn.com/wbw/104_004_003.mp3";
const a104008002 = "https://audio.qurancdn.com/wbw/104_008_002.mp3";
const a104008003 = "https://audio.qurancdn.com/wbw/104_008_003.mp3";
const a105001007 = "https://audio.qurancdn.com/wbw/105_001_007.mp3";
const a105004001 = "https://audio.qurancdn.com/wbw/105_004_001.mp3";
const a105004002 = "https://audio.qurancdn.com/wbw/105_004_002.mp3";
const a110001002 = "https://audio.qurancdn.com/wbw/110_001_002.mp3";
const a112001001 = "https://audio.qurancdn.com/wbw/112_001_001.mp3";
const a113001002 = "https://audio.qurancdn.com/wbw/113_001_002.mp3";
const a113001004 = "https://audio.qurancdn.com/wbw/113_001_004.mp3";
const a113002001 = "https://audio.qurancdn.com/wbw/113_002_001.mp3";
const a113002002 = "https://audio.qurancdn.com/wbw/113_002_002.mp3";
const a114001004 = "https://audio.qurancdn.com/wbw/114_001_004.mp3";

export interface TajweedExample {
  /** The example word/phrase in Uthmani script, as in the mushaf. */
  text: string;
  /** Where it is, e.g. "সূরা আন-নাস ১১৪:১". */
  ref: string;
  /** Bundled word-recitation clips, played in order. */
  audio: string[];
}

/** Keyed by the tajweed rule code used in TAJWEED_RULES / tj-<code> classes. */
export const TAJWEED_EXAMPLES: Record<string, TajweedExample> = {
  g: { text: "ٱلنَّاسِ", ref: "সূরা আন-নাস ১১৪:১", audio: [a114001004] },
  n: { text: "ٱلْفِيلِ", ref: "সূরা আল-ফীল ১০৫:১", audio: [a105001007] },
  p: { text: "ٱلْعَـٰلَمِينَ", ref: "সূরা আল-ফাতিহা ১:২", audio: [a001002004] },
  o: { text: "جَآءَ", ref: "সূরা আন-নাসর ১১০:১", audio: [a110001002] },
  m: { text: "الٓمٓ", ref: "সূরা আল-বাকারা ২:১", audio: [a002001001] },
  q: { text: "ٱلْفَلَقِ", ref: "সূরা আল-ফালাক ১১৩:১", audio: [a113001004] },
  f: { text: "مِن شَرِّ", ref: "সূরা আল-ফালাক ১১৩:২", audio: [a113002001, a113002002] },
  c: { text: "تَرْمِيهِم بِحِجَارَةٍۢ", ref: "সূরা আল-ফীল ১০৫:৪", audio: [a105004001, a105004002] },
  i: { text: "لَيُنۢبَذَنَّ", ref: "সূরা আল-হুমাযা ১০৪:৪", audio: [a104004003] },
  a: { text: "فَمَن يَعْمَلْ", ref: "সূরা আয-যালযালা ৯৯:৭", audio: [a099007001, a099007002] },
  u: { text: "قَيِّمًۭا لِّيُنذِرَ", ref: "সূরা আল-কাহফ ১৮:২", audio: [a018002001, a018002002] },
  w: { text: "عَلَيْهِم مُّؤْصَدَةٌۭ", ref: "সূরা আল-হুমাযা ১০৪:৮", audio: [a104008002, a104008003] },
  d: { text: "قُل رَّبِّ", ref: "সূরা আল-মু'মিনূন ২৩:৯৩", audio: [a023093001, a023093002] },
  h: { text: "ٱهْدِنَا", ref: "সূরা আল-ফাতিহা ১:৬", audio: [a001006001] },
  l: { text: "وَٱلشَّمْسِ", ref: "সূরা আশ-শামস ৯১:১", audio: [a091001001] },
  s: { text: "تُفْسِدُوا۟", ref: "সূরা আল-বাকারা ২:১১", audio: [a002011005] },
};

/** Keyed by MAKHRAJ_GROUPS place label. */
export const MAKHRAJ_EXAMPLES: Record<string, TajweedExample> = {
  "কণ্ঠনালী (حلق)": { text: "أَعُوذُ", ref: "সূরা আল-ফালাক ১১৩:১", audio: [a113001002] },
  "জিহ্বা (لسان)": { text: "قُلْ", ref: "সূরা আল-ইখলাস ১১২:১", audio: [a112001001] },
  "দুই ঠোঁট (شفتان)": { text: "بِسْمِ", ref: "সূরা আল-ফাতিহা ১:১", audio: [a001001001] },
  "নাক (خيشوم)": { text: "ٱلنَّاسِ", ref: "সূরা আন-নাস ১১৪:১", audio: [a114001004] },
  "মুখের খালি জায়গা (جوف)": { text: "قَالَ", ref: "সূরা আল-বাকারা ২:৩০", audio: [a002030002] },
};
