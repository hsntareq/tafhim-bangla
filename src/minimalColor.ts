// মিনিমাল রঙ থিম: পাঠক নিজে একটি রঙ বাছেন, আর পুরো মিনিমাল
// (টেক্সচার-ছাড়া) ডিজাইনটা সেই রঙ থেকেই তৈরি হয়।
//   গাঢ় রঙ বাছলে  -> ডার্কার ডিজাইন (গভীর রঙিন পৃষ্ঠা, হালকা লেখা)
//   হালকা রঙ বাছলে -> লাইটার ডিজাইন (হালকা রঙিন পৃষ্ঠা, গাঢ় লেখা)
// রঙটা যত গাঢ়, পৃষ্ঠাও তত গভীর; যত হালকা, পৃষ্ঠাও তত হালকা।
// লেখা/অ্যাকসেন্টের উজ্জ্বলতা কনট্রাস্ট মেপে ঠিক করা হয়, তাই যেকোনো
// রঙ বাছলেও (হলুদ, নীল, প্যাস্টেল, ধূসর…) লেখা পরিষ্কার পড়া যায়।

export const DEFAULT_MINIMAL_COLOR = "#0b5a3c";

interface Hsl {
  h: number; // 0-360
  s: number; // 0-100
  l: number; // 0-100
}
interface Rgb {
  r: number;
  g: number;
  b: number;
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

export function isHexColor(value: string): boolean {
  return /^#[0-9a-fA-F]{6}$/.test(value);
}

function hexToRgb(hex: string): Rgb {
  const n = Number.parseInt(hex.slice(1), 16);
  return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
}

function rgbToHsl({ r, g, b }: Rgb): Hsl {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const l = (max + min) / 2;
  if (max === min) return { h: 0, s: 0, l: l * 100 };
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h: number;
  if (max === rn) h = ((gn - bn) / d + (gn < bn ? 6 : 0)) * 60;
  else if (max === gn) h = ((bn - rn) / d + 2) * 60;
  else h = ((rn - gn) / d + 4) * 60;
  return { h, s: s * 100, l: l * 100 };
}

function hslToRgb({ h, s, l }: Hsl): Rgb {
  const sn = s / 100;
  const ln = l / 100;
  const c = (1 - Math.abs(2 * ln - 1)) * sn;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = ln - c / 2;
  const seg = Math.floor(h / 60) % 6;
  const parts: Array<[number, number, number]> = [
    [c, x, 0],
    [x, c, 0],
    [0, c, x],
    [0, x, c],
    [x, 0, c],
    [c, 0, x],
  ];
  const [r = 0, g = 0, b = 0] = parts[seg] ?? [0, 0, 0];
  return { r: (r + m) * 255, g: (g + m) * 255, b: (b + m) * 255 };
}

// WCAG relative luminance — এটা দিয়েই বোঝা যায় রঙটা চোখে গাঢ় না হালকা
// (খালি HSL lightness দিয়ে নীলকে হালকা আর হলুদকে গাঢ় মনে হতো)।
function luminance({ r, g, b }: Rgb): number {
  const f = (v: number) => {
    const n = v / 255;
    return n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}

function contrast(a: Hsl, b: Hsl): number {
  const la = luminance(hslToRgb(a));
  const lb = luminance(hslToRgb(b));
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

// রঙটাকে গাঢ় (-1) বা হালকা (+1) করতে করতে এমন জায়গায় নেওয়া, যেখানে
// সবকটি পটভূমির ওপরেই কনট্রাস্ট অন্তত target থাকে।
function ensureContrast(color: Hsl, against: Hsl[], direction: 1 | -1, target = 4.65): Hsl {
  let out = { ...color };
  for (let i = 0; i < 90; i++) {
    if (against.every((bg) => contrast(out, bg) >= target)) break;
    const next = clamp(out.l + direction, 3, 97);
    if (next === out.l) break;
    out = { ...out, l: next };
  }
  return out;
}

const css = ({ h, s, l }: Hsl) =>
  `hsl(${Math.round(h)} ${Math.round(clamp(s, 0, 100))}% ${Math.round(clamp(l, 0, 100))}%)`;

/** বাছাই করা রঙটা চোখে গাঢ় কি না (ডার্কার না লাইটার ডিজাইন হবে)। */
export function isDarkColor(hex: string): boolean {
  const safe = isHexColor(hex) ? hex : DEFAULT_MINIMAL_COLOR;
  return luminance(hexToRgb(safe)) < 0.2;
}

export interface MinimalPalette {
  dark: boolean;
  vars: Record<string, string>;
}

/**
 * বাছাই করা রঙ থেকে পুরো মিনিমাল থিমের CSS ভ্যারিয়েবল।
 * পৃষ্ঠার গভীরতা বাছাই করা রঙের গভীরতাকেই অনুসরণ করে, শুধু পড়ার
 * উপযোগী সীমার ভেতরে রাখা হয়।
 */
export function minimalColorPalette(hex: string): MinimalPalette {
  const safe = isHexColor(hex) ? hex : DEFAULT_MINIMAL_COLOR;
  const picked = rgbToHsl(hexToRgb(safe));
  const dark = isDarkColor(safe);
  const { h, s, l } = picked;
  // ধূসর বাছলে ধূসরই থাকবে; রঙিন বাছলে অ্যাকসেন্টে রঙটা চেনা যাবে।
  const accentS = s < 6 ? s : clamp(s, 24, 80);

  let bg: Hsl;
  let surface: Hsl;
  let surface2: Hsl;
  let tafsir: Hsl;
  let saved: Hsl;
  let border: Hsl;
  let header: Hsl;
  let text: Hsl;
  let dim: Hsl;
  let accent: Hsl;
  let onAccent: Hsl;
  let goldBright: Hsl;

  if (dark) {
    // ডার্কার ডিজাইন: কালো বাছলে প্রায় কালো পৃষ্ঠা, মাঝারি গাঢ় নীল/লালে
    // একটু খোলা গভীর রঙিন পৃষ্ঠা।
    const bgL = clamp(5 + (l / 55) * 8.5, 5, 14);
    const surfS = Math.min(s, 42);
    bg = { h, s: surfS, l: bgL };
    surface = { h, s: surfS, l: bgL + 4 };
    surface2 = { h, s: surfS, l: bgL + 8 };
    tafsir = { h, s: Math.min(s, 48), l: bgL + 6.5 };
    saved = { h, s: Math.min(Math.max(s, 18), 55), l: bgL + 11 };
    border = { h, s: Math.min(s, 35), l: bgL + 17 };
    header = { h, s: surfS, l: Math.max(3, bgL - 3) };
    text = { h, s: Math.min(s, 22), l: 95 };
    dim = ensureContrast({ h, s: Math.min(s, 28), l: 76 }, [bg, surface, tafsir, header], 1);
    accent = ensureContrast(
      { h, s: accentS, l: clamp(l, 60, 74) },
      [bg, surface, tafsir],
      1,
    );
    onAccent = { h, s: Math.min(s, 45), l: 9 };
    goldBright = ensureContrast({ ...accent, l: clamp(accent.l + 5, 0, 88) }, [header], 1);
  } else {
    // লাইটার ডিজাইন: উজ্জ্বল সবুজ/কমলায় হালকা রঙিন পৃষ্ঠা, প্যাস্টেল বা
    // প্রায় সাদা বাছলে আরও হালকা পৃষ্ঠা।
    const bgL = clamp(90 + ((l - 40) / 60) * 6.5, 90, 97);
    const surfS = Math.min(s, 48);
    bg = { h, s: surfS, l: bgL };
    surface = { h, s: Math.min(s, 32), l: 99 };
    surface2 = { h, s: surfS, l: bgL - 3 };
    tafsir = { h, s: Math.min(Math.max(s, 12), 55), l: bgL - 2.5 };
    saved = { h, s: Math.min(Math.max(s, 18), 62), l: bgL - 6.5 };
    border = { h, s: Math.min(s, 36), l: bgL - 13 };
    header = { h, s: surfS, l: bgL - 4 };
    text = { h, s: Math.min(s, 38), l: 13 };
    dim = ensureContrast({ h, s: Math.min(s, 32), l: 36 }, [bg, surface, tafsir, header], -1);
    accent = ensureContrast(
      { h, s: accentS, l: clamp(l, 27, 42) },
      [bg, surface, tafsir],
      -1,
    );
    onAccent = { h, s: Math.min(s, 25), l: 98 };
    goldBright = ensureContrast({ ...accent }, [header, bg], -1);
  }

  const vars: Record<string, string> = {
    "--bg": css(bg),
    "--surface": css(surface),
    "--surface-2": css(surface2),
    "--text": css(text),
    "--dim": css(dim),
    "--border": css(border),
    "--accent": css(accent),
    "--on-accent": css(onAccent),
    "--gold": css(accent),
    "--gold-bright": css(goldBright),
    "--on-gold": css(onAccent),
    "--header": css(header),
    "--on-header": css(text),
    "--header-dim": css(dim),
    "--tafsir-bg": css(tafsir),
    "--saved-bg": css(saved),
    "--space-surface": css(surface),
    "--space-surface-alt": css(surface2),
    "--space-muted": css(dim),
    "--space-border": css(border),
    "--space-accent": css(accent),
  };
  return { dark, vars };
}

// এক ট্যাপে বাছার মতো কিছু রঙ — গাঢ়গুলো ডার্কার, হালকাগুলো লাইটার
// ডিজাইন দেবে। এর বাইরে যেকোনো রঙ কালার পিকার থেকে নেওয়া যায়।
export const MINIMAL_DARK_PRESETS: Array<{ value: string; label: string }> = [
  { value: "#0b5a3c", label: "গভীর সবুজ" },
  { value: "#134e4a", label: "গভীর টিল" },
  { value: "#1e3a8a", label: "নেভি নীল" },
  { value: "#4c1d95", label: "গভীর বেগুনি" },
  { value: "#7f1d1d", label: "মেরুন" },
  { value: "#262626", label: "কয়লা কালো" },
];
export const MINIMAL_LIGHT_PRESETS: Array<{ value: string; label: string }> = [
  { value: "#a7f3d0", label: "পুদিনা সবুজ" },
  { value: "#bae6fd", label: "হালকা আকাশি" },
  { value: "#ddd6fe", label: "ল্যাভেন্ডার" },
  { value: "#fbcfe8", label: "হালকা গোলাপি" },
  { value: "#fde68a", label: "হালকা হলুদ" },
  { value: "#e5e7eb", label: "সাদাটে ধূসর" },
];
