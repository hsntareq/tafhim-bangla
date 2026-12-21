// Smoke test for the built static app (dist/) driving the sandboxed
// Chromium via --remote-debugging-pipe (CDP over fds 3/4, NUL-delimited
// JSON), because the sandbox wrapper forbids --remote-debugging-port.
// Run with Node (its child_process gives proper streams for fds 3/4;
// Bun's raw fds hit EAGAIN on the pipe).
// Usage:
//   1. (cd dist && python3 -m http.server 8471 &) — or any static server
//   2. node scripts/cdp-smoke.mjs   (BLOCK_FIREBASE=1 for the Firebase-
//      unreachable variant: gstatic + googleapis mapped to 127.0.0.1)
// Checks: (a) online — home renders the surah list, a surah opens with
// Arabic + tafsir; (b) Firebase blocked — the app still boots and renders
// the home from local data, no blank screen.
import { spawn } from "node:child_process";

const BASE = process.env.SMOKE_URL ?? "http://127.0.0.1:8471/";
const CHROME = "/opt/hatch/bin/hatch-chromium-sandbox";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const proc = spawn(
  CHROME,
  [
    "--headless=new",
    "--no-sandbox",
    "--disable-gpu",
    "--disable-dev-shm-usage",
    "--remote-debugging-pipe",
    "--user-data-dir=/tmp/chrome-tafhim",
    "--window-size=1280,900",
    ...(() => {
      // One --host-resolver-rules flag only (Chrome uses the last one):
      // HOST_RULES maps the test hostname to loopback so the request goes
      // through the sandbox's SOCKS proxy bridge (which can reach the
      // host's loopback) instead of Chrome's localhost proxy bypass;
      // BLOCK_FIREBASE additionally blackholes the Firebase hosts.
      const rules = [
        ...(process.env.HOST_RULES ? [process.env.HOST_RULES] : []),
        ...(process.env.BLOCK_FIREBASE
          ? ["MAP *.gstatic.com 127.0.0.1", "MAP *.googleapis.com 127.0.0.1"]
          : []),
      ];
      return rules.length ? [`--host-resolver-rules=${rules.join(", ")}`] : [];
    })(),
    "about:blank",
  ],
  { stdio: ["ignore", "pipe", "pipe", "pipe", "pipe"] },
);

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
}

// CDP over the pipe: parent writes commands to fd 3, reads replies from fd 4.
const fdOut = proc.stdio[3];
const fdIn = proc.stdio[4];
let nextId = 0;
const pending = new Map();
const events = [];
let buf = "";
function sendRaw(text) {
  return new Promise((resolve, reject) =>
    fdOut.write(text, (err) => (err ? reject(err) : resolve())),
  );
}
async function send(method, params = {}, sessionId) {
  const id = ++nextId;
  const msg = { id, method, params };
  if (sessionId) msg.sessionId = sessionId;
  const p = new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
  await sendRaw(JSON.stringify(msg) + "\0");
  return p;
}
async function sendSession(sessionId, method, params = {}) {
  return send(method, params, sessionId);
}
fdIn.on("data", (chunk) => {
  buf += chunk.toString("utf8");
  let idx;
  while ((idx = buf.indexOf("\0")) !== -1) {
    const part = buf.slice(0, idx);
    buf = buf.slice(idx + 1);
    if (!part.trim()) continue;
    const msg = JSON.parse(part);
    if (msg.id !== undefined && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(JSON.stringify(msg.error)));
      else resolve(msg.result);
    } else if (msg.method) {
      events.push(msg);
    }
  }
});

async function evalJs(sessionId, expression) {
  const r = await sendSession(sessionId, "Runtime.evaluate", {
    expression,
    returnByValue: true,
    awaitPromise: true,
  });
  if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails).slice(0, 500));
  return r.result?.value;
}

try {
  await sleep(3000);
  const { targetId } = await send("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
  await sendSession(sessionId, "Runtime.enable");
  await sendSession(sessionId, "Page.enable");
  await sendSession(sessionId, "Network.enable");
  await sendSession(sessionId, "Log.enable");

  await sendSession(sessionId, "Page.navigate", { url: BASE });
  await sleep(9000);
  const title = await evalJs(sessionId, "document.title");
  check("page title is Tafhim Bangla", title === "Tafhim Bangla", `title=${JSON.stringify(title)}`);
  const homeText = await evalJs(sessionId, "document.body.innerText.slice(0, 4000)");
  check("home renders surah list (আল-ফাতিহা)", homeText.includes("আল-ফাতিহা"));
  check("home renders more surahs (আল-বাকারাহ)", homeText.includes("আল-বাকারাহ"));
  check(
    "no load-failure screen",
    !homeText.includes("লোড করা যায়নি"),
    homeText.slice(0, 200).replace(/\n/g, " | "),
  );

  const clicked = await evalJs(
    sessionId,
    `(() => {
      const els = [...document.querySelectorAll('button, a, [role="button"]')];
      const el = els.find(e => e.innerText && e.innerText.includes('আল-ফাতিহা'));
      if (!el) return 'not-found';
      el.click();
      return 'clicked';
    })()`,
  );
  check("surah card clickable", clicked === "clicked", clicked);
  await sleep(9000);
  const surahText = await evalJs(sessionId, "document.body.innerText.slice(0, 6000)");
  check("surah opens: Arabic ayah visible", /بِسْمِ|الْحَمْدُ/.test(surahText));
  check(
    "surah opens: Bengali translation visible",
    surahText.includes("সমস্ত প্রশংসা") || surahText.includes("পরম করুণাময়"),
  );
  check(
    "tafsir loads from bundled JSON",
    surahText.includes("তাফসীর") || surahText.includes("তাফসির") || surahText.includes("টীকা"),
  );
  const lsKeys = await evalJs(sessionId, "Object.keys(localStorage).join(',')");
  check("local storage mirrors written", lsKeys.includes("qr1:"), lsKeys);

  const errors = events
    .filter((e) => e.method === "Log.entryAdded" && e.params?.entry?.level === "error")
    .map((e) => e.params.entry.text)
    .filter((t) => !/favicon|Failed to load resource/i.test(t));
  console.log("console errors:", errors.length ? errors.slice(0, 10) : "none");
} catch (e) {
  console.log("SMOKE ERROR:", String(e).slice(0, 1000));
  results.push({ name: "smoke run completed", ok: false, detail: String(e).slice(0, 200) });
} finally {
  proc.kill();
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
