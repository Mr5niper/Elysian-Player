/* dragdrop.js - Reordering playlist rows, and files dropped in from Explorer.
   Part of the frontend, split from one app.js; index.html loads
   these in order as plain scripts sharing one global scope. */

/* ---------- reordering rows ---------- */

$("tracks").addEventListener("dragstart", (e) => {
  const row = e.target.closest(".row");
  if (!row) return;
  draggingId = Number(row.dataset.id);
  e.dataTransfer.effectAllowed = "move";
  try { e.dataTransfer.setData("text/plain", String(draggingId)); } catch (_) {}
});

/* Where a row being dragged would land. Dropping on a row puts the dragged
   track before it, which on its own leaves no way to reach the very end, so
   the lower half of the last row, and the empty space below it, mean "after
   the last row" instead. Returns { id, after, row } or null; row may be null
   if the target row is not rendered. */
function reorderTarget(e) {
  if (!filtered.length) return null;
  const lastId = filtered[filtered.length - 1].id;
  const row = e.target.closest(".row");
  if (row && Number(row.dataset.id) !== lastId) {
    return { id: Number(row.dataset.id), after: false, row };
  }
  const box = $("tracks");
  const y = e.clientY - box.getBoundingClientRect().top + box.scrollTop;
  const lastTop = (filtered.length - 1) * ROW_H;
  if (y >= lastTop + ROW_H / 2) {
    return { id: lastId, after: true, row: rendered.get(lastId) || null };
  }
  return row ? { id: lastId, after: false, row } : null;
}

function clearReorderMark() {
  $("sizer").querySelectorAll(".row.dragover, .row.dragover-after")
    .forEach((el) => el.classList.remove("dragover", "dragover-after"));
}

$("tracks").addEventListener("dragover", (e) => {
  if (draggingId === null) return;
  e.preventDefault();
  e.stopPropagation();
  const t = reorderTarget(e);
  const cls = t && t.after ? "dragover-after" : "dragover";
  if (t && t.row && t.row.classList.contains(cls)) return;
  clearReorderMark();
  if (t && t.row) t.row.classList.add(cls);
});

$("tracks").addEventListener("drop", (e) => {
  if (draggingId === null) return;
  e.preventDefault();
  e.stopPropagation();
  const t = reorderTarget(e);
  clearReorderMark();
  if (t) api().reorder(draggingId, t.id, t.after);
  draggingId = null;
});

$("tracks").addEventListener("dragend", () => {
  draggingId = null;
  renderWindow(true);
  clearReorderMark();
});

/* ---------- dropping files from Explorer ----------
   Handled entirely here. Python subscribes only to the final drop, to read
   pywebviewFullPath. Bouncing every dragover across the bridge to toggle a
   CSS class is what made the overlay strobe.
   dragleave also fires when the pointer crosses into a child element, so a
   naive show/hide flickers; counting enters against leaves fixes it. */
let dragDepth = 0;

function fileDrag(e) {
  return draggingId === null && e.dataTransfer &&
    Array.prototype.indexOf.call(e.dataTransfer.types || [], "Files") !== -1;
}

window.addEventListener("dragenter", (e) => {
  if (!fileDrag(e)) return;
  e.preventDefault();
  if (++dragDepth === 1) $("drophint").classList.add("show");
});
window.addEventListener("dragover", (e) => { if (fileDrag(e)) e.preventDefault(); });
window.addEventListener("dragleave", (e) => {
  if (!fileDrag(e)) return;
  if (--dragDepth <= 0) { dragDepth = 0; $("drophint").classList.remove("show"); }
});
/* Forwarding a file drop to Python without pywebview's event serializer.
   host.py subscribes to document's drop event, and pywebview implements that
   with its own listener on document, which hands the whole DragEvent to
   pywebview.stringify. That walks every property and turns each DOM node it
   meets into JSON with domJSON (deep by default), and e.currentTarget is
   document, so every drop serialized the entire page - all playlist rows,
   canvases and art - synchronously on this thread, then Python parsed the
   result on the UI thread. While a track played (bigger DOM, GIL busy with
   audio and visualizer threads) that took long enough that the drop hint sat
   on screen for ages before the files appeared.
   This capture-phase listener on window runs before that bubble-phase one on
   document. It clears the hint, stops the event there (so nothing past window
   sees it, including any bubble listener), and sends pywebview exactly the two
   messages its own path would: the File objects (WebView2 attaches their full
   paths), then the event with only the file names, which Python matches back
   to those paths before calling host.py's on_drop. Both are posted in order
   on the same channel, so the paths always arrive first.
   Relies on pywebview internals (the FilesDropped message and the
   pywebviewEventHandler call); re-check after upgrading pywebview. */
window.addEventListener("drop", (e) => {
  if (draggingId !== null) return;   // playlist reorder: #tracks handles it
  e.preventDefault();                // or WebView2 navigates to the file
  dragDepth = 0;
  $("drophint").classList.remove("show");
  if (!fileDrag(e)) return;
  const wv = window.chrome && window.chrome.webview;
  const pw = window.pywebview;
  if (!wv || typeof wv.postMessageWithAdditionalObjects !== "function" ||
      !pw || typeof pw._jsApiCallback !== "function") {
    return;   // not WebView2: leave the event to pywebview's own handler
  }
  e.stopPropagation();
  const files = e.dataTransfer.files;
  if (!files || !files.length) return;
  const names = [];
  for (let i = 0; i < files.length; i++) names.push({ name: files[i].name });
  try {
    wv.postMessageWithAdditionalObjects("FilesDropped", files);
    wv.postMessage([
      "pywebviewEventHandler",
      JSON.stringify({
        event: { type: "drop", dataTransfer: { files: names } },
        nodeId: "document",
      }),
      "eventHandler",
    ]);
  } catch (err) {
    console.error("file drop forward failed", err);
  }
}, true);

