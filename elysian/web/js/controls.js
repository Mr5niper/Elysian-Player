/* controls.js - Sliders, transport and toolbar controls, the intent object every user
   action goes through, window resize handles and keyboard shortcuts.
   Part of the frontend, split from one app.js; index.html loads
   these in order as plain scripts sharing one global scope. */

/* ---------- sliders ---------- */

function paint(el, v) {
  const pctText = (v * 100).toFixed(2) + "%";
  const fill = el.querySelector(".fill");
  if (fill.style.width === pctText) return;
  fill.style.width = pctText;
  el.querySelector(".knob").style.left = pctText;
}

function bindSlider(el, onCommit, onDrag) {
  const pct = (e) => {
    const r = el.getBoundingClientRect();
    return Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
  };
  let down = false;
  el.addEventListener("mousedown", (e) => {
    down = true; const v = pct(e); paint(el, v); onDrag && onDrag(v); e.preventDefault();
    schedule();          // a drag must track the pointer, not the idle rate
  });
  window.addEventListener("mousemove", (e) => {
    if (!down) return; const v = pct(e); paint(el, v); onDrag && onDrag(v);
  });
  window.addEventListener("mouseup", (e) => {
    if (!down) return; down = false; onCommit(pct(e));
  });
}

bindSlider($("seek"),
  (v) => { seeking = false; intent.seekTo(v * state.duration); },
  (v) => { seeking = true; $("t-now").textContent = fmt(v * state.duration); prev.tNow = null; });

let volTimer = 0;
let volHeld = false;
bindSlider($("vol"),
  (v) => { volHeld = false; intent.setVolume(v); },
  (v) => {
    volHeld = true;
    state.volume = v;
    clearTimeout(volTimer);
    volTimer = setTimeout(() => api().set_volume(v), 50);
  });

/* ---------- controls ----------
   Every action goes through `intent`, so a keypress and a click produce
   exactly the same local update before the command is posted. Previously only
   the click handlers updated optimistically, which made the mouse feel
   instant and the keyboard feel like it lagged by up to a poll interval. */

/* An optimistic change is only true locally until the backend agrees. A poll
   landing in between used to overwrite it and snap the control back, so a
   press looked like it did nothing and then happened twice. Each field is
   held at its predicted value until the snapshot reports the same thing, or
   the wait times out. */
const pending = {};
const PENDING_MS = 1500;

function predict(field, value) {
  pending[field] = { value, until: Date.now() + PENDING_MS };
  // The next poll interval is chosen when a poll ends, so a press made during
  // a slow idle wait would otherwise sit unconfirmed for up to a second.
  schedule();
}

/* Position is continuous, so it cannot be compared for equality. It is held
   at the predicted value until the backend reports something near it. */
let posPredict = null;

function predictPosition(seconds) {
  posPredict = { value: Math.max(0, seconds), until: Date.now() + PENDING_MS };
  schedule();
}

function settledPosition(incoming) {
  if (!posPredict) return incoming;
  if (Math.abs(incoming - posPredict.value) < 1.5 || Date.now() > posPredict.until) {
    posPredict = null;
    return incoming;
  }
  return posPredict.value;
}

function settled(field, incoming) {
  const p = pending[field];
  if (!p) return incoming;
  if (p.value === incoming || Date.now() > p.until) {
    delete pending[field];
    return incoming;
  }
  return p.value;
}

const intent = {
  togglePlay() {
    const playing = !state.playing;
    predict("playing", playing);
    state.playing = playing;
    const d = playing ? "M6 4h4v16H6zM14 4h4v16h-4z" : "M7 4l13 8-13 8z";
    prev.playIcon = d;
    $("play-path").setAttribute("d", d);
    $("play").title = playing ? "Pause" : "Play";
    api().toggle_play();
  },

  shuffle() {
    state.shuffle = !state.shuffle;
    predict("shuffle", state.shuffle);
    prev.shuffleOn = state.shuffle;
    $("shuffle").classList.toggle("on", state.shuffle);
    api().toggle_shuffle();
  },

  mute() {
    state.muted = !state.muted;
    predict("muted", state.muted);
    paintMuteIcon(state.muted);
    api().toggle_mute();
  },

  repeat() {
    const order = { none: "all", all: "one", one: "none" };
    state.repeat = order[state.repeat] || "all";
    predict("repeat", state.repeat);
    prev.repeatOn = state.repeat !== "none";
    prev.repeatLabel = state.repeat === "one" ? "Repeat one" : "Repeat";
    $("repeat").classList.toggle("on", prev.repeatOn);
    $("repeat-label").textContent = prev.repeatLabel;
    api().cycle_repeat();
  },

  setVolume(v) {
    v = Math.max(0, Math.min(1, v));
    state.volume = v;
    paint($("vol"), v);
    api().set_volume(v);
  },

  volumeBy(delta) { intent.setVolume(state.volume + delta); },

  seekTo(seconds) {
    if (state.duration <= 0) return;
    const v = Math.max(0, Math.min(1, seconds / state.duration));
    state.position = v * state.duration;
    predictPosition(state.position);
    paint($("seek"), v);
    prev.tNow = null;
    setText($("t-now"), "tNow", fmt(state.position));
    api().seek(state.position);
  },

  seekBy(delta) { intent.seekTo(state.position + delta); },

  // A track change has no local answer for "which track", but the transport
  // can be reset immediately so the press visibly registers.
  next() { intent._resetTransport(); api().next_track(); },
  previous() { intent._resetTransport(); api().previous(); },

  _resetTransport() {
    predictPosition(0);
    state.position = 0;
    paint($("seek"), 0);
    prev.tNow = null;
    setText($("t-now"), "tNow", "0:00");
  },

  playTrack(id) { intent._resetTransport(); api().play_id(id); },

  toggleMaximise() {
    const maxed = !state.maximized;
    state.maximized = maxed;
    predict("maximized", maxed);
    prev.maximized = maxed;
    $("max-box").style.display = maxed ? "none" : "";
    $("max-restore").style.display = maxed ? "" : "none";
    $("win-max").title = maxed ? "Restore" : "Maximise";
    // Growing or shrinking is certain here - unlike a plain drag-resize,
    // which has to guess from window area - so the resize this triggers
    // does not have to guess either. Consumed once by that resize's
    // debounced callback, then cleared, so an unrelated drag afterward
    // still falls back to the area comparison.
    libMaximizeToggleGrew = maxed;
    api().win_maximise();
  },

  removeSelected() {
    if (!selected.size) return;
    api().remove(Array.from(selected));
    selected.clear();
    paintRowStates();
  },
  removeOne(id) {
    api().remove([id]);
    selected.delete(id);
    if (selectionAnchor === id) selectionAnchor = null;
    paintRowStates();
  },
  clearPlaylist() {
    if (!state.tracks.length) return;
    openConfirm("Clear the entire playlist?", () => {
      selected.clear();
      selectionAnchor = null;
      api().clear_playlist();
      paintRowStates();
    });
  },
};

const wire = (id, fn) => $(id).addEventListener("click", (e) => { e.preventDefault(); fn(); });

/* Frameless live resize.
   This calls win_resize_to() on every pointermove, throttled to once per
   animation frame - a genuine, live resize of the real window, the same
   as any ordinary Windows app. Nothing else is drawn anywhere; the
   window's own content is what changes shape, in place, as the mouse
   moves.

   An earlier version of this deferred the real resize to pointerup only,
   because calling it live used to make the window occasionally detach
   from the cursor mid-drag and reattach somewhere else - sometimes off
   screen. That turned out to be a real bug in pywebview's own
   Window.resize() (confirmed by reading webview/platforms/winforms.py
   directly): its SetWindowPos() call passes flags=64 (SWP_SHOWWINDOW)
   and nothing else, so every resize call also nudged this window's
   activation and z-order, and WebView2 - Chromium underneath - drops its
   own internal pointer capture the instant its host window's activation
   changes. See the docstring on Api.win_resize_to in api.py for the
   fix: it now calls SetWindowPos() directly with SWP_NOACTIVATE and
   SWP_NOZORDER, so a resize never touches activation or z-order at all.
   With the real cause fixed, live resizing here is safe again, and there
   is no need for any separate preview to fake it.
   700/420 match config.MIN_WIDTH/MIN_HEIGHT on the Python side, not
   arbitrary - kept as literals since JS has no access to that config
   directly, but intentionally the same numbers, not a coincidence. */
const RESIZE_MIN_W = 700;
const RESIZE_MIN_H = 420;
let resizeRaf = 0;
let resizePending = null;

function clampResizeSize(w, h) {
  return {
    width: Math.max(RESIZE_MIN_W, Math.round(w || 0)),
    height: Math.max(RESIZE_MIN_H, Math.round(h || 0)),
  };
}

function flushResize(edge) {
  resizeRaf = 0;
  const a = api();
  if (!a || !resizePending) return;
  a.win_resize_to(edge, resizePending.width, resizePending.height);
}

/* Coalesced to at most one call per animation frame: a fast real drag
   fires far more pointermove events than the window can actually redraw
   in response to, and there is no reason to cross the IPC bridge (let
   alone touch Win32) more often than that. */
function scheduleResize(edge, size) {
  resizePending = size;
  if (!resizeRaf) resizeRaf = requestAnimationFrame(() => flushResize(edge));
}

function wireResizeHandle(id) {
  const el = $(id);
  if (!el) return;
  const edge = el.dataset.edge || "";
  const growsRight = edge.includes("right");
  const growsLeft = edge.includes("left");
  const growsDown = edge.includes("bottom");
  const growsUp = edge.includes("top");

  const start = async (e) => {
    e.preventDefault();
    e.stopPropagation();

    const a = api();
    if (!a || typeof a.win_resize_to !== "function") return;

    let geom = { width: window.outerWidth, height: window.outerHeight };
    if (typeof a.win_geometry === "function") {
      try {
        const got = await a.win_geometry();
        if (got && got.width && got.height) geom = got;
      } catch (_) {
        // fall back to outerWidth/outerHeight
      }
    }

    const startX = e.screenX;
    const startY = e.screenY;
    const startW = geom.width || window.outerWidth;
    const startH = geom.height || window.outerHeight;
    let alive = true;

    const onMove = (ev) => {
      if (!alive) return;
      const dx = ev.screenX - startX;
      const dy = ev.screenY - startY;

      let w = startW;
      let h = startH;
      if (growsRight) w = startW + dx;
      if (growsLeft) w = startW - dx;
      if (growsDown) h = startH + dy;
      if (growsUp) h = startH - dy;

      scheduleResize(edge, clampResizeSize(w, h));
    };

    const finish = () => {
      if (!alive) return;
      alive = false;
      try { el.releasePointerCapture(e.pointerId); } catch (_) {}
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      if (resizeRaf) { cancelAnimationFrame(resizeRaf); resizeRaf = 0; }
      resizePending = null;
      document.body.classList.remove("resizing");
    };

    const onUp = () => finish();
    const onCancel = () => finish();

    document.body.classList.add("resizing");
    try { el.setPointerCapture(e.pointerId); } catch (_) {}
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
  };

  el.addEventListener("pointerdown", start);
}
wire("play", () => intent.togglePlay());
wire("prev", () => intent.previous());
wire("next", () => intent.next());
wire("shuffle", () => intent.shuffle());
wire("repeat", () => intent.repeat());
wire("ic-add", () => api().add_files());
wire("ic-folder", () => api().add_folder());
wire("btn-load", () => api().load_m3u());
wire("btn-save", () => api().save_m3u());
wire("btn-clear", () => intent.clearPlaylist());
wire("volicon", () => intent.mute());
wire("modal-yes", () => {
  const fn = modalYes;
  closeConfirm();
  if (fn) fn();
});
wire("modal-no", () => closeConfirm());
// Clicking the dimmed backdrop declines, like pressing Escape.
$("modal").addEventListener("click", (e) => {
  if (e.target === $("modal")) closeConfirm();
});
wire("win-min", () => api().win_minimise());
wire("win-max", () => intent.toggleMaximise());
wire("win-close", () => api().win_close());

wireResizeHandle("resize-top");
wireResizeHandle("resize-right");
wireResizeHandle("resize-bottom");
wireResizeHandle("resize-left");
wireResizeHandle("resize-tl");
wireResizeHandle("resize-tr");
wireResizeHandle("resize-br");
wireResizeHandle("resize-bl");

$("titlebar").addEventListener("dblclick", (e) => {
  if (e.target.closest(".winbtn")) return;
  intent.toggleMaximise();
});

$("filter").addEventListener("input", () => renderList(true));

/* True for anything the keyboard should be going into rather than the
   player. Covers text fields, textareas, selects and contenteditable, so a
   field added later is exempt without anyone having to remember to add it
   here. Buttons, checkboxes and sliders are not: those want the arrow and
   space keys to mean what the browser makes them mean. */
const NOT_TYPING = new Set([
  "button", "checkbox", "color", "file", "hidden", "image",
  "radio", "range", "reset", "submit",
]);

function isTypingTarget(el) {
  if (!el || !el.tagName) return false;
  if (el.isContentEditable) return true;
  const tag = el.tagName.toUpperCase();
  if (tag === "TEXTAREA" || tag === "SELECT") return true;
  if (tag !== "INPUT") return false;
  return !NOT_TYPING.has((el.type || "text").toLowerCase());
}

document.addEventListener("keydown", (e) => {
  if (tagModalOpen()) {
    if (e.key === "Escape") { e.preventDefault(); closeTagEditor(); }
    return;
  }
  if (plsPickOpen()) {
    // The new playlist picker owns the keyboard while it is up.
    if (e.key === "Escape") { e.preventDefault(); plsClosePicker(); }
    return;
  }
  if (modalOpen()) {
    // The dialog owns the keyboard: Escape declines, and Enter or Space
    // activate whichever button holds focus (the browser default). Nothing
    // falls through, or Space would toggle playback behind the dialog.
    if (e.key === "Escape") { e.preventDefault(); closeConfirm(); }
    return;
  }
  // Anything being typed into owns the keyboard. Naming the one filter
  // box meant every field added later, the library filter among them,
  // silently fired the transport shortcuts: a space in a search box
  // paused the music and the arrows seeked.
  if (isTypingTarget(e.target)) {
    if (e.key === "Escape") {
      const field = e.target;
      field.value = "";
      field.blur();
      if (field === $("filter")) renderList(true);
      else if (field === $("libfilter")) applyLibraryFilter("", true);
    }
    return;
  }
  const k = e.key;
  if (k === " ") { e.preventDefault(); intent.togglePlay(); }
  else if (k === "ArrowLeft") {
    e.preventDefault();
    e.ctrlKey ? intent.previous() : intent.seekBy(-5);
  }
  else if (k === "ArrowRight") {
    e.preventDefault();
    e.ctrlKey ? intent.next() : intent.seekBy(5);
  }
  else if (k === "ArrowUp") { e.preventDefault(); intent.volumeBy(0.05); }
  else if (k === "ArrowDown") { e.preventDefault(); intent.volumeBy(-0.05); }
  else if (k === "Delete" && e.ctrlKey && e.shiftKey) {
    e.preventDefault();
    intent.clearPlaylist();
  }
  else if (k === "Delete" && plsEditorActive()) { plsRemoveSelected(); }
  else if (k === "Delete") { intent.removeSelected(); }
  else if (e.ctrlKey && (k === "a" || k === "A") && plsEditorActive()) {
    e.preventDefault();
    plsSelectAll();
  }
  else if (k === "Enter") {
    /* Enter is also the default activation key for whatever control has
       keyboard focus. Tabbing to Shuffle and pressing Enter used to both
       toggle shuffle and restart the selected row from here, because the
       button's own click and this shortcut fired on the same keydown.
       Play-selected is a playlist shortcut, so it only applies when focus
       is not sitting on a control. Space stays global on purpose: a click
       leaves the clicked button focused, and Space after clicking Shuffle
       should still mean play/pause, not shuffle again. */
    const t = e.target;
    const tag = t && t.tagName ? t.tagName.toLowerCase() : "";
    const onControl = tag === "button" || tag === "input" ||
        tag === "select" || tag === "textarea" ||
        !!(t && t.closest && t.closest(".slider, .winbtn"));
    if (!onControl && selected.size) intent.playTrack(Array.from(selected)[0]);
  }
  else if (k === "/") { e.preventDefault(); setView("playlists"); $("filter").focus(); }
  else if (e.ctrlKey && (k === "i" || k === "I") && view === "library") {
    e.preventDefault();
    const paths = libEditablePaths();
    if (paths.length) openTagEditor(paths);
  }
});


