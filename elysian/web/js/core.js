/* core.js - Shared state and small helpers every other script uses, and the
   switch between the Now Playing, Playlist and Library views.
   Part of the frontend, split from one app.js; index.html loads
   these in order as plain scripts sharing one global scope. */

const $ = (id) => document.getElementById(id);
const api = () => window.pywebview && window.pywebview.api;

let state = {
  tracks: [], current_id: -1, playing: false, position: 0, duration: 0,
  volume: 0.8, muted: false, shuffle: false, repeat: "none", peaks: [],
};
let selected = new Set();
let seeking = false;
let draggingId = null;
let view = null;

/* Everything already written to the DOM. Nothing is touched unless the new
   value differs. Re-rendering on every tick is what made buttons unclickable:
   replacing a node between mousedown and mouseup means the browser never
   fires a click at all. */
const prev = {
  playIcon: null, npTitle: null, npArtist: null, art: null,
  status: null, repeatLabel: null, tNow: null, tTotal: null, maximized: null,
  shuffleOn: null, repeatOn: null,
  listSig: null, currentId: null, selSig: null,
  waveW: 0, waveH: 0, waveSig: null,
  // Set from index.html's own early application of this same color
  // (see its inline script), not left null: applyTick's first real tick
  // otherwise always finds this unset and calls applyTheme() again for
  // a color that already matches, which used to also restart the
  // canvas color animation from scratch even though nothing visible
  // needed to change.
  themeColor: window.ELYSIAN_INITIAL_THEME_COLOR || null,
};

const fmt = (s) => {
  s = Math.max(0, Math.floor(s || 0));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

const esc = (s) => String(s == null ? "" : s)
  .replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

function setText(el, key, value) {
  if (prev[key] === value) return;
  prev[key] = value;
  el.textContent = value;
}

function setClass(el, key, cls, on) {
  if (prev[key] === on) return;
  prev[key] = on;
  el.classList.toggle(cls, on);
}

/* ---------- views ---------- */

function setView(name) {
  if (view === name) return;
  view = name;
  $("view-now").classList.toggle("hidden", name !== "now");
  $("view-list").classList.toggle("hidden", name !== "playlists");
  $("view-library").classList.toggle("hidden", name !== "library");
  // Add files and Add folder put tracks in the playlist, so they have
  // nothing to do with the library, which has its own Folders panel.
  document.querySelector(".headicons")
          .classList.toggle("hidden", name === "library");
  $("panel-title").textContent =
    name === "now" ? "Now playing" : (name === "library" ? "Library" : "Playlist");
  document.querySelectorAll(".navitem").forEach((n) =>
    n.classList.toggle("active", n.dataset.view === name));
  if (name === "now") {
    prev.waveW = 0; prev.waveSig = null; drawWave();
    // Runs the exact same "enter this mode" sequence cycleVisualizer
    // uses when double-clicking lands on a mode - not separate,
    // only-supposedly-equivalent logic. vizMode itself was left
    // untouched by navigating away (see the else branch below), and its
    // state was already cleared out the moment we left, not held onto
    // in memory in the meantime - so this now behaves identically to
    // double-clicking back to the same mode from the album-cover view.
    if (vizMode !== 0) enterVisualizerMode();
  } else {
    // Clears every mode's own state immediately on leaving - nothing
    // sits frozen in memory for the entire time this view isn't visible.
    // vizMode itself is left alone, so coming back to "now" still lands
    // on the same mode; it just starts that mode fresh (the normal
    // "not inited yet" path each mode already has) rather than picking
    // back up from state that had been held onto the whole time away.
    resetVisualizerModeState();
    clearTimeout(vizTimer);
  }
  // While hidden the list has no height, so its row window was computed
  // against a fallback. Recompute against the real height now that it shows,
  // covering a window resized while the Now Playing view was up.
  if (name === "playlists") renderWindow(false);
  // Ask for the pane's contents the first time it is opened, rather than
  // querying a database nobody is looking at on startup.
  if (name === "library") {
    libraryOpened();
    // Re-measure the expanded album's outline connectors now that this view
    // is visible. See refreshExpandedBorderUntilSettled.
    refreshExpandedBorderUntilSettled();
  } else { libShowFolders = false; libConfirmRemove = null; }
}

document.querySelectorAll(".navitem").forEach((n) =>
  n.addEventListener("click", () => setView(n.dataset.view)));

