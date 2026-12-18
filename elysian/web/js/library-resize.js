/* library-resize.js - Keeping the library's place across window resizes and maximize.
   Part of the frontend, split from one app.js; index.html loads
   these in order as plain scripts sharing one global scope. */

let libResizeTimer = 0;
/* Whichever card or row sits topmost-and-leftmost, fully in view, right
   now - identified by whatever stable key that kind of item has (album +
   artist for a card, path for a track or song row, list index for a
   plain artist/genre row). A reflow, a tab switch, or content quietly
   changing height in the background - album art arriving after the
   fact - all mean a remembered pixel offset stops meaning the same thing
   it did when it was captured; finding the actual item again sidesteps
   that regardless of what moved between saving and restoring. */
function captureVisibleLibAnchor() {
  const grid = $("libgrid");
  const gridRect = grid.getBoundingClientRect();
  const items = grid.querySelectorAll(".libcard, .librow");
  let best = null;
  for (const el of items) {
    const r = el.getBoundingClientRect();
    if (r.height === 0) continue;
    if (r.top < gridRect.top - 1 || r.bottom > gridRect.bottom + 1) continue;
    if (!best || r.top < best.top - 1
        || (Math.abs(r.top - best.top) < 2 && r.left < best.left)) {
      best = { top: r.top, left: r.left, el };
    }
  }
  if (!best) return null;
  const el = best.el;
  if (el.classList.contains("libcard")) {
    return { album: el.dataset.album || "", artist: el.dataset.artist || "" };
  }
  if (el.dataset.path) return { path: el.dataset.path };
  if (el.dataset.i !== undefined) return { i: el.dataset.i };
  return null;
}

function scrollToVisibleLibAnchor(anchor) {
  if (!anchor) return false;
  const grid = $("libgrid");
  let el = null;
  if ("album" in anchor) {
    el = Array.from(grid.querySelectorAll(".libcard")).find(
      (c) => c.dataset.album === anchor.album && c.dataset.artist === anchor.artist);
  } else if ("path" in anchor) {
    el = Array.from(grid.querySelectorAll(".librow")).find(
      (r) => r.dataset.path === anchor.path);
  } else if ("i" in anchor) {
    el = Array.from(grid.querySelectorAll(".librow")).find(
      (r) => r.dataset.i === anchor.i);
  }
  if (!el) return false;
  grid.scrollTop = el.offsetTop;
  return true;
}

let libAlbumAnchor = null;
let libAnchorTimer = 0;

function captureLibAlbumAnchor() {
  const a = captureVisibleLibAnchor();
  if (a && "album" in a) libAlbumAnchor = a;
}

$("libgrid").addEventListener("scroll", () => {
  if (libView !== "albums" || libDetail) return;
  clearTimeout(libAnchorTimer);
  libAnchorTimer = setTimeout(captureLibAlbumAnchor, 200);
}, { passive: true });

function restoreLibAlbumAnchor() {
  scrollToVisibleLibAnchor(libAlbumAnchor);
}

/* Which card ends up the anchor after an expanded album reflows: the row
   right above the expansion when the window grew, so what was already
   visible above it is still the lead-in, matching how it first looked
   when opened; just the expansion itself when the window shrank, since
   there may no longer be room to show anything above it too. */
let libExpandScrollTimer = null;

function scrollExpandedAlbumIntoView(grew) {
  const grid = $("libgrid");
  const detail = $("libdetail");
  if (!detail || detail.parentElement !== grid) return;
  // The target keeps shifting for a few frames after this first runs, as
  // cards above the panel settle from their placeholder size to their
  // real one, which left the very first assignment landing short of
  // where the panel actually ends up once everything has settled. Kept
  // current here instead of trusted once.
  let tries = 0;
  const apply = () => {
    if (grew && detail.previousElementSibling) {
      grid.scrollTop = detail.previousElementSibling.offsetTop;
    } else if (!grew) {
      // Shrinking follows the same rule as opening or switching albums:
      // reveal as much of it as fits, but never hide its own top - rather
      // than always force-jumping to its exact start regardless of
      // whether anything needed correcting in the first place.
      ensureExpandedAlbumVisible();
    } else {
      grid.scrollTop = detail.offsetTop;
    }
    // The connector's own position depends on the current scroll offset,
    // which this same loop keeps adjusting on every branch above, not
    // just the shrink one - leaving it out of the other two branches is
    // what let it settle against a scroll position that kept changing
    // after that one read, landing wherever the scroll happened to be
    // partway through rather than where it actually ended up.
    updateExpandedBorderConnectors();
    tries++;
    if (tries < 20) libExpandScrollTimer = requestAnimationFrame(apply);
  };
  if (libExpandScrollTimer) cancelAnimationFrame(libExpandScrollTimer);
  apply();
}

let libResizeBaseline = window.innerWidth * window.innerHeight;
/* Set by toggleMaximise the instant the button (or a titlebar
   double-click) is clicked, since growing or shrinking is certain there.
   A plain area comparison turned out not to be trustworthy for that case
   even computed once per settled gesture: maximising and restoring both
   animate through intermediate sizes, and there is no guarantee the
   settled area ends up correctly bigger or smaller than whatever the
   comparison baseline was, particularly restoring back to a windowed
   size that can vary. This sidesteps guessing entirely for that one
   case, while an ordinary drag-resize - where no such signal exists -
   still falls back to comparing area. */
let libMaximizeToggleGrew = null;
window.addEventListener("resize", () => {
  document.body.classList.add("resizing");
  prev.waveW = 0; prev.waveSig = null; drawWave();
  // The visible row window is sized from the container at render time, and
  // only scrolling or a data change recomputed it. Growing the window
  // (maximise, or dragging the edge) left the rows sized for the old height,
  // with blank space below until the first scroll. Recompute here; the
  // range early-out makes this free when the height did not actually change.
  renderWindow(false);
  // An expanded album is inserted right after whichever card was last in
  // its row at the time it was opened, which forces a row break there:
  // widening the window afterward means more cards would now fit ahead of
  // that break, but nothing moves the break itself, so the cards after it
  // stay stranded in a new row instead of filling in beside the earlier
  // ones. Debounced, since resizing fires continuously while dragging an
  // edge and this involves real DOM moves, not just a read.
  clearTimeout(libResizeTimer);
  libResizeTimer = setTimeout(() => {
    document.body.classList.remove("resizing");
    const area = window.innerWidth * window.innerHeight;
    const grew = libMaximizeToggleGrew !== null
      ? libMaximizeToggleGrew : area >= libResizeBaseline;
    libMaximizeToggleGrew = null;
    libResizeBaseline = area;
    if (libView === "albums" && libDetail && libDetail.kind === "album") {
      placeInlineAlbumDetail();
      scrollExpandedAlbumIntoView(grew);
    } else if (libView === "albums") {
      restoreLibAlbumAnchor();
    }
  }, 120);
});

