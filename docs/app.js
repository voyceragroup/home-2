import { initializeApp } from "firebase/app";
import { GoogleAuthProvider, getAuth, onAuthStateChanged, signInWithPopup, signOut } from "firebase/auth";
// The "lite" SDK never queues offline writes, so a tap either saves now or fails visibly.
import {
  collection,
  doc,
  getDoc,
  getDocs,
  getFirestore,
  limit,
  orderBy,
  query,
  serverTimestamp,
  writeBatch,
} from "firebase/firestore";
import { firebaseConfig } from "./config.js";
import { puzzleOfTheDay } from "./puzzles.js";

const RECENT_MS = 12 * 60 * 60 * 1000;
const LOG_LENGTH = 100;
const $ = (id) => document.getElementById(id);

let auth, db;
let user = null;
let busy = false;
let onAction = null;

function show({ heading, detail, puzzle, action, quiet, problem, note, log, signedIn }) {
  const put = (id, text) => {
    $(id).textContent = text ?? "";
    $(id).hidden = !text;
  };
  put("heading", heading);
  put("detail", detail);
  put("action", action?.label);
  put("problem", problem);
  put("note", note);
  $("action").className = quiet ? "quiet" : "main";
  $("action").disabled = false;
  onAction = action?.run ?? null;
  $("signout").hidden = !signedIn;
  showPuzzle(puzzle);
  showLog(log ?? []);
}

const formatFull = (tap) => `${formatDay(tap, "long", "long")} at ${formatTime(tap)}`;

const toTap = (data) => ({ time: data.checkedAt.toDate(), timeZone: data.timeZone });

function showPuzzle(puzzle) {
  $("puzzle").hidden = !puzzle;
  // Leave a revealed answer open when the page merely refreshes.
  if (puzzle && $("question").textContent === puzzle.question) return;
  $("reveal").open = false;
  $("question").textContent = puzzle?.question ?? "";
  $("answer").textContent = puzzle?.answer ?? "";
  $("why").textContent = puzzle?.why ?? "";
}

// Every time is shown as it was where the tap happened, wherever it is read.
function format(tap, options) {
  try {
    return new Intl.DateTimeFormat("en-SG", { ...options, timeZone: tap.timeZone }).format(tap.time);
  } catch {
    // A zone this browser does not know: use the reader's own.
    return new Intl.DateTimeFormat("en-SG", options).format(tap.time);
  }
}

// "9:42 pm GMT+8", kept on one line.
const formatTime = (tap) =>
  format(tap, { hour: "numeric", minute: "2-digit", timeZoneName: "shortOffset" }).replace(/\s/g, "\u00a0");

const formatDay = (tap, weekday, month) =>
  format(tap, { weekday, day: "numeric", month, year: "numeric" });

// One row per day, newest first, with every tap of that day in order.
function showLog(taps) {
  const days = new Map();
  for (const tap of taps) {
    const day = formatDay(tap, "short", "short");
    days.set(day, [formatTime(tap), ...(days.get(day) ?? [])]);
  }
  $("days").replaceChildren(
    ...[...days].map(([day, times]) => {
      const row = document.createElement("li");
      const date = document.createElement("span");
      const at = document.createElement("span");
      date.textContent = day;
      at.textContent = times.join(", ");
      row.append(date, at);
      return row;
    }),
  );
  $("log").hidden = days.size === 0;
}

async function recentTaps() {
  const newest = query(collection(db, "log"), orderBy("checkedAt", "desc"), limit(LOG_LENGTH));
  return (await getDocs(newest)).docs.map((entry) => toTap(entry.data()));
}

async function latestTap() {
  const snapshot = await getDoc(doc(db, "checkin", "latest"));
  return snapshot.exists() ? toTap(snapshot.data()) : null;
}

// The rules decide who is who, so no email address appears in this public code.
async function isPresser() {
  try {
    await getDoc(doc(db, "access", "writer"));
    return true;
  } catch (error) {
    if (error.code === "permission-denied") return false;
    throw error;
  }
}

function showSignIn(problem) {
  show({
    heading: "Welcome.",
    detail: "Sign in once on this phone. After that, it is just one tap.",
    action: { label: "Continue with Google", run: startSignIn },
    problem,
    note: "This is a private page. Only invited accounts can use it.",
  });
}

async function startSignIn() {
  try {
    const provider = new GoogleAuthProvider();
    provider.setCustomParameters({ prompt: "select_account" });
    await signInWithPopup(auth, provider);
  } catch (error) {
    console.error(error);
    const cancelled = ["auth/popup-closed-by-user", "auth/cancelled-popup-request"].includes(error.code);
    showSignIn(cancelled ? null : "The sign-in did not complete. Please try again.");
  }
}

async function load(problem) {
  const current = user;
  let view;
  try {
    const presser = await isPresser();
    const [latest, log] = await Promise.all([latestTap(), recentTaps()]);
    const home = latest !== null && Date.now() - latest.time < RECENT_MS;
    view = presser
      ? {
          heading: home ? "Safely back." : "Welcome home.",
          detail: home ? formatFull(latest) : null,
          puzzle: home ? puzzleOfTheDay() : null,
          action: { label: home ? "Home again" : "I’m home", run: tap },
          quiet: home,
          log,
          note: "You both see the same puzzle and log, including the time zone of each tap. Skip it whenever you like.",
        }
      : {
          heading: home ? "Home safe." : "No update yet.",
          detail: latest && (home ? "" : "Last time: ") + formatFull(latest),
          puzzle: puzzleOfTheDay(),
          log,
        };
  } catch (error) {
    console.error(error);
    view =
      error.code === "permission-denied"
        ? { heading: "No access.", detail: "This Google account is not invited. Try the other one." }
        : { heading: "Could not load.", action: { label: "Try again", run: () => load() }, quiet: true };
  }
  // Ignore an answer that arrives after signing out or switching account.
  if (user === current) show({ ...view, problem, signedIn: true });
}

async function currentIp() {
  try {
    const response = await fetch("https://api64.ipify.org?format=json", { signal: AbortSignal.timeout(5000) });
    const { ip } = await response.json();
    return ip || "unknown";
  } catch {
    return "unknown";
  }
}

// Best-effort and kept apart from the check-in: the IP is client-reported, and a
// failure here (slow lookup, rules not yet saved) must never block a tap.
async function recordSignIn() {
  try {
    const { timeZone } = Intl.DateTimeFormat().resolvedOptions();
    const ip = await currentIp();
    const batch = writeBatch(db);
    batch.set(doc(collection(db, "signins")), { at: serverTimestamp(), ip, tz: timeZone ?? null });
    await batch.commit();
  } catch (error) {
    console.error(error);
  }
}

async function tap() {
  $("action").textContent = "Saving…";
  try {
    // Both writes succeed or neither does, so the status and the log always agree.
    const { timeZone } = Intl.DateTimeFormat().resolvedOptions();
    const entry = { checkedAt: serverTimestamp(), ...(timeZone && { timeZone }) };
    const batch = writeBatch(db);
    batch.set(doc(db, "checkin", "latest"), entry);
    batch.set(doc(collection(db, "log")), entry);
    await batch.commit();
    recordSignIn();
  } catch (error) {
    console.error(error);
    return load("That did not save. Please try again.");
  }
  return load();
}

$("action").addEventListener("click", async () => {
  if (busy || !onAction) return;
  busy = true;
  $("action").disabled = true;
  try {
    await onAction();
  } finally {
    busy = false;
  }
});
$("signout").addEventListener("click", () => signOut(auth));

// Phones keep old tabs open for days; fetch the current status on return.
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && user && !busy) load();
});

if (firebaseConfig.apiKey) {
  const app = initializeApp(firebaseConfig);
  auth = getAuth(app);
  db = getFirestore(app);
  onAuthStateChanged(auth, (next) => {
    user = next;
    if (user) load();
    else showSignIn();
  });
} else {
  show({ heading: "Almost ready.", detail: "Sign-in is not set up yet." });
}
