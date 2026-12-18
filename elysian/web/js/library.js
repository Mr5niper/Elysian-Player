/* library.js - Library state, and the tag editor dialog.
   Part of the frontend, split from one app.js; index.html loads
   these in order as plain scripts sharing one global scope. */

/* ---------- library ----------
   Browsing never blocks: the frontend asks for a view, Python runs the
   query off its worker, and the result is collected on a revision bump
   the same way playlist metadata already is. Three counters rather than
   one, so opening an album does not refetch the album grid and a finished
   scan does not refetch either unless it changed something.

   The grid is not virtualised like the track list. A library holds
   thousands of albums where a playlist holds tens of thousands of rows,
   and content-visibility keeps offscreen cards off the layout budget
   without the machinery that the track list genuinely needs. */

let libView = "albums";          // albums | artists | genres | songs
let libItems = [];               // browser results, unfiltered
let libDetail = null;            // {kind, key, title, items} when drilled in
let libSelected = new Set();     // paths selected in a detail list
let libAnchor = null;            // where a shift range measures from
let libOpened = false;
let libRevision = -1;
// Requests made but not yet collected. The poll drops to once a second
// when paused, which is exactly when someone is browsing, so a click on
// Artists could sit for a full second before anything appeared.
let libPending = 0;
let libScanning = false;
let libArt = {};                 // "artist\u0000album" -> data url or ""
let libArtSeq = 0;               // last sequence collected from the backend
let libArtRevision = -1;
let libArtSeen = new Set();      // already asked for, so no repeats
let libCards = new Map();        // album key -> its card element
let libGridSig = "";             // what the grid currently shows
let libArtWaiting = false;       // covers asked for but not yet collected

// The path of the track currently playing, and where to find its row
// without walking the list. The songs and detail lists are not
// virtualised the way the playlist is, so scanning every row on every
// tick - as a large library easily has tens of thousands of them - would
// cost real time for something that changes once per track. A map from
// path to element, rebuilt only when the rows themselves change, keeps
// showing or moving the indicator to two lookups regardless of list size.
let libPlayingPath = "";
let libPlayingRow = null;
let libRowsByPath = new Map();

/* Tag editor. The backend is the source of truth for what is actually in
   the file, same as everywhere else in this app; libEditor is just the
   last snapshot of that. libEditorTouched is purely local: which fields
   the person has actually typed into since the modal opened, so Save can
   send only those. Without it, every field would be sent on every save,
   and a batch edit of ten tracks that differ on nothing but genre would
   silently overwrite all nine other fields with whatever the (blank,
   "multiple values") box happened to show. */
let libEditorRevision = -1;
let libEditor = { open: false, loading: false, saving: false, paths: [],
                  count: 0, data: {}, mixed: {}, errors: [], saved: 0,
                  failed: 0 };
let libEditorTouched = new Set();

/* Album art editing. pendingArtDataUrl is the final cropped square JPEG
   once the person confirms a crop; null means no art change is pending.
   The crop tool itself works on a fixed-resolution square canvas (backing
   store ART_EXPORT_SIZE, rendered smaller on screen by CSS filling its
   viewport - see the drag handler below for reading that actual size),
   drawing the source image at a "cover" scale (its shorter side exactly
   fills the square) times whatever the zoom slider adds on top, panned by
   dragging. What's actually painted on that canvas is exported directly
   via toDataURL, so there is no separate final-render step to drift from
   what the person saw. */
let pendingArtDataUrl = null;
const ART_EXPORT_SIZE = 500;
let artCropImg = null;
let artCropBaseScale = 1;
let artCropScale = 1;
let artCropOffsetX = 0;
let artCropOffsetY = 0;
let artCropDragging = false;
let artCropDragStart = null;

function tagModalOpen() {
  return $("tagmodal").classList.contains("show");
}

const TAG_FIELD_INPUTS = {
  title: "tag-title", artist: "tag-artist", album: "tag-album",
  album_artist: "tag-album-artist", genre: "tag-genre",
  track_number: "tag-track-number", track_total: "tag-track-total",
  disc_number: "tag-disc-number", disc_total: "tag-disc-total",
  year: "tag-year",
  title_sort: "tag-title-sort", artist_sort: "tag-artist-sort",
  album_sort: "tag-album-sort", album_artist_sort: "tag-album-artist-sort",
};

let tagEditorTab = "fields";

function setTagTab(name) {
  tagEditorTab = name;
  $("tagtab-fields").classList.toggle("active", name === "fields");
  $("tagtab-sort").classList.toggle("active", name === "sort");
  $("tagtab-art").classList.toggle("active", name === "art");
  $("tagmodal-body").classList.toggle("tagpane-hidden", name !== "fields");
  $("tagmodal-sort-body").classList.toggle("tagpane-hidden", name !== "sort");
  $("tagmodal-art-body").classList.toggle("tagpane-hidden", name !== "art");
}
$("tagtab-fields").addEventListener("click", () => setTagTab("fields"));
$("tagtab-sort").addEventListener("click", () => setTagTab("sort"));
$("tagtab-art").addEventListener("click", () => setTagTab("art"));

function openTagEditor(paths) {
  const a = api();
  if (!a || !paths.length) return;
  libEditorTouched.clear();
  pendingArtDataUrl = null;
  $("tag-art-whole-album").checked = false;
  setTagTab("fields");
  a.library_open_editor(paths);
}

function closeTagEditor() {
  const a = api();
  if (a) a.library_close_editor();
  $("tagmodal").classList.remove("show");
  libEditorTouched.clear();
  pendingArtDataUrl = null;
  $("tag-art-whole-album").checked = false;
  setTagTab("fields");
}

function renderTagEditor() {
  const modal = $("tagmodal");
  modal.classList.toggle("show", libEditor.open);
  if (!libEditor.open) return;

  const n = libEditor.count;
  $("tagmodal-sub").textContent = n === 1 ? "1 track"
    : `${n} tracks${libEditor.loading ? "" : " selected"}`;

  for (const [field, id] of Object.entries(TAG_FIELD_INPUTS)) {
    const el = $(id);
    // A field already being typed into is left alone even if a fresher
    // snapshot arrives mid-edit, so a slow save elsewhere cannot overwrite
    // what someone is in the middle of typing.
    if (libEditorTouched.has(field)) continue;
    const mixed = !!libEditor.mixed[field];
    const value = libEditor.data[field];
    el.placeholder = mixed ? "(multiple values)" : "";
    el.value = mixed ? "" : (value || value === 0 ? String(value) : "");
  }
  const comp = $("tag-compilation");
  if (!libEditorTouched.has("compilation")) {
    comp.indeterminate = !!libEditor.mixed.compilation;
    comp.checked = !comp.indeterminate && !!libEditor.data.compilation;
  }

  const artUrl = pendingArtDataUrl || libEditor.data.art || null;
  const artBox = $("tag-art-preview-large");
  artBox.classList.toggle("tag-art-empty", !artUrl);
  artBox.style.backgroundImage = artUrl ? `url("${artUrl}")` : "none";

  const errs = $("tagmodal-errors");
  if (libEditor.errors && libEditor.errors.length) {
    errs.classList.remove("hidden");
    const shown = libEditor.errors.slice(0, 4);
    const hidden = libEditor.errors.length - shown.length;
    errs.textContent = (libEditor.failed
      ? `Saved ${libEditor.saved}, failed ${libEditor.failed}. `
      : "") + shown.join(" ")
      + (hidden > 0 ? `  (+${hidden} more error${hidden !== 1 ? "s" : ""})` : "");
  } else {
    errs.classList.add("hidden");
  }

  const saveBtn = $("tag-save");
  saveBtn.disabled = libEditor.saving || libEditor.loading;
  saveBtn.classList.toggle("saving", libEditor.saving);
  saveBtn.textContent = libEditor.saving ? "Saving\u2026" : "Save";
  $("tag-cancel").disabled = libEditor.saving;
}

/* Only what was actually touched, per field. A blank text box or a 0 in a
   number box the person never clicked is not "the user cleared this", it
   is "this box still shows whatever renderTagEditor put there", which for
   a mixed field is nothing at all. */
function collectTagChanges() {
  const changes = {};
  for (const [field, id] of Object.entries(TAG_FIELD_INPUTS)) {
    if (!libEditorTouched.has(field)) continue;
    const el = $(id);
    if (field === "year" || field.endsWith("_number") || field.endsWith("_total")) {
      const n = parseInt(el.value, 10);
      changes[field] = Number.isFinite(n) && n > 0 ? n : 0;
    } else {
      changes[field] = el.value.trim();
    }
  }
  if (libEditorTouched.has("compilation")) {
    changes.compilation = $("tag-compilation").checked ? 1 : 0;
  }
  if (libEditorTouched.has("art") && pendingArtDataUrl) {
    changes.art = pendingArtDataUrl;
  }
  return changes;
}

for (const id of Object.values(TAG_FIELD_INPUTS)) {
  $(id).addEventListener("input", () => libEditorTouched.add(
    Object.keys(TAG_FIELD_INPUTS).find((f) => TAG_FIELD_INPUTS[f] === id)));
}
$("tag-compilation").addEventListener("change", () => {
  libEditorTouched.add("compilation");
  $("tag-compilation").indeterminate = false;
});

$("lib-edit").addEventListener("click", () => openTagEditor(libEditablePaths()));
$("tag-cancel").addEventListener("click", closeTagEditor);
$("tag-save").addEventListener("click", () => {
  const a = api();
  if (!a || !libEditor.paths.length) return;
  const changes = collectTagChanges();
  if (!Object.keys(changes).length) { closeTagEditor(); return; }
  const artWholeAlbum = $("tag-art-whole-album").checked;
  a.library_save_editor(libEditor.paths, changes, artWholeAlbum);
});

