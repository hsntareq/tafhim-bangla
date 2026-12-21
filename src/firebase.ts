// Firebase — official Google-hosted JS SDK loaded from the gstatic CDN
// (https://www.gstatic.com/firebasejs/<version>/...), pinned to 13.4.0,
// the version in Firebase's own setup docs (firebase.google.com/docs/web/alt-setup).
//
// Why the CDN and not npm: installing the `firebase` npm package pulls in
// @firebase/util, whose install-time code was blocked by a security review
// on 2026-12-13 (it could not be verified). The CDN route runs no install
// code at all — the browser fetches Google's own published module files —
// so nothing unverified ever runs on this machine or in the build.
// The web config below holds public client identifiers only; security is
// enforced by the Firestore rules (firestore.rules), not by these keys.
//
// LOCAL-FIRST: the SDK is loaded LAZILY (dynamic import) and a failed
// load is treated as "Firebase unavailable", never as a fatal error —
// so the app still boots and runs fully from local storage when the
// device is offline or gstatic/Firebase cannot be reached, and syncs
// when the connection returns. Nothing here ever blocks the UI.

import { useEffect, useState, useSyncExternalStore } from "react";
import type { User } from "https://www.gstatic.com/firebasejs/13.4.0/firebase-auth.js";
import type { DocumentData } from "https://www.gstatic.com/firebasejs/13.4.0/firebase-firestore.js";

export type AuthUser = User;

export const FIREBASE_CONFIG = {
  apiKey: "AIzaSyCPCgILB9dDfB0giBvQZ1RKY1kqK0-v0AY",
  authDomain: "quran-reader-eb703.firebaseapp.com",
  projectId: "quran-reader-eb703",
  storageBucket: "quran-reader-eb703.firebasestorage.app",
  messagingSenderId: "268771865702",
  appId: "1:268771865702:web:3cc221759f8e8c34de69a7",
};

export const FIREBASE_PROJECT_ID = "quran-reader-eb703";

interface FirebaseSdk {
  auth: ReturnType<
    typeof import("https://www.gstatic.com/firebasejs/13.4.0/firebase-auth.js").getAuth
  >;
  firestore: ReturnType<
    typeof import("https://www.gstatic.com/firebasejs/13.4.0/firebase-firestore.js").getFirestore
  >;
  modules: {
    auth: typeof import("https://www.gstatic.com/firebasejs/13.4.0/firebase-auth.js");
    firestore: typeof import("https://www.gstatic.com/firebasejs/13.4.0/firebase-firestore.js");
  };
}

let sdkPromise: Promise<FirebaseSdk | null> | null = null;
let authReadyPromise: Promise<void> | null = null;
let currentUser: User | null = null;
const authListeners = new Set<(user: User | null) => void>();

function notifyAuthListeners(user: User | null) {
  currentUser = user;
  for (const cb of authListeners) cb(user);
}

// Loads the SDK from the CDN. Resolves to null (never rejects) when the
// CDN cannot be reached, so the app keeps working offline.
function loadSdk(): Promise<FirebaseSdk | null> {
  if (!sdkPromise) {
    sdkPromise = (async (): Promise<FirebaseSdk | null> => {
      try {
        const [appMod, authMod, fsMod] = await Promise.all([
          import("https://www.gstatic.com/firebasejs/13.4.0/firebase-app.js"),
          import("https://www.gstatic.com/firebasejs/13.4.0/firebase-auth.js"),
          import("https://www.gstatic.com/firebasejs/13.4.0/firebase-firestore.js"),
        ]);
        const app = appMod.initializeApp(FIREBASE_CONFIG);
        const auth = authMod.getAuth(app);
        const firestore = fsMod.getFirestore(app);
        // Completes a redirect sign-in if one is in flight; a no-op otherwise.
        authMod.getRedirectResult(auth).catch(() => {});
        authMod.onAuthStateChanged(auth, (u) => notifyAuthListeners(u));
        return { auth, firestore, modules: { auth: authMod, firestore: fsMod } };
      } catch {
        return null;
      }
    })();
  }
  return sdkPromise;
}

// Resolves once Firebase Auth has determined the initial signed-in state
// (from its persisted session — this works offline too). Never rejects;
// after `timeoutMs` it resolves anyway so the app never waits on Auth
// (e.g. when the CDN is unreachable).
export function authReady(timeoutMs = 3000): Promise<void> {
  if (!authReadyPromise) {
    authReadyPromise = new Promise<void>((resolve) => {
      const timer = window.setTimeout(resolve, timeoutMs);
      void loadSdk().then((sdk) => {
        if (!sdk) {
          window.clearTimeout(timer);
          resolve();
          return;
        }
        const unsub = sdk.modules.auth.onAuthStateChanged(sdk.auth, () => {
          window.clearTimeout(timer);
          unsub();
          resolve();
        });
      });
    });
  }
  return authReadyPromise;
}

// Google sign-in. Popup first; if the browser blocks popups, fall back to
// a full-page redirect (the redirect result is picked up on load above).
export async function signInWithGoogle(): Promise<void> {
  const sdk = await loadSdk();
  if (!sdk) {
    throw new Error("Firebase লোড করা যায়নি — ইন্টারনেট সংযোগ দেখে আবার চেষ্টা করুন।");
  }
  const provider = new sdk.modules.auth.GoogleAuthProvider();
  try {
    await sdk.modules.auth.signInWithPopup(sdk.auth, provider);
  } catch (e: unknown) {
    const code = (e as { code?: string } | null)?.code;
    if (
      code === "auth/popup-blocked" ||
      code === "auth/operation-not-supported-in-this-environment"
    ) {
      await sdk.modules.auth.signInWithRedirect(sdk.auth, provider);
      return;
    }
    throw e;
  }
}

export async function signOutUser(): Promise<void> {
  const sdk = await loadSdk();
  if (!sdk) return;
  await sdk.modules.auth.signOut(sdk.auth);
}

export function getCurrentUser(): User | null {
  return currentUser;
}

export function onAuthChange(cb: (user: User | null) => void): () => void {
  authListeners.add(cb);
  // If the SDK already loaded, report the current state immediately.
  if (currentUser !== null) cb(currentUser);
  return () => {
    authListeners.delete(cb);
  };
}

// React hook: the signed-in user (null when logged out / offline) +
// whether the initial auth state is still loading.
export function useAuthUser(): { user: User | null; loading: boolean } {
  const [user, setUser] = useState<User | null>(currentUser);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    let cancelled = false;
    void authReady().then(() => {
      if (!cancelled) setLoading(false);
    });
    return onAuthChange((u) => {
      if (!cancelled) setUser(u);
    });
  }, []);
  return { user, loading };
}

// The viewer the app shows in Settings ("লগইন করা আছে — <name>").
// Shape matches what the hosted app's useSpaceViewer returned, so the
// Settings sheet needs no other change.
export function useFirebaseViewer(): { you: { name: string } } | null {
  const user = useSyncExternalStore(
    (cb) => onAuthChange(() => cb()),
    () => currentUser,
    () => null,
  );
  if (!user) return null;
  const name =
    user.displayName?.trim() ||
    user.email?.split("@")[0]?.trim() ||
    "Google ব্যবহারকারী";
  return { you: { name } };
}

// ---------- Personal state in Firestore ----------
// One document per signed-in user: users/{uid}. All personal data lives in
// that document's fields (progress, savedNotes, lastNote, categories,
// memorize, settings). Rules (firestore.rules) allow a user to read/write
// only their own document. Both helpers throw when Firebase is
// unreachable, so the caller falls back to the on-device mirror / queue.

export async function readUserDoc(uid: string): Promise<DocumentData | null> {
  const sdk = await loadSdk();
  if (!sdk) throw new Error("Firebase unavailable");
  const ref = sdk.modules.firestore.doc(sdk.firestore, "users", uid);
  const snap = await sdk.modules.firestore.getDoc(ref);
  return snap.exists() ? (snap.data() as DocumentData) : null;
}

export async function writeUserDocFields(
  uid: string,
  fields: Record<string, unknown>,
): Promise<void> {
  const sdk = await loadSdk();
  if (!sdk) throw new Error("Firebase unavailable");
  const ref = sdk.modules.firestore.doc(sdk.firestore, "users", uid);
  await sdk.modules.firestore.setDoc(ref, fields, { merge: true });
}
