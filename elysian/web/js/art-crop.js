/* art-crop.js - The album art crop tool.
   Part of the frontend, split from one app.js; index.html loads
   these in order as plain scripts sharing one global scope. */

/* ---------- album art crop tool ---------- */

function artCropClamp() {
  if (!artCropImg) return;
  const dispW = artCropImg.width * artCropScale;
  const dispH = artCropImg.height * artCropScale;
  // Independent per axis: an axis the image doesn't reach across (still
  // showing transparent padding on that axis) stays centered rather than
  // being panned, since there is nothing useful to drag into view there.
  // An axis the image fully covers clamps normally, same as before.
  if (dispW <= ART_EXPORT_SIZE) {
    artCropOffsetX = (ART_EXPORT_SIZE - dispW) / 2;
  } else {
    const minX = ART_EXPORT_SIZE - dispW;
    artCropOffsetX = Math.min(0, Math.max(minX, artCropOffsetX));
  }
  if (dispH <= ART_EXPORT_SIZE) {
    artCropOffsetY = (ART_EXPORT_SIZE - dispH) / 2;
  } else {
    const minY = ART_EXPORT_SIZE - dispH;
    artCropOffsetY = Math.min(0, Math.max(minY, artCropOffsetY));
  }
}

function artCropRedraw() {
  if (!artCropImg) return;
  const canvas = $("artcrop-canvas");
  const ctx = canvas.getContext("2d");
  ctx.clearRect(0, 0, ART_EXPORT_SIZE, ART_EXPORT_SIZE);
  const dispW = artCropImg.width * artCropScale;
  const dispH = artCropImg.height * artCropScale;
  ctx.drawImage(artCropImg, artCropOffsetX, artCropOffsetY, dispW, dispH);
}

function openArtCropModal(img) {
  artCropImg = img;
  // "Contain" fit: the image's longer side exactly fills the square, so
  // the whole image is visible with the shorter axis left as transparent
  // padding - never cropping anything away until the person zooms in.
  artCropBaseScale = ART_EXPORT_SIZE / Math.max(img.width, img.height);
  $("artcrop-zoom").value = 100;
  artCropScale = artCropBaseScale;
  const dispW = img.width * artCropScale;
  const dispH = img.height * artCropScale;
  artCropOffsetX = (ART_EXPORT_SIZE - dispW) / 2;
  artCropOffsetY = (ART_EXPORT_SIZE - dispH) / 2;
  artCropRedraw();
  $("artcropmodal").classList.add("show");
}

function closeArtCropModal() {
  $("artcropmodal").classList.remove("show");
  if (artCropImg && typeof artCropImg.close === "function") artCropImg.close();
  artCropImg = null;
}

$("artcrop-zoom").addEventListener("input", () => {
  if (!artCropImg) return;
  const newScale = artCropBaseScale * ($("artcrop-zoom").value / 100);
  // Keep whatever point is currently at the viewport's center fixed while
  // the scale changes, rather than re-centering on the image's own
  // center, so zooming feels anchored to what's actually being looked at.
  const centerImgX = (ART_EXPORT_SIZE / 2 - artCropOffsetX) / artCropScale;
  const centerImgY = (ART_EXPORT_SIZE / 2 - artCropOffsetY) / artCropScale;
  artCropScale = newScale;
  artCropOffsetX = ART_EXPORT_SIZE / 2 - centerImgX * artCropScale;
  artCropOffsetY = ART_EXPORT_SIZE / 2 - centerImgY * artCropScale;
  artCropClamp();
  artCropRedraw();
});

const artCropViewport = $("artcrop-viewport");
artCropViewport.addEventListener("pointerdown", (e) => {
  if (!artCropImg) return;
  artCropDragging = true;
  artCropDragStart = { x: e.clientX, y: e.clientY,
                       offsetX: artCropOffsetX, offsetY: artCropOffsetY };
  artCropViewport.setPointerCapture(e.pointerId);
});
artCropViewport.addEventListener("pointermove", (e) => {
  if (!artCropDragging || !artCropDragStart) return;
  // The canvas backing store is ART_EXPORT_SIZE but rendered smaller via
  // CSS, so a screen-pixel drag delta has to be scaled up to
  // canvas-pixel space before it's applied as an offset. Reads the
  // canvas's own actual rendered size rather than trusting a constant
  // to independently match it - ART_DISPLAY_SIZE was exactly that kind
  // of assumption, and it silently went stale the moment the canvas's
  // CSS size changed to fill its parent instead of repeating a fixed
  // 260px of its own.
  const displayRect = $("artcrop-canvas").getBoundingClientRect();
  const ratio = ART_EXPORT_SIZE / displayRect.width;
  artCropOffsetX = artCropDragStart.offsetX + (e.clientX - artCropDragStart.x) * ratio;
  artCropOffsetY = artCropDragStart.offsetY + (e.clientY - artCropDragStart.y) * ratio;
  artCropClamp();
  artCropRedraw();
});
function artCropEndDrag() {
  artCropDragging = false;
  artCropDragStart = null;
}
artCropViewport.addEventListener("pointerup", artCropEndDrag);
artCropViewport.addEventListener("pointercancel", artCropEndDrag);

$("artcrop-cancel").addEventListener("click", closeArtCropModal);
$("artcrop-use").addEventListener("click", () => {
  if (!artCropImg) return;
  const dispW = artCropImg.width * artCropScale;
  const dispH = artCropImg.height * artCropScale;

  // The actual visible portion of the ORIGINAL image, in that image's
  // own pixel coordinates - not the padded workspace square. At "fit"
  // (the default) this is the whole image; only zooming in past fit
  // narrows it to a genuine sub-crop.
  let sx0, sx1, sy0, sy1;
  if (dispW <= ART_EXPORT_SIZE) {
    sx0 = 0; sx1 = artCropImg.width;
  } else {
    sx0 = Math.max(0, (0 - artCropOffsetX) / artCropScale);
    sx1 = Math.min(artCropImg.width,
                    (ART_EXPORT_SIZE - artCropOffsetX) / artCropScale);
  }
  if (dispH <= ART_EXPORT_SIZE) {
    sy0 = 0; sy1 = artCropImg.height;
  } else {
    sy0 = Math.max(0, (0 - artCropOffsetY) / artCropScale);
    sy1 = Math.min(artCropImg.height,
                    (ART_EXPORT_SIZE - artCropOffsetY) / artCropScale);
  }
  const srcW = sx1 - sx0, srcH = sy1 - sy0;

  // Sized so the longer side is exactly ART_EXPORT_SIZE, keeping
  // whatever aspect ratio the visible crop actually has - never forced
  // to square, and drawn straight from the full-resolution source so
  // this is one resample, not a second pass over an already-scaled copy.
  const outScale = ART_EXPORT_SIZE / Math.max(srcW, srcH);
  const outW = Math.max(1, Math.round(srcW * outScale));
  const outH = Math.max(1, Math.round(srcH * outScale));
  const outCanvas = document.createElement("canvas");
  outCanvas.width = outW;
  outCanvas.height = outH;
  outCanvas.getContext("2d")
    .drawImage(artCropImg, sx0, sy0, srcW, srcH, 0, 0, outW, outH);

  pendingArtDataUrl = outCanvas.toDataURL("image/jpeg", 0.92);
  libEditorTouched.add("art");
  closeArtCropModal();
  renderTagEditor();
});

async function loadImageFromDataUrl(dataUrl) {
  const blob = await (await fetch(dataUrl)).blob();
  // canvas.drawImage() does not reliably respect EXIF orientation the way
  // a plain <img> or CSS background-image (used everywhere else this same
  // image is shown - the large preview, Now Playing, the library grid)
  // already does by default - confirmed directly, not assumed: drawing an
  // EXIF-rotated test image through a canvas came out with its edges in
  // rotated positions relative to where a normal image element shows the
  // same file. imageOrientation: "from-image" is exactly what the canvas
  // spec provides to make drawImage respect that same orientation, so
  // this is the one image source the crop tool uses now, guaranteed to
  // match what every other part of the app already shows for this file
  // rather than a second, differently-behaved way of decoding it.
  return await createImageBitmap(blob, { imageOrientation: "from-image" });
}

$("tag-art-choose").addEventListener("click", () => $("tag-art-file").click());
$("tag-art-file").addEventListener("change", () => {
  const file = $("tag-art-file").files && $("tag-art-file").files[0];
  $("tag-art-file").value = "";
  if (!file) return;
  const reader = new FileReader();
  reader.onload = async () => {
    try {
      const img = await loadImageFromDataUrl(reader.result);
      openArtCropModal(img);
    } catch { /* not a decodable image; nothing to do */ }
  };
  reader.readAsDataURL(file);
});

$("tag-art-paste").addEventListener("click", async () => {
  const a = api();
  if (!a) return;
  const dataUrl = await a.paste_image_from_clipboard();
  if (!dataUrl) return;
  try {
    const img = await loadImageFromDataUrl(dataUrl);
    openArtCropModal(img);
  } catch { /* not a decodable image; nothing to do */ }
});

// Click the large preview to reposition/re-crop whatever is currently
// showing - the saved cover, or an image already picked/pasted this
// session - rather than only being able to crop a brand-new image.
$("tag-art-preview-large").addEventListener("click", async () => {
  const artUrl = pendingArtDataUrl || libEditor.data.art || null;
  if (!artUrl) return;
  try {
    const img = await loadImageFromDataUrl(artUrl);
    openArtCropModal(img);
  } catch { /* not a decodable image; nothing to do */ }
});

$("tag-art-copy").addEventListener("click", async () => {
  const a = api();
  const artUrl = pendingArtDataUrl || libEditor.data.art || null;
  if (!a || !artUrl) return;
  await a.copy_image_to_clipboard(artUrl);
});

/* Windows paths are case-insensitive, and the path for whatever is
   currently playing can reach the frontend from a different source than
   the library's own listing did - added by drag-and-drop, by file
   association, or typed with a different drive-letter case somewhere -
   while still naming the identical file. Comparing the raw strings meant
   a track playing from outside the library never matched its own row
   here at all. */
function pathKey(path) {
  return String(path || "").toLowerCase();
}

function rebuildLibRowIndex() {
  // Scanning both containers together let a row left behind in the one
  // you just left - never removed, only hidden - silently win the map
  // entry over the actual current row for the same file, whichever the
  // combined query happened to reach last. Only the container that is
  // actually the current view can hold a row worth indexing.
  const scope = libDetail !== null ? "#libtracks .librow"
                                   : "#libgrid .librow.song";
  libRowsByPath = new Map();
  document.querySelectorAll(scope)
          .forEach((row) => libRowsByPath.set(pathKey(row.dataset.path), row));
  libPlayingRow = null;         // the old reference no longer points at a
                                 // live row after the rebuild that just ran
  paintLibPlaying();
}

function paintLibPlaying() {
  if (libPlayingRow) {
    libPlayingRow.classList.remove("playing");
    const cell = libPlayingRow.querySelector(".n");
    if (cell) cell.textContent = libPlayingRow.dataset.num || "";
    libPlayingRow = null;
  }
  const row = libPlayingPath ? libRowsByPath.get(pathKey(libPlayingPath)) : null;
  if (!row) return;
  row.classList.add("playing");
  const cell = row.querySelector(".n");
  if (cell) cell.textContent = "\u25B6";
  libPlayingRow = row;
}
function paintLibFilterClearBtn() {
  $("libfilter-clear").classList.toggle("hidden",
    $("libfilter").value.length === 0);
}
let libRoots = [];               // folders currently in the library
let libShowFolders = false;
let libConfirmRemove = null;     // path awaiting a second click
let libBrowserRevision = -1;
let libDetailRevision = -1;
let libLoading = false;
let libDesiredNeedle = "";
// Each of the four tabs remembers its own search text, keyed by view name.
