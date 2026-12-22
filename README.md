# Tafhim Bangla

Quran reader with Tafhimul Quran Bengali tafsir — অর্থ, তাজভীদ, মুখস্ত ও অফলাইন পড়া।

Live: **https://hsntareq.github.io/tafhim-bangla/**

This is the static GitHub Pages build of the app (the Muse-hosted version keeps running separately). Features: per-surah exact resume (bookmark when an ayah's top passes 50% of the screen), Tafhimul Quran Bengali tafsir with tappable tika footnotes, word-by-word Bengali meanings, Tajweed colouring with real Quran examples and audio, Hifz mode with the 604-page Madani mushaf, topics (টপিকস) incl. all duas, offline surah downloads, 8 Bengali + 7 Arabic fonts, and per-user themes.

## How it works

- **Content:** the surah index and all 114 surahs of Tafhimul Quran tafsir are bundled as static JSON (`data/`), because tafheembangla.com sends no CORS headers and cannot be fetched from a browser at runtime. Arabic text, Bengali/English translations and Tajweed markup come from AlQuran Cloud at runtime; word-by-word meanings and mushaf pages come from Quran.com API v4. Both send `Access-Control-Allow-Origin: *`.
- **Sync:** Google sign-in + Cloud Firestore (project `quran-reader-eb703`, region `asia-south1`). Personal data (reading places, saved tika, topics, Hifz, settings) lives in one document per signed-in user: `users/{uid}`.
- **Local-first:** the app runs fully from local storage (localStorage + IndexedDB) when Firebase is unreachable or the device is offline — reading, bookmarking, saving tika and topics all keep working, and sync to Firestore when the connection returns. It never shows a blank screen or a blocking error just because the database can't be reached.
- **Firebase SDK:** the official Google-hosted JS SDK is loaded from the gstatic CDN (pinned 13.4.0) — there is deliberately **no `firebase` npm dependency**, because installing it pulls in `@firebase/util`, whose install-time code was blocked by a security review on 2026-12-13.

## Setup (one-time, in the Firebase console)

1. **Authentication → Sign-in method → Google:** already enabled. **Settings → Authorized domains:** add `hsntareq.github.io` (Google popup sign-in fails with `auth/unauthorized-domain` until this is done).
2. **Firestore Database → Rules:** paste the contents of `firestore.rules` and Publish — a signed-in user can read/write only their own `users/{uid}` document.
3. **GitHub Pages:** Settings → Pages → Source: **GitHub Actions**. Pushing to `main` deploys automatically (`.github/workflows/pages.yml`).

## Build locally

```sh
bun install
bun run build   # writes dist/
```

To refresh the bundled tafsir (re-fetches tafheembangla.com with the hosted app's own parser): `bun run fetch-data` — writes `data/surahs.json` + `data/tafsir/<n>.json`.

## Notes

- The PWA manifest is generated at runtime; the app icon is the PNG logo (`src/assets/tafhim-bangla-logo-512.png` / `tafhim-bangla-logo-192.png`, also used as favicon, apple-touch-icon and the header/loading mark).
- Tajweed example audio streams from Quran.com's CDN (`audio.qurancdn.com`) and needs internet; in the hosted app the clips were bundled for offline playback.
- Tafsir source: [tafheembangla.com](https://tafheembangla.com) (Tafhimul Quran). Arabic text: [AlQuran Cloud](https://alquran.cloud). Word-by-word: [Quran.com API v4](https://api.quran.com).
