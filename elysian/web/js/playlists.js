/* playlists.js - The Library's Playlists tab: the .m3u and .m3u8 files
   found in the library folders, and an editor for one of them.
   Part of the frontend; index.html loads it after library-view.js, whose
   globals (libView, libFilterByView, renderLibrary) it uses.

   Every change is written back to the file a moment after it is made, so
   there is no separate Save. Undo steps back through this session's
   changes to the open playlist.

   Rows are addressed by a per-entry id, never by path: a playlist can name
   the same song twice, and selection, dragging and removal must act on the
   one row that was clicked. */

const PLS_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="3" y1="6" x2="15" y2="6"/><line x1="3" y1="12" x2="15" y2="12"/><line x1="3" y1="18" x2="11" y2="18"/><circle cx="19" cy="16" r="3"/><line x1="22" y1="16" x2="22" y2="7"/></svg>';

let plsItems = [];          // the playlists, from playlists_list
let plsListInfo = { searching: false, folder: "" };
let plsListLoaded = false;
let plsRevision = -1;       // last playlists_revision acted on
let plsCur = null;          // the open playlist: {path, name, folder, encoding, entries}
let plsUid = 0;
let plsSel = new Set();     // uids
let plsAnchor = null;       // uid a shift range measures from
let plsHistory = [];        // earlier entry lists, newest last
let plsSaveTimer = 0;
let plsSaveState = "";      // "", "saving", "saved", or an error message
let plsDragUids = null;     // rows being reordered
let plsDragPaths = null;    // library tracks being dragged toward the dock
let plsPaintedPlaying = null;

function plsOnTab() {
  return view === "library" && libView === "playlists" && !libShowFolders;
}

function plsEditorActive() {
  return plsOnTab() && plsCur !== null;
}

function plsNeedle() {
  return (libFilterByView.playlists || "").toLowerCase();
}

/* ---- the list of playlists ---- */

function plsLoadList() {
  const a = api();
  if (!a || typeof a.playlists_list !== "function") return Promise.resolve();
  return a.playlists_list().then((r) => {
    if (!r) return;
    plsItems = Array.isArray(r.items) ? r.items : [];
    plsListInfo = { searching: !!r.searching, folder: r.folder || "" };
    plsListLoaded = true;
    if (plsOnTab() && !plsCur) plsRender();
  }).catch(() => {});
}

function plsRenderList() {
  const needle = plsNeedle();
  const rows = needle
    ? plsItems.filter((it) => it.name.toLowerCase().includes(needle))
    : plsItems;
  const n = plsItems.length;
  $("plslist-title").textContent = plsListInfo.searching
    ? "Looking for playlists in your library folders..."
    : (n ? fmtCount(n, "playlist", "playlists") : "");
  const box = $("plslist");
  if (!rows.length) {
    let msg;
    if (!plsListLoaded || plsListInfo.searching) msg = "";
    else if (needle) msg = "No playlist names match the filter.";
    else if (!plsListInfo.folder) msg = "Add a library folder first. Playlists are found in, and saved to, your library folders.";
    else msg = "No playlists found in your library folders. New Playlist makes one in any of them.";
    box.innerHTML = msg ? `<div class="plsempty">${msg}</div>` : "";
    return;
  }
  box.innerHTML = rows.map((it) => {
    const i = plsItems.indexOf(it);
    return `<div class="librow plsitem" data-i="${i}" title="${esc(it.path)}">
      <div class="n">${PLS_ICON}</div>
      <div class="t">${esc(it.name)}</div>
      <div class="a">${it.count >= 0 ? fmtCount(it.count, "track", "tracks") : ""}</div>
      <div class="al">${esc(it.folder)}</div>
      <div class="d"></div></div>`;
  }).join("");
}

$("plslist").addEventListener("click", (e) => {
  const row = e.target.closest(".plsitem");
  if (!row) return;
  const it = plsItems[Number(row.dataset.i)];
  if (it) plsOpen(it.path);
});

$("plslist").addEventListener("dblclick", (e) => {
  const row = e.target.closest(".plsitem");
  if (!row) return;
  const it = plsItems[Number(row.dataset.i)];
  const a = api();
  if (!it || !a) return;
  // The single click before this already started opening it; play once
  // its entries are in.
  a.playlists_open(it.path).then((r) => {
    if (!r || r.error) return;
    const paths = r.entries.filter((x) => !x.missing && !x.stream).map((x) => x.path);
    if (paths.length) a.library_play_context(paths, paths[0], "playlist", r.name);
  }).catch(() => {});
});

$("pls-new").addEventListener("click", () => plsOpenPicker([], "New Playlist"));

/* ---- one playlist ---- */

function plsOpen(path, rename) {
  const a = api();
  if (!a) return;
  a.playlists_open(path).then((r) => {
    if (!r) return;
    if (r.error) {
      plsCur = null;
      plsRender();
      $("plslist-title").textContent = r.error;
      return;
    }
    const same = plsCur && plsCur.path === r.path;
    plsCur = {
      path: r.path, name: r.name, folder: r.folder,
      encoding: r.encoding || "utf-8",
      entries: r.entries.map((x) => Object.assign({ uid: ++plsUid }, x)),
    };
    // Rows get new ids on every read, so a selection never carries over.
    plsSel.clear();
    plsAnchor = null;
    if (!same) {
      plsHistory = [];
      $("plstracks").scrollTop = 0;
    }
    plsSaveState = "";
    plsRender();
    if (rename) {
      const box = $("pls-name");
      box.focus();
      box.select();
    }
  }).catch(() => {});
}

function plsClose() {
  plsFlushSave();
  plsCur = null;
  plsSel.clear();
  plsAnchor = null;
  plsHistory = [];
  plsLoadList();
  plsRender();
}

function plsVisibleEntries() {
  if (!plsCur) return [];
  const needle = plsNeedle();
  if (!needle) return plsCur.entries;
  return plsCur.entries.filter((x) =>
    `${x.title}\u0000${x.artist}\u0000${x.album}`.toLowerCase().includes(needle));
}

function plsRenderInfo() {
  if (!plsCur) return;
  const all = plsCur.entries;
  const seconds = all.reduce((s, x) => s + (x.duration || 0), 0);
  const missing = all.filter((x) => x.missing).length;
  const bits = [`${fmtCount(all.length, "track", "tracks")}, ${fmt(seconds)}`];
  if (missing) bits.push(`${missing} missing`);
  if (plsSel.size) bits.push(`${plsSel.size} selected`);
  bits.push(esc(plsCur.folder));
  let tail = "";
  if (plsSaveState === "saving") tail = " &middot; Saving...";
  else if (plsSaveState === "saved") tail = " &middot; Saved";
  else if (plsSaveState) tail = ` &middot; <span class="err">${esc(plsSaveState)}</span>`;
  $("plsinfo").innerHTML = bits.join(" &middot; ") + tail;
}

function plsRenderTracks() {
  const rows = plsVisibleEntries();
  const box = $("plstracks");
  if (!plsCur.entries.length) {
    box.innerHTML = '<div class="plsempty">This playlist is empty. Drag tracks '
      + 'onto it from Albums, Artists, Genres or Songs, or select them there '
      + 'and use Add to saved playlist.</div>';
    return;
  }
  if (!rows.length) {
    box.innerHTML = '<div class="plsempty">No tracks match the filter.</div>';
    return;
  }
  const pos = new Map(plsCur.entries.map((x, i) => [x.uid, i + 1]));
  box.innerHTML = rows.map((x) => {
    const cls = ["librow", "plsrow"];
    if (x.missing) cls.push("missing");
    if (plsSel.has(x.uid)) cls.push("selected");
    return `<div class="${cls.join(" ")}" draggable="true" data-uid="${x.uid}"
        data-num="${pos.get(x.uid)}" title="${esc(x.path)}">
      <div class="n">${pos.get(x.uid)}</div>
      <div class="t">${esc(x.title)}</div>
      <div class="a">${esc(x.artist)}</div>
      <div class="al">${esc(x.album)}</div>
      <div class="d">${x.duration ? fmt(x.duration) : ""}</div>
    </div>`;
  }).join("");
  plsPaintedPlaying = null;
  plsPaintPlaying();
}

function plsPaintSelection() {
  $("plstracks").querySelectorAll(".plsrow").forEach((row) =>
    row.classList.toggle("selected", plsSel.has(Number(row.dataset.uid))));
  $("pls-remove").disabled = plsSel.size === 0;
  plsRenderInfo();
}

function plsPaintPlaying() {
  const key = pathKey(libPlayingPath);
  $("plstracks").querySelectorAll(".plsrow").forEach((row) => {
    const x = plsCur && plsCur.entries.find((e) => e.uid === Number(row.dataset.uid));
    const on = !!(x && key && pathKey(x.path) === key);
    if (row.classList.contains("playing") === on) return;
    row.classList.toggle("playing", on);
    row.querySelector(".n").textContent = on ? "\u25B6" : row.dataset.num;
  });
  plsPaintedPlaying = libPlayingPath;
}

function plsRender() {
  const on = plsOnTab();
  $("plsview").classList.toggle("hidden", !on);
  if (!on) return;
  const editing = plsCur !== null;
  $("plslistpane").classList.toggle("hidden", editing);
  $("plseditpane").classList.toggle("hidden", !editing);
  if (!editing) { plsRenderList(); return; }
  const box = $("pls-name");
  if (document.activeElement !== box) box.value = plsCur.name;
  $("pls-undo").disabled = plsHistory.length === 0;
  $("pls-remove").disabled = plsSel.size === 0;
  plsRenderTracks();
  plsRenderInfo();
}

/* ---- changing the open playlist ---- */

function plsChange(entries) {
  plsHistory.push(plsCur.entries);
  if (plsHistory.length > 50) plsHistory.shift();
  plsCur.entries = entries;
  const alive = new Set(entries.map((x) => x.uid));
  plsSel = new Set(Array.from(plsSel).filter((u) => alive.has(u)));
  plsRender();
  plsScheduleSave();
}

function plsScheduleSave() {
  plsSaveState = "saving";
  plsRenderInfo();
  clearTimeout(plsSaveTimer);
  plsSaveTimer = setTimeout(plsSaveNow, 350);
}

/* Saves, renames and deletes run one after another, never side by side:
   each bridge call runs on a thread of its own, so two saves in quick
   succession could otherwise land in the wrong order, and a rename could
   move the file out from under a save still writing it. */
let plsChain = Promise.resolve();

function plsQueue(step) {
  plsChain = plsChain.then(step).catch(() => {});
  return plsChain;
}

function plsSaveNow() {
  plsSaveTimer = 0;
  const a = api();
  if (!a || !plsCur) return;
  const cur = plsCur;
  const entries = cur.entries.map((x) => ({
    path: x.path, title: x.title, artist: x.artist,
    duration: x.duration || 0, stream: !!x.stream,
  }));
  plsQueue(() => a.playlists_save(cur.path, entries, cur.encoding).then((r) => {
    if (plsCur !== cur) return;
    plsSaveState = r && r.error ? r.error : "saved";
    plsRenderInfo();
  }).catch(() => {
    if (plsCur === cur) { plsSaveState = "Could not save"; plsRenderInfo(); }
  }));
}

/* Write any pending change now, before the playlist is closed or left. */
function plsFlushSave() {
  if (plsSaveTimer) { clearTimeout(plsSaveTimer); plsSaveNow(); }
}

function plsRemoveSelected() {
  if (!plsCur || !plsSel.size) return;
  plsChange(plsCur.entries.filter((x) => !plsSel.has(x.uid)));
  plsSel.clear();
  plsPaintSelection();
}

function plsSelectAll() {
  plsSel = new Set(plsVisibleEntries().map((x) => x.uid));
  plsPaintSelection();
}

/* Moves the rows in uids, keeping their order, to sit before (or after)
   the row target. A target that is itself being moved means no change. */
function plsMove(uids, target, after) {
  if (!plsCur || uids.has(target)) return;
  const moving = plsCur.entries.filter((x) => uids.has(x.uid));
  const rest = plsCur.entries.filter((x) => !uids.has(x.uid));
  let at = rest.findIndex((x) => x.uid === target);
  if (at < 0) return;
  if (after) at += 1;
  const next = rest.slice(0, at).concat(moving, rest.slice(at));
  if (next.every((x, i) => x === plsCur.entries[i])) return;
  plsChange(next);
}

const PLS_SORTS = [
  { label: "Title", key: (x) => (x.title || "").toLowerCase() },
  { label: "Artist", key: (x) => `${(x.artist || "").toLowerCase()}\u0000${(x.album || "").toLowerCase()}` },
  { label: "Album", key: (x) => `${(x.album || "").toLowerCase()}\u0000${(x.artist || "").toLowerCase()}` },
  { label: "Length", key: (x) => x.duration || 0 },
  { label: "File location", key: (x) => (x.path || "").toLowerCase() },
];

function plsSortBy(keyOf) {
  // Decorated so equal keys keep their current order.
  const next = plsCur.entries.map((x, i) => [keyOf(x), i, x])
    .sort((p, q) => (p[0] < q[0] ? -1 : p[0] > q[0] ? 1 : p[1] - q[1]))
    .map((p) => p[2]);
  plsChange(next);
}

function plsSortMenu() {
  if (!plsCur) return;
  const items = PLS_SORTS.map((s) => ({ label: `Sort by ${s.label}`,
                                         run: () => plsSortBy(s.key) }));
  items.push(null);
  items.push({ label: "Reverse order", run: () => plsChange(plsCur.entries.slice().reverse()) });
  items.push({ label: "Shuffle", run: () => {
    const next = plsCur.entries.slice();
    for (let i = next.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [next[i], next[j]] = [next[j], next[i]];
    }
    plsChange(next);
  } });
  items.push(null);
  items.push({ label: "Remove duplicates", run: () => {
    const seen = new Set();
    plsChange(plsCur.entries.filter((x) => {
      const k = pathKey(x.path);
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    }));
  } });
  items.push({ label: "Remove missing files", run: () =>
    plsChange(plsCur.entries.filter((x) => !x.missing)) });
  plsShowMenu($("pls-sort"), items);
}

function plsPlayablePaths(entries) {
  return entries.filter((x) => !x.missing && !x.stream).map((x) => x.path);
}

function plsPlayFrom(entry) {
  const a = api();
  if (!a || !plsCur) return;
  const paths = plsPlayablePaths(plsCur.entries);
  if (!paths.length) return;
  const start = entry && !entry.missing && !entry.stream ? entry.path : paths[0];
  a.library_play_context(paths, start, "playlist", plsCur.name);
}

function plsRename() {
  const box = $("pls-name");
  const a = api();
  if (!plsCur || !a) return;
  const name = box.value.trim();
  if (!name || name === plsCur.name) { box.value = plsCur.name; return; }
  plsFlushSave();
  const cur = plsCur;
  plsQueue(() => a.playlists_rename(cur.path, name).then((r) => {
    if (!r || r.error) {
      if (plsCur !== cur) return;
      box.value = cur.name;
      plsSaveState = (r && r.error) || "Could not rename";
      plsRenderInfo();
      return;
    }
    // Kept even when the editor has since been closed (Back takes the
    // focus away, which is what renames), so the list shows the new name.
    cur.path = r.path;
    cur.name = r.name;
    if (plsCur === cur) box.value = r.name;
    plsLoadList();
  }).catch(() => { if (plsCur === cur) box.value = cur.name; }));
}

/* ---- wiring for the editor ---- */

$("pls-back").addEventListener("click", plsClose);
$("pls-sort").addEventListener("click", (e) => { e.stopPropagation(); plsSortMenu(); });
$("pls-undo").addEventListener("click", () => {
  if (!plsCur || !plsHistory.length) return;
  plsCur.entries = plsHistory.pop();
  plsRender();
  plsScheduleSave();
});
$("pls-remove").addEventListener("click", plsRemoveSelected);
$("pls-queue").addEventListener("click", () => {
  const a = api();
  if (!a || !plsCur) return;
  const chosen = plsSel.size
    ? plsCur.entries.filter((x) => plsSel.has(x.uid)) : plsCur.entries;
  const paths = plsPlayablePaths(chosen);
  if (paths.length) a.library_enqueue(paths);
});
$("pls-play").addEventListener("click", () => {
  if (!plsCur) return;
  const first = plsCur.entries.find((x) => plsSel.has(x.uid));
  plsPlayFrom(first || null);
});
$("pls-delete").addEventListener("click", () => {
  if (!plsCur) return;
  const cur = plsCur;
  openConfirm(`Delete the playlist "${cur.name}"? The file goes to the `
              + "Recycle Bin where Windows has one for that folder.", () => {
    const a = api();
    if (!a) return;
    clearTimeout(plsSaveTimer);
    plsSaveTimer = 0;
    plsQueue(() => a.playlists_delete(cur.path).then((r) => {
      if (r && r.error) {
        if (plsCur === cur) { plsSaveState = r.error; plsRenderInfo(); }
        return;
      }
      if (plsCur === cur) plsCur = null;
      plsLoadList();
      plsRender();
    }));
  });
});

$("pls-name").addEventListener("keydown", (e) => {
  // Handled here so the page-wide Escape, which empties whatever field
  // has focus, never blanks the name.
  if (e.key === "Enter") { e.preventDefault(); e.stopPropagation(); $("pls-name").blur(); }
  else if (e.key === "Escape") {
    e.preventDefault();
    e.stopPropagation();
    if (plsCur) $("pls-name").value = plsCur.name;
    $("pls-name").blur();
  }
});
$("pls-name").addEventListener("blur", plsRename);

$("plstracks").addEventListener("click", (e) => {
  const row = e.target.closest(".plsrow");
  if (!row) return;
  const uid = Number(row.dataset.uid);
  if (e.shiftKey && plsAnchor !== null) {
    const order = plsVisibleEntries().map((x) => x.uid);
    let i = order.indexOf(plsAnchor);
    let j = order.indexOf(uid);
    if (i >= 0 && j >= 0) {
      if (i > j) [i, j] = [j, i];
      if (!e.ctrlKey) plsSel = new Set();
      order.slice(i, j + 1).forEach((u) => plsSel.add(u));
    } else {
      plsSel = new Set([uid]);
      plsAnchor = uid;
    }
  } else if (e.ctrlKey) {
    plsSel.has(uid) ? plsSel.delete(uid) : plsSel.add(uid);
    plsAnchor = uid;
  } else {
    plsSel = new Set([uid]);
    plsAnchor = uid;
  }
  plsPaintSelection();
});

$("plstracks").addEventListener("dblclick", (e) => {
  const row = e.target.closest(".plsrow");
  if (!row || !plsCur) return;
  plsPlayFrom(plsCur.entries.find((x) => x.uid === Number(row.dataset.uid)));
});

/* ---- dragging rows to reorder ---- */

function plsClearDropMark() {
  $("plstracks").querySelectorAll(".dragover, .dragover-after")
    .forEach((el) => el.classList.remove("dragover", "dragover-after"));
}

/* The row a drop lands on, and whether it goes after it: the lower half
   of the last row, or the space under it, means the very end. */
function plsDropTarget(e) {
  const rows = $("plstracks").querySelectorAll(".plsrow");
  if (!rows.length) return null;
  const row = e.target.closest(".plsrow");
  const last = rows[rows.length - 1];
  if (row && row !== last) return { row, after: false };
  const r = last.getBoundingClientRect();
  if (e.clientY >= r.top + r.height / 2) return { row: last, after: true };
  return { row: last, after: false };
}

$("plstracks").addEventListener("dragstart", (e) => {
  const row = e.target.closest(".plsrow");
  if (!row) return;
  const uid = Number(row.dataset.uid);
  if (!plsSel.has(uid)) {
    plsSel = new Set([uid]);
    plsAnchor = uid;
    plsPaintSelection();
  }
  plsDragUids = new Set(plsSel);
  e.dataTransfer.effectAllowed = "move";
  try { e.dataTransfer.setData("text/plain", "elysian-playlist-rows"); } catch (_) {}
  requestAnimationFrame(() => {
    $("plstracks").querySelectorAll(".plsrow.selected")
      .forEach((r) => r.classList.add("dragging"));
  });
});

$("plstracks").addEventListener("dragover", (e) => {
  if (!plsDragUids) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = "move";
  const t = plsDropTarget(e);
  const cls = t && t.after ? "dragover-after" : "dragover";
  if (t && t.row.classList.contains(cls)) return;
  plsClearDropMark();
  if (t) t.row.classList.add(cls);
  // Scroll while dragging near either edge, so a long playlist can be
  // reordered end to end in one drag.
  const box = $("plstracks").getBoundingClientRect();
  if (e.clientY < box.top + 30) $("plstracks").scrollTop -= 12;
  else if (e.clientY > box.bottom - 30) $("plstracks").scrollTop += 12;
});

$("plstracks").addEventListener("drop", (e) => {
  if (!plsDragUids) return;
  e.preventDefault();
  // Stopped here, like the queue's own reorder: pywebview listens for
  // drops on the document (for files from Explorer) and serializes the
  // whole page for every one it sees, which on a large library froze the
  // app for about a minute per drag.
  e.stopPropagation();
  const t = plsDropTarget(e);
  const uids = plsDragUids;
  plsDragUids = null;
  plsClearDropMark();
  if (t) plsMove(uids, Number(t.row.dataset.uid), t.after);
  else plsRender();
});

$("plstracks").addEventListener("dragend", () => {
  plsDragUids = null;
  plsClearDropMark();
  $("plstracks").querySelectorAll(".dragging")
    .forEach((r) => r.classList.remove("dragging"));
});

/* ---- dragging library tracks onto a playlist ----
   Rows in an album, artist, genre or the Songs list can be dragged out.
   While one is, a panel of playlists appears to drop them on. Rows are
   made draggable on press rather than in the markup, so the views that
   draw them need no change. */

const PLS_LIB_ROWS = "#libtracks .librow, #libgrid .librow.song";

document.addEventListener("mousedown", (e) => {
  const row = e.target.closest && e.target.closest(PLS_LIB_ROWS);
  if (row && !row.draggable) row.draggable = true;
}, true);

function plsDraggedLibraryPaths(row) {
  const path = row.dataset.path;
  if (libSelected.has(path)) {
    const ordered = orderedSelectedLibraryPaths().filter((p) => libSelected.has(p));
    if (ordered.length) return ordered;
  }
  return [path];
}

function plsRenderDock() {
  const box = $("plsdock-list");
  const rows = plsItems.map((it, i) =>
    `<div class="plsdock-item" data-i="${i}" title="${esc(it.path)}">${esc(it.name)}</div>`);
  rows.push('<div class="plsdock-item new" data-new="1">New playlist from these</div>');
  box.innerHTML = rows.join("");
}

document.addEventListener("dragstart", (e) => {
  const row = e.target.closest && e.target.closest(PLS_LIB_ROWS);
  if (!row) return;
  plsDragPaths = plsDraggedLibraryPaths(row);
  e.dataTransfer.effectAllowed = "copy";
  try { e.dataTransfer.setData("text/plain", "elysian-library-tracks"); } catch (_) {}
  plsRenderDock();
  $("plsdock").classList.remove("hidden");
  plsLoadList().then(() => { if (plsDragPaths) plsRenderDock(); });
});

document.addEventListener("dragend", () => {
  if (!plsDragPaths) return;
  plsDragPaths = null;
  $("plsdock").classList.add("hidden");
});

$("plsdock").addEventListener("dragover", (e) => {
  if (!plsDragPaths) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = "copy";
  const item = e.target.closest(".plsdock-item");
  $("plsdock").querySelectorAll(".plsdock-item.over").forEach((el) => {
    if (el !== item) el.classList.remove("over");
  });
  if (item) item.classList.add("over");
});

$("plsdock").addEventListener("dragleave", (e) => {
  const item = e.target.closest && e.target.closest(".plsdock-item");
  if (item && !item.contains(e.relatedTarget)) item.classList.remove("over");
});

$("plsdock").addEventListener("drop", (e) => {
  if (!plsDragPaths) return;
  e.preventDefault();
  e.stopPropagation();   // see the reorder drop above
  const item = e.target.closest(".plsdock-item");
  const paths = plsDragPaths;
  plsDragPaths = null;
  $("plsdock").classList.add("hidden");
  if (item) plsAddTo(item.dataset.new ? null : plsItems[Number(item.dataset.i)], paths);
});

/* Adds library tracks to a playlist, or to a new one when it is null,
   which asks where to save it first. */
function plsAddTo(target, paths) {
  const a = api();
  if (!a || !paths || !paths.length) return;
  if (target) {
    plsQueue(() => a.playlists_add(target.path, paths).then(() => plsLoadList()));
  } else {
    const label = libraryContextLabel();
    const name = label.title && label.kind !== "songs" ? label.title : "New Playlist";
    plsOpenPicker(paths, name);
  }
}

/* ---- where a new playlist goes ----
   A folder picker that only ever shows the library folders and what is
   inside them, since a playlist saved anywhere else would never appear
   on this tab. Folders can be made from it as well. */

const PLS_FOLDER_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>';

let plsPick = null;         // {folder, paths, making} while the picker is open

function plsPickOpen() {
  return !$("plspick").classList.contains("hidden");
}

function plsOpenPicker(paths, name) {
  const a = api();
  if (!a) return;
  plsHideMenu();
  plsPick = { folder: "", paths: paths || [], making: false };
  $("plspick-title").textContent = plsPick.paths.length
    ? `New playlist from ${fmtCount(plsPick.paths.length, "track", "tracks")}`
    : "New playlist";
  $("plspick-name").value = name || "New Playlist";
  $("plspick-err").textContent = "";
  $("plspick-crumbs").innerHTML = "";
  $("plspick-list").innerHTML = "";
  $("plspick").classList.remove("hidden");
  $("plspick-name").focus();
  $("plspick-name").select();
  a.playlists_default_folder().then((f) => plsPickGo(f || "")).catch(() => plsPickGo(""));
}

function plsClosePicker() {
  plsPick = null;
  $("plspick").classList.add("hidden");
}

function plsPickGo(path) {
  const a = api();
  if (!a || !plsPick) return;
  a.playlists_browse(path).then((r) => {
    if (!plsPick || !r) return;
    if (r.error) { $("plspick-err").textContent = r.error; return; }
    plsPick.folder = r.path || "";
    plsPick.making = false;
    $("plspick-err").textContent = "";
    plsPickRender(r);
  }).catch(() => {});
}

function plsPickRender(r) {
  const crumbs = [`<span class="plspick-crumb${r.path ? "" : " here"}" data-path="">Library folders</span>`];
  (r.crumbs || []).forEach((c, i) => {
    const here = i === r.crumbs.length - 1;
    crumbs.push('<span class="plspick-sep">&rsaquo;</span>');
    crumbs.push(`<span class="plspick-crumb${here ? " here" : ""}" data-path="${esc(c.path)}" title="${esc(c.path)}">${esc(c.name)}</span>`);
  });
  $("plspick-crumbs").innerHTML = crumbs.join("");
  const rows = (r.folders || []).map((f) =>
    `<div class="plspick-row folder" data-path="${esc(f.path)}" title="${esc(f.path)}">${PLS_FOLDER_ICON}<span>${esc(f.name)}</span></div>`);
  (r.playlists || []).forEach((n) =>
    rows.push(`<div class="plspick-row file">${PLS_ICON}<span>${esc(n)}</span></div>`));
  if (!rows.length) {
    rows.push(`<div class="plspick-empty">${r.path ? "No folders in here." : "No library folders yet."}</div>`);
  }
  $("plspick-list").innerHTML = rows.join("");
  $("plspick-list").scrollTop = 0;
  // A playlist goes inside a library folder, never beside the list of them.
  $("plspick-ok").disabled = !r.path;
  $("plspick-newfolder").disabled = !r.path;
}

function plsPickNewFolder() {
  if (!plsPick || !plsPick.folder || plsPick.making) return;
  plsPick.making = true;
  const row = document.createElement("div");
  row.className = "plspick-row";
  row.innerHTML = `${PLS_FOLDER_ICON}<input class="plspick-newname" type="text" spellcheck="false" value="New Folder">`;
  const list = $("plspick-list");
  const empty = list.querySelector(".plspick-empty");
  if (empty) empty.remove();
  list.insertBefore(row, list.firstChild);
  list.scrollTop = 0;
  const box = row.querySelector("input");
  box.focus();
  box.select();
  let settled = false;
  const finish = (make) => {
    if (settled) return;
    settled = true;
    const name = box.value.trim();
    if (!make || !name || !plsPick) {
      row.remove();
      if (plsPick) plsPick.making = false;
      return;
    }
    const a = api();
    a.playlists_make_folder(plsPick.folder, name).then((r) => {
      if (!plsPick) return;
      if (!r || r.error) {
        row.remove();
        plsPick.making = false;
        $("plspick-err").textContent = (r && r.error) || "Could not make the folder";
        return;
      }
      plsPickGo(r.path);        // straight into the new folder
    }).catch(() => {});
  };
  box.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "Enter") { e.preventDefault(); finish(true); }
    else if (e.key === "Escape") { e.preventDefault(); finish(false); }
  });
  box.addEventListener("blur", () => finish(true));
}

function plsPickCreate() {
  const a = api();
  if (!a || !plsPick || !plsPick.folder) return;
  const name = $("plspick-name").value.trim();
  if (!name) { $("plspick-err").textContent = "Give the playlist a name"; $("plspick-name").focus(); return; }
  const pick = plsPick;
  plsQueue(() => a.playlists_create(name, pick.paths, pick.folder).then((r) => {
    if (plsPick !== pick) return;
    if (!r || r.error) {
      $("plspick-err").textContent = (r && r.error) || "Could not create the playlist";
      return;
    }
    plsClosePicker();
    plsLoadList();
    // Made from the Playlists tab itself: open it to start filling it.
    if (plsOnTab()) plsOpen(r.path);
  }));
}

$("plspick-list").addEventListener("click", (e) => {
  const row = e.target.closest(".plspick-row.folder");
  if (row) plsPickGo(row.dataset.path);
});
$("plspick-crumbs").addEventListener("click", (e) => {
  const c = e.target.closest(".plspick-crumb");
  if (c) plsPickGo(c.dataset.path);
});
$("plspick-newfolder").addEventListener("click", plsPickNewFolder);
$("plspick-ok").addEventListener("click", plsPickCreate);
$("plspick-cancel").addEventListener("click", plsClosePicker);
$("plspick").addEventListener("mousedown", (e) => {
  if (e.target === $("plspick")) plsClosePicker();   // a click outside the box
});
$("plspick-name").addEventListener("keydown", (e) => {
  e.stopPropagation();
  if (e.key === "Enter") { e.preventDefault(); plsPickCreate(); }
  else if (e.key === "Escape") { e.preventDefault(); plsClosePicker(); }
});

/* ---- the small menu (Sort, Add to saved playlist) ---- */

let plsMenuItems = [];

function plsShowMenu(anchor, items) {
  plsMenuItems = items;
  const menu = $("plsmenu");
  menu.innerHTML = items.map((it, i) => {
    if (it === null) return '<div class="plsmenu-sep"></div>';
    if (it.note) return `<div class="plsmenu-note">${esc(it.label)}</div>`;
    return `<div class="plsmenu-item${it.cls ? " " + it.cls : ""}" data-i="${i}">${esc(it.label)}</div>`;
  }).join("");
  menu.classList.remove("hidden");
  const r = anchor.getBoundingClientRect();
  const w = menu.offsetWidth;
  const h = menu.offsetHeight;
  const left = Math.max(8, Math.min(r.right - w, window.innerWidth - w - 8));
  let top = r.bottom + 4;
  if (top + h > window.innerHeight - 8) top = Math.max(8, r.top - h - 4);
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
}

function plsHideMenu() {
  $("plsmenu").classList.add("hidden");
  plsMenuItems = [];
}

$("plsmenu").addEventListener("click", (e) => {
  e.stopPropagation();
  const el = e.target.closest(".plsmenu-item");
  if (!el) return;
  const it = plsMenuItems[Number(el.dataset.i)];
  plsHideMenu();
  if (it && it.run) it.run();
});
document.addEventListener("click", () => {
  if (!$("plsmenu").classList.contains("hidden")) plsHideMenu();
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !$("plsmenu").classList.contains("hidden")) {
    e.stopPropagation();
    plsHideMenu();
  }
}, true);
window.addEventListener("resize", plsHideMenu);

$("lib-tolist").addEventListener("click", (e) => {
  e.stopPropagation();
  const paths = orderedSelectedLibraryPaths();
  const btn = $("lib-tolist");
  if (!paths.length) return;
  plsLoadList().then(() => {
    const items = plsItems.map((it) => ({ label: it.name,
                                          run: () => plsAddTo(it, paths) }));
    if (!items.length) items.push({ note: true, label: "No playlists yet" });
    items.push(null);
    items.push({ label: "New playlist from these", cls: "new", run: () => plsAddTo(null, paths) });
    plsShowMenu(btn, items);
  });
});

/* ---- tab plumbing, called from library-view.js ---- */

/* Entering the tab: show the list straight away from what is known, then
   refresh it, and reopen the playlist that was being edited from disk in
   case it changed while another tab was showing. */
function plsEnter() {
  plsRender();
  plsLoadList();
  if (plsCur) {
    const path = plsCur.path;
    plsChain.then(() => { if (plsCur && plsCur.path === path) plsOpen(path); });
  }
  const a = api();
  if (a && typeof a.playlists_note_open === "function") a.playlists_note_open(true);
}

function plsLeave() {
  plsFlushSave();
  plsHideMenu();
  $("plsview").classList.add("hidden");
  const a = api();
  if (a && typeof a.playlists_note_open === "function") a.playlists_note_open(false);
}

function plsTick(tick) {
  const rev = tick.playlists_revision;
  if (rev !== undefined && rev !== plsRevision) {
    plsRevision = rev;
    if (plsOnTab() && !plsCur) plsLoadList();
  }
  if (plsCur && plsOnTab() && plsPaintedPlaying !== libPlayingPath) plsPaintPlaying();
}
