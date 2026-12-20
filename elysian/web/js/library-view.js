/* library-view.js - Library browsing: tabs, filtering, the album grid and inline album
   detail, art loading, selection, and per-tab state.
   Part of the frontend, split from one app.js; index.html loads
   these in order as plain scripts sharing one global scope. */

// #libfilter is one shared DOM element - there is only one box on screen -
// but what it *shows*, and what it's actually filtering, now changes to
// match whichever tab is current rather than leaving one tab's typed
// search sitting there while a different tab is displayed. That sharing
// used to be the whole bug: switching tabs never touched the box, so a
// search typed on one tab stayed visible (and stayed the active filter)
// on every tab visited afterward, silently baking that filtered result
// into each of those tabs' own cached snapshot as if it were their
// normal, unfiltered state - clearing the box later fixed only whichever
// tab was current at that exact moment, not the others already
// contaminated.
let libFilterByView = { albums: "", playlists: "", artists: "", genres: "", songs: "" };
let libSelfHealAttempted = false;

const fmtCount = (n, one, many) => `${n} ${n === 1 ? one : many}`;

function libraryOpened() {
  const a = api();
  if (!a) return;
  if (!libOpened) {
    libOpened = true;
    // Open on the tab the library was left on. The backend saves it, and
    // asking for the state first costs one call on the first open only.
    const ask = (view) => {
      traceLibJS(`libraryOpened/ask(${view}) starting`);
      if (view === "playlists") {
        // Playlist files are not a library query, so none of the browse
        // machinery below applies.
        libView = view;
        libLoading = false;
        document.querySelectorAll(".libtab").forEach((x) =>
          x.classList.toggle("active", x.dataset.lib === libView));
        renderLibrary();
        plsEnter();
        return;
      }
      try {
        libView = view;
        libDesiredNeedle = $("libfilter").value.trim();
        libLoading = true;
        document.querySelectorAll(".libtab").forEach((x) =>
          x.classList.toggle("active", x.dataset.lib === libView));
        libGridSig = "";
        libItems = [];
        libDetail = null;
        libSelected.clear();
        libAnchor = null;
        renderLibrary();
        libPending++;
        // Every view has been kept warm since app startup, not just since
        // Library was first opened, and not only Albums (see the startup
        // prewarm). If this open wants the plain unfiltered version of
        // whatever tab was last open, use whatever has already finished
        // directly. request_browser is still safe to fall through to
        // otherwise: the backend now recognizes an identical query already
        // in flight and does not start a second one for it - this only
        // ever waits on that same work, never repeats it.
        if (!libDesiredNeedle && typeof a.library_get_prewarmed === "function") {
          a.library_get_prewarmed(view).then((b) => {
            try {
              const stillWanted = view === libView && libDesiredNeedle === "";
              traceLibJS(`libraryOpened/ask(${view}): prewarmed resolved, ` +
                         `stillWanted=${stillWanted} items=` +
                         `${b && Array.isArray(b.items) ? b.items.length
                         : "n/a"}`);
              if (stillWanted && b && Array.isArray(b.items)
                  && (b.needle || "") === "") {
                libPending--;
                libLoading = false;
                libItems = b.items;
                renderLibrary();
                libTabState[libView] = captureCurrentLibTabState();
                libTabState[libView].stale = false;
                traceLibJS(`libraryOpened/ask(${view}): calling ` +
                           `library_note_view`);
                a.library_note_view(view, "");
              } else if (stillWanted) {
                traceLibJS(`libraryOpened/ask(${view}): cache not usable, ` +
                           `calling library_request_browser`);
                a.library_request_browser(libView, libDesiredNeedle);
              } else {
                libPending--;
              }
              schedule();
            } catch (err) {
              traceLibJS(`libraryOpened/ask(${view}): THREW inside ` +
                         `prewarmed callback: ${err && err.stack || err}`);
            }
          }).catch((err) => {
            traceLibJS(`libraryOpened/ask(${view}): prewarmed rejected: ` +
                       `${err && err.stack || err}`);
            a.library_request_browser(libView, libDesiredNeedle);
            schedule();
          });
        } else {
          a.library_request_browser(libView, libDesiredNeedle);
          schedule();
        }
      } catch (err) {
        traceLibJS(`libraryOpened/ask(${view}): THREW: ` +
                   `${err && err.stack || err}`);
      }
    };
    if (typeof a.library_get_state === "function") {
      a.library_get_state()
        .then((st) => ask(
          st && ["albums", "playlists", "artists", "genres", "songs"].includes(st.view)
            ? st.view : libView))
        .catch(() => ask(libView));
    } else {
      ask(libView);
    }
  }
  renderLibrary();
}

/* The list as it should be shown. The backend has already applied the
   filter, including against track titles, so filtering here as well would
   throw away the albums that matched on a song name. */
function libFiltered() {
  return libItems;
}

const DISC_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="2.5"/></svg>';

function restoreInlineAlbumUI() {
  // Idempotent: safe to call whether or not anything actually needs
  // moving back. Called whenever the current render is not an inline
  // album, so switching to an artist, a genre, Songs, or Folders while
  // one was expanded never leaves it - or its buttons - stranded inside
  // the grid.
  const detail = $("libdetail");
  if (detail.parentElement === $("libgrid")) {
    $("libempty").parentElement.insertBefore(detail, $("libempty"));
  }
  const wasExpanded = $("libgrid").querySelector(".libcard.expanded");
  if (wasExpanded) wasExpanded.classList.remove("expanded");
  updateExpandedBorderConnectors();
  const spacer = $("libcrumb").querySelector(".spacer");
  if (spacer && $("lib-edit").previousElementSibling !== spacer) {
    spacer.insertAdjacentElement("afterend", $("lib-edit"));
    $("lib-edit").insertAdjacentElement("afterend", $("lib-queue"));
    $("lib-queue").insertAdjacentElement("afterend", $("lib-queue-all"));
    $("lib-queue-all").insertAdjacentElement("afterend", $("lib-tolist"));
    $("lib-tolist").insertAdjacentElement("afterend", $("lib-play"));
  }
}

// Set right when a different album card is clicked while one is already
// expanded, before the request for its detail is even sent: the old
// expansion is still on screen at that moment, so this is the only
// chance to see where the clicked row actually sits. By the time the
// detail arrives and the old one collapses to make room for the new
// one, everything below the old expansion has already reflowed - if the
// clicked row was below it, collapsing that space shifts the clicked
// row up before its own detail is inserted back underneath it, which is
// what pushed it out of view.
let libPendingAlbumViewportAnchor = null;

function captureAlbumViewportAnchor(card, item) {
  if (!card || !item) return null;
  return {
    album: item.album || "",
    artist: item.album_artist || "",
    top: card.getBoundingClientRect().top,
  };
}

function restoreAlbumViewportAnchor(anchor) {
  if (!anchor) return false;
  const grid = $("libgrid");
  const card = Array.from(grid.querySelectorAll(".libcard")).find(
    (c) => c.dataset.album === anchor.album && c.dataset.artist === anchor.artist);
  if (!card) return false;
  const delta = card.getBoundingClientRect().top - anchor.top;
  if (Math.abs(delta) > 0.5) grid.scrollTop += delta;
  return true;
}

/* Maximize visibility of the expanded album: reveal as much of a cut-off
   bottom as there's room for, but never scroll far enough to push its own
   top past the top of the viewport - the cover and track 1 stay on
   screen even when the whole album can't fit at once. One calculation
   covers both cases: how far down would fully reveal the bottom, and how
   far down is available before the top would be hidden, and only the
   smaller of the two is ever applied. */
function ensureExpandedAlbumVisible() {
  const grid = $("libgrid");
  const detail = $("libdetail");
  if (!detail || detail.parentElement !== grid) return;

  const gridRect = grid.getBoundingClientRect();
  const detailRect = detail.getBoundingClientRect();

  const roomBeforeHidingTop = detailRect.top - gridRect.top;
  if (roomBeforeHidingTop < 0) {
    // Already scrolled past the top - pull it back regardless of the
    // bottom, since keeping the top visible always wins.
    grid.scrollTop += roomBeforeHidingTop;
    return;
  }
  const wantDown = detailRect.bottom - gridRect.bottom;
  if (wantDown > 0) {
    grid.scrollTop += Math.min(wantDown, roomBeforeHidingTop);
  }
}

function placeInlineAlbumDetail() {
  // Finds the card the expanded album belongs to, then inserts the detail
  // panel right after the last card sharing that card's row, so a grid
  // item spanning every column starts a fresh row of its own and pushes
  // whatever comes after down - the same behaviour a plain CSS grid
  // already gives any full-width item, just placed where this one needs
  // to land instead of always at the very end.
  const grid = $("libgrid");
  const detail = $("libdetail");
  // Detached before measuring, not after: left in place, its own old
  // position keeps forcing the row break from whatever width it was last
  // placed at, so a card that would now fit earlier in a wider window
  // measures as if it were still in the narrower layout - the exact
  // reason widening the window never let later cards fill in beside the
  // expanded row instead of starting one of their own further down.
  if (detail.parentElement === grid) {
    $("libempty").parentElement.insertBefore(detail, $("libempty"));
  }
  const cards = Array.from(grid.querySelectorAll(".libcard"));
  const card = cards.find((c) => c.dataset.album === (libDetail.key || "")
                                && c.dataset.artist === (libDetail.key2 || ""));
  if (!card) { detail.classList.add("hidden"); return; }

  cards.forEach((c) => { if (c !== card) c.classList.remove("expanded"); });
  card.classList.add("expanded");

  const top = card.offsetTop;
  const sameRow = cards.filter((c) => Math.abs(c.offsetTop - top) < 4);
  const anchor = sameRow[sameRow.length - 1];
  anchor.insertAdjacentElement("afterend", detail);

  updateExpandedBorderConnectors();

  const actions = $("libcover-actions");
  if ($("lib-edit").parentElement !== actions) {
    actions.appendChild($("lib-edit"));
    actions.appendChild($("lib-queue"));
    actions.appendChild($("lib-queue-all"));
    actions.appendChild($("lib-tolist"));
    actions.appendChild($("lib-play"));
  }

  detail.classList.remove("hidden");
  renderLibCover();
  renderLibTracks(libDetail.items);
}

/* Bridges the border from the expanded card's own edges out to the full-
   width panel's, since the card is only ever as wide as one column.
   Viewport-relative rects, not offsetLeft: the card and the panel don't
   necessarily share the same offsetParent, but their bounding rects are
   always directly comparable regardless. Kept as its own step, callable
   from the same settle loops that already re-check other measurements a
   few frames after layout changes, since reading it only once - right
   after inserting the panel - can catch it before the row has actually
   settled to its final width. */
function getOrCreateExpandConnector(id, grid) {
  let el = document.getElementById(id);
  if (!el) {
    el = document.createElement("div");
    el.id = id;
    el.className = "lib-expand-connector hidden";
    grid.appendChild(el);
  } else if (el.parentElement !== grid) {
    grid.appendChild(el);
  }
  return el;
}

function updateExpandedBorderConnectors() {
  const grid = $("libgrid");
  const detail = $("libdetail");
  const left = getOrCreateExpandConnector("lib-expand-connector-left", grid);
  const right = getOrCreateExpandConnector("lib-expand-connector-right", grid);

  if (detail.parentElement !== grid) {
    left.classList.add("hidden");
    right.classList.add("hidden");
    return;
  }
  const card = grid.querySelector(".libcard.expanded");
  if (!card) {
    left.classList.add("hidden");
    right.classList.add("hidden");
    return;
  }

  // Grid-content coordinates, not viewport ones: getBoundingClientRect is
  // relative to the viewport, but these need to sit in the same
  // coordinate space the grid's own scrolling content does, which is
  // what absolute positioning inside a scrolled container actually uses.
  // gridRect.top is the grid's own fixed position on screen and does not
  // move as its content scrolls, so the difference between it and any
  // descendant's rect is exactly how far that descendant currently sits
  // from the grid's visible top edge - adding scrollTop back converts
  // that visible offset into the underlying content position.
  const gridRect = grid.getBoundingClientRect();
  const cardRect = card.getBoundingClientRect();
  const panelRect = detail.getBoundingClientRect();
  const toGridX = (x) => x - gridRect.left;
  const toGridY = (y) => y - gridRect.top + grid.scrollTop;

  const cardBottom = toGridY(cardRect.bottom);
  const cardLeft = toGridX(cardRect.left);
  const cardRight = toGridX(cardRect.right);
  const panelTop = toGridY(panelRect.top);
  const panelLeft = toGridX(panelRect.left);
  const panelRight = toGridX(panelRect.right);
  const vGap = Math.max(0, panelTop - cardBottom);

  // Shown whenever there's a vertical gap to cover, regardless of how
  // wide the horizontal one is: a card flush with the panel's own edge -
  // first or last in its row - has zero horizontal gap, but the grid's
  // row spacing still leaves a real vertical one, which still needs the
  // straight-down leg connecting the card's corner to the panel's, even
  // with no sideways jog beforehand.
  const leftGap = Math.max(0, cardLeft - panelLeft);
  if (vGap > 0.5) {
    // The border sits on this element's own left side, the same side
    // fixed by `left` - any growth needed to fit the border happens on
    // the unbordered right side instead, so this stays correctly
    // anchored even when the gap is smaller than the border itself.
    const leftWidth = Math.max(leftGap, 2);
    left.classList.remove("hidden");
    left.style.left = panelLeft + "px";
    left.style.width = leftWidth + "px";
    left.style.top = cardBottom + "px";
    left.style.height = vGap + "px";
  } else {
    left.classList.add("hidden");
  }

  const rightGap = Math.max(0, panelRight - cardRight);
  if (vGap > 0.5) {
    // Here the border sits on the right side - the side that would grow
    // if width came up short of the border's own thickness - so `left`
    // has to be computed backward from where the right edge needs to
    // land, guaranteeing enough width up front rather than trusting the
    // browser to grow it in the right direction.
    const rightWidth = Math.max(rightGap, 2);
    right.classList.remove("hidden");
    right.style.left = (panelRight - rightWidth) + "px";
    right.style.width = rightWidth + "px";
    right.style.top = cardBottom + "px";
    right.style.height = vGap + "px";
  } else {
    right.classList.add("hidden");
  }
}

/* Re-measures the expanded album's outline connectors every frame for a
   short while, then stops. Used when the Library view is shown again:
   while it was hidden its layout had no size, so a window resize in the
   meantime was handled against that, and the connectors were last
   measured before the grid had settled at its real size and scroll
   position - leaving the outline misaligned until something happened to
   scroll. This only reads layout and rewrites the connector boxes; it
   never moves the panel, the cards, or the scroll position. Cheap no-op
   when no album is expanded. */
let libBorderSettleRaf = 0;
function refreshExpandedBorderUntilSettled() {
  if (libBorderSettleRaf) cancelAnimationFrame(libBorderSettleRaf);
  let tries = 0;
  const step = () => {
    libBorderSettleRaf = 0;
    // Left the library again before this finished: nothing to measure.
    if (view !== "library") return;
    updateExpandedBorderConnectors();
    tries++;
    if (tries < 20) libBorderSettleRaf = requestAnimationFrame(step);
  };
  step();
}

function renderLibrary() {
  traceLibJS(`renderLibrary: libView=${libView} items=${libItems.length} ` +
             `topView=${view} filter=${JSON.stringify(libFilterByView[libView])} ` +
             `libLoading=${libLoading} libLibDetail=${libDetail ? "set" : "null"}`);
  const grid = $("libgrid");
  const tracks = $("libtracks");
  const crumb = $("libcrumb");
  const empty = $("libempty");
  const folders = $("libfolders");
  // An album opened from the grid expands in place next to the other
  // cards rather than replacing the browse area; an artist or genre still
  // does, since there is no single row of cards for those to slot beside.
  const inlineAlbum = libView === "albums" && libDetail !== null
                     && libDetail.kind === "album";
  const showingDetail = libDetail !== null && !inlineAlbum;

  if (!inlineAlbum) restoreInlineAlbumUI();

  // The Playlists tab has panes of its own (playlists.js). The Folders
  // panel still replaces it like any other tab, so that check comes first.
  $("plsview").classList.toggle("hidden", libView !== "playlists" || libShowFolders);

  // Managing folders replaces the browse area rather than floating over
  // it, so there is never a question of which thing a click belongs to.
  folders.classList.toggle("hidden", !libShowFolders);
  $("lib-folders").classList.toggle("on", libShowFolders);
  // Totals belong to the browse lists only.
  $("libstat").classList.toggle("hidden", libShowFolders || showingDetail);
  if (libShowFolders) {
    grid.classList.add("hidden");
    $("libdetail").classList.add("hidden");
    crumb.classList.add("hidden");
    empty.classList.add("hidden");
    renderFolders();
    return;
  }

  if (libView === "playlists") {
    grid.classList.add("hidden");
    $("libdetail").classList.add("hidden");
    crumb.classList.add("hidden");
    empty.classList.add("hidden");
    $("libstat").classList.add("hidden");
    plsRender();
    return;
  }

  const songsView = libView === "songs" && !showingDetail;
  crumb.classList.toggle("hidden", !showingDetail && !songsView);
  $("lib-back").classList.toggle("hidden", songsView);
  if (songsView) {
    const shown = libItems.length;
    const capped = libItems.length && libItems[0].truncated;
    $("libcrumb-title").textContent =
      capped ? `First ${shown} songs, filter to narrow` : `${shown} songs`;
  }
  if (showingDetail) {
    $("libcrumb-title").textContent = libDetail.title || "";
    grid.classList.add("hidden");
    $("libdetail").classList.remove("hidden");
    empty.classList.add("hidden");
    renderLibCover();
    renderLibTracks(libDetail.items);
    return;
  }

  if (!inlineAlbum) $("libdetail").classList.add("hidden");
  const rows = libFiltered();
  const bare = rows.length === 0;
  empty.classList.toggle("hidden", !bare);
  grid.classList.toggle("hidden", bare);
  if (bare) return;

  /* Songs is the one view sized to the whole library rather than one
     album or artist, so during a long scan it is also the one view whose
     row count keeps growing for the entire scan. The existing signature
     check below only skips a rebuild when the set is unchanged, which
     during an active scan it never is: rebuilding several thousand rows
     costs roughly their count in milliseconds, and paying that cost again
     on every scan-triggered refresh is what made the interface feel like
     it was getting slower the longer a scan ran, when the scan itself was
     not. Once something is already on screen, Songs skips further
     rebuilds until the scan finishes; switching away and back still shows
     the current list immediately, since that is a fresh render, not a
     refresh. */
  if (libView === "songs" && libScanning && grid.childElementCount > 0
      && libGridSig.startsWith("songs\u0001")) {
    // Checking for any content at all, rather than specifically Songs
    // content, meant returning here after visiting another tab mid-scan
    // left whatever that tab last drew - album cards, artist rows -
    // sitting there under the Songs tab, since the guard skipped the
    // rebuild that would have replaced it. Skipping only applies when the
    // grid still genuinely holds the Songs list from before.
    //
    // Reindexing here, not just repainting: visiting another view in
    // between replaces libRowsByPath with that view's own rows, so the
    // frozen Songs rows already on screen need reindexing too - but that
    // is a plain querySelectorAll over what already exists, not the HTML
    // string construction that made a full rebuild expensive, so it costs
    // nothing close to that even on a large list.
    paintLibArt();
    rebuildLibRowIndex();
    return;
  }

  /* Rebuilding the grid throws away scroll position, every painted cover
     and the observer. During a scan the list refreshes every couple of
     seconds, so rebuild only when the set of entries actually changed. */
  const sig = libView + "\u0001" + rows.map((it) =>
    libView === "albums" ? `${it.album_artist}\u0000${it.album}`
                         : (it.artist || it.genre || "")).join("\u0002");
  // Counted separately from grid.childElementCount: an expanded album
  // leaves #libdetail sitting inside this same grid, which would
  // otherwise always be one more than rows.length and defeat this check
  // every single time an album is open, even when nothing about the
  // album list itself changed.
  const cardCount = libView === "albums"
    ? grid.querySelectorAll(".libcard").length : grid.childElementCount;
  if (sig === libGridSig && cardCount === rows.length) {
    paintLibArt();
    if (inlineAlbum) placeInlineAlbumDetail();
    else if (libView === "albums") captureLibAlbumAnchor();
    return;
  }
  libGridSig = sig;

  if (libView === "albums") {
    // Detached unconditionally, not just when leaving inline mode: moving
    // straight from one expanded album to another never passes through
    // "not inline", so #libdetail can still be a child of this grid right
    // here. innerHTML below destroys every current child of the grid, and
    // that used to include #libdetail itself whenever this ran - not
    // moved, deleted, along with everything inside it and the buttons
    // that had been moved into it. Once gone, artist and genre detail
    // broke too, since they share the same element.
    if ($("libdetail").parentElement === grid) {
      $("libempty").parentElement.insertBefore($("libdetail"), $("libempty"));
    }
    // Toggle a class rather than an inline display, which would win over
    // the .hidden rule and leave the grid showing behind the track list.
    grid.classList.remove("aslist");
    grid.innerHTML = rows.map((it, i) => `
      <div class="libcard" data-i="${i}"
           data-album="${esc(it.album || "")}"
           data-artist="${esc(it.album_artist || "")}">
        <div class="art">${DISC_ICON}</div>
        <div class="t1">${esc(it.album)}</div>
        <div class="t2">${esc(it.album_artist)}${it.year ? " &middot; " + it.year : ""}</div>
      </div>`).join("");
    paintLibArt();
    watchLibArt();
    if (inlineAlbum) placeInlineAlbumDetail();
    else captureLibAlbumAnchor();
  } else if (libView === "songs") {
    // Individual tracks. Selecting works as it does in the playlist, and
    // the buttons above act on the selection, so there is nothing to
    // drill into: a song is already the thing you wanted.
    grid.classList.add("aslist");
    // Broken into album sections, as the artist and genre views are. The
    // backend returns them in album order, so this only has to notice
    // where one ends and the next begins. Track number replaces the blank
    // first column, and the album is dropped from the row since the
    // heading above already carries it.
    const out = [];
    let section = null;
    for (const t of rows) {
      const who = t.album_artist || t.artist || "";
      const album = (t.album || "").trim();
      // Everything with no album tag shares one heading at the end rather
      // than one per artist, which repeated the same words down the page.
      // Those rows keep their artist in the column, so nothing is lost.
      const key = album ? `${who}\u0000${album}` : "\u0000";
      if (key !== section) {
        section = key;
        const bits = [];
        if (album && who) bits.push(`<span class="by">${esc(who)}</span>`);
        if (album && t.year) bits.push(`<span class="yr">${t.year}</span>`);
        out.push(`<div class="libsection">${esc(album || "Not part of an album")}`
                 + `${bits.join("")}</div>`);
      }
      out.push(`<div class="librow song" data-path="${esc(t.path)}" data-num="${t.track_number || ""}">
        <div class="n">${t.track_number || ""}</div>
        <div class="t">${esc(t.title)}</div>
        <div class="a">${esc(t.artist)}</div>
        <div class="al"></div>
        <div class="d">${fmt(t.duration || 0)}</div>
      </div>`);
    }
    grid.innerHTML = out.join("");
    paintLibSelection();
    rebuildLibRowIndex();
  } else {
    // Artists and genres are a list rather than a grid: there is no
    // artwork to show, and a name reads better on one line than boxed.
    grid.classList.add("aslist");
    grid.innerHTML = rows.map((it, i) => {
      const name = libView === "artists" ? it.artist : it.genre;
      const sub = libView === "artists"
        ? `${fmtCount(it.tracks, "track", "tracks")}, ${fmtCount(it.albums, "album", "albums")}`
        : fmtCount(it.tracks, "track", "tracks");
      return `<div class="librow" data-i="${i}">
        <div class="n"></div><div class="t">${esc(name)}</div>
        <div class="a">${sub}</div><div class="al"></div>
        <div class="d">${fmt(it.duration || 0)}</div></div>`;
    }).join("");
  }
}

function trackRow(t, showAlbum) {
  return `<div class="librow" data-path="${esc(t.path)}" data-num="${t.track_number || ""}">
      <div class="n">${t.track_number || ""}</div>
      <div class="t">${esc(t.title)}</div>
      <div class="a">${esc(t.artist)}</div>
      <div class="al">${showAlbum ? esc(t.album) : ""}</div>
      <div class="d">${fmt(t.duration || 0)}</div>
    </div>`;
}

/* An artist or a genre is a set of records, not a loose pile of songs, so
   the tracks are broken into album sections. The backend already returns
   them in album order with untagged files last, so this only has to notice
   where one album ends and the next begins.

   Inside a section the album column is dropped, since the heading says it.
   A genre spans many artists, so its headings carry the album artist too;
   under a single artist that would just repeat the title of the pane. */
/* Covers are fetched for the cards on screen, not for the whole library.
   An IntersectionObserver is what makes that automatic: scrolling brings
   new cards into view and each asks once, so a thousand-album library
   decodes only what has actually been looked at. */
/* The key is built here rather than stored in an attribute: it joins the
   two names with a NUL, which an HTML attribute does not preserve, so a
   data-key round trip came back without it and never matched. */
function artKey(card) {
  return `${card.dataset.artist || ""}\u0000${card.dataset.album || ""}`;
}

/* Tells the backend which albums are on screen, nearest the top of the
   view first, whenever that changes. It resolves exactly those and throws
   away anything queued for cards that have scrolled away.

   An observer was queueing every card it passed, so the covers being
   looked at waited behind a hundred albums already scrolled past. What
   matters is what is on screen now. */
const ART_AHEAD = 400;           // px beyond the view to prepare
let libArtTimer = 0;

function visibleAlbumKeys() {
  const grid = $("libgrid");
  const top = grid.scrollTop - ART_AHEAD;
  const bottom = grid.scrollTop + grid.clientHeight + ART_AHEAD;
  const wanted = [];
  for (const [key, card] of libCards) {
    if (libArt[key] !== undefined) continue;
    const y = card.offsetTop;
    if (y + card.offsetHeight < top || y > bottom) continue;
    wanted.push([Math.abs(y - grid.scrollTop), key]);
  }
  // Nearest the top of the view first, so the row being looked at is
  // resolved before the ones above and below it.
  wanted.sort((a, b) => a[0] - b[0]);
  return wanted.map((w) => w[1]);
}

function reportVisibleArt() {
  const a = api();
  if (!a || typeof a.library_visible_art !== "function") return;
  // libDetail is never checked here: within the Albums tab it only ever
  // means an album expanded inline, not a view that replaces the grid,
  // so the grid stays visible and scrollable right alongside it - cards
  // scrolled into view while one is open still need their covers loaded,
  // same as any other scrolling. Skipping on libDetail was correct back
  // when opening an album replaced the grid outright; it silently
  // stopped loading covers the moment inline expansion made scrolling
  // past an open album possible at all.
  if (libView !== "albums" || libShowFolders) return;
  const keys = visibleAlbumKeys();
  if (!keys.length) return;
  keys.forEach((k) => libArtSeen.add(k));
  libArtWaiting = true;
  a.library_visible_art(keys);
  schedule();
}

function watchLibArt() {
  libCards = new Map();
  $("libgrid").querySelectorAll(".libcard").forEach((c) =>
    libCards.set(artKey(c), c));
  reportVisibleArt();
}

function updateCurrentLibTabScrollState() {
  const st = libTabState[libView];
  if (!st) return;
  st.gridScrollTop = $("libgrid").scrollTop;
  st.detailScrollTop = $("libtracks").scrollTop;
  st.anchor = captureVisibleLibAnchor();
}

let libExpandBorderScrollRaf = 0;
$("libgrid").addEventListener("scroll", () => {
  clearTimeout(libArtTimer);
  libArtTimer = setTimeout(reportVisibleArt, 90);
  updateCurrentLibTabScrollState();
  // The border connectors are cheap to recompute but not free, and a
  // scroll gesture can fire this many times per frame, so this caps it
  // at once per frame rather than running on every single event. Kept
  // unconditional rather than gated on an album being open: the function
  // itself already no-ops correctly when nothing is expanded, and a scroll
  // is exactly the kind of layout change - a card settling from its
  // content-visibility placeholder size to its real one as it enters
  // view chief among them - that every other trigger for this same
  // measurement already exists to catch, just never for a plain scroll.
  if (!libExpandBorderScrollRaf) {
    libExpandBorderScrollRaf = requestAnimationFrame(() => {
      libExpandBorderScrollRaf = 0;
      updateExpandedBorderConnectors();
    });
  }
}, { passive: true });

$("libtracks").addEventListener("scroll", () => {
  updateCurrentLibTabScrollState();
}, { passive: true });

/* The only place that knows the shape of a library_get_art reply. It
   returns an envelope, not a map of covers; assigning that envelope
   straight to the cache replaced every cover with the words seq, art and
   reset, which is what emptied the grid after a tab switch. */
function collectArt(since) {
  const a = api();
  if (!a || typeof a.library_get_art !== "function") return;
  a.library_get_art(since).then((m) => {
    if (!m || typeof m !== "object") return;
    // A backend that has restarted, or forgotten misses, reports a
    // sequence behind ours; start again rather than keeping stale keys.
    if (m.reset) { libArt = {}; libArtSeen = new Set(); }
    libArtSeq = m.seq || 0;
    const fresh = m.art || {};
    const keys = Object.keys(fresh);
    if (!keys.length && !m.reset) return;
    for (const k of keys) libArt[k] = fresh[k];
    // Anything the backend has forgotten should be asked for again: it
    // drops "no cover" answers when the index changes, since an album that
    // was half indexed when it was asked may have gained the track
    // carrying the artwork since.
    for (const key of Array.from(libArtSeen)) {
      if (!(key in libArt)) libArtSeen.delete(key);
    }
    paintLibArt(keys);
    libArtWaiting = visibleAlbumKeys().length > 0;
    if (libDetail && libDetail.kind === "album") renderLibCover();
  }).catch(() => {});
}

function paintLibArt(keys) {
  const grid = $("libgrid");
  if (keys && keys.length) {
    for (const key of keys) {
      const url = libArt[key];
      if (!url) continue;
      const card = libCards.get(key);
      if (!card) continue;
      const art = card.querySelector(".art");
      if (art.dataset.painted === url) continue;
      art.dataset.painted = url;
      art.innerHTML = `<img src="${esc(url)}" alt="" loading="lazy">`;
    }
    return;
  }
  grid.querySelectorAll(".libcard").forEach((card) => {
    const url = libArt[artKey(card)];
    if (!url) return;
    const art = card.querySelector(".art");
    if (art.dataset.painted === url) return;
    art.dataset.painted = url;
    art.innerHTML = `<img src="${esc(url)}" alt="" loading="lazy">`;
  });
}

/* The cover only belongs to an album. An artist or a genre spans many, so
   there is no single image that would be honest to show, and the pane is
   dropped rather than filled with the first one that happened to sort
   first. */
function renderLibCover() {
  const pane = $("libcover");
  const isAlbum = libDetail && libDetail.kind === "album";
  pane.classList.toggle("hidden", !isAlbum);
  if (!isAlbum) return;

  const artist = libDetail.key2 || "";
  const album = libDetail.key || "";
  const key = `${artist}\u0000${album}`;
  const url = libArt[key];
  const art = $("libcover-art");
  const want = url ? `img:${url}` : "icon";
  if (art.dataset.painted !== want) {
    art.dataset.painted = want;
    art.innerHTML = url ? `<img src="${esc(url)}" alt="">` : DISC_ICON;
  }

  // The album's name, artist and totals sit above its track list, not
  // here; see renderAlbumTracks.

  // The grid asks for covers as cards scroll past, so an album opened
  // from a card already has one. Reached any other way it may not, and
  // this is the only place that would notice.
  const a = api();
  if (!url && a && typeof a.library_request_art === "function"
      && !libArtSeen.has(key)) {
    libArtSeen.add(key);
    a.library_request_art(album, artist);
    schedule();
  }
}

function renderFolders() {
  const list = $("foldlist");
  if (!libRoots.length) {
    list.innerHTML = '<div class="foldempty">No folders yet. '
      + 'Add one and its music is indexed in the background.</div>';
    return;
  }
  list.innerHTML = libRoots.map((path) => {
    const armed = libConfirmRemove === path;
    // Two clicks rather than a dialog: removing drops every track under
    // that folder from the index, which is not something to do by a
    // stray click, but it is also not destructive enough to interrupt.
    return `<div class="foldrow" data-path="${esc(path)}">
      <div class="path" title="${esc(path)}"><bdi>${esc(path)}</bdi></div>
      <button class="tbtn${armed ? " danger" : ""}" data-remove="${esc(path)}">
        ${armed ? "Remove?" : "Remove"}</button>
    </div>`;
  }).join("");
}

/* An album's own track list, in up to two columns: rows run down the
   left column and continue at the top of the right one, each row
   just number, title and length. Multicol does the flow and the even
   split, so DOM order stays track order and shift-click ranges, playing
   marks and selection all work unchanged. The column only splits when
   there is room for two readable titles side by side (the 250px minimum
   in style.css) and enough tracks for two columns to be worth it; short
   albums and narrow windows keep one.

   The track's artist only appears when it differs from the album's, so a
   compilation shows who sings each song, greyed after the title, while an
   ordinary album doesn't repeat the band's name on every row. More than
   one disc gets a heading per disc, each split on its own.

   The album's name heads the list, large, with the year at the far right
   of that line and the artist under it; the track count and running time
   close the list underneath. The cover beside it carries no text. */
const ALBUM_TWO_COLUMN_MIN = 6;

function albumTrackRow(t, albumArtist) {
  const artist = (t.artist || "").trim();
  const own = artist && artist.toLowerCase() !== albumArtist.toLowerCase()
    ? `<span class="by">${esc(artist)}</span>` : "";
  return `<div class="librow" data-path="${esc(t.path)}" data-num="${t.track_number || ""}">
      <div class="n">${t.track_number || ""}</div>
      <div class="t">${esc(t.title)}${own}</div>
      <div class="d">${fmt(t.duration || 0)}</div>
    </div>`;
}

function renderAlbumTracks(box, items) {
  const albumArtist = (libDetail.key2 || "").trim();
  const discs = [];
  for (const t of items) {
    const disc = t.disc_number > 0 ? t.disc_number : 1;
    const last = discs[discs.length - 1];
    if (last && last.disc === disc) last.rows.push(t);
    else discs.push({ disc, rows: [t] });
  }
  const headed = discs.length > 1;
  const year = items.length ? (items[0].year || 0) : 0;
  const seconds = items.reduce((sum, t) => sum + (t.duration || 0), 0);
  const top = `<div class="libalbumhead">
      <div class="ah-line">
        <div class="ah-title">${esc(libDetail.key || "")}</div>
        ${year ? `<div class="ah-year">${year}</div>` : ""}
      </div>
      <div class="ah-artist">${esc(albumArtist)}</div>
    </div>`;
  const foot = `<div class="libalbumfoot">${
    fmtCount(items.length, "track", "tracks")}, ${fmt(seconds)}</div>`;
  box.innerHTML = top + discs.map(({ disc, rows }) => {
    const cols = rows.length >= ALBUM_TWO_COLUMN_MIN ? "libcols two" : "libcols";
    const head = headed ? `<div class="libdisc">Disc ${disc}</div>` : "";
    return head + `<div class="${cols}">`
      + rows.map((t) => albumTrackRow(t, albumArtist)).join("") + "</div>";
  }).join("") + foot;
}

function renderLibTracks(items) {
  const box = $("libtracks");
  const kind = libDetail ? libDetail.kind : "";
  box.classList.toggle("album", kind === "album");
  if (kind === "album") {
    renderAlbumTracks(box, items);
    paintLibSelection();
    rebuildLibRowIndex();
    return;
  }
  const grouped = kind === "artist" || kind === "genre";
  if (!grouped) {
    // Inside an album the cover pane already names it, so repeating it on
    // every row is just noise. A search result still needs the column,
    // since its rows can come from anywhere.
    box.innerHTML = items.map((t) => trackRow(t, kind !== "album")).join("");
    paintLibSelection();
    rebuildLibRowIndex();
    return;
  }
  const html = [];
  let current = null;
  for (const t of items) {
    const who = t.album_artist || t.artist || "";
    const key = `${who}\u0000${t.album || ""}`;
    if (key !== current) {
      current = key;
      const bits = [];
      if (kind === "genre" && who) bits.push(`<span class="by">${esc(who)}</span>`);
      if (t.year) bits.push(`<span class="yr">${t.year}</span>`);
      const heading = t.album || "Not part of an album";
      html.push(`<div class="libsection">${esc(heading)}${bits.join("")}</div>`);
    }
    html.push(trackRow(t, false));
  }
  box.innerHTML = html.join("");
  paintLibSelection();
  rebuildLibRowIndex();
}

function paintLibSelection() {
  document.querySelectorAll("#libtracks .librow, #libgrid .librow.song")
    .forEach((row) => row.classList.toggle(
      "selected", libSelected.has(row.dataset.path)));
  // Editing writes to real files, so unlike Play or Add to playlist there
  // is no sensible "nothing selected" behaviour to fall back to.
  $("lib-edit").disabled = libSelected.size === 0;
}

function libChosenPaths() {
  if (libView === "songs" && !libDetail) {
    const all = libRowPaths(".song");
    return libSelected.size ? all.filter((p) => libSelected.has(p)) : all;
  }
  if (!libDetail) return [];
  if (libSelected.size) {
    return libDetail.items.map((t) => t.path).filter((p) => libSelected.has(p));
  }
  return libDetail.items.map((t) => t.path);
}

/* Deliberately stricter than libChosenPaths: Play and Add to playlist both
   treat no selection as "everything in view", which is fine, since neither
   touches a file. Editing tags writes to the actual files on disk, so
   nothing is editable until something is explicitly selected - there is no
   safe reading of "edit tags with nothing selected" the way there is for
   playing or queuing. */
function libEditablePaths() {
  if (!libSelected.size) return [];
  return libChosenPaths();
}

/* What a double-click in the library plays: the current view's own order,
   not just the one track clicked. An album's track list, an artist's or
   genre's detail list, or the songs list exactly as displayed - so
   continuing past the clicked track carries on through the rest of what
   was actually on screen, the way opening an album and hitting play
   naturally continues into the next track. */
/* What to call the current view, for the status line. One place, so the
   Play button and a double-click cannot each describe the same list
   differently. */
function libraryContextLabel() {
  if (libView === "songs" && !libDetail) return { kind: "songs", title: "Songs" };
  if (libDetail) {
    // The backend labels a search result "Search: eclipse" for its own
    // detail title; libDetail.key is the bare search text, which reads
    // better here than repeating that label back.
    const title = libDetail.kind === "search"
      ? (libDetail.key || libDetail.title || "") : (libDetail.title || "");
    return { kind: libDetail.kind || "library", title };
  }
  return { kind: "", title: "" };
}

function libraryContextPayload(startPath) {
  startPath = String(startPath || "");
  if (!startPath) return null;
  const label = libraryContextLabel();

  if (libView === "songs" && !libDetail) {
    const paths = libItems.map((t) => t.path).filter(Boolean);
    return { paths, startPath, kind: label.kind, title: label.title };
  }
  if (libDetail && Array.isArray(libDetail.items) && libDetail.items.length) {
    const paths = libDetail.items.map((t) => t.path).filter(Boolean);
    return { paths, startPath, kind: label.kind, title: label.title };
  }
  return null;
}

function playLibraryContextFrom(startPath) {
  const a = api();
  if (!a) return;
  const payload = libraryContextPayload(startPath);
  // No context to build a queue from - a row reached some way this does
  // not anticipate - still has to play something, so it becomes a queue
  // of just that one track rather than doing nothing.
  const p = payload && payload.paths && payload.paths.length
    ? payload : { paths: [startPath], startPath, kind: "", title: "" };
  a.library_play_context(p.paths, p.startPath, p.kind, p.title);
}

function orderedSelectedLibraryPaths() {
  const chosen = new Set(libChosenPaths());
  if (!chosen.size) return [];
  if (libView === "songs" && !libDetail) {
    return libItems.map((t) => t.path).filter((p) => chosen.has(p));
  }
  if (libDetail && Array.isArray(libDetail.items)) {
    return libDetail.items.map((t) => t.path).filter((p) => chosen.has(p));
  }
  return Array.from(chosen);
}

// One entry per tab: whatever was drilled into or expanded there, and
// where the list was scrolled, so switching tabs is a visit, not a reset.
// Populated lazily; a tab visited for the first time this session simply
// has nothing to restore.
let libTabState = {
  albums: null,
  artists: null,
  genres: null,
  songs: null,
};

function cloneLibDetail(d) {
  if (!d) return null;
  return {
    kind: d.kind || "",
    key: d.key || "",
    key2: d.key2 || "",
    title: d.title || "",
    items: Array.isArray(d.items) ? d.items.slice() : [],
    revision: d.revision || 0,
  };
}

function captureCurrentLibTabState() {
  traceLibJS(`captureCurrentLibTabState: libView=${libView} ` +
             `items=${libItems.length} topView=${view}`);
  return {
    view: libView,
    items: Array.isArray(libItems) ? libItems.slice() : [],
    detail: cloneLibDetail(libDetail),
    selected: Array.from(libSelected),
    anchor: captureVisibleLibAnchor(),
    gridScrollTop: $("libgrid").scrollTop,
    detailScrollTop: $("libtracks").scrollTop,
    stale: false,
  };
}

function restoreScrollExactly(gridTop, detailTop) {
  const grid = $("libgrid");
  const tracks = $("libtracks");
  const wantGrid = Math.max(0, Number(gridTop) || 0);
  const wantTracks = Math.max(0, Number(detailTop) || 0);

  grid.scrollTop = wantGrid;
  tracks.scrollTop = wantTracks;

  requestAnimationFrame(() => {
    grid.scrollTop = wantGrid;
    tracks.scrollTop = wantTracks;
  });
}

function restoreLibTabState(saved) {
  if (!saved) return false;

  libItems = Array.isArray(saved.items) ? saved.items.slice() : [];
  libDetail = cloneLibDetail(saved.detail);
  libSelected = new Set(saved.selected || []);
  libAnchor = null;
  // Reset, not restored from the snapshot: the grid may currently hold a
  // different tab's cards or rows, left there by whichever tab was shown
  // last, and a sig that happens to still match this tab's own data would
  // skip the rebuild that would otherwise replace that leftover content -
  // the same class of bug fixed before for Songs during a scan, just
  // triggered by a tab switch instead this time.
  libGridSig = "";

  renderLibrary();
  restoreScrollExactly(saved.gridScrollTop, saved.detailScrollTop);
  paintLibSelection();
  paintLibPlaying();
  // Both the border connectors and the exact scroll position measure or
  // depend on real layout that has not necessarily settled yet right
  // after a rebuild - confirmed directly elsewhere in this same feature,
  // not assumed. restoreScrollExactly's own two fixed attempts (now,
  // next frame) aren't always enough - an inline panel with many tracks
  // in particular can take longer to reach its final height - and unlike
  // opening or switching an album, or resizing, nothing was retrying
  // either one here, which is exactly what could leave a tab's scroll
  // position wrong, and intermittently so, after leaving it and coming
  // back.
  const grid = $("libgrid");
  const tracks = $("libtracks");
  const wantGrid = Math.max(0, Number(saved.gridScrollTop) || 0);
  const wantTracks = Math.max(0, Number(saved.detailScrollTop) || 0);
  let tries = 0;
  const settle = () => {
    grid.scrollTop = wantGrid;
    tracks.scrollTop = wantTracks;
    updateExpandedBorderConnectors();
    tries++;
    if (tries < 10) requestAnimationFrame(settle);
  };
  settle();
  return true;
}

function invalidateLibTabState(name) {
  const st = libTabState[name];
  if (st) st.stale = true;
}

function invalidateAllLibTabState() {
  invalidateLibTabState("albums");
  invalidateLibTabState("artists");
  invalidateLibTabState("genres");
  invalidateLibTabState("songs");
}

// TEMPORARY DIAGNOSTIC: a real Library tab click has twice now been
// observed to produce zero backend activity - not the wrong tab,
// nothing at all. Every function setLibView runs was checked and none
// of them should throw on real data, but an uncaught exception
// anywhere inside it would abort silently right where it happened,
// including skipping the note_view/request_browser call the whole
// function exists to make. console.log alone needs DevTools open to
// see, which is an extra step nobody should have to take just to
// capture this - so this also forwards the same line into the
// backend's own log file (js_log), the same file already being sent
// for every other trace, tagged the same way ([LIBDIAG-JS]). Remove
// both this and js_log in api.py once the cause is confirmed.
function traceLibJS(msg) {
  console.log(msg);
  try {
    const a = api();
    if (a && typeof a.js_log === "function") a.js_log(msg);
  } catch (err) { /* never let tracing itself break anything */ }
}

function setLibView(name) {
  traceLibJS(`setLibView(${name}) called, current libView=${libView}`);
  try {
    if (libView === name) {
      traceLibJS(`setLibView(${name}): already on this tab, no-op`);
      return;
    }

    // Defensive: the "input" listener already keeps this in sync on every
    // keystroke, but this guarantees it regardless of how the box's value
    // got here.
    libFilterByView[libView] = $("libfilter").value.trim();
    libTabState[libView] = captureCurrentLibTabState();

    const leaving = libView;
    libView = name;
    document.querySelectorAll(".libtab").forEach((b) =>
      b.classList.toggle("active", b.dataset.lib === name));
    // The actual fix for a search typed on one tab silently filtering (or
    // contaminating the cache of) every other tab visited afterward: the
    // box now shows THIS tab's own remembered search - empty if it has
    // never had one - instead of whatever was left over from whichever
    // tab was open before.
    $("libfilter").value = libFilterByView[name] || "";
    paintLibFilterClearBtn();

    if (name === "playlists") {
      libLoading = false;
      libGridSig = "";
      libDetail = null;
      libSelected.clear();
      libAnchor = null;
      renderLibrary();
      plsEnter();
      return;
    }
    if (leaving === "playlists") plsLeave();

    const saved = libTabState[name];
    const activeNeedle = $("libfilter").value.trim();
    traceLibJS(`setLibView(${name}): cache decision - saved=` +
               `${saved ? `items=${saved.items ? saved.items.length : "n/a"} ` +
               `stale=${saved.stale}` : "none"} activeNeedle=` +
               `${JSON.stringify(activeNeedle)}`);
    // A cached tab snapshot may have been captured under a different (or no)
    // filter, so it can't be trusted while one is currently active - restore
    // it only when there is nothing typed to filter by.
    if (!activeNeedle && saved && !saved.stale) {
      traceLibJS(`setLibView(${name}): restoring from local cache`);
      libLoading = false;
      restoreLibTabState(saved);
      // Restoring locally skips the backend round trip for the *data*,
      // which is the whole point - but it must not also skip telling the
      // backend this is now the current view. It used to: this branch
      // returned right after restoreLibTabState, before the api() call
      // further down that every other path uses to reach
      // library_note_view - so the FIRST visit to a tab in a session
      // persisted correctly, and every visit after that (second, third,
      // ...) silently didn't, because it always took this same early
      // return. "Current tab" then stuck on whichever tab was last
      // visited for the first time that session, not whichever was
      // actually looked at last - exactly backwards, and exactly what
      // made a revisited tab never get remembered no matter how many
      // times it was clicked back to right before closing.
      const a2 = api();
      if (a2 && typeof a2.library_note_view === "function") {
        traceLibJS(`setLibView(${name}): calling library_note_view from ` +
                   `the cache-restore path`);
        a2.library_note_view(name, "");
      }
      return;
    }

    libGridSig = "";
    libItems = [];
    libDetail = null;
    libSelected.clear();
    libAnchor = null;
    renderLibrary();
    traceLibJS(`setLibView(${name}): initial empty renderLibrary done, ` +
               `querying backend`);

    const a = api();
    if (!a) {
      traceLibJS(`setLibView(${name}): api() returned falsy, backend ` +
                 `never contacted`);
      return;
    }
    libDesiredNeedle = activeNeedle;
    libLoading = true;
    libPending++;
    // The backend has kept every view's unfiltered listing warm since
    // startup (and refreshed on every library-changing event since), not
    // just whichever tab happened to be open. If this switch wants that
    // exact thing (no active filter), use whatever has already finished
    // directly instead of firing a live query that repeats work already
    // done. request_browser is still safe to fall through to otherwise -
    // the backend recognizes an identical query already in flight and
    // waits on it rather than starting a second one.
    if (!activeNeedle && typeof a.library_get_prewarmed === "function") {
      a.library_get_prewarmed(name).then((b) => {
        try {
          const stillWanted = name === libView && libDesiredNeedle === "";
          traceLibJS(`setLibView(${name}): library_get_prewarmed ` +
                     `resolved, stillWanted=${stillWanted} items=` +
                     `${b && Array.isArray(b.items) ? b.items.length : "n/a"}` +
                     ` needle=${JSON.stringify(b && b.needle)}`);
          if (stillWanted && b && Array.isArray(b.items)
              && (b.needle || "") === "") {
            libPending--;
            libLoading = false;
            libItems = b.items;
            renderLibrary();
            libTabState[libView] = captureCurrentLibTabState();
            libTabState[libView].stale = false;
            traceLibJS(`setLibView(${name}): calling library_note_view`);
            a.library_note_view(name, "");
          } else if (stillWanted) {
            traceLibJS(`setLibView(${name}): cache not usable, calling ` +
                       `library_request_browser`);
            a.library_request_browser(name, activeNeedle);
          } else {
            traceLibJS(`setLibView(${name}): no longer wanted by the ` +
                       `time this resolved, dropped`);
            libPending--;
          }
          schedule();
        } catch (err) {
          traceLibJS(`setLibView(${name}): THREW inside ` +
                     `library_get_prewarmed callback: ${err && err.stack
                     || err}`);
        }
      }).catch((err) => {
        traceLibJS(`setLibView(${name}): library_get_prewarmed rejected, ` +
                   `falling back to request_browser: ${err && err.stack
                   || err}`);
        a.library_request_browser(name, activeNeedle);
        schedule();
      });
    } else {
      traceLibJS(`setLibView(${name}): needle active or ` +
                 `library_get_prewarmed missing, calling ` +
                 `request_browser directly`);
      a.library_request_browser(name, activeNeedle);
      schedule();
    }
  } catch (err) {
    traceLibJS(`setLibView(${name}): THREW: ${err && err.stack || err}`);
  }
}

/* The item a tab is restored to has to wait for that tab's content - the
   browse list, and the reopened album or artist if there was one - to
   actually exist, and that arrives asynchronously from the backend at
   some point after this runs. Retried across several animation frames
   rather than tied to any specific render call, so it does not matter
   which of those two arrives first or how renderLibrary happens to be
   structured; it just keeps looking for the remembered card or row until
   it exists, then stops once it is found, or once the user has already
   navigated elsewhere.
   
   An anchor, not a saved scrollTop pixel value: a plain pixel offset only
   means the same thing again if nothing above it changed height between
   leaving and returning, and album art can keep arriving in the
   background well after the tab first renders - restoring a fixed number
   before that settles, then never revisiting it, is what left the view a
   couple of rows off from where it actually was. */
let libPendingScrollRestore = null;

function scheduleLibScrollRestore(view, anchor) {
  libPendingScrollRestore = { view, anchor, tries: 0 };
  requestAnimationFrame(tryRestoreLibScroll);
}

function tryRestoreLibScroll() {
  const p = libPendingScrollRestore;
  if (!p) return;
  if (libView !== p.view) { libPendingScrollRestore = null; return; }
  scrollToVisibleLibAnchor(p.anchor);
  p.tries++;
  if (p.tries < 30) requestAnimationFrame(tryRestoreLibScroll);
  else libPendingScrollRestore = null;
}

/* ---- library wiring ---- */

document.querySelectorAll(".libtab").forEach((b) =>
  b.addEventListener("click", () => setLibView(b.dataset.lib)));

let libFilterTimer = 0;

function applyLibraryFilter(needle, immediate) {
  // Filtering is backend-owned, not a local array filter, because Albums,
  // Artists, Genres and Songs each search against different fields. But
  // the UI should still react immediately while the query is in flight,
  // rather than sitting on the previous result until it lands.
  //
  // Shared by the filter box's own "input" listener, the clear button and
  // Escape, so all three behave identically - Escape in particular used
  // to only ever blank the box visually and re-render whatever was
  // already on screen, without actually re-querying anything, so
  // clearing the box did not really clear the filter.
  const view = libView;
  traceLibJS(`applyLibraryFilter: view=${view} needle=${JSON.stringify(needle)} ` +
             `immediate=${immediate} itemsBefore=${libItems.length}`);
  libFilterByView[view] = needle;
  if (view === "playlists") {
    // Filtered here, by name or within the open playlist.
    paintLibFilterClearBtn();
    plsRender();
    return;
  }
  libDesiredNeedle = needle;
  libDetail = null;
  libAnchor = null;
  libLoading = true;
  libItems = [];
  libGridSig = "";
  paintLibFilterClearBtn();
  renderLibrary();
  schedule();

  clearTimeout(libFilterTimer);
  const fire = () => {
    // The tab this search was typed on may no longer be the one on
    // screen by the time this fires - switching tabs never canceled or
    // redirected this timer, so a search typed on one tab could still
    // land on whichever *different* tab someone had already moved on
    // to, silently applying that search as if it belonged there.
    if (view !== libView) return;
    const a = api();
    if (!a) return;
    libPending++;
    if (!needle && typeof a.library_get_prewarmed === "function") {
      a.library_get_prewarmed(view).then((b) => {
        const stillWanted = view === libView && libDesiredNeedle === needle;
        if (stillWanted && b && Array.isArray(b.items)
            && (b.needle || "") === "") {
          libPending--;
          libLoading = false;
          libItems = b.items;
          renderLibrary();
          libTabState[view] = captureCurrentLibTabState();
          libTabState[view].stale = false;
          a.library_note_view(view, "");
        } else if (stillWanted) {
          a.library_request_browser(view, needle);
        } else {
          libPending--;
        }
        schedule();
      }).catch(() => {
        if (view === libView) a.library_request_browser(view, needle);
        schedule();
      });
    } else {
      a.library_request_browser(view, needle);
      schedule();
    }
  };
  if (immediate) fire();
  else libFilterTimer = setTimeout(fire, 120);
}

$("libfilter").addEventListener("input", () => {
  applyLibraryFilter($("libfilter").value.trim(), false);
});

$("libfilter-clear").addEventListener("click", () => {
  $("libfilter").value = "";
  applyLibraryFilter("", true);
  $("libfilter").focus();
});

$("libfolders").addEventListener("click", (e) => {
  if (libConfirmRemove && !e.target.closest("[data-remove]")) {
    libConfirmRemove = null;
    renderFolders();
  }
});

$("libgrid").addEventListener("dblclick", (e) => {
  const row = e.target.closest(".librow.song");
  if (row) { playLibraryContextFrom(row.dataset.path); return; }
});

$("libgrid").addEventListener("click", (e) => {
  const song = e.target.closest(".librow.song");
  if (song) {
    const path = song.dataset.path;
    if (e.shiftKey) {
      const run = libAnchor === null ? null : libRange(libAnchor, path, ".song");
      if (run) {
        if (!e.ctrlKey) libSelected = new Set();
        run.forEach((x) => libSelected.add(x));
      } else { libSelected = new Set([path]); libAnchor = path; }
    } else if (e.ctrlKey) {
      libSelected.has(path) ? libSelected.delete(path) : libSelected.add(path);
      libAnchor = path;
    } else {
      libSelected = new Set([path]);
      libAnchor = path;
    }
    paintLibSelection();
    return;
  }
  const card = e.target.closest(".libcard, .librow");
  if (!card) return;
  const item = libFiltered()[Number(card.dataset.i)];
  if (!item) return;
  const a = api();
  if (!a) return;
  if (libView === "albums" && libDetail && libDetail.kind === "album"
      && libDetail.key === (item.album || "")
      && libDetail.key2 === (item.album_artist || "")) {
    // The card you just clicked is the one already expanded: close it
    // rather than asking the backend for the same tracks again.
    libDetail = null;
    libSelected.clear();
    libAnchor = null;
    renderLibrary();
    return;
  }
  libTabState[libView] = captureCurrentLibTabState();
  if (libView === "albums" && libDetail && libDetail.kind === "album") {
    libPendingAlbumViewportAnchor = captureAlbumViewportAnchor(card, item);
  }
  libSelected.clear();
  libAnchor = null;
  libPending++;
  if (libView === "albums") a.library_request_detail("album", item.album, item.album_artist);
  else if (libView === "artists") a.library_request_detail("artist", item.artist, "");
  else a.library_request_detail("genre", item.genre, "");
  schedule();
});

/* Same rules as the playlist, so selection behaves the same wherever you
   are: plain click replaces and sets the anchor, ctrl toggles one row and
   moves it, shift takes the run from the anchor, ctrl+shift adds that run.
   The anchor does not move on a shift click, so a range can be widened and
   narrowed from one starting point.

   The run is measured over the rows as displayed, which in an artist or
   genre view are split by album headings: a range spanning two albums
   selects what is visually between them and nothing else. */
function libRowPaths(sel) {
  const scope = sel ? `#libgrid .librow${sel}` : "#libtracks .librow";
  return Array.from(document.querySelectorAll(scope)).map((r) => r.dataset.path);
}

function libRange(fromPath, toPath, sel) {
  const paths = libRowPaths(sel);
  let a = paths.indexOf(fromPath);
  let b = paths.indexOf(toPath);
  if (a < 0 || b < 0) return null;
  if (a > b) { const t = a; a = b; b = t; }
  return paths.slice(a, b + 1);
}

$("libtracks").addEventListener("click", (e) => {
  const row = e.target.closest(".librow");
  if (!row) return;
  const path = row.dataset.path;

  if (e.shiftKey) {
    const run = libAnchor === null ? null : libRange(libAnchor, path);
    if (run) {
      if (!e.ctrlKey) libSelected = new Set();
      run.forEach((x) => libSelected.add(x));
    } else {
      libSelected = new Set([path]);
      libAnchor = path;
    }
  } else if (e.ctrlKey) {
    libSelected.has(path) ? libSelected.delete(path) : libSelected.add(path);
    libAnchor = path;
  } else {
    libSelected = new Set([path]);
    libAnchor = path;
  }
  paintLibSelection();
});

$("libtracks").addEventListener("dblclick", (e) => {
  const row = e.target.closest(".librow");
  if (!row) return;
  playLibraryContextFrom(row.dataset.path);
});

$("lib-back").addEventListener("click", () => {
  libDetail = null;
  libSelected.clear();
  libAnchor = null;
  renderLibrary();
  restoreScrollExactly(
    libTabState[libView] ? libTabState[libView].gridScrollTop : $("libgrid").scrollTop,
    0
  );
  libTabState[libView] = captureCurrentLibTabState();
});
$("lib-queue").addEventListener("click", () => {
  const a = api();
  if (a) a.library_enqueue(libChosenPaths());
});
$("lib-queue-all").addEventListener("click", () => {
  // Deliberately ignores selection, unlike Add to playlist: this is the
  // one action that always means every track in what's currently open,
  // so a partial selection never has to be cleared first just to queue
  // the whole thing.
  const a = api();
  if (a && libDetail) a.library_enqueue(libDetail.items.map((t) => t.path).filter(Boolean));
});
$("lib-play").addEventListener("click", () => {
  // A button version of double-clicking the selected row: not "play only
  // the selection", but the same thing double-click does, which plays the
  // whole current view in its own order starting at that row. With
  // nothing selected, that row is the first one, same as double-clicking
  // it directly would be.
  const chosen = orderedSelectedLibraryPaths();
  if (!chosen.length) return;
  playLibraryContextFrom(chosen[0]);
});
$("lib-folders").addEventListener("click", () => {
  libShowFolders = !libShowFolders;
  libConfirmRemove = null;
  renderLibrary();
});

$("foldlist").addEventListener("click", (e) => {
  const btn = e.target.closest("[data-remove]");
  if (!btn) return;
  const path = btn.dataset.remove;
  if (libConfirmRemove !== path) {
    libConfirmRemove = path;      // arm, and let a click elsewhere disarm
    renderFolders();
    return;
  }
  libConfirmRemove = null;
  const a = api();
  if (a) {
    a.library_remove_root(path);
    // Drop it locally so the row goes at once; the backend confirms on the
    // next state bump either way.
    //
    // The art caches are deliberately left alone. Clearing them here threw
    // the covers away on this side while the backend still had every album
    // resolved, and a resolved album costs nothing and bumps no revision,
    // so it never told us about them again and the grid came back bare
    // until the app was restarted. Entries for albums that went with the
    // folder are harmless: their cards are gone too.
    libRoots = libRoots.filter((p) => p !== path);
    renderFolders();
    schedule();
  }
});

$("lib-add").addEventListener("click", () => { const a = api(); if (a) a.library_add_folder(); });
$("lib-add-empty").addEventListener("click", () => { const a = api(); if (a) a.library_add_folder(); });
$("lib-rescan").addEventListener("click", () => { const a = api(); if (a) a.library_rescan(); });

function applyLibraryTick(tick) {
  const a = api();
  if (!a) return;
  libScanning = !!tick.library_scanning;
  // Deliberately ahead of the libOpened gate below. The backend starts
  // resolving every album's art at startup and keeps going the whole
  // time the app is open, whether or not Library has ever been visited
  // (see _do_restore_session / _do_library_prewarm_all on the Python
  // side) - it does not wait for a click, and never has. But this
  // frontend used to only ever ask for those results, via collectArt,
  // from inside the block the libOpened check below guards - so the
  // work the backend had already finished sat there unread, and the
  // very first Library visit was the first moment anything client-side
  // caught up, which is what made it look like nothing had started
  // before that click. collectArt/paintLibArt are both no-ops before
  // any card exists (libCards starts as an empty Map), so calling this
  // early does nothing visible yet - it just keeps the local art cache
  // caught up continuously, so that by the time Library is actually
  // opened for the first time, every card it builds paints its cover
  // immediately instead of one at a time as each one "arrives".
  if (tick.library_art_revision !== libArtRevision) {
    libArtRevision = tick.library_art_revision;
    collectArt(libArtSeq);
  }
  if (!libOpened) return;
  plsTick(tick);
  if (tick.library_browser_revision !== libBrowserRevision) {
    libBrowserRevision = tick.library_browser_revision;
    if (libPending > 0) libPending--;
    a.library_get_browser().then((b) => {
      if (!b) return;

      const currentNeedle = $("libfilter").value.trim();
      const resultNeedle = (b.needle || "").trim();
      const incomingView = b.view || libView;

      // Not wrong, just no longer wanted: the user typed further, or
      // switched tabs, since this particular query was sent.
      if (incomingView !== libView || resultNeedle !== currentNeedle
          || resultNeedle !== libDesiredNeedle) {
        return;
      }

      libLoading = false;
      libView = incomingView;
      libItems = b.items || [];

      document.querySelectorAll(".libtab").forEach((x) =>
        x.classList.toggle("active", x.dataset.lib === libView));

      const saved = libTabState[libView];
      if (!(saved && !saved.stale && saved.detail)) {
        libDetail = null;
      }

      renderLibrary();
      libTabState[libView] = captureCurrentLibTabState();
      libTabState[libView].stale = false;

      // Resync rather than assume: the backend only announces art it has
      // just resolved, so anything it already had would otherwise never
      // reach a frontend whose cache has been reset.
      collectArt(0);
    }).catch(() => {});
  }
  if (tick.library_detail_revision !== libDetailRevision) {
    libDetailRevision = tick.library_detail_revision;
    if (libPending > 0) libPending--;
    a.library_get_detail().then((d) => {
      if (!d || !d.kind) return;
      libDetail = d;
      libSelected.clear();
      libAnchor = null;
      renderLibrary();
      libTabState[libView] = captureCurrentLibTabState();
      libTabState[libView].stale = false;
      if (libView === "albums" && d.kind === "album" && libPendingAlbumViewportAnchor) {
        const anchor = libPendingAlbumViewportAnchor;
        libPendingAlbumViewportAnchor = null;
        // A single extra frame was not always enough elsewhere in this
        // same grid for card sizes to settle from placeholder to real,
        // so this keeps nudging for a short window rather than trusting
        // one retry. Row stability first, then how much of the newly
        // expanded album itself is visible.
        let tries = 0;
        const settle = () => {
          restoreAlbumViewportAnchor(anchor);
          ensureExpandedAlbumVisible();
          updateExpandedBorderConnectors();
          tries++;
          if (tries < 10) requestAnimationFrame(settle);
        };
        settle();
      } else if (libView === "albums" && d.kind === "album") {
        let tries = 0;
        const settle = () => {
          ensureExpandedAlbumVisible();
          updateExpandedBorderConnectors();
          tries++;
          if (tries < 10) requestAnimationFrame(settle);
        };
        settle();
      }
    }).catch(() => {});
  }
  if (tick.library_editor_revision !== libEditorRevision) {
    libEditorRevision = tick.library_editor_revision;
    a.library_get_editor_state().then((st) => {
      if (!st) return;
      libEditor = st;
      renderTagEditor();
    }).catch(() => {});
  }
  if (tick.library_revision !== libRevision) {
    traceLibJS(`applyLibraryTick: library_revision changed ${libRevision} -> ` +
               `${tick.library_revision}, invalidating all tab state. ` +
               `topView=${view} libView=${libView} libOpened=${libOpened}`);
    libRevision = tick.library_revision;
    invalidateAllLibTabState();
    a.library_get_state().then((st) => {
      if (!st) return;
      const bits = [
        fmtCount(st.tracks || 0, "track", "tracks"),
        fmtCount(st.albums || 0, "album", "albums"),
        fmtCount(st.artists || 0, "artist", "artists"),
      ];
      libRoots = st.roots || [];
      if (libRoots.length) bits.push(fmtCount(libRoots.length, "folder", "folders"));
      if (libShowFolders) renderFolders();
      $("libstat").textContent = bits.join("   |   ");

      // Invalidated above; if the currently visible tab was one of them,
      // reload it now with whatever is currently typed rather than
      // waiting for a manual tab switch to notice.
      if (view === "library" && libOpened && libView !== "playlists") {
        const current = libTabState[libView];
        if (!current || current.stale) {
          libDesiredNeedle = $("libfilter").value.trim();
          libLoading = true;
          libPending++;
          const thisView = libView;
          const thisNeedle = libDesiredNeedle;
          if (!thisNeedle && typeof a.library_get_prewarmed === "function") {
            a.library_get_prewarmed(thisView).then((b) => {
              const stillWanted = thisView === libView
                                 && libDesiredNeedle === thisNeedle;
              traceLibJS(`applyLibraryTick/library_revision refresh: ` +
                         `thisView=${thisView} stillWanted=${stillWanted} ` +
                         `items=${b && Array.isArray(b.items) ? b.items.length : "n/a"} ` +
                         `currentLibView=${libView} currentDesiredNeedle=` +
                         `${JSON.stringify(libDesiredNeedle)}`);
              if (stillWanted && b && Array.isArray(b.items)
                  && (b.needle || "") === "") {
                libPending--;
                libLoading = false;
                libItems = b.items;
                renderLibrary();
                libTabState[libView] = captureCurrentLibTabState();
                libTabState[libView].stale = false;
                a.library_note_view(thisView, "");
              } else if (stillWanted) {
                traceLibJS(`applyLibraryTick/library_revision refresh: ` +
                           `cache not usable, falling to live query`);
                a.library_request_browser(thisView, thisNeedle);
              } else {
                traceLibJS(`applyLibraryTick/library_revision refresh: ` +
                           `abandoned, no longer wanted`);
                libPending--;
              }
              schedule();
            }).catch(() => {
              a.library_request_browser(thisView, thisNeedle);
              schedule();
            });
          } else {
            a.library_request_browser(thisView, thisNeedle);
            schedule();
          }
        }
      }
    }).catch(() => {});
  }

  // Self-healing check for an intermittent bug where the browse grid ends
  // up empty with nothing actually wrong: two independent paths above
  // (this function's own library_revision handling, and setLibView) can
  // each decide on their own to blank the grid and re-fetch the current
  // tab, with no coordination between them - if one fetch gets
  // superseded and its result silently dropped ("not wrong, just no
  // longer wanted"), nothing else was ever responsible for correcting
  // the blank state left behind. A browse grid showing zero items, with
  // no filter actually typed, not currently mid-load, for a library that
  // demonstrably has at least one folder added, is never a legitimate
  // state - so this fires the exact same immediate re-query Escape
  // already does, automatically, rather than waiting for that to be
  // noticed and pressed by hand. libLoading is set synchronously and
  // immediately by every path that legitimately blanks the grid, before
  // anything else can run - so this can never fire in the middle of an
  // ordinary, working tab switch, only once something has gone wrong.
  if (libItems.length > 0) {
    libSelfHealAttempted = false;
  } else if (libOpened && view === "library" && !libShowFolders
      && libView !== "playlists" && libDetail === null && !libLoading && libItems.length === 0
      && !libFilterByView[libView] && libRoots.length > 0
      && !libSelfHealAttempted) {
    libSelfHealAttempted = true;
    traceLibJS(`applyLibraryTick: SELF-HEAL firing - libView=${libView} ` +
               `showed 0 items with no active filter and libRoots.length=` +
               `${libRoots.length}, forcing an immediate re-query`);
    applyLibraryFilter("", true);
  }
}

