// Smoke test for the built static app (dist/) using headless Chromium
// via the DevTools protocol. Usage:
//   1. (cd dist && python3 -m http.server 8471 &) — or any static server
//   2. /opt/meta-chromium/chrome --headless=new --no-sandbox --disable-gpu \
//        --remote-debugging-port=9222 --user-data-dir=/tmp/chrome-tafhim \
//        --window-size=1280,900 about:blank &
//   3. bun scripts/smoke-test.mjs
// Checks: (a) online — home renders the surah list, a surah opens with
// Arabic + tafsir; (b) offline (network emulation) — reload still renders
// the home from local storage, no blank screen / blocking error.
const CDP = "http://127.0.0.1:9223";
const BASE = process.env.SMOKE_URL ?? "http://127.0.0.1:8471/";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function newTarget(url) {
  const res = await fetch(`${CDP}/json/new?${encodeURIComponent(url)}`, { method: "PUT" });
  if (!res.ok) throw new Error(`new target failed: ${res.status}`);
  return res.json();
}

class Cdp {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.id = 0;
    this.pending = new Map();
    this.events = [];
    this.ready = new Promise((resolve, reject) => {
      this.ws.onopen = resolve;
      this.ws.onerror = reject;
    });
    this.ws.onmessage = (e) => {
      const msg = JSON.parse(e.data);
      if (msg.id !== undefined && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(JSON.stringify(msg.error)));
        else resolve(msg.result);
      } else if (msg.method) {
        this.events.push(msg);
      }
    };
  }
  async send(method, params = {}) {
    await this.ready;
    const id = ++this.id;
    const p = new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
    this.ws.send(JSON.stringify({ id, method, params }));
    return p;
  }
  async evalJs(expression) {
    const r = await this.send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails).slice(0, 500));
    return r.result?.value;
  }
}

const target = await newTarget(BASE);
const cdp = new Cdp(target.webSocketDebuggerUrl);
await cdp.send("Runtime.enable");
await cdp.send("Page.enable");
await cdp.send("Network.enable");
await cdp.send("Log.enable");

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
}

// ---------- (a) online ----------
// (Target was created directly at BASE, so no separate navigate is needed.)
await sleep(9000);
const title = await cdp.evalJs("document.title");
check("page title is Tafhim Bangla", title === "Tafhim Bangla", `title=${JSON.stringify(title)}`);
const homeText = await cdp.evalJs("document.body.innerText.slice(0, 4000)");
check("home renders surah list (আল-ফাতিহা)", homeText.includes("আল-ফাতিহা"));
check("home shows app name", homeText.includes("Tafhim Bangla") || homeText.includes("তাফহীমুল"));
check("home renders more surahs (আল-বাকারাহ)", homeText.includes("আল-বাকারাহ"));
check(
  "no load-failure screen",
  !homeText.includes("লোড করা যায়নি"),
  homeText.slice(0, 200).replace(/\n/g, " | "),
);

// Open surah 1: click the first element whose text contains আল-ফাতিহা.
const clicked = await cdp.evalJs(`(() => {
  const els = [...document.querySelectorAll('button, a, [role="button"]')];
  const el = els.find(e => e.innerText && e.innerText.includes('আল-ফাতিহা'));
  if (!el) return 'not-found';
  el.click();
  return 'clicked';
})()`);
check("surah card clickable", clicked === "clicked", clicked);
await sleep(9000);
const surahText = await cdp.evalJs("document.body.innerText.slice(0, 6000)");
check("surah opens: Arabic ayah visible", /بِسْمِ|الْحَمْدُ/.test(surahText));
check("surah opens: Bengali (Tafhim) translation visible", surahText.includes("প্রশংসা একমাত্র আল্লাহর জন্য") || surahText.includes("মেহেরবান আল্লাহর নামে"));
check("tafsir loads from bundled JSON (intro header renders)", surahText.includes("পরিচিতি ও নাযিলের প্রেক্ষাপট") || surahText.includes("তাফসীর") || surahText.includes("তাফসির") || surahText.includes("টীকা"));
const lsKeys = await cdp.evalJs("Object.keys(localStorage).join(',')");
check("local storage mirrors written", lsKeys.includes("qr1:"), lsKeys);

// ---------- (b) offline — Firebase + all network unreachable ----------
await cdp.send("Network.emulateNetworkConditions", {
  offline: true,
  latency: 0,
  downloadThroughput: 0,
  uploadThroughput: 0,
});
await cdp.send("Page.navigate", { url: BASE });
await sleep(9000);
const offlineText = await cdp.evalJs("document.body.innerText.slice(0, 4000)");
check("OFFLINE: app still boots (no blank screen)", offlineText.length > 200, `len=${offlineText.length}`);
check("OFFLINE: home renders surah list from local data", offlineText.includes("আল-ফাতিহা"));
check("OFFLINE: no load-failure screen", !offlineText.includes("লোড করা যায়নি"));
await cdp.send("Network.emulateNetworkConditions", {
  offline: false,
  latency: 0,
  downloadThroughput: -1,
  uploadThroughput: -1,
});

// Console errors (ignore favicon 404s and font CDN warnings)
const errors = cdp.events
  .filter((e) => e.method === "Log.entryAdded" && e.params?.entry?.level === "error")
  .map((e) => e.params.entry.text)
  .filter((t) => !/favicon|Failed to load resource/i.test(t));
console.log("console errors:", errors.length ? errors.slice(0, 10) : "none");

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
