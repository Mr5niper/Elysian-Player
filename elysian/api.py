"""The object exposed to JavaScript as pywebview.api.

Every method here is callable from the frontend. All application state lives on
the Python side; the frontend polls get_tick()/get_full() and renders whatever
it is given, so there is exactly one source of truth.
"""
import base64
import os
import queue
import random
import re
import sys
import threading
from concurrent.futures import ThreadPoolExecutor
import time
from pathlib import Path

from webview.window import FixPoint

from . import config
from . import paths as pathutil
from .models.playlist import Playlist
from .models.track import format_time
from .playback.engine import PlaybackEngine, PlaybackError
from .services import settings as settings_store
from .services.art import ArtProvider, prepare_embed_jpeg, read_full_source_bytes
from .services.library import LibraryService
from .services import playlists as playlist_files
from .services.scanner import MetadataScanner, apply_metadata
from .services.tag_editor import write_many as _write_tags
from .services.tag_editor import write_art_many as _write_art_tags
from .services.waveform import peaks_for
from .services.visualizer import VisualizerProvider, BARS as VIS_BARS, \
    WAVE_POINTS as VIS_WAVE_POINTS

from .logs import get as _get_logger

log = _get_logger("api")


REPEAT_CYCLE = {"none": "all", "all": "one", "one": "none"}


class Api:
    def __init__(self):
        self._window = None
        self._playlist = Playlist()
        self._engine = PlaybackEngine()
        self._art = ArtProvider()
        # A separate instance (own small in-process decode cache), not a
        # shared one, so Now Playing and the library's background workers
        # never contend over the same slots.
        self._lib_art = ArtProvider()
        self._scanner = MetadataScanner()
        self._scanner.start()

        self._settings = settings_store.load()
        self._current_id = -1
        # Set only while a tag save is releasing the file the engine has
        # open for the track it's currently playing or paused on; consumed
        # once that save finishes, whichever way, to put playback back.
        self._tag_save_resume = None
        # Album/artist keys whose cached cover a tag save in flight might
        # invalidate - the album(s) the edited files belonged to just
        # before the write. Set in _do_library_save_editor, consumed in
        # _do_library_save_done.
        self._tag_save_old_art_keys: set = set()
        self._shuffle = bool(self._settings["shuffle"])
        self._theme_color = str(self._settings.get("theme_color", "#e04b3c"))
        self._repeat = self._settings["repeat"]
        self._engine.set_volume(self._settings.get("volume", 0.8))
        # Mute is session-local: the engine goes to 0 but _premute_volume is
        # what the slider shows, what unmute restores, and what gets saved,
        # so closing muted cannot trap the next launch at volume zero.
        self._muted = False
        self._premute_volume = float(self._settings.get("volume", 0.8))

        self._shuffle_bag: list[int] = []
        self._history: list[int] = []
        self._revision = 0
        self._status = ""
        self._status_until = 0.0
        self._peaks: list[float] = []
        self._peaks_for: str | None = None
        # Unlike peaks, decoded lazily on the first visualizer_frame() call
        # after a track starts rather than eagerly for every track - most
        # tracks never have the visualizer opened at all, and decoding is
        # only worth paying for once one actually is.
        self._visualizer = VisualizerProvider()
        self._visualizer_ready_for: str | None = None
        self._visualizer_pending: str | None = None
        self._closing = False
        self._queued: dict[int, int] = {}
        # Running count for the folder-scan status line, owned by the worker.
        self._folder_added = 0
        # Bumped by clear_playlist so folder walks started before the clear
        # stop adding to the playlist the user just emptied.
        self._ingest_gen = 0
        # Offset to resume at, applied the first time the restored track is
        # played. Seeking at startup would mean opening the file over the
        # network before the window has even drawn.
        self._resume_at = 0.0
        self._resume_id = -1
        self._maximized = False
        self._lock = threading.RLock()
        self._scan_dirty = False
        self._last_scan_bump = 0.0
        # Ids whose metadata changed since the frontend last collected them.
        # Sending the whole track list every time a tag arrived meant well
        # over a megabyte crossing the bridge each second on a large playlist,
        # to communicate a couple of dozen changed rows.
        self._dirty: set[int] = set()
        self._meta_revision = 0

        # Library state. Three counters rather than one, so the frontend
        # refetches only the pane that actually changed: the index itself
        # (a scan finished, a root was added), the browser list, and the
        # detail list are all independent of each other and of the playlist.
        self._library = LibraryService(config.LIBRARY_DB_FILE)
        self._library_revision = 0
        self._library_browser_revision = 0
        self._library_detail_revision = 0
        self._library_scanning = False
        self._library_refresh_at = 0.0
        self._library_summary = {"tracks": 0, "artists": 0, "albums": 0,
                                 "genres": 0, "duration": 0.0, "roots": []}
        self._library_browser = {
            # Read from settings immediately, not hardcoded, and not
            # something the frontend has to ask for and confirm later:
            # by the time _do_library_prewarm_all runs a moment from
            # now, this already IS the last-used tab, so its query can
            # be given priority (see _do_library_prewarm_all) and, once
            # it lands, there is nothing left for a click on Library to
            # "figure out" or wait on - only a genuine later switch to
            # a *different* tab needs to change this at all.
            "view": self._settings.get("library_view", "albums"),
            "items": [], "needle": "", "revision": 0}
        log.info("[LIBDIAG] __init__: seeded _library_browser view=%r "
                 "(from settings library_view=%r)",
                 self._library_browser["view"],
                 self._settings.get("library_view"))
        self._library_detail = {"kind": "", "key": "", "key2": "",
                                "title": "", "items": [], "revision": 0}
        # Cover art, resolved only for the cards actually on screen. A
        # library of a thousand albums is a thousand image decodes, and
        # most of them are for cards nobody has scrolled to.
        # Each entry carries the sequence number it arrived at, so the
        # frontend can ask for only what it has not seen. Returning the
        # whole map meant several megabytes of base64 crossing the bridge
        # every time a single cover resolved, which is what made scrolling
        # a large library stutter.
        self._library_art = {}          # key -> [seq, data url or ""]
        self._library_art_seq = 0
        self._library_art_revision = 0
        # Per view, not one shared counter: a query for "artists" must
        # never be invalidated by a later query for "albums" completing -
        # which is exactly what a single shared counter would do once all
        # four views are queried together (see _do_library_prewarm_all).
        # Within one view, the same protection as before still applies: a
        # slow query fired first finishing after a faster one fired later
        # would otherwise overwrite it with something stale.
        self._library_browser_gen = {}
        # One entry per view (albums/artists/genres/songs), holding
        # whichever unfiltered listing has most recently finished for
        # that view - kept warm from startup and refreshed alongside the
        # currently-viewed one on every library change, so opening any
        # tab does not have to wait for a fresh query if one already
        # finished, whatever tab was last open.
        self._library_browser_cache = {}
        # (view, needle) -> {"remember": bool} while that exact query is
        # already running, so a click on a tab whose prewarm hasn't
        # finished yet never starts a second, duplicate query for the
        # same thing - the one already in flight is left to finish and
        # deliver its result normally. The dict (rather than a bare
        # True) lets a later call for the same key escalate "remember"
        # to True in place if the in-flight query was only ever a
        # background prewarm; see _do_library_browser.
        self._library_browser_pending = {}
        # Bumped by an actual navigation - a real tab switch - never by
        # a background prewarm, and never by the app simply opening to
        # whatever was last used (_library_browser["view"] is seeded
        # from settings at construction, so that is already correct
        # before a single query has run; see __init__ and
        # _do_library_prewarm_all). The escalation above only protects
        # two calls competing for the SAME (view, needle) key; this
        # protects across DIFFERENT keys, for the ordinary case of
        # switching tabs again before the previous switch's own query
        # has resolved. Every _do_library_browser_ready/_do_library_
        # note_view that is allowed to persist "the current view"
        # captures this counter's value at the moment it was asked for,
        # and only actually writes to settings if nothing newer has
        # been requested since - so whichever navigation was most
        # RECENTLY asked for always wins the write, regardless of which
        # one's query happens to finish first.
        self._library_view_intent_seq = 0
        self._library_detail_gen = 0
        # Playlist files in the library folders (the Library's Playlists
        # tab). The page asks for these directly rather than through the
        # worker: each call is a file read on a thread of its own, and none
        # of it touches transport. The revision tells the page the list
        # itself changed, after a scan or the first search for playlists.
        self._playlists_revision = 0
        self._playlists_lock = threading.Lock()
        self._playlists_searching = False
        self._playlists_checking = False
        self._playlists_checked_at = 0.0
        self._library_art_pending = set()
        # The tag editor. Unlike everything else the library owns, opening
        # or saving here means writing to the user's actual files, which is
        # why it gets its own revision rather than riding the browser or
        # detail ones: those two describe what SQLite says, this describes
        # a real file operation that can fail per file and takes a moment.
        self._library_editor_revision = 0
        self._library_editor = {
            "open": False, "loading": False, "saving": False,
            "paths": [], "count": 0, "data": {}, "mixed": {},
            "errors": [], "saved": 0, "failed": 0,
        }
        # Covers are resolved by a fixed set of workers reading one queue,
        # not by a pool taking whatever was submitted first. What matters is
        # the cards on screen now: a queue that cannot be reordered means
        # they wait behind every album already scrolled past.
        # Two queues, as the tag scanner uses. Everything is decoded
        # eventually, but whatever is on screen jumps the whole backlog:
        # one queue that can only be appended to would put the covers being
        # looked at behind every album already swept past.
        self._art_urgent: queue.Queue = queue.Queue()
        self._art_bulk: queue.Queue = queue.Queue()
        self._art_workers = []
        # TEMPORARY DIAGNOSTIC: lets _art_worker log the first resolve in
        # full and then only every 50th, so a large library's art-priming
        # doesn't flood the rotating log file and push the startup
        # sequence (the actual thing under investigation) out of it.
        self._art_diag_count = 0
        # Keys sitting in the background queue and not yet started. A key
        # here can be promoted to the urgent queue when it scrolls into
        # view; the background copy is skipped when a worker reaches it.
        self._art_bulk_pending = set()
        # The playlist scanner consults the index before opening a file. A
        # track the library already knows costs a local lookup instead of a
        # tag read over a share, which is the expensive thing the whole
        # prefetch scheme exists to ration.
        self._scanner.resolver = self._library.lookup_one

        # Set only by _do_library_play_context, and cleared back to
        # "playlist" by anything that is an explicit playlist edit (add,
        # remove, reorder, clear, load an m3u). Informational: transport
        # itself never branches on it, since the queue it describes IS the
        # playlist by the time this is set. It exists so the status line
        # and, later, the UI can say what is actually playing.
        self._play_context = {"source": "playlist", "kind": "", "title": ""}

        self._snapshot: dict = {
            "current_id": -1, "playing": False, "paused": False,
            "position": 0.0, "duration": 0.0, "volume": self._engine.volume,
            "shuffle": self._shuffle, "repeat": self._repeat,
            "status": "", "maximized": False, "revision": 0,
            "meta_revision": 0, "scan_pending": 0,
            "library_revision": 0, "library_browser_revision": 0,
            "library_detail_revision": 0, "library_art_revision": 0,
            "library_scanning": False,
            "library_editor_revision": 0, "playlists_revision": 0,
            "play_context_source": "playlist", "play_context_kind": "",
            "play_context_title": "", "current_path": "",
        }
        self._full: dict = {"tracks": [], "title": "", "artist": "",
                            "art": None, "revision": -1}
        self._full_revision = -1
        self._art_cache: dict[str, str | None] = {}
        # path -> album-art key ("artist\u0000album") this Now Playing
        # track is waiting on, while its own dedicated resolve thread is
        # still running. Consumed and cleared by _do_library_art_ready
        # the moment that key resolves.
        self._art_wait_key: dict[str, str] = {}
        # True once the startup "prioritize the first screenful" trick has
        # run. It must fire only this one time: it works by draining the
        # real on-screen priority queue and replacing it with a guess,
        # which is correct exactly once at startup (nothing real is in
        # that queue yet) and actively harmful on every later albums
        # refresh (a scan tick, a tag save), where it would keep
        # stomping whatever the user is actually looking at right now.
        self._art_startup_primed = False
        self._cmd: queue.Queue = queue.Queue()
        self._snap_lock = threading.RLock()
        self._worker = threading.Thread(target=self._run, name="elysian-core",
                                        daemon=True)
        self._worker.start()

        if not self._engine.available:
            self._set_status(f"No audio device: {self._engine.error}")

    def _run(self) -> None:
        """Owns every operation that can block.

        The UI thread only ever reads _snapshot, so a slow network share can
        never stall a button press.
        """
        while not self._closing:
            try:
                cmd = self._cmd.get(timeout=0.04)
            except queue.Empty:
                cmd = None
            if cmd is not None:
                try:
                    self._dispatch(cmd)
                except Exception:
                    log.exception("command failed: %r", cmd)
                while True:
                    try:
                        self._dispatch(self._cmd.get_nowait())
                    except queue.Empty:
                        break
                    except Exception:
                        log.exception("queued command failed")
            try:
                self._drain_scanner()
                self._take_gapless_switches()
                self._advance_if_finished()
                self._queue_next_for_gapless()
                with self._lock:
                    track = self._playlist.by_id(self._current_id)
                self._ensure_art(track)
                self._ensure_peaks(track)
                self._rebuild_snapshot()
            except Exception:
                # An invariant failure here would otherwise repeat silently
                # every 40ms forever.
                log.exception("worker maintenance pass failed")

    def _dispatch(self, cmd) -> None:
        name, args = cmd[0], cmd[1:]
        fn = getattr(self, "_do_" + name, None)
        if fn:
            fn(*args)

    def _post(self, name, *args) -> None:
        self._cmd.put((name,) + args)

    # ---- helpers -------------------------------------------------------

    def _bump(self) -> None:
        self._revision += 1

    def _set_status(self, text: str, seconds: float = 4.0) -> None:
        self._status = text
        self._status_until = time.monotonic() + seconds

    def _footer(self) -> str:
        if self._status and time.monotonic() < self._status_until:
            return self._status
        n = len(self._playlist)
        if not n:
            return ""
        parts = [f"{n} track{'s' if n != 1 else ''}",
                 format_time(self._playlist.total_length)]
        if self._scanner.pending:
            parts.append(f"reading tags: {self._scanner.pending}")
        return "   |   ".join(parts)

    def _drain_scanner(self) -> None:
        """Apply finished tag reads.

        Bumping the revision on every drain made the frontend refetch and
        rebuild the whole track list on every 200ms tick for the entire
        duration of a scan. Batched to at most once a second instead.
        """
        changed = False
        # Under _lock: get_meta iterates _dirty from the bridge thread while
        # holding it, and a set that changes size mid-iteration raises there.
        # Everything inside is in-memory, so the hold is microseconds.
        with self._lock:
            for track_id, info in self._scanner.drain():
                # Release the queue slot whether or not the track still
                # exists, or a removed track would hold its id forever.
                self._queued.pop(track_id, None)
                track = self._playlist.by_id(track_id)
                if track:
                    before = track.length
                    apply_metadata(track, info)
                    self._playlist.adjust_length(track.length - before)
                    self._dirty.add(track_id)
                    changed = True
        if changed:
            self._scan_dirty = True
        now = time.monotonic()
        if self._scan_dirty and now - self._last_scan_bump >= 0.4:
            self._scan_dirty = False
            self._last_scan_bump = now
            # A metadata revision, not a structural one: the set of rows has
            # not changed, so the frontend only needs the rows that did.
            self._meta_revision += 1

    def request_scan(self, ids, priority: int = MetadataScanner.VISIBLE) -> int:
        """Queue tag reads for these tracks.

        Files may live on a network share where every read is a round trip, so
        nothing is opened until something needs it. The frontend asks for the
        rows on screen at VISIBLE, and fills otherwise-idle time with
        prefetching at a lower priority; the queue is ordered so a row
        scrolling into view never waits behind that prefetch.
        """
        queued = 0
        priority = int(priority)
        for raw in (ids or []):
            track_id = int(raw)
            # A row already queued for prefetch must be able to jump to the
            # front when it scrolls into view. Without this it stays stuck
            # behind the whole background sweep.
            existing = self._queued.get(track_id)
            if existing is not None and existing <= priority:
                continue
            track = self._playlist.by_id(track_id)
            if track is None or track.scanned:
                continue
            self._queued[track_id] = priority
            self._scanner.submit(track_id, track.path, priority)
            queued += 1
        return queued

    def reset_scan_queue(self) -> int:
        """Discard everything queued, at any priority.

        The frontend calls this whenever the visible rows change: work queued
        for a screen you have scrolled past is not displayed, so it must not
        be in front of the screen you are looking at now.
        """
        dropped = self._scanner.drop_all()
        for track_id in dropped:
            self._queued.pop(track_id, None)
        # The playing track feeds the Now Playing card no matter which view
        # is on screen, so its scan must survive this reset: with the card
        # showing and no playlist rows visible, nothing else would ever
        # re-request it. _scan_one no-ops if it was already read.
        self._scan_one(self._current_id)
        return len(dropped)

    def drop_prefetch(self) -> int:
        """Forget queued prefetch that the view has scrolled away from."""
        dropped = self._scanner.drop_prefetch()
        for track_id in dropped:
            self._queued.pop(track_id, None)
        return len(dropped)

    def request_prefetch(self, ids) -> int:
        """Prefetch, at a priority that yields to anything on screen."""
        return self.request_scan(ids, MetadataScanner.BACKGROUND)

    def request_ahead(self, ids) -> int:
        """Prefetch in the direction of travel while scrolling."""
        return self.request_scan(ids, MetadataScanner.AHEAD)

    def _scan_one(self, track_id: int) -> None:
        track = self._playlist.by_id(track_id)
        if track is not None and not track.scanned and track_id not in self._queued:
            self._queued[track_id] = MetadataScanner.VISIBLE
            self._scanner.submit(track_id, track.path, MetadataScanner.VISIBLE)

    # ---- state ---------------------------------------------------------

    def get_tick(self) -> dict:
        """Pure read. Never touches the disk or the network.

        Everything that can block, such as loading a track, reading tags or
        extracting album art, happens on the worker thread and lands in
        _snapshot. A
        bridge call that opens a file on a network share freezes the whole
        interface, which is what made the app feel dead.
        """
        with self._snap_lock:
            return dict(self._snapshot)

    def get_full(self) -> dict:
        with self._snap_lock:
            full = dict(self._full)
        return full

    @staticmethod
    def _track_row(track_id: int, t) -> dict:
        return {
            "id": track_id,
            "title": t.title,
            "artist": t.artist,
            "album": t.album,
            # os.path.basename, not Path().name: this runs once per track per
            # full send, and Path is about 9x slower here: 120ms against
            # 11ms for fifty thousand tracks.
            "name": os.path.basename(t.path),
            "length": round(t.length, 1),
            "scanned": t.scanned,
        }

    def get_meta(self) -> dict:
        """Only the rows whose metadata changed since the last collection.

        Bounded by how many tracks were scanned, not by playlist size, so this
        stays a few kilobytes whether the playlist holds fifty tracks or fifty
        thousand.
        """
        with self._lock:
            rows = []
            for track_id in self._dirty:
                track = self._playlist.by_id(track_id)
                if track is None:
                    continue
                rows.append(self._track_row(track_id, track))
            self._dirty.clear()
            return {"tracks": rows, "meta_revision": self._meta_revision}

    def get_peaks(self) -> list:
        return self._peaks

    def _rebuild_snapshot(self) -> None:
        with self._lock:
            track = self._playlist.by_id(self._current_id)
            # track.length (from tags, corrected at scan time for a VBR
            # file with no Xing/VBRI header - see scanner.py's
            # read_metadata) is preferred over the engine's own duration
            # property here: miniaudio uses a similar fast estimate
            # internally and is wrong for exactly the same
            # files, confirmed directly against a real one (reported
            # roughly six and a half times too long, the same failure
            # mode as the tag reader, not merely a rounding difference).
            # Falls back to the engine's value only for a track with no
            # length yet - not yet scanned, or genuinely unreadable.
            engine_duration = self._engine.duration
            duration = (track.length if track is not None
                       and track.length > 0 else engine_duration)
            tick = {
                "current_id": self._current_id,
                "playing": self._engine.playing,
                "paused": self._engine.paused,
                "position": round(self._engine.position, 2),
                "duration": round(duration, 2),
                "volume": round(self._premute_volume if self._muted
                                else self._engine.volume, 3),
                "muted": self._muted,
                "shuffle": self._shuffle,
                "repeat": self._repeat,
                "theme_color": self._theme_color,
                "status": self._footer(),
                "maximized": self._maximized,
                "revision": self._revision,
                "meta_revision": self._meta_revision,
                # Lets the frontend keep the queue topped up without ever
                # dumping a whole playlist into it.
                "scan_pending": self._scanner.pending,
                "library_revision": self._library_revision,
                "library_browser_revision": self._library_browser_revision,
                "library_detail_revision": self._library_detail_revision,
                "library_art_revision": self._library_art_revision,
                "library_scanning": self._library_scanning,
                "library_editor_revision": self._library_editor_revision,
                "playlists_revision": self._playlists_revision,
                "play_context_source": self._play_context["source"],
                "play_context_kind": self._play_context["kind"],
                "play_context_title": self._play_context["title"],
                # So the library views can show the same play indicator the
                # playlist does, next to whichever row matches this path,
                # without leaving the library to see what is playing.
                "current_path": track.path if track else "",
            }
            if self._revision != self._full_revision:
                self._full_revision = self._revision
                self._dirty.clear()
                full = {
                    "tracks": [
                        self._track_row(self._playlist.id_at(i), t)
                        for i, t in enumerate(self._playlist.tracks)
                    ],
                    "title": track.title if track else "",
                    "artist": track.artist if track else "",
                    "art": self._art_cache.get(track.path) if track else None,
                    "revision": self._revision,
                }
            else:
                full = None
        with self._snap_lock:
            self._snapshot = tick
            if full is not None:
                self._full = full

    def _ensure_art(self, track) -> None:
        """Resolve album art for the current track.

        Runs on a thread of its own, entirely independent of the
        library's on-screen (urgent) and background (bulk) queues, so it
        can never sit ahead of, or be dropped alongside, whatever Library
        cards are actually on screen. Keyed by the same (album, artist)
        grouping the library grid uses, and backed by the same
        persistent on-disk cache, so a track whose album was already
        resolved - this session, a previous session, or by the grid
        itself - loads with a stat() and a small local file read rather
        than a fresh decode.
        """
        if track is None or track.path in self._art_cache:
            return
        path = track.path
        self._art_cache[path] = None

        def work():
            info = None
            try:
                info = self._library.album_key_for_path(path)
            except Exception:
                log.warning("album key lookup failed for %s", path,
                            exc_info=True)
            if info is None:
                # Not indexed by the library (e.g. played from outside
                # any library root) - no album grouping to share or
                # persist against, fall back to a direct per-file read.
                try:
                    url = self._art.data_url(path)
                except Exception:
                    log.warning("album art extraction failed for %s", path,
                                exc_info=True)
                    url = None
                self._post("art_ready", path, url)
                return
            album, album_artist = info
            key = f"{album_artist}\u0000{album}"
            cached = self._library_art.get(key)
            if cached is not None:
                # Another track of this same album already resolved this
                # session - reuse it instantly, no decode, no disk cache
                # check needed.
                self._post("art_ready", path, cached[1] or None)
                return
            try:
                candidates = self._library.album_paths(album, album_artist)
                url = self._lib_art.resolve_cached(
                    key, candidates,
                    self._library.get_art_cache_entry,
                    self._library.set_art_cache_entry)
            except Exception:
                log.warning("album art extraction failed for %s", path,
                            exc_info=True)
                url = None
            # Posted as a library_art result, not art_ready: this fills
            # the one shared cache every other track on the album (and
            # the grid) also reads from, and _do_library_art_ready
            # already knows how to also satisfy a waiting Now Playing
            # path (see _art_wait_key below).
            self._art_wait_key[path] = key
            self._post("library_art_ready", key, url)

        threading.Thread(target=work, name="elysian-art", daemon=True).start()

    def _do_art_ready(self, path: str, url) -> None:
        self._art_cache[path] = url
        while len(self._art_cache) > 48:
            self._art_cache.pop(next(iter(self._art_cache)), None)
        if url:
            self._bump()

    def _ensure_peaks(self, track) -> None:
        if track is None or self._peaks_for == track.path:
            return
        self._peaks_for = track.path
        self._peaks = []
        path = track.path
        def work():
            try:
                # peaks_for now also returns the file's real duration (a
                # by-product scanner.py uses to correct a library-index
                # length that's badly wrong for a VBR MP3 with no
                # Xing/VBRI header - see read_metadata). Not needed here;
                # this is the same waveform-only path it always was.
                found, _duration = peaks_for(path)
            except Exception:
                log.warning("waveform failed for %s", path, exc_info=True)
                found = []
            self._post("peaks_ready", path, found)
        threading.Thread(target=work, name="elysian-peaks", daemon=True).start()

    def _do_peaks_ready(self, path: str, found) -> None:
        if self._peaks_for == path:
            self._peaks = found

    def visualizer_frame(self) -> dict:
        """Spectrum bars and an oscilloscope slice for whatever is playing
        right now, for the Now Playing double-click visualizer.

        Decoding is kicked off lazily by this same call rather than eagerly
        whenever a track starts, unlike peaks_for above: most tracks never
        have the visualizer opened, so there is no reason to pay the decode
        cost for all of them just in case. Called on its own, rapidly,
        only while the visualizer is actually open - not part of the
        regular tick - so it costs nothing the rest of the time.
        """
        empty = {"bars": [0.0] * VIS_BARS, "wave": [0.0] * VIS_WAVE_POINTS}
        if not self._engine.active or not self._engine.path:
            return empty
        path = self._engine.path
        if self._visualizer_ready_for != path:
            if self._visualizer_pending != path:
                self._visualizer_pending = path
                def work():
                    ok = self._visualizer.ensure_decoded(path)
                    self._post("visualizer_decoded", path, ok)
                threading.Thread(target=work, name="elysian-visualizer",
                                 daemon=True).start()
            return empty
        try:
            return self._visualizer.frame_at(path, self._engine.position)
        except Exception:
            log.warning("visualizer frame failed for %s", path,
                        exc_info=True)
            return empty

    def _do_visualizer_decoded(self, path: str, ok: bool) -> None:
        if self._visualizer_pending == path:
            self._visualizer_pending = None
        if ok:
            self._visualizer_ready_for = path

    # ---- adding --------------------------------------------------------

    def _walk_folder(self, root: str):
        """Yield audio paths as they are discovered.

        os.scandir with a stack, not Path.rglob, and no sort of the whole
        result. rglob materialised the entire tree before returning a single
        path, so a large network share showed nothing for minutes.
        """
        stack = [root]
        while stack:
            if self._closing:
                return
            folder = stack.pop()
            try:
                entries = sorted(os.scandir(folder), key=lambda e: e.name)
            except OSError:
                continue
            subdirs = []
            for entry in entries:
                try:
                    if entry.is_dir(follow_symlinks=False):
                        subdirs.append(entry.path)
                    # splitext, not Path().suffix: runs per file while
                    # walking a share, and is ~5x faster.
                    elif os.path.splitext(entry.name)[1].lower() \
                            in config.AUDIO_EXTENSIONS:
                        yield entry.path
                except OSError:
                    continue
            stack.extend(reversed(subdirs))

    def _ingest_folder_async(self, root: str) -> None:
        """Walk a folder on a helper thread, adding tracks in batches.

        The playlist grows while you watch instead of after the whole share
        has been enumerated. The helper thread only discovers paths and posts
        them; the worker thread applies every mutation, so playlist state,
        the revision counter and the status line keep a single owner.
        """
        gen = self._ingest_gen

        def work():
            batch = []
            for path in self._walk_folder(root):
                if gen != self._ingest_gen:
                    # The playlist was cleared after this walk began. Its
                    # batches would repopulate the list the user just
                    # emptied, so stop rather than keep reading the share.
                    return
                batch.append(path)
                if len(batch) >= 150:
                    self._post("add_batch", batch, gen)
                    batch = []
            if batch:
                self._post("add_batch", batch, gen)
            self._post("folder_scan_done", gen)

        self._post("status", "Scanning folder...", 30.0)
        threading.Thread(target=work, name="elysian-folder", daemon=True).start()

    def _do_add_batch(self, paths, gen=None) -> None:
        if gen is not None and gen != self._ingest_gen:
            return
        # Mutation is worker-only now, but _lock still matters: get_meta
        # iterates playlist state under it from the bridge thread, so every
        # worker-side mutation must hold it for that read to be safe.
        with self._lock:
            before = len(self._playlist)
            added = self._playlist.add_paths(paths)
            added_ids = self._added_ids_from_tail(before, len(added))
        if added and self._shuffle:
            self._extend_shuffle_bag(added_ids)
        if added:
            self._play_context = {"source": "playlist", "kind": "", "title": ""}
            self._bump()
            # Dropping several folders at once merges their counts. That is
            # rare, and "Added N tracks" for the lot is still the truth.
            self._folder_added += len(added)
            self._set_status(f"Scanning folder... {self._folder_added} found",
                             30.0)

    def _do_folder_scan_done(self, gen=None) -> None:
        if gen is not None and gen != self._ingest_gen:
            return
        total = self._folder_added
        self._folder_added = 0
        if total:
            self._set_status(f"Added {total} track{'s' if total != 1 else ''}")
        else:
            self._set_status("No audio files found")

    def _do_status(self, text: str, seconds: float = 4.0) -> None:
        self._set_status(text, seconds)

    def _split_paths(self, paths):
        """Sort raw paths into audio files and folders.

        is_dir() is a stat per path, a round trip each on a network share, so
        this only ever runs on the worker thread.
        """
        audio, folders = [], []
        for raw in paths or []:
            p = Path(raw)
            if p.is_dir():
                folders.append(str(p))
            elif p.suffix.lower() in config.AUDIO_EXTENSIONS:
                audio.append(str(p))
        return audio, folders

    def _ingest(self, paths) -> int:
        """Hand raw paths to the worker and return immediately.

        Even classifying the paths is I/O (is_dir stats each one), so the
        bridge and drop threads get to do none of it. Returns the number of
        paths handed off, not the number added; nothing reads this value, and
        dedup results arrive through the status line.
        """
        paths = [str(p) for p in (paths or []) if p]
        if not paths:
            return 0
        self._post("ingest", paths)
        return len(paths)

    def _do_ingest(self, paths) -> None:
        audio, folders = self._split_paths(paths)
        for folder in folders:
            self._ingest_folder_async(folder)
        if audio:
            self._do_add_audio_paths(audio)
        elif not folders:
            self._set_status("No audio files found")

    def _do_add_audio_paths(self, paths) -> int:
        # _lock guards readers that iterate playlist state from the bridge
        # thread (get_meta), now that mutation itself is worker-only.
        with self._lock:
            before = len(self._playlist)
            added = self._playlist.add_paths(paths)
            added_ids = self._added_ids_from_tail(before, len(added))
        if added and self._shuffle:
            self._extend_shuffle_bag(added_ids)
        if added:
            self._play_context = {"source": "playlist", "kind": "", "title": ""}
            self._bump()
            self._set_status(f"Added {len(added)} track{'s' if len(added) != 1 else ''}")
        else:
            self._set_status("Already in the playlist")
        # Returned so callers can say something more specific than the
        # generic status above; _do_library_enqueue was already written as
        # though this reported a count.
        return len(added)

    def _file_dialog(self, *args, **kwargs):
        """Shows a file or folder dialog on the window's own UI thread.

        pywebview runs each bridge call on a new thread that ends when the
        call returns. A dialog shown there leaves Windows holding cached
        network folder objects tied to that thread, so the next dialog on a
        network share (typically Open Folder after Open File) waited 20 to
        30 seconds on the dead thread before it appeared. The UI thread
        lives for the whole session, so dialogs shown there open straight
        away. Falls back to the plain call if the window cannot be reached
        that way.
        """
        form = None
        try:
            from webview.platforms.winforms import BrowserView
            form = BrowserView.instances.get(self._window.uid)
        except Exception:
            form = None
        if form is None or not form.InvokeRequired:
            return self._window.create_file_dialog(*args, **kwargs)

        from System import Action

        box = {}

        def run():
            try:
                box["result"] = self._window.create_file_dialog(*args, **kwargs)
            except Exception as exc:
                box["error"] = exc

        form.Invoke(Action(run))
        if "error" in box:
            raise box["error"]
        return box.get("result")

    def add_files(self) -> int:
        import webview

        result = self._file_dialog(
            webview.OPEN_DIALOG, allow_multiple=True,
            file_types=("Audio (*.mp3;*.flac;*.wav;*.ogg)", "All files (*.*)"))
        return self._ingest(result or [])

    def add_folder(self) -> int:
        import webview

        result = self._file_dialog(webview.FOLDER_DIALOG)
        return self._ingest(result or [])

    def _add_paths(self, paths) -> int:
        return self._ingest(paths or [])

    def load_m3u(self) -> int:
        """Pick a playlist file; the worker does the reading.

        The playlist may sit on a network share, and reading it on the bridge
        call would freeze the interface exactly the way this app is built not
        to. Returns 1 if a file was chosen, 0 if the dialog was cancelled; the
        outcome arrives through the status line like every other slow result.
        """
        import webview

        result = self._file_dialog(
            webview.OPEN_DIALOG,
            file_types=("Playlists (*.m3u;*.m3u8)", "All files (*.*)"))
        if not result:
            return 0
        self._post("load_m3u", result[0])
        return 1

    def _do_load_m3u(self, path: str) -> None:
        try:
            # Parsing reads the file and stats candidates, so it happens
            # outside _lock; only the mutation needs it.
            found = self._playlist.read_m3u_paths(path, config.AUDIO_EXTENSIONS)
        except OSError:
            log.error("could not load playlist %s", path, exc_info=True)
            self._set_status("Could not load playlist")
            return
        with self._lock:
            before = len(self._playlist)
            added = self._playlist.add_paths(found)
            added_ids = self._added_ids_from_tail(before, len(added))
        if added and self._shuffle:
            self._extend_shuffle_bag(added_ids)
        if added:
            self._play_context = {"source": "playlist", "kind": "", "title": ""}
            self._bump()
        self._set_status(f"Loaded {len(added)} track{'s' if len(added) != 1 else ''}")

    def save_m3u(self) -> bool:
        """Pick a destination; the worker writes the file.

        Writing on the bridge call could block on a slow share the same way
        loading could. Returns True if a destination was chosen.
        """
        import webview

        if not len(self._playlist):
            self._post("status", "Playlist is empty")
            return False
        result = self._file_dialog(
            webview.SAVE_DIALOG, save_filename="playlist.m3u",
            file_types=("M3U playlist (*.m3u)", "M3U8 playlist (*.m3u8)",
                        "All files (*.*)"))
        if not result:
            return False
        path = result if isinstance(result, str) else result[0]
        self._post("save_m3u", path)
        return True

    def _do_save_m3u(self, path: str) -> None:
        try:
            self._playlist.save_m3u(path)
            self._set_status(f"Saved {os.path.basename(path)}")
        except OSError as exc:
            self._set_status(f"Could not save: {exc}")

    def clear_playlist(self) -> None:
        self._post("clear_playlist")

    def _reset_playlist_state(self) -> None:
        """Empty the playlist and everything that describes it.

        Shared by _do_clear_playlist and _replace_playlist_with_paths so the
        two cannot drift: both need every piece of per-track state - the
        shuffle bag, play history, waveform cache, resume point and art
        cache - left matching an empty playlist before anything new goes
        in. Invalidating running folder walks and queued tag reads here too
        stops them spending share round trips on tracks that are about to
        stop existing.
        """
        self._engine.stop()
        self._ingest_gen += 1
        self._folder_added = 0
        self._scanner.drop_all()
        self._queued.clear()
        with self._lock:
            self._playlist.clear()
            self._current_id = -1
            self._dirty.clear()
            self._meta_revision += 1
        self._shuffle_bag = []
        self._history.clear()
        self._peaks = []
        self._peaks_for = None
        self._visualizer_ready_for = None
        self._visualizer_pending = None
        self._resume_id = -1
        self._resume_at = 0.0
        self._art_cache.clear()
        self._art_wait_key.clear()

    def _do_clear_playlist(self) -> None:
        """Remove every track and reset playlist-related state.

        Worker-owned, like every other mutation. The frontend clears its
        local selection immediately, but the source of truth is here.
        """
        self._reset_playlist_state()
        self._play_context = {"source": "playlist", "kind": "", "title": ""}
        self._bump()
        self._set_status("Playlist cleared")

    def _replace_playlist_with_paths(self, paths) -> int:
        """Replace the active playlist with exactly these paths, in order.

        Used for library-context playback: the paths are already known
        good, since they came from the library index rather than a folder
        walk, so there is nothing here to validate. Returns the number of
        tracks loaded.
        """
        clean = [str(p) for p in (paths or []) if p]
        if not clean:
            return 0
        self._reset_playlist_state()
        with self._lock:
            added = self._playlist.add_paths(clean)
        if self._shuffle:
            self._rebuild_bag()
        self._bump()
        return len(added)

    def _do_remove(self, ids) -> None:
        ids = {int(i) for i in ids or []}
        if not ids:
            return
        if self._current_id in ids:
            self._do_stop()
            # The track is gone, not just stopped: forget it the same way
            # clearing the playlist does. The frontend drops its waveform
            # only when current_id changes, so leaving the old id here kept
            # the removed track's waveform on Now Playing.
            with self._lock:
                self._current_id = -1
            self._peaks = []
            self._peaks_for = None
            self._visualizer_ready_for = None
            self._visualizer_pending = None
            self._resume_id = -1
            self._resume_at = 0.0
        self._playlist.remove_ids(ids)
        self._play_context = {"source": "playlist", "kind": "", "title": ""}
        # Only worth reshuffling if shuffle is on. Correctness never depended
        # on this rebuild anyway: _next_id skips ids that no longer exist.
        if self._shuffle:
            self._rebuild_bag()
        self._bump()
        self._set_status(f"Removed {len(ids)} track{'s' if len(ids) != 1 else ''}")

    def _do_reorder(self, dragged_id: int, target_id: int,
                    after: bool = False) -> None:
        before_id = int(target_id)
        if after:
            # "After target" is "before whatever follows it" in the full
            # playlist, or the end when target is last. Using the full list,
            # not the filtered view, keeps a drop after the last visible row
            # of a search from jumping past tracks the filter hides.
            nxt = self._playlist.id_at(self._playlist.index_of(before_id) + 1)
            before_id = None if nxt < 0 else nxt
        self._playlist.move(int(dragged_id), before_id)
        self._play_context = {"source": "playlist", "kind": "", "title": ""}
        self._bump()

    # ---- transport -----------------------------------------------------

    def _do_play_id(self, track_id: int, start: float = 0.0) -> bool:
        track = self._playlist.by_id(int(track_id))
        if track is None:
            return False
        # Pick up where the last session left off, once, for that one track.
        if int(track_id) == self._resume_id:
            if start <= 0.0:
                start = self._resume_at
            self._resume_id = -1
            self._resume_at = 0.0
        try:
            self._engine.play(track.path, start)
        except PlaybackError as exc:
            self._set_status(f"Cannot play {os.path.basename(track.path)}: {exc}")
            return False
        self._became_current(int(track_id), track)
        return True

    def _became_current(self, track_id: int, track) -> None:
        """Bookkeeping for a track that is now the one playing, whether it
        was started directly or took over gaplessly from the last one."""
        self._current_id = int(track_id)
        self._scan_one(self._current_id)
        if not track.scanned or not track.length:
            # Writing length directly means the cached total is now wrong.
            # _lock for the _dirty add: get_meta iterates that set under it.
            with self._lock:
                before = track.length
                track.length = self._engine.duration
                self._playlist.adjust_length(track.length - before)
                self._dirty.add(self._current_id)
                self._meta_revision += 1
        if not self._history or self._history[-1] != self._current_id:
            self._history.append(self._current_id)
            del self._history[:-200]
        self._bump()

    def _do_toggle_play(self) -> None:
        if not len(self._playlist):
            self._set_status("Add some music first")
            return
        if self._engine.active:
            self._engine.toggle()
        else:
            target = self._current_id if self._playlist.by_id(self._current_id) \
                else self._playlist.id_at(0)
            self._do_play_id(target)

    def _do_stop(self) -> None:
        self._engine.stop()
        self._bump()

    def _do_next_track(self, auto: bool = False) -> None:
        if not len(self._playlist):
            return
        if auto:
            # The track finished on its own here - nothing the user
            # asked for directly - so this must never be treated as the
            # one-time "pick up where the last session left off" moment
            # _do_play_id (see there) reserves for a track being played
            # deliberately. Without this: restoring a session preloads
            # the engine directly (play() then pause(), never through
            # _do_play_id), and pressing Play on it afterward just
            # resumes that same preload via engine.toggle() - so
            # _do_play_id is never actually called for that track at
            # all until it naturally reaches the end. For repeat-one,
            # that automatic restart calls _do_play_id for the very
            # same track for the first time - and _do_play_id, seeing a
            # still-pending resume for that exact id, reapplied the old
            # saved position instead of 0.0, for exactly that first
            # loop. Confirmed directly by tracing _do_restore_session,
            # _do_toggle_play and _do_play_id together - not guessed at.
            self._resume_id = -1
            self._resume_at = 0.0
        if self._repeat == "one":
            # Repeat-one traps you on the current track - Next restarts
            # it from 0:00 rather than advancing, same as letting it
            # finish naturally already does. Clearing any pending
            # resume here too, not just in the auto branch above: a
            # manual Next pressed on a just-restored track, before its
            # one-time resume was otherwise consumed, would otherwise
            # hit the exact same stale-position bug that branch exists
            # to prevent - this is a request to play the track from the
            # start, not to continue a prior session, regardless of
            # which path asked for it.
            self._resume_id = -1
            self._resume_at = 0.0
            self._do_play_id(self._current_id)
            return
        nxt = self._next_id(auto)
        if nxt is None:
            self._do_stop()
            return
        self._do_play_id(nxt)

    def _do_previous(self) -> None:
        if self._engine.position > 3.0:
            self._engine.seek(0.0)
            return
        if self._shuffle and len(self._history) >= 2:
            self._history.pop()
            self._do_play_id(self._history[-1])
            return
        index = self._playlist.index_of(self._current_id)
        if index > 0:
            self._do_play_id(self._playlist.id_at(index - 1))
        elif self._repeat == "all" and len(self._playlist):
            self._do_play_id(self._playlist.id_at(len(self._playlist) - 1))
        else:
            self._engine.seek(0.0)

    def _do_seek(self, seconds: float) -> None:
        self._engine.seek(float(seconds))

    def _do_nudge(self, delta: float) -> None:
        self._engine.nudge(float(delta))

    def _do_set_volume(self, value: float) -> None:
        # Touching the volume while muted unmutes, as the system mixer does;
        # otherwise the slider moves and nothing audible happens.
        self._muted = False
        self._engine.set_volume(float(value))
        self._premute_volume = self._engine.volume

    def _do_toggle_mute(self) -> None:
        if self._muted:
            self._muted = False
            self._engine.set_volume(self._premute_volume)
        else:
            self._premute_volume = self._engine.volume
            self._muted = True
            self._engine.set_volume(0.0)
        self._bump()

    def _do_toggle_shuffle(self) -> None:
        self._shuffle = not self._shuffle
        if self._shuffle:
            self._rebuild_bag()
        else:
            # No point generating a fresh random permutation nobody will draw
            # from. Toggling back on rebuilds.
            self._shuffle_bag = []
        self._bump()

    def _do_cycle_repeat(self) -> None:
        self._repeat = REPEAT_CYCLE[self._repeat]
        self._bump()

    def _do_set_theme_color(self, hex_color) -> None:
        hex_color = str(hex_color or "")
        if not re.fullmatch(r"#[0-9a-fA-F]{6}", hex_color):
            log.warning("ignoring invalid theme color %r", hex_color)
            return
        self._theme_color = hex_color
        self._settings["theme_color"] = hex_color
        settings_store.save(self._settings)

    def _advance_if_finished(self) -> None:
        if self._current_id >= 0 and self._engine.finished():
            self._engine.stop()
            self._do_next_track(auto=True)

    def _peek_next_id(self) -> int | None:
        """What _next_id(auto=True) would pick, without drawing it.

        For shuffle that is the end of the bag (where _next_id pops from);
        once the bag is empty the next pick needs a fresh shuffle, so
        nothing is queued and that one change of track has a normal gap.
        """
        if self._repeat == "one":
            return self._current_id
        if self._shuffle:
            for candidate in reversed(self._shuffle_bag):
                if self._playlist.index_of(candidate) >= 0:
                    return candidate
            return None
        index = self._playlist.index_of(self._current_id)
        if index < 0:
            return None
        if index + 1 < len(self._playlist):
            return self._playlist.id_at(index + 1)
        if self._repeat == "all" and len(self._playlist):
            return self._playlist.id_at(0)
        return None

    def _queue_next_for_gapless(self) -> None:
        """Keep the engine's read-ahead pointed at whatever plays next.

        Runs every worker pass, so reordering, shuffle and repeat changes
        are picked up straight away; the engine ignores a repeat of what it
        already has. It starts reading as soon as a track starts, so even a
        slow share has the whole track to get the next one in.
        """
        if self._current_id < 0 or not self._engine.active:
            self._engine.set_next(None)
            return
        if self._engine.switch_pending():
            # The engine has already moved on; until that is heard and
            # picked up, _current_id still names the track before, so
            # peeking now would queue the track that just started.
            return
        nxt = self._peek_next_id()
        track = self._playlist.by_id(nxt) if nxt is not None else None
        if track is None:
            self._engine.set_next(None)
            return
        self._engine.set_next(track.path, int(nxt))

    def _take_gapless_switches(self) -> None:
        """Catch up with tracks the engine moved on to by itself."""
        for token in self._engine.pop_switches():
            track = self._playlist.by_id(token) if token is not None else None
            if track is None:
                continue
            # The same state change _do_next_track(auto=True) makes, minus
            # starting the audio, which is already playing.
            self._resume_id = -1
            self._resume_at = 0.0
            if self._shuffle and token != self._current_id:
                while self._shuffle_bag:
                    if self._shuffle_bag.pop() == token:
                        break
            self._became_current(token, track)

    def _next_id(self, auto: bool) -> int | None:
        if self._shuffle:
            if not self._shuffle_bag:
                if self._repeat == "all" or not auto:
                    self._rebuild_bag()
                else:
                    return None
            while self._shuffle_bag:
                candidate = self._shuffle_bag.pop()
                if self._playlist.index_of(candidate) >= 0:
                    return candidate
            return None
        index = self._playlist.index_of(self._current_id)
        if index + 1 < len(self._playlist):
            return self._playlist.id_at(index + 1)
        if self._repeat == "all" and len(self._playlist):
            return self._playlist.id_at(0)
        return None

    def _rebuild_bag(self) -> None:
        """Regenerate the shuffle draw order. Callers gate on self._shuffle,
        so while shuffle is off the bag stays empty and add/remove/load paths
        skip this entirely.

        Only the shared reads happen under _lock; the filter and shuffle of
        what can be a large id list run outside it, so bridge-thread readers
        are held up for a copy, not a shuffle. The bag itself is worker-owned.
        """
        with self._lock:
            current = self._current_id
            ids = self._playlist.ids
        ids = [i for i in ids if i != current]
        random.shuffle(ids)
        self._shuffle_bag = ids

    def _added_ids_from_tail(self, before_len: int, added_count: int) -> list[int]:
        """Ids of the tracks the most recent add_paths() appended.

        add_paths always appends new tracks at the tail, so the new ids are
        exactly the positions [before_len, before_len + added_count).
        Callers invoke this under _lock, right after the add.
        """
        if added_count <= 0:
            return []
        return [self._playlist.id_at(i)
                for i in range(before_len, before_len + added_count)]

    def _extend_shuffle_bag(self, new_ids) -> None:
        """Mix newly appended ids into the existing bag without a rebuild.

        Each id goes to a uniformly random position, NOT the end: _next_id
        pops from the end, so appending would make "shuffle" keep drawing
        the newest batch first for the whole length of a folder scan.
        Random insertion keeps draws uniform across the library and leaves
        the relative order of everything already in the bag untouched.
        Unlike the full rebuild this never re-admits already-played tracks,
        which also stops long scans from repeating songs you just heard.
        """
        bag = self._shuffle_bag
        for tid in new_ids:
            if tid == self._current_id:
                continue
            bag.insert(random.randrange(len(bag) + 1), tid)

    # ---- library: worker side -------------------------------------------
    #
    # Every query runs on a thread of its own and posts its result back,
    # rather than running on the worker. A GROUP BY over a large library is
    # not free, and the worker is what services play, seek and next: a
    # browse should never be able to stall transport. This is the same
    # shape already used for album art and waveform peaks.

    def _bump_library(self) -> None:
        self._library_revision += 1

    def _refresh_library_summary(self) -> None:
        def work():
            try:
                data = self._library.summary()
            except Exception:
                log.exception("library summary failed")
                return
            self._post("library_summary_ready", data)
        threading.Thread(target=work, name="elysian-lib-summary",
                         daemon=True).start()

    def _do_library_summary_ready(self, data) -> None:
        self._library_summary = data
        self._settings["library_roots"] = list(data.get("roots", []))
        settings_store.save(self._settings)
        self._bump_library()

    def _do_library_add_root(self, path) -> None:
        if self._library.add_root(path):
            self._bump_library()
            self._do_library_scan(path)
        else:
            self._set_status("Could not add that folder to the library")

    def _do_library_remove_root(self, path) -> None:
        removed = self._library.remove_root(path)
        self._bump_playlists()
        self._forget_art_misses()
        self._set_status(f"Removed {removed} track(s) from the library")
        self._bump_library()
        self._refresh_library_summary()
        self._do_library_browser(
            self._library_browser.get("view", "albums"),
            self._library_browser.get("needle", ""))
        self._do_library_prewarm_all()

    def _do_library_scan(self, root=None) -> None:
        if self._library_scanning:
            self._set_status("A library scan is already running")
            return
        self._library_scanning = True
        self._set_status("Scanning library...", 60.0)

        def work():
            try:
                if root:
                    result = self._library.scan_root(root, progress=report)
                else:
                    result = self._library.rescan_all(progress=report)
            except Exception as exc:
                log.exception("library scan failed")
                self._post("library_scan_failed", str(exc))
                return
            self._post("library_scan_done", result)

        def report(totals, folder):
            # Posted rather than written directly: the counters are read by
            # the snapshot the frontend polls, and that belongs to the
            # worker like everything else it reads.
            self._post("library_scan_progress", dict(totals), str(folder))

        threading.Thread(target=work, name="elysian-lib-scan",
                         daemon=True).start()

    def _do_library_scan_progress(self, totals, folder) -> None:
        found = int(totals.get("scanned", 0) or 0)
        folders = int(totals.get("folders", 0) or 0)
        name = os.path.basename(str(folder).rstrip("\\/")) or folder
        self._set_status(
            f"Scanning library: {found} tracks in {folders} folders, {name}",
            60.0)
        # Show the new albums as they arrive rather than at the end. Both
        # queries cost more as the library grows, so they are throttled;
        # a long scan should not spend its time re-aggregating a table it
        # is still writing to.
        now = time.monotonic()
        if now - self._library_refresh_at >= 2.0:
            self._library_refresh_at = now
            self._forget_art_misses()
            self._library_revision += 1
            self._bump_playlists()
            self._refresh_library_summary()
            self._do_library_browser(
                self._library_browser.get("view", "albums"),
                self._library_browser.get("needle", ""))
            self._do_library_prewarm_all()

    def _do_library_scan_done(self, result) -> None:
        self._library_scanning = False
        scanned = int(result.get("scanned", 0) or 0)
        updated = int(result.get("updated", 0) or 0)
        removed = int(result.get("removed", 0) or 0)
        self._library_refresh_at = 0.0
        if result.get("cancelled"):
            self._set_status("Library scan cancelled")
        elif updated or removed:
            self._set_status(f"Library: {scanned} seen, {updated} added or "
                             f"updated, {removed} gone")
        else:
            self._set_status(f"Library up to date, {scanned} tracks")
        self._bump_library()
        self._bump_playlists()
        self._refresh_library_summary()
        self._do_library_browser(
            self._library_browser.get("view", "albums"),
            self._library_browser.get("needle", ""))
        self._do_library_prewarm_all()

    def _do_library_scan_failed(self, message) -> None:
        self._library_scanning = False
        self._set_status(f"Library scan failed: {message}")

    def _do_library_browser(self, view, needle="", remember=True,
                            new_intent=False) -> None:
        view = (view if view in ("albums", "artists", "genres", "songs")
                else "albums")
        needle = str(needle or "")
        key = (view, needle)
        # Only a call that is actually asking to be remembered carries an
        # intent number at all - a plain background prewarm (remember=
        # False) never competes to become "the current view", so it has
        # nothing to stamp. new_intent mints a fresh, strictly-newer
        # number (only ever passed for a real navigation, from
        # library_request_browser); everything else - a prewarm's own
        # promotion, and the four internal "keep the tab I already
        # believe is current fresh" refreshes - just captures whatever
        # the newest known number already is, so a genuine navigation
        # that happens while one of those is still in flight is still
        # free to leave it behind.
        intent = None
        if remember:
            if new_intent:
                self._library_view_intent_seq += 1
            intent = self._library_view_intent_seq
        pending = self._library_browser_pending.get(key)
        call_t = time.monotonic()
        if pending is not None:
            # This exact query is already running - nothing new to
            # start, the one in flight will deliver its result normally
            # when it finishes. But dropping this call outright used to
            # also drop what it was actually asking for: a background
            # prewarm (remember=False) is very often already in flight
            # for a view the instant a real navigation to that same
            # view arrives, since a scan tick, a scan finishing, a tag
            # save or a root being removed all refire
            # _do_library_prewarm_all for every view, and an unfiltered
            # tab switch whose cache was just invalidated by that same
            # event goes through this exact path. Silently keeping the
            # in-flight call's own remember=False meant the navigation
            # that triggered this call was never actually recorded as
            # "the current view", which is what intermittently left the
            # persisted last-used tab stuck on whatever view last won
            # that race, rather than the one actually being looked at.
            # remember only ever escalates False -> True here, never
            # the reverse, so a real navigation's intent always wins
            # regardless of which call happened to start the thread.
            before = dict(pending)
            if remember:
                if not pending["remember"]:
                    pending["remember"] = True
                if pending["intent"] is None or intent > pending["intent"]:
                    pending["intent"] = intent
            log.info("[LIBDIAG] _do_library_browser t=%.3f DEDUPED "
                     "view=%r needle=%r remember=%r new_intent=%r "
                     "intent=%r; pending was %r, now %r",
                     call_t, view, needle, remember, new_intent, intent,
                     before, pending)
            return
        self._library_browser_pending[key] = {"remember": remember,
                                               "intent": intent}
        gen = self._library_browser_gen.get(view, 0) + 1
        self._library_browser_gen[view] = gen
        log.info("[LIBDIAG] _do_library_browser t=%.3f STARTING "
                 "view=%r needle=%r remember=%r new_intent=%r intent=%r",
                 call_t, view, needle, remember, new_intent, intent)

        def work():
            try:
                # Filtering happens here rather than in the frontend,
                # which can only match what it has already been sent: a
                # song title is not in the album list, so searching for
                # one found nothing.
                try:
                    if view == "artists":
                        items = self._library.artists(needle)
                    elif view == "genres":
                        items = self._library.genres(needle)
                    elif view == "songs":
                        items = self._library.songs(needle)
                    else:
                        items = self._library.albums(needle)
                except Exception:
                    log.exception("library browser query failed")
                    items = []
                done_t = time.monotonic()
                if gen != self._library_browser_gen.get(view):
                    log.info("[LIBDIAG] _do_library_browser t=%.3f "
                             "SUPERSEDED (gen) view=%r needle=%r "
                             "(%.3fs elapsed, %d items discarded)",
                             done_t, view, needle, done_t - call_t,
                             len(items))
                    return  # a newer request for this same view has
                            # since been made; this result is not wrong,
                            # just late, and showing it now would
                            # silently undo whatever the newer one
                            # produced
                # Read last, not the parameters captured when this
                # thread started: a later call for this same key may
                # have escalated remember, or raised the intent, in the
                # meantime (see above), and both must win.
                entry = self._library_browser_pending[key]
                log.info("[LIBDIAG] _do_library_browser t=%.3f FINISHED "
                         "view=%r needle=%r %d items (%.3fs elapsed) "
                         "final remember=%r intent=%r",
                         done_t, view, needle, len(items), done_t - call_t,
                         entry["remember"], entry["intent"])
                self._post("library_browser_ready", view, items, needle,
                           entry["remember"], entry["intent"])
            finally:
                self._library_browser_pending.pop(key, None)

        threading.Thread(target=work, name="elysian-lib-browse",
                         daemon=True).start()

    def _do_library_prewarm_all(self) -> None:
        """Start (or refresh) all four views' unfiltered listings.

        Fired at startup and again on every library-changing event
        (scan progress/done, a tag save, a root removed), the same
        moments the currently-viewed tab already refreshes itself -
        this just means the other three, not currently on screen,
        never go stale waiting for someone to click into them.

        The current view - the persisted last-used tab already seeded
        into _library_browser at startup, or wherever a real navigation
        has since moved it - is queried first, ahead of the other
        three. This isn't just about the frontend seeing that tab's
        data sooner: it's what makes the whole guess-vs-navigation race
        this used to lose to go away. Started immediately at boot
        rather than waiting for Library to be clicked, the query for
        whatever tab actually matters gets a real head start on the
        other three instead of running in a fixed albums-first order
        regardless of relevance - Songs being consistently the slowest
        of the four (it's by far the biggest table) is exactly why it
        used to keep landing last and winning that race even when
        nobody had asked for Songs at all.
        """
        current = self._library_browser.get("view", "albums")
        order = [current] + [v for v in ("albums", "artists", "genres", "songs")
                             if v != current]
        log.info("[LIBDIAG] _do_library_prewarm_all at t=%.3f: current=%r "
                 "order=%r", time.monotonic(), current, order)
        for view in order:
            self._do_library_browser(view, "", remember=False)

    def _do_library_note_view(self, view, needle="") -> None:
        view = (view if view in ("albums", "artists", "genres", "songs")
                else "albums")
        needle = str(needle or "")
        cached = self._library_browser_cache.get(view) if not needle else None
        items = cached["items"] if cached else []
        log.info("[LIBDIAG] _do_library_note_view t=%.3f view=%r "
                 "needle=%r cache_hit=%r (%d items)", time.monotonic(),
                 view, needle, cached is not None, len(items))
        # A genuine navigation confirmation, exactly like a real
        # library_request_browser call - bumped here too so an older,
        # still-in-flight query for a *different* tab (someone
        # switching again before the previous switch's own query has
        # resolved) is recognised as stale once it eventually resolves,
        # rather than silently overwriting this. Bootstrap opens are no
        # longer a source of this: _library_browser["view"] is seeded
        # from settings at construction (see __init__ and
        # _do_library_prewarm_all), so the very first query for a
        # session is never a "guess" racing a real choice - it already
        # IS the real choice, before a single query has even run.
        self._library_view_intent_seq += 1
        # No revision bump here: that counter tells the frontend's poll
        # loop "a fresh query result exists, go fetch and re-render it" -
        # this is called only when the frontend already rendered
        # everything itself, from its own cache hit, so bumping it just
        # made every fast-path switch trigger a second, redundant
        # re-fetch and re-render (and a full art-cache resync from
        # scratch) a moment later, which is exactly what made switching
        # tabs feel sluggish again despite the fast path working.
        self._library_browser = {"view": view, "items": items,
                                 "needle": needle,
                                 "revision": self._library_browser_revision}
        self._settings["library_view"] = view
        settings_store.save(self._settings)

    def _do_library_browser_ready(self, view, items, needle="",
                                  remember=True, intent=None) -> None:
        log.info("[LIBDIAG] _do_library_browser_ready t=%.3f view=%r "
                 "needle=%r %d items remember=%r intent=%r "
                 "current_intent_seq=%r", time.monotonic(), view, needle,
                 len(items or []), remember, intent,
                 self._library_view_intent_seq)
        if view == "albums" and not needle:
            keys = [f"{i.get('album_artist','')}\u0000{i.get('album','')}"
                   for i in (items or [])]
            log.info("[LIBDIAG] _do_library_browser_ready: albums branch, "
                     "%d album keys, art_startup_primed=%r",
                     len(keys), self._art_startup_primed)
            if not self._art_startup_primed:
                self._art_startup_primed = True
                # Jump the first screenful to the front of the queue
                # right now, exactly as if the user had already opened
                # Library and scrolled to them - only ever done this
                # once, at startup. Doing this again on a later refresh
                # (a scan tick, a tag save) would drain whatever the user
                # is actually looking at out of the real priority queue
                # and replace it with this guess instead.
                self._do_library_visible_art(keys[:60])
            self._do_library_fill_art(keys)
        if not needle:
            # Kept independent of which tab is "current" below, so a tab
            # nobody is looking at right now still has something ready
            # the moment it's opened.
            self._library_browser_cache[view] = {"items": items,
                                                 "needle": needle}
        should_persist = remember and (intent is None
                        or intent == self._library_view_intent_seq)
        log.info("[LIBDIAG] _do_library_browser_ready: view=%r -> %s",
                 view, "PERSISTING as current view"
                 if should_persist else
                 f"SKIPPED (remember={remember}, intent={intent} != "
                 f"current_intent_seq={self._library_view_intent_seq})")
        if should_persist:
            # Only an actual navigation updates which view is "current" -
            # a background prewarm completing must never touch this
            # (remember=False short-circuits this whole block for
            # those). remember alone used to not be enough either: two
            # DIFFERENT tabs could each have a legitimate remember=True
            # query in flight at once, and remember says nothing about
            # which of two different views should actually win - only
            # completion order did, which is exactly backwards, since
            # Songs (by far the biggest table) is consistently the
            # slowest of the four to resolve and so consistently the
            # most likely to land last and overwrite whatever tab
            # someone had actually switched to in the meantime,
            # regardless of whether anyone had asked for Songs at all.
            #
            # The real fix for that was upstream of this method
            # entirely: _library_browser["view"] is now seeded from
            # settings at construction and _do_library_prewarm_all
            # queries that exact tab first, so the very first query of
            # a session is never a stale "guess" competing with a real
            # navigation - it already IS correct before anything has
            # run. What intent still guards here is the narrower,
            # ordinary case of two REAL navigations racing each other -
            # switching tabs again before the previous switch's own
            # query has resolved - by making sure whichever one was
            # most recently asked for is the only one still equal to
            # _library_view_intent_seq by the time its query finishes.
            self._library_browser_revision += 1
            self._library_browser = {"view": view, "items": items,
                                     "needle": needle,
                                     "revision": self._library_browser_revision}
            self._settings["library_view"] = view
            settings_store.save(self._settings)

    def _do_library_detail(self, kind, key, key2="") -> None:
        self._library_detail_gen += 1
        gen = self._library_detail_gen

        def work():
            try:
                if kind == "album":
                    items = self._library.album_tracks(key, key2)
                    title = key
                elif kind == "artist":
                    items = self._library.artist_tracks(key)
                    title = key
                elif kind == "genre":
                    items = self._library.genre_tracks(key)
                    title = key
                elif kind == "search":
                    items = self._library.search(key)
                    title = f'Search: {key}'
                else:
                    items, title = [], ""
            except Exception:
                log.exception("library detail query failed")
                items, title = [], ""
            if gen != self._library_detail_gen:
                return  # superseded by a later drill-in or double-click
            self._post("library_detail_ready", kind, key, key2, title, items)

        threading.Thread(target=work, name="elysian-lib-detail",
                         daemon=True).start()

    def _do_library_detail_ready(self, kind, key, key2, title, items) -> None:
        self._library_detail_revision += 1
        self._library_detail = {"kind": kind, "key": key, "key2": key2,
                                "title": title, "items": items,
                                "revision": self._library_detail_revision}

    def _start_art_workers(self) -> None:
        if self._art_workers:
            return
        log.info("[LIBDIAG] _start_art_workers: starting 12 workers at "
                 "t=%.3f", time.monotonic())
        # Each worker spends almost all of its time blocked - waiting on
        # a network file read, or waiting on the queue - not on CPU, so
        # running many more of them in parallel does not compete for a
        # core the way CPU-bound work would. More of them means the
        # whole library clears the background queue several times
        # faster instead of trickling through 4 at a time.
        for i in range(12):
            t = threading.Thread(target=self._art_worker,
                                 name=f"elysian-lib-art-{i}", daemon=True)
            t.start()
            self._art_workers.append(t)

    def _art_worker(self) -> None:
        while not self._closing:
            try:
                key, album, artist = self._art_urgent.get_nowait()
            except queue.Empty:
                try:
                    key, album, artist = self._art_bulk.get(timeout=0.25)
                except queue.Empty:
                    continue
                if key not in self._art_bulk_pending:
                    continue        # promoted to urgent, or already done
                self._art_bulk_pending.discard(key)
            url = None
            try:
                candidates = self._library.album_paths(album, artist)
                url = self._lib_art.resolve_cached(
                    key, candidates,
                    self._library.get_art_cache_entry,
                    self._library.set_art_cache_entry)
            except Exception:
                log.warning("library art failed for %s", album, exc_info=True)
                url = None
            self._art_diag_count += 1
            n = self._art_diag_count
            if n == 1 or n % 50 == 0:
                log.info("[LIBDIAG] _art_worker t=%.3f resolved #%d %r -> "
                         "%s", time.monotonic(), n, key,
                         "found" if url else "no cover")
            self._post("library_art_ready", key, url)

    def _do_library_visible_art(self, keys) -> None:
        """Resolve exactly these albums next, in this order.

        Only the urgent queue is emptied. Work for cards that have scrolled
        away should not be done ahead of what is on screen, but it is still
        worth doing, so it stays in the background queue rather than being
        thrown away.
        """
        log.info("[LIBDIAG] _do_library_visible_art t=%.3f: %d keys",
                 time.monotonic(), len(keys or []))
        while True:
            try:
                dropped = self._art_urgent.get_nowait()
            except queue.Empty:
                break
            self._library_art_pending.discard(dropped[0])
        self._start_art_workers()
        for key in keys or []:
            if key in self._library_art:
                continue
            promoted = key in self._art_bulk_pending
            if promoted:
                # Waiting in the background queue behind the rest of the
                # library. Move it to the front rather than skipping it as
                # already pending, which is what left a scrolled to row
                # waiting for everything queued ahead of it.
                self._art_bulk_pending.discard(key)
            elif key in self._library_art_pending:
                continue            # already urgent, or being decoded now
            artist, _, album = str(key).partition("\u0000")
            self._library_art_pending.add(key)
            self._art_urgent.put((key, album, artist))

    def _do_library_fill_art(self, keys) -> None:
        """Queue the rest of the library, behind anything on screen."""
        log.info("[LIBDIAG] _do_library_fill_art t=%.3f: %d keys",
                 time.monotonic(), len(keys or []))
        self._start_art_workers()
        for key in keys or []:
            if key in self._library_art or key in self._library_art_pending:
                continue
            artist, _, album = str(key).partition("\u0000")
            self._library_art_pending.add(key)
            self._art_bulk_pending.add(key)
            self._art_bulk.put((key, album, artist))

    def _do_library_art(self, album, album_artist) -> None:
        key = f"{album_artist}\u0000{album}"
        if key in self._library_art or key in self._library_art_pending:
            return
        self._library_art_pending.add(key)
        self._start_art_workers()
        self._art_urgent.put((key, album, album_artist))

    def _forget_art_misses(self) -> None:
        """Drop remembered "this album has no cover" answers.

        A miss is only true for the tracks indexed at the time it was
        asked. Folders are committed one at a time, so an album can be half
        indexed when its card first appears and the track carrying the
        artwork may not have arrived yet. Keeping that answer meant the
        cover never appeared however much of the album turned up later.
        Successful lookups are kept: those cannot become wrong.
        """
        missing = [k for k, v in self._library_art.items() if not v[1]]
        if not missing:
            return
        for key in missing:
            self._library_art.pop(key, None)
        self._library_art_revision += 1

    def _do_library_art_ready(self, key, url) -> None:
        self._library_art_pending.discard(key)
        self._art_bulk_pending.discard(key)
        # Cached even when nothing was found, so a coverless album is not
        # searched again every time it scrolls past.
        self._library_art_seq += 1
        self._library_art[key] = [self._library_art_seq, url or ""]
        while len(self._library_art) > 4000:
            self._library_art.pop(next(iter(self._library_art)), None)
        self._library_art_revision += 1
        # Satisfy any Now Playing track waiting on this exact album/artist
        # key - it was resolved on its own dedicated thread precisely so
        # it never touched the library's queues, but the result still
        # belongs in the one shared cache, and still needs to reach the
        # track waiting on it.
        waiting = [p for p, k in self._art_wait_key.items() if k == key]
        for p in waiting:
            del self._art_wait_key[p]
            self._art_cache[p] = url or None
        if waiting:
            self._bump()

    def _do_library_enqueue(self, paths) -> None:
        # _do_add_audio_paths already sets an "Added N tracks" status; a
        # second, near-identical one here just overwrites it a moment
        # later for no benefit.
        self._do_add_audio_paths(paths)

    def _do_library_play_context(self, paths, start_path, kind="", title="") -> None:
        """Replace the active playlist with a library-derived queue and play.

        paths is the library view's own current order - an album's track
        list, an artist's or genre's detail list, or the songs list exactly
        as displayed - so double-clicking one track in the middle of it
        continues through the rest of what was on screen rather than
        stopping or falling back to whatever the playlist held before.
        start_path is the track actually activated; kind and title describe
        the source for the status line only, transport never branches on
        them.
        """
        ordered = [str(p) for p in (paths or []) if p]
        start_path = str(start_path or "")
        if not ordered or not start_path:
            return
        loaded = self._replace_playlist_with_paths(ordered)
        if not loaded:
            self._set_status("Nothing to play")
            return
        self._play_context = {"source": "library", "kind": str(kind or ""),
                              "title": str(title or "")}
        with self._lock:
            index = self._playlist.index_of_path(start_path)
            target = (self._playlist.id_at(index) if index >= 0
                     else self._playlist.id_at(0))
        if target >= 0:
            self._do_play_id(target)
            if title:
                self._set_status(f"Playing: {title}")

    def _refresh_playlist_paths(self, paths) -> int:
        """Apply freshly written tags to any playlist rows for these files.

        Without this, a track already sitting in the playlist would keep
        showing its old title and artist until it was rescanned some other
        way. apply_metadata only touches title, artist, album and length,
        which is also all the playlist row ever displays; genre, track
        number and the rest are library-only and need nothing here.
        """
        fresh = self._library.lookup(paths)
        if not fresh:
            return 0
        wanted = {pathutil.key(p) for p in paths}
        changed = 0
        with self._lock:
            for track_id, track in zip(self._playlist.ids, self._playlist.tracks):
                if pathutil.key(track.path) not in wanted:
                    continue
                info = fresh.get(track.path)
                if info is None:
                    # lookup() keys its result by the exact path it was
                    # asked with, which may differ in case or separators
                    # from how this row's path happens to be spelled.
                    info = next((v for p, v in fresh.items()
                                if pathutil.same(p, track.path)), None)
                if info is None:
                    continue
                before = track.length
                apply_metadata(track, info)
                self._playlist.adjust_length(track.length - before)
                self._dirty.add(track_id)
                changed += 1
            if changed:
                self._meta_revision += 1
        return changed

    def _do_library_open_editor(self, paths) -> None:
        """Load current tags for these files into the editor, off the worker.

        Reads each file directly rather than the index: the index can be a
        scan behind on purpose, so this is the one place that has to show
        what the file actually holds right now. The same read also
        refreshes the index for these exact paths as a side effect.
        """
        clean = [str(p) for p in (paths or []) if p]
        if not clean:
            return
        self._library_editor = {
            "open": True, "loading": True, "saving": False,
            "paths": clean, "count": len(clean), "data": {}, "mixed": {},
            "errors": [], "saved": 0, "failed": 0,
        }
        self._bump_library_editor()

        def work():
            try:
                payload = self._library.edit_payload(clean)
            except Exception:
                log.exception("could not build the tag editor payload")
                payload = {"count": 0, "paths": [], "data": {}, "mixed": {}}
            try:
                raw, mime, _source = read_full_source_bytes([clean[0]])
                if raw is not None:
                    art_url = (f"data:{mime};base64," +
                               base64.b64encode(raw).decode("ascii"))
                else:
                    art_url = None
                payload.setdefault("data", {})["art"] = art_url
            except Exception:
                log.warning("could not read current art for %s", clean[0],
                            exc_info=True)
            self._post("library_editor_ready", payload)

        threading.Thread(target=work, name="elysian-lib-editor-open",
                         daemon=True).start()

    def _do_library_editor_ready(self, payload) -> None:
        if not self._library_editor.get("open"):
            return  # closed before the lookup finished; nothing to show
        self._library_editor = {
            "open": True, "loading": False, "saving": False,
            "paths": payload.get("paths", []), "count": payload.get("count", 0),
            "data": payload.get("data", {}), "mixed": payload.get("mixed", {}),
            "errors": [], "saved": 0, "failed": 0,
        }
        self._bump_library_editor()

    def _do_library_close_editor(self) -> None:
        self._library_editor = {
            "open": False, "loading": False, "saving": False,
            "paths": [], "count": 0, "data": {}, "mixed": {},
            "errors": [], "saved": 0, "failed": 0,
        }
        self._bump_library_editor()

    def _do_library_save_editor(self, paths, changes, art_whole_album=False) -> None:
        """Write the edited tags (and optionally new art) to disk, off the
        worker, then reindex.

        The write itself can touch a file on a slow share, which is why it
        runs on its own thread rather than here: the worker also owns
        transport, and a write that took a second would be a second of
        nothing else in this app responding either.

        art_whole_album only changes what the *art* change applies to -
        every other field in changes always applies only to paths, exactly
        as it always has. Unchecked (the default), art applies to paths
        too, same as everything else.
        """
        clean = [str(p) for p in (paths or []) if p]
        changes = dict(changes or {})
        art_data_url = changes.pop("art", None)
        if not clean or (not changes and not art_data_url):
            self._do_library_close_editor()
            return

        # What the art change actually applies to. Independent of clean:
        # unchecked, it's the same selection as everything else; checked,
        # it widens to every track the library knows about on the same
        # album(s) - which can be more than what's open in the editor.
        art_paths = []
        if art_data_url:
            if art_whole_album:
                seen = set()
                for p in clean:
                    try:
                        info = self._library.album_key_for_path(p)
                    except Exception:
                        info = None
                    if info:
                        try:
                            rows = self._library.album_tracks(*info)
                        except Exception:
                            rows = []
                        for row in rows:
                            rp = row.get("path")
                            if rp and rp not in seen:
                                seen.add(rp)
                                art_paths.append(rp)
                    elif p not in seen:
                        # Not indexed by the library - nothing to expand
                        # to, so at least still apply it to the file itself.
                        seen.add(p)
                        art_paths.append(p)
            else:
                art_paths = list(clean)

        # Album/artist grouping for every file this save can touch, before
        # the write - both text changes (which can move a file to a
        # different album) and art changes (which can reach past the
        # current selection) may leave a cached cover pointing at the
        # wrong thing, for the album a file left as well as the one it
        # landed on.
        touched = set(clean) | set(art_paths)
        self._tag_save_old_art_keys = set()
        for p in touched:
            try:
                info = self._library.album_key_for_path(p)
            except Exception:
                info = None
            if info:
                self._tag_save_old_art_keys.add(f"{info[1]}\u0000{info[0]}")

        self._library_editor["saving"] = True
        self._bump_library_editor()

        # Writing tags needs to open the file for write, and on Windows a
        # file the engine already has open for playback can make that fail
        # outright rather than partially succeed. stop() alone does not
        # release it - the decoder underneath keeps the file open
        # regardless - so release_file() is what actually does;
        # _resume_after_tag_save puts it back once the write, whichever
        # way it goes, is actually done.
        self._tag_save_resume = None
        if self._engine.active and self._engine.path:
            if pathutil.key(self._engine.path) in pathutil.keys(list(touched)):
                self._tag_save_resume = {
                    "id": self._current_id,
                    "position": self._engine.position,
                    "playing": self._engine.playing,
                }
                self._engine.release_file()
                self._bump()

        def work():
            text_result = {"ok": 0, "failed": 0, "results": []}
            try:
                if changes:
                    text_result = _write_tags(clean, changes)
            except Exception as exc:
                log.exception("tag save failed outright")
                self._post("library_save_failed", str(exc))
                return

            art_result = {"ok": 0, "failed": 0, "results": []}
            if art_data_url and art_paths:
                try:
                    _header, _, b64data = art_data_url.partition(",")
                    jpeg_bytes = prepare_embed_jpeg(base64.b64decode(b64data))
                    art_result = _write_art_tags(art_paths, jpeg_bytes)
                except Exception as exc:
                    log.exception("art save failed outright")
                    art_result = {
                        "ok": 0, "failed": len(art_paths),
                        "results": [{"path": p, "ok": False, "error": str(exc)}
                                   for p in art_paths],
                    }

            # A path can appear in both operations' results (edited text
            # and art together, the common case), so this is folded per
            # path rather than counted per result - otherwise every
            # ordinary save would report double the actual track count.
            ok_flags: dict = {}
            error_msgs: dict = {}
            for r in text_result["results"] + art_result["results"]:
                p = r["path"]
                ok_flags[p] = ok_flags.get(p, True) and r["ok"]
                if not r["ok"]:
                    error_msgs.setdefault(p, []).append(str(r.get("error", "")))
            all_paths = sorted(ok_flags)
            combined_results = [
                {"path": p, "ok": True} if ok_flags[p] else
                {"path": p, "ok": False, "error": "; ".join(error_msgs[p])}
                for p in all_paths
            ]
            written = [p for p in all_paths if ok_flags[p]]
            errors = [r for r in combined_results if not r["ok"]]
            combined = {"ok": len(written), "failed": len(errors),
                       "results": combined_results}
            if written:
                try:
                    self._library.refresh_paths(written)
                except Exception:
                    log.exception("could not reindex after saving tags")
            self._post("library_save_done", combined, written, errors)

        threading.Thread(target=work, name="elysian-lib-editor-save",
                         daemon=True).start()

    def _do_library_save_done(self, result, written, errors) -> None:
        ok = result.get("ok", 0)
        failed = result.get("failed", 0)
        if written:
            self._refresh_playlist_paths(written)
            self._library_revision += 1
            self._refresh_library_summary()
            self._do_library_browser(self._library_browser.get("view", "albums"),
                                     self._library_browser.get("needle", ""))
            self._do_library_prewarm_all()
            if self._library_detail.get("kind"):
                d = self._library_detail
                self._do_library_detail(d.get("kind", ""), d.get("key", ""),
                                        d.get("key2", ""))
            # A save can change an embedded cover, or change which album a
            # file belongs to - either way, whatever this session already
            # has cached for the affected album(s) may no longer be
            # right. The persistent on-disk cache already self-corrects
            # on its own next lookup (the edit changed the file's mtime),
            # but this session's in-memory shortcut does not know that
            # yet, so it gets dropped here and the album is immediately
            # re-requested rather than waiting for something else to ask
            # for it.
            affected = set(self._tag_save_old_art_keys)
            for p in written:
                try:
                    info = self._library.album_key_for_path(p)
                except Exception:
                    info = None
                if info:
                    affected.add(f"{info[1]}\u0000{info[0]}")
            for p in written:
                self._art_cache.pop(p, None)
            changed = False
            for key in affected:
                if key not in self._library_art:
                    continue
                self._library_art.pop(key, None)
                artist, _, album = key.partition("\u0000")
                self._do_library_art(album, artist)
                changed = True
            if changed:
                self._library_art_revision += 1
        self._tag_save_old_art_keys = set()
        self._resume_after_tag_save()
        if failed:
            # Keep the editor open so the failures are visible, rather than
            # closing over a partial save the user never saw happen.
            self._library_editor["saving"] = False
            self._library_editor["errors"] = [str(e.get("error", ""))
                                              for e in errors]
            self._library_editor["saved"] = ok
            self._library_editor["failed"] = failed
            self._bump_library_editor()
            self._set_status(f"Saved {ok}, failed {failed}")
        else:
            self._do_library_close_editor()
            self._set_status(f"Saved tags for {ok} track"
                             f"{'s' if ok != 1 else ''}")

    def _do_library_save_failed(self, message) -> None:
        self._resume_after_tag_save()
        self._library_editor["saving"] = False
        self._library_editor["errors"] = [message]
        self._bump_library_editor()
        self._set_status("Could not save tags")

    def _resume_after_tag_save(self) -> None:
        """Put playback back the way a tag save's file release found it.

        Runs whether the save succeeded, partially failed, or failed
        outright: whatever happened to the write, stopping the engine to
        release the file is not something the save should leave behind.
        Skipped if something else already changed which track is current
        while the save was in flight - a user who moved on in the meantime
        should not be pulled back to a track they left.
        """
        resume = self._tag_save_resume
        self._tag_save_resume = None
        if resume is None or resume["id"] != self._current_id:
            return
        if self._playlist.by_id(resume["id"]) is None:
            return
        self._do_play_id(resume["id"], resume["position"])
        if not resume["playing"]:
            self._engine.pause()
        self._bump()

    def _bump_library_editor(self) -> None:
        self._library_editor_revision += 1

    # ---- library: bridge side -------------------------------------------

    def library_add_folder(self) -> int:
        """Picks a folder, then hands the work to the worker."""
        import webview

        result = self._file_dialog(webview.FOLDER_DIALOG)
        if not result:
            return 0
        folder = result[0] if isinstance(result, (list, tuple)) else result
        if not folder:
            return 0
        self._post("library_add_root", str(folder))
        return 1

    def library_remove_root(self, path) -> None:
        self._post("library_remove_root", str(path))

    def library_rescan(self) -> None:
        self._post("library_scan", None)

    def library_cancel_scan(self) -> None:
        self._library.cancel()

    def library_request_browser(self, view, needle="") -> None:
        # remember and new_intent both explicit: this is always a real
        # navigation - either an actual tab switch, or the bootstrap's
        # own "open to whichever tab was last used" attempt - never a
        # background refresh, so it must mint a fresh intent number
        # rather than just inheriting whatever the current one is.
        self._post("library_browser", str(view), str(needle or ""),
                   True, True)

    def library_note_view(self, view, needle="") -> None:
        """Record a navigation the frontend already satisfied locally.

        Used when the frontend rendered a view straight from its own
        pre-warmed cache, without asking the backend for anything - which
        means the backend otherwise never learns the user looked at this
        view at all, so "last tab used" would never update once every
        view's data is warm (which is effectively always, after the
        first few seconds of the app running).
        """
        self._post("library_note_view", str(view), str(needle or ""))

    def library_request_detail(self, kind, key, key2="") -> None:
        self._post("library_detail", str(kind), str(key), str(key2 or ""))

    def library_get_state(self) -> dict:
        """Small, pure read: counters and the summary, never a query."""
        data = dict(self._library_summary)
        data["revision"] = self._library_revision
        data["browser_revision"] = self._library_browser_revision
        data["detail_revision"] = self._library_detail_revision
        data["scanning"] = self._library_scanning
        # The tab the library was left on. Saved when a browse result lands,
        # but nothing read it back, so the frontend always opened on albums.
        data["view"] = self._settings.get("library_view", "albums")
        if self._settings.get("library_playlists_open", False):
            data["view"] = "playlists"
        return data

    def library_get_browser(self) -> dict:
        return dict(self._library_browser)

    def library_get_prewarmed(self, view) -> dict:
        entry = self._library_browser_cache.get(str(view or ""))
        return dict(entry) if entry is not None else {}

    def js_log(self, message) -> None:
        """TEMPORARY DIAGNOSTIC: forwards a frontend trace line into this
        process's own log file. A plain, synchronous log write - not
        posted through the command queue, since there is no state to
        change here and this must never wait behind, or be dropped
        along with, anything else queued. Lets a click that silently
        never reaches this file's other [LIBDIAG] lines still show up
        here instead of requiring DevTools to be open to see it at all.
        """
        log.info("[LIBDIAG-JS] %s", str(message)[:2000])

    def library_get_detail(self) -> dict:
        return dict(self._library_detail)

    def library_request_art(self, album, album_artist="") -> None:
        self._post("library_art", str(album or ""), str(album_artist or ""))

    def library_visible_art(self, keys) -> None:
        """The albums on screen right now, nearest the view first."""
        self._post("library_visible_art",
                   [str(k) for k in (keys or []) if k])

    def library_get_art(self, since=0) -> dict:
        """Covers resolved after the caller's last sequence number.

        A pure read of what the worker has already produced, and bounded by
        how many covers have arrived rather than by library size.
        """
        try:
            mark = int(since or 0)
        except (TypeError, ValueError):
            mark = 0
        fresh = {k: v[1] for k, v in self._library_art.items() if v[0] > mark}
        return {"seq": self._library_art_seq, "art": fresh,
                "reset": mark > self._library_art_seq}

    def library_enqueue(self, paths) -> None:
        self._post("library_enqueue", [str(p) for p in (paths or []) if p])

    def library_play_context(self, paths, start_path, kind="", title="") -> None:
        self._post(
            "library_play_context",
            [str(p) for p in (paths or []) if p],
            str(start_path or ""), str(kind or ""), str(title or ""),
        )

    def library_open_editor(self, paths) -> None:
        self._post("library_open_editor", [str(p) for p in (paths or []) if p])

    def library_close_editor(self) -> None:
        self._post("library_close_editor")

    def library_save_editor(self, paths, changes, art_whole_album=False) -> None:
        self._post("library_save_editor",
                   [str(p) for p in (paths or []) if p], dict(changes or {}),
                   bool(art_whole_album))

    def paste_image_from_clipboard(self):
        """The image currently on the system clipboard, as a data URL.

        None if the clipboard holds no image. Used by the album art
        editor's Paste button; ImageGrab.grabclipboard() is a Pillow
        call, not tkinter, and is fast and local, so this runs directly
        rather than being queued for the worker.
        """
        try:
            from io import BytesIO

            from PIL import Image, ImageGrab

            data = ImageGrab.grabclipboard()
            img = None
            if isinstance(data, Image.Image):
                img = data
            elif isinstance(data, list) and data:
                # Some platforms hand back a list of file paths (e.g. a
                # file copied in Explorer) rather than pixel data.
                try:
                    img = Image.open(data[0])
                except Exception:
                    img = None
            if img is None:
                return None
            buf = BytesIO()
            img.convert("RGB").save(buf, format="PNG")
            return ("data:image/png;base64," +
                   base64.b64encode(buf.getvalue()).decode("ascii"))
        except Exception:
            log.warning("clipboard image paste failed", exc_info=True)
            return None

    def copy_image_to_clipboard(self, data_url) -> bool:
        """Push an image (as a data URL) onto the system clipboard.

        Writes both CF_DIB (older apps, classic Paint) and a registered
        "PNG" format (modern apps that want alpha), the same two formats
        the Pyicon Editor's own clipboard copy uses - this is that same
        approach, just working from a data URL already sitting in the
        frontend rather than a live canvas. Windows-only; returns False
        anywhere else.
        """
        if not sys.platform.startswith("win"):
            return False
        try:
            import ctypes
            from ctypes import wintypes
            from io import BytesIO

            from PIL import Image

            _header, _, b64data = str(data_url or "").partition(",")
            if not b64data:
                return False
            img = Image.open(BytesIO(base64.b64decode(b64data)))

            user32 = ctypes.windll.user32
            kernel32 = ctypes.windll.kernel32
            user32.OpenClipboard.argtypes = [wintypes.HWND]
            user32.SetClipboardData.argtypes = [wintypes.UINT, wintypes.HANDLE]
            user32.SetClipboardData.restype = wintypes.HANDLE
            kernel32.GlobalAlloc.argtypes = [wintypes.UINT, ctypes.c_size_t]
            kernel32.GlobalAlloc.restype = wintypes.HANDLE
            kernel32.GlobalLock.argtypes = [wintypes.HANDLE]
            kernel32.GlobalLock.restype = wintypes.LPVOID
            kernel32.GlobalUnlock.argtypes = [wintypes.HANDLE]
            user32.RegisterClipboardFormatW.argtypes = [wintypes.LPCWSTR]
            user32.RegisterClipboardFormatW.restype = wintypes.UINT

            user32.OpenClipboard(0)
            try:
                user32.EmptyClipboard()

                out_dib = BytesIO()
                bg = Image.new("RGB", img.size, (255, 255, 255))
                if img.mode in ("RGBA", "LA") or (
                        img.mode == "P" and "transparency" in img.info):
                    bg.paste(img, mask=img.convert("RGBA").split()[3])
                else:
                    bg.paste(img.convert("RGB"))
                bg.save(out_dib, "DIB")
                data_dib = out_dib.getvalue()
                h_dib = kernel32.GlobalAlloc(0x0002, len(data_dib))
                p_dib = kernel32.GlobalLock(h_dib)
                ctypes.memmove(p_dib, data_dib, len(data_dib))
                kernel32.GlobalUnlock(h_dib)
                user32.SetClipboardData(8, h_dib)  # CF_DIB

                png_format = user32.RegisterClipboardFormatW("PNG")
                out_png = BytesIO()
                img.save(out_png, "PNG")
                data_png = out_png.getvalue()
                h_png = kernel32.GlobalAlloc(0x0002, len(data_png))
                p_png = kernel32.GlobalLock(h_png)
                ctypes.memmove(p_png, data_png, len(data_png))
                kernel32.GlobalUnlock(h_png)
                user32.SetClipboardData(png_format, h_png)
            finally:
                user32.CloseClipboard()
            return True
        except Exception:
            log.warning("clipboard image copy failed", exc_info=True)
            return False

    def library_get_editor_state(self) -> dict:
        src = self._library_editor
        return {
            "open": bool(src.get("open", False)),
            "loading": bool(src.get("loading", False)),
            "saving": bool(src.get("saving", False)),
            "paths": list(src.get("paths", [])),
            "count": int(src.get("count", 0) or 0),
            "data": dict(src.get("data", {})),
            "mixed": dict(src.get("mixed", {})),
            "errors": list(src.get("errors", [])),
            "saved": int(src.get("saved", 0) or 0),
            "failed": int(src.get("failed", 0) or 0),
        }

    # ---- library: playlist files ---------------------------------------
    #
    # Called straight from the page and answered on the bridge thread that
    # carried the call, since each is a file read or write the page waits
    # on anyway. None of them touches the playback queue or the engine.

    def _bump_playlists(self) -> None:
        # Bumped from the worker and from bridge threads alike.
        with self._playlists_lock:
            self._playlists_revision += 1

    def _search_playlists(self) -> None:
        """Find playlists in a library indexed before they were recorded."""
        with self._playlists_lock:
            if self._playlists_searching:
                return
            self._playlists_searching = True
        last = [0.0]

        def found():
            # Shown as they turn up, at most a few times a second.
            now = time.monotonic()
            if now - last[0] >= 0.5:
                last[0] = now
                self._bump_playlists()

        def work():
            started = time.monotonic()
            try:
                n = self._library.find_playlists(progress=found)
                log.info("found %d playlist(s) in the library folders in %.1fs",
                         n, time.monotonic() - started)
            except Exception:
                log.exception("playlist search failed")
            finally:
                with self._playlists_lock:
                    self._playlists_searching = False
                self._bump_playlists()

        threading.Thread(target=work, name="elysian-playlist-search",
                         daemon=True).start()

    #: Seconds before opening the tab again checks the files again.
    _PLAYLIST_RECHECK_S = 30.0

    def _check_playlists(self, force=False) -> None:
        """Bring the recorded playlists up to date with the files, in the
        background.

        The list the tab draws comes from the database, so it shows at once
        however slow the share is. This then looks at every playlist file at
        the same time, rather than one after another, and records any that
        changed or disappeared since the last scan. Only a changed file is
        read again.
        """
        with self._playlists_lock:
            if self._playlists_checking:
                return
            if not force and (time.monotonic() - self._playlists_checked_at
                              < self._PLAYLIST_RECHECK_S):
                return
            self._playlists_checking = True

        def stat(path):
            try:
                st = os.stat(path)
                return st.st_mtime, st.st_size
            except FileNotFoundError:
                return None
            except OSError:
                return "unknown"

        def work():
            started = time.monotonic()
            changed = 0
            try:
                rows = self._library.playlist_rows()
                if not rows:
                    return
                workers = max(1, min(16, len(rows)))
                with ThreadPoolExecutor(max_workers=workers,
                                        thread_name_prefix="elysian-plstat") as pool:
                    stats = list(pool.map(stat, [r["path"] for r in rows]))
                reachable = {}
                for row, st in zip(rows, stats):
                    path = row["path"]
                    if st == "unknown":
                        continue
                    if st is None:
                        # Gone, unless its whole library folder is out of
                        # reach, which says nothing about the file.
                        root = self._library_root_of(path)
                        if root not in reachable:
                            reachable[root] = bool(root) and os.path.isdir(root)
                        if reachable[root]:
                            self._library.forget_playlist(path)
                            changed += 1
                        continue
                    mtime, size = st
                    if (int(row["size"] if row["size"] is not None else -1) == size
                            and abs(float(row["mtime"] or 0) - mtime) < 1e-4
                            and int(row["entries"] if row["entries"] is not None else -1) >= 0):
                        continue
                    try:
                        n = playlist_files.count(path)
                    except OSError:
                        n = -1
                    self._library.set_playlist_info(path, mtime, size, n)
                    changed += 1
            except Exception:
                log.exception("playlist check failed")
            finally:
                with self._playlists_lock:
                    self._playlists_checking = False
                    self._playlists_checked_at = time.monotonic()
                if changed:
                    self._bump_playlists()
                log.info("checked playlists in %.2fs, %d changed",
                         time.monotonic() - started, changed)

        threading.Thread(target=work, name="elysian-playlist-check",
                         daemon=True).start()

    def _playlists_background(self) -> None:
        """Startup: search for playlists if that has never been done, and
        check the recorded ones, so the tab is current before it is opened."""
        if not self._library.get_roots():
            return
        if not self._library.playlists_searched():
            self._search_playlists()
        self._check_playlists(force=True)

    def _record_playlist(self, path, entries=None) -> None:
        """Update the database for a playlist this app just wrote, renamed
        or created: one stat of the file, and its count when not given."""
        if not self._library_root_of(path):
            return
        try:
            st = os.stat(path)
        except OSError:
            return
        if entries is None:
            try:
                entries = playlist_files.count(path)
            except OSError:
                entries = -1
        self._library.set_playlist_info(path, st.st_mtime, st.st_size, entries)

    def _library_root_of(self, path) -> str:
        """The library folder this path is in (or is), or "" if none.

        Everything the folder picker shows or creates goes through this,
        so nothing outside the library folders can be listed or written.
        """
        if not path:
            return ""
        want = pathutil.key(path)
        for root in self._library.get_roots():
            rkey = pathutil.key(root)
            if want == rkey or want.startswith(rkey.rstrip("\\/") + os.sep):
                return root
        return ""

    def _playlists_folder(self) -> str:
        """Where the folder picker opens: the folder last used for a new
        playlist while it still exists in the library, otherwise the
        Playlists folder of the first library folder if there is one,
        otherwise that library folder itself."""
        last = str(self._settings.get("playlists_last_folder") or "")
        if last and self._library_root_of(last) and os.path.isdir(last):
            return pathutil.absolute(last)
        roots = self._library.get_roots()
        if not roots:
            return ""
        made = os.path.join(roots[0], playlist_files.FOLDER_NAME)
        return pathutil.absolute(made if os.path.isdir(made) else roots[0])

    def _known_playlist(self, path) -> str:
        """The stored spelling of a playlist the library knows, or ""."""
        want = pathutil.key(path)
        for p in self._library.playlist_paths():
            if pathutil.key(p) == want:
                return p
        return ""

    def _playlist_entries_for(self, paths) -> list:
        """Entries for audio files, with what the library knows about them."""
        wanted = [str(p) for p in (paths or []) if p]
        info = self._library.lookup(wanted)
        out = []
        for p in wanted:
            meta = info.get(p) or {}
            out.append({
                "path": pathutil.absolute(p),
                "title": meta.get("title") or Path(p).stem,
                "artist": meta.get("artist", ""),
                "album": meta.get("album", ""),
                "duration": float(meta.get("length", 0.0) or 0.0),
                "missing": False, "stream": False,
            })
        return out

    @staticmethod
    def _extinf_title(e) -> str:
        artist = str(e.get("artist") or "").strip()
        title = str(e.get("title") or "").strip()
        return f"{artist} - {title}" if artist and title else (title or artist)

    def _write_playlist(self, path, entries, encoding="utf-8") -> None:
        rows = [
            {"path": str(e.get("path") or ""),
             "title": self._extinf_title(e),
             "duration": e.get("duration") or 0,
             "stream": bool(e.get("stream"))}
            for e in (entries or []) if isinstance(e, dict)
        ]
        playlist_files.write(path, rows, encoding)
        self._record_playlist(path, sum(1 for r in rows if r["path"]))

    def playlists_list(self) -> dict:
        """Every playlist file in the library folders, by name.

        Answered from the database alone, with no file touched, the same
        way the other tabs are; the files are checked in the background
        afterwards and the tab told if anything changed.
        """
        roots = self._library.get_roots()
        if roots and not self._library.playlists_searched():
            self._search_playlists()
        self._check_playlists()
        items = []
        for row in self._library.playlist_rows():
            path = row["path"]
            n = row["entries"]
            items.append({"path": path,
                          "name": playlist_files.display_name(path),
                          "folder": os.path.dirname(path),
                          "count": -1 if n is None else int(n)})
        items.sort(key=lambda it: (it["name"].lower(), it["folder"].lower()))
        return {"items": items, "searching": self._playlists_searching,
                "folder": roots[0] if roots else "",
                "revision": self._playlists_revision}

    def playlists_open(self, path) -> dict:
        """One playlist's entries, filled in from the library where it can."""
        path = pathutil.absolute(str(path or ""))
        try:
            entries, encoding = playlist_files.read(path)
        except OSError as exc:
            return {"error": f"Could not open {Path(path).name}: {exc.strerror or exc}"}
        info = self._library.lookup(
            [e["path"] for e in entries if not e["stream"]])
        for e in entries:
            meta = info.get(e["path"]) if not e["stream"] else None
            if meta:
                e["title"] = meta.get("title") or Path(e["path"]).stem
                e["artist"] = meta.get("artist", "")
                e["album"] = meta.get("album", "")
                e["duration"] = float(meta.get("length", 0.0) or e["duration"])
            else:
                # Not in the library: keep what the playlist itself said,
                # which for most programs is "Artist - Title".
                said = e["title"]
                artist, sep, title = said.partition(" - ")
                if sep and artist and title:
                    e["artist"], e["title"] = artist.strip(), title.strip()
                else:
                    e["artist"] = ""
                    e["title"] = said or (e["path"] if e["stream"]
                                          else Path(e["path"]).stem)
                e["album"] = ""
        return {"path": path, "name": playlist_files.display_name(path),
                "folder": os.path.dirname(path), "encoding": encoding,
                "entries": entries}

    def playlists_save(self, path, entries, encoding="utf-8") -> dict:
        """Rewrite a playlist with the page's entries, in the page's order."""
        path = pathutil.absolute(str(path or ""))
        if not playlist_files.is_playlist(path):
            return {"error": "Not a playlist file"}
        try:
            self._write_playlist(path, list(entries or []), str(encoding or "utf-8"))
        except OSError as exc:
            return {"error": f"Could not save {Path(path).name}: {exc.strerror or exc}"}
        return {"ok": True}

    def playlists_browse(self, path="") -> dict:
        """One folder's subfolders, for the picker a new playlist is saved
        with. No path, or one outside the library, lists the library
        folders themselves."""
        roots = self._library.get_roots()
        path = str(path or "")
        root = self._library_root_of(path)
        if not root:
            return {"path": "", "crumbs": [], "playlists": [],
                    "folders": [{"name": r, "path": pathutil.absolute(r)}
                                for r in roots]}
        path = pathutil.absolute(path)
        folders, lists = [], []
        try:
            for entry in os.scandir(path):
                try:
                    if entry.is_dir(follow_symlinks=False):
                        if not entry.name.startswith((".", "$")):
                            folders.append({"name": entry.name,
                                            "path": pathutil.absolute(entry.path)})
                    elif playlist_files.is_playlist(entry.name):
                        lists.append(entry.name)
                except OSError:
                    continue
        except OSError as exc:
            return {"error": f"Could not open {path}: {exc.strerror or exc}"}
        folders.sort(key=lambda f: f["name"].lower())
        lists.sort(key=str.lower)
        # The trail back up to the library folder, which is shown whole.
        root = pathutil.absolute(root)
        crumbs = []
        here = path
        while True:
            crumbs.append({"name": here if pathutil.same(here, root)
                           else os.path.basename(here), "path": here})
            if pathutil.same(here, root):
                break
            parent = os.path.dirname(here)
            if parent == here:
                break
            here = parent
        crumbs.reverse()
        return {"path": path, "crumbs": crumbs, "folders": folders,
                "playlists": lists}

    def playlists_make_folder(self, parent, name) -> dict:
        parent = str(parent or "")
        if not self._library_root_of(parent):
            return {"error": "Folders can only be made inside the library folders"}
        stem = playlist_files.clean_name(name)
        if not stem:
            return {"error": "That name cannot be used for a folder"}
        target = pathutil.absolute(os.path.join(parent, stem))
        if os.path.exists(target):
            return {"error": f"There is already a folder called {stem}"}
        try:
            os.mkdir(target)
        except OSError as exc:
            return {"error": f"Could not make the folder: {exc.strerror or exc}"}
        return {"path": target, "name": stem}

    def playlists_default_folder(self) -> str:
        return self._playlists_folder()

    def playlists_create(self, name, paths=None, folder="") -> dict:
        """A new playlist in a folder inside the library."""
        folder = str(folder or "") or self._playlists_folder()
        if not folder:
            return {"error": "Add a library folder first"}
        if not self._library_root_of(folder):
            return {"error": "Playlists can only be saved inside the library folders"}
        if not playlist_files.clean_name(name):
            return {"error": "That name cannot be used for a file"}
        try:
            os.makedirs(folder, exist_ok=True)
            path = playlist_files.unique_path(folder, name)
            self._write_playlist(path, self._playlist_entries_for(paths))
        except OSError as exc:
            return {"error": f"Could not create the playlist: {exc.strerror or exc}"}
        self._post("playlists_note_folder", pathutil.absolute(folder))
        self._bump_playlists()
        name = playlist_files.display_name(path)
        if paths:
            self._post("playlists_status", f"Created {name}")
        return {"path": path, "name": name}

    def playlists_rename(self, path, name) -> dict:
        path = pathutil.absolute(str(path or ""))
        stem = playlist_files.clean_name(name)
        if not stem:
            return {"error": "That name cannot be used for a file"}
        ext = os.path.splitext(path)[1]
        target = pathutil.absolute(os.path.join(os.path.dirname(path), stem + ext))
        if target == path:
            return {"path": path, "name": stem}
        # A change of case only is still a rename on Windows, where the
        # target "exists" because it is the same file.
        if os.path.exists(target) and not pathutil.same(target, path):
            return {"error": f"There is already a playlist called {stem}"}
        try:
            os.rename(path, target)
        except OSError as exc:
            return {"error": f"Could not rename: {exc.strerror or exc}"}
        want = pathutil.key(path)
        kept = next((r["entries"] for r in self._library.playlist_rows()
                     if pathutil.key(r["path"]) == want), None)
        self._library.forget_playlist(path)
        # Same contents, so its count carries over rather than being read.
        self._record_playlist(target, kept if kept is not None and kept >= 0 else None)
        self._bump_playlists()
        return {"path": target, "name": stem}

    def playlists_delete(self, path) -> dict:
        path = pathutil.absolute(str(path or ""))
        if not playlist_files.is_playlist(path) or not self._known_playlist(path):
            return {"error": "Not a playlist in the library"}
        try:
            playlist_files.trash(path)
        except OSError as exc:
            return {"error": f"Could not delete: {exc}"}
        self._library.forget_playlist(path)
        self._bump_playlists()
        return {"ok": True}

    def playlists_add(self, path, paths) -> dict:
        """Append audio files to the end of a playlist."""
        path = pathutil.absolute(str(path or ""))
        opened = self.playlists_open(path)
        if opened.get("error"):
            return opened
        added = self._playlist_entries_for(paths)
        try:
            self._write_playlist(path, opened["entries"] + added,
                                 opened.get("encoding", "utf-8"))
        except OSError as exc:
            return {"error": f"Could not save {Path(path).name}: {exc.strerror or exc}"}
        self._post("playlists_status",
                   f"Added {len(added)} track(s) to {opened['name']}")
        return {"ok": True, "added": len(added), "name": opened["name"]}

    def playlists_note_open(self, on) -> None:
        """Whether the Library was last left on its Playlists tab."""
        self._post("playlists_note_open", bool(on))

    def _do_playlists_note_folder(self, folder) -> None:
        self._settings["playlists_last_folder"] = str(folder)
        settings_store.save(self._settings)

    def _do_playlists_status(self, text) -> None:
        self._set_status(str(text))

    def _do_playlists_note_open(self, on) -> None:
        if bool(self._settings.get("library_playlists_open", False)) == bool(on):
            return
        self._settings["library_playlists_open"] = bool(on)
        settings_store.save(self._settings)

    # ---- bridge: enqueue and return immediately -------------------------
    # Each of these can touch a file on a network share, so none of them may
    # run on the call from JavaScript. The frontend already updates itself
    # optimistically, so the round trip is invisible.

    def play_id(self, track_id: int, start: float = 0.0) -> None:
        """Queue playback of this track.

        Fire-and-forget: the outcome lands in the snapshot (or the status
        line on failure) after the worker processes the command. Nothing in
        the frontend or host reads a return value here.
        """
        self._post("play_id", int(track_id), float(start))

    def toggle_play(self) -> None:
        self._post("toggle_play")

    def stop(self) -> None:
        self._post("stop")

    def next_track(self) -> None:
        self._post("next_track", False)

    def previous(self) -> None:
        self._post("previous")

    def seek(self, seconds: float) -> None:
        self._post("seek", float(seconds))

    def nudge(self, delta: float) -> None:
        self._post("nudge", float(delta))

    def set_volume(self, value: float) -> None:
        self._post("set_volume", float(value))

    def toggle_shuffle(self) -> None:
        self._post("toggle_shuffle")

    def cycle_repeat(self) -> None:
        self._post("cycle_repeat")

    def set_theme_color(self, hex_color) -> None:
        self._post("set_theme_color", str(hex_color or ""))

    def toggle_mute(self) -> None:
        self._post("toggle_mute")

    def remove(self, ids) -> None:
        self._post("remove", [int(i) for i in (ids or [])])

    def reorder(self, dragged_id: int, target_id: int,
                after: bool = False) -> None:
        self._post("reorder", int(dragged_id), int(target_id), bool(after))

    # ---- window --------------------------------------------------------

    def win_minimise(self) -> None:
        if self._window:
            self._window.minimize()

    def win_maximise(self) -> None:
        """Toggle between maximised and normal.

        window.state is a dict pywebview uses for sharing values with the
        frontend, not window geometry, so the old check for a `maximized`
        attribute on it was always False, and an empty dict is falsy, so it
        short-circuited before even looking. The button only ever maximised.
        The real state is tracked from pywebview's own maximized/restored
        events, which also catches Win+Up and a title bar double-click.
        """
        if not self._window:
            return
        try:
            if self._maximized:
                self._window.restore()
                self._maximized = False
            else:
                self._window.maximize()
                self._maximized = True
        except Exception:
            log.warning("could not toggle the window state", exc_info=True)

    def win_close(self) -> None:
        if self._window:
            self._window.destroy()

    # Which corner/edge pywebview's own resize() keeps fixed while the
    # opposite one follows the mouse, for each of the eight drag handles.
    # window.resize() only takes a target width/height - it has no notion
    # of "drag this edge" - so the fix point is what makes, say, dragging
    # the left edge grow the window leftward instead of resizing in place
    # from the top-left corner, which is resize()'s own default.
    _RESIZE_FIX_POINTS = {
        "right":       FixPoint.NORTH | FixPoint.WEST,
        "bottom":      FixPoint.NORTH | FixPoint.WEST,
        "bottomright": FixPoint.NORTH | FixPoint.WEST,
        "left":        FixPoint.NORTH | FixPoint.EAST,
        "bottomleft":  FixPoint.NORTH | FixPoint.EAST,
        "top":         FixPoint.SOUTH | FixPoint.WEST,
        "topright":    FixPoint.SOUTH | FixPoint.WEST,
        "topleft":     FixPoint.SOUTH | FixPoint.EAST,
    }

    def win_geometry(self) -> dict:
        """Small, pure read: current outer window geometry.

        Read once at the start of a manual resize gesture and cached in
        JS, so the hot path does not keep crossing into the host just to
        ask the same question on every pointermove.
        """
        if not self._window:
            return {"width": 0, "height": 0}
        try:
            return {
                "width": int(getattr(self._window, "width", 0) or 0),
                "height": int(getattr(self._window, "height", 0) or 0),
            }
        except Exception:
            log.warning("could not read window geometry", exc_info=True)
            return {"width": 0, "height": 0}

    def _native_hwnd(self):
        """The real Win32 window handle, if the GUI backend exposes one.

        pywebview sets Window.native to the backend's own object once the
        window exists - for the winforms backend this app runs on, that
        object's .Handle is a .NET IntPtr. Returns None rather than
        raising if that shape is ever different (a non-Windows platform,
        or a future pywebview that swaps backends), so a resize always
        still has pywebview's own Window.resize() to fall back to.
        """
        native = getattr(self._window, "native", None)
        handle = getattr(native, "Handle", None)
        if handle is None:
            return None
        try:
            return int(handle.ToInt32())
        except Exception:
            try:
                return int(handle)
            except Exception:
                return None

    def win_resize_to(self, edge: str, width: float, height: float) -> None:
        """Resize toward a target size while dragging one edge or corner.

        A frameless window has no native resize border at all, so this is
        called continuously from JS while the mouse moves: window.resize()
        only understands "be this size", not "the user is dragging".

        This is a genuine live resize of the real content window, called
        on every pointermove - and it deliberately does NOT go through
        pywebview's own Window.resize(). That method calls
        Win32's SetWindowPos() with flags=64 (SWP_SHOWWINDOW) and nothing
        else - no SWP_NOACTIVATE, no SWP_NOZORDER (confirmed by reading
        webview/platforms/winforms.py directly, not assumed). Every one of
        those calls therefore also nudges this window's activation and
        z-order. WebView2 is Chromium underneath, and Chromium releases
        its own internal pointer capture the moment its host window's
        activation state changes - which a resize triggered by pointerdown
        on an inner element is doing dozens of times a second during a
        fast real drag. That is what caused the window to detach from the
        cursor mid-drag and reattach somewhere else, sometimes off screen:
        not "resizing the real window live is unsafe" in general, but
        specifically this one missing pair of flags.

        This calls SetWindowPos() directly instead, with SWP_NOACTIVATE
        and SWP_NOZORDER both set, so a resize never touches this window's
        activation or z-order at all - same fix-point math and per-monitor
        DPI scaling pywebview's own implementation uses, just with the
        flags it left out. The window's actual content is what resizes,
        live, in place; nothing else is drawn anywhere.
        """
        if not self._window:
            return
        fix_point = self._RESIZE_FIX_POINTS.get(str(edge or "").lower())
        if fix_point is None:
            return
        w = max(1.0, float(width))
        h = max(1.0, float(height))
        hwnd = self._native_hwnd()
        if hwnd is None:
            # No native handle available - fall back to pywebview's own
            # resize(). Missing the two flags above, so only safe to lean
            # on for an occasional call, not a live per-pointermove one,
            # but still gets the final size right.
            try:
                self._window.resize(int(round(w)), int(round(h)), fix_point)
            except Exception:
                log.warning("could not resize toward %r (%s x %s)",
                            edge, width, height, exc_info=True)
            return
        try:
            import ctypes
            from ctypes import wintypes

            user32 = ctypes.windll.user32
            try:
                scale = user32.GetDpiForWindow(hwnd) / 96
            except Exception:
                scale = 1.0
            phys_w = max(1, int(round(w * scale)))
            phys_h = max(1, int(round(h * scale)))

            rect = wintypes.RECT()
            user32.GetWindowRect(hwnd, ctypes.byref(rect))
            x, y = rect.left, rect.top
            if fix_point & FixPoint.EAST:
                x += (rect.right - rect.left) - phys_w
            if fix_point & FixPoint.SOUTH:
                y += (rect.bottom - rect.top) - phys_h

            SWP_NOZORDER = 0x0004
            SWP_NOACTIVATE = 0x0010
            SWP_SHOWWINDOW = 0x0040
            user32.SetWindowPos(
                hwnd, None, x, y, phys_w, phys_h,
                SWP_NOZORDER | SWP_NOACTIVATE | SWP_SHOWWINDOW)
        except Exception:
            log.warning("could not resize toward %r (%s x %s)",
                        edge, width, height, exc_info=True)

    # ---- session -------------------------------------------------------

    def _do_restore_session(self) -> None:
        log.info("[LIBDIAG] _do_restore_session starting at t=%.3f "
                 "(process monotonic)", time.monotonic())
        # Deliberately no os.path.isfile() here. On a network share that is
        # one round trip per saved path before the window has even drawn.
        # Missing files surface only when something later tries to open them.
        paths = self._settings.get("playlist", [])
        if paths:
            self._playlist.add_paths(paths)
            # _shuffle was loaded from the same settings in __init__, so this
            # honours the saved state rather than assuming shuffle is on.
            if self._shuffle:
                self._rebuild_bag()
        last = self._settings.get("last_path", "")
        if last:
            self._resume_at = float(
                self._settings.get("last_position", 0.0) or 0.0)
            for i, track in enumerate(self._playlist.tracks):
                if pathutil.same(track.path, last):
                    self._current_id = self._playlist.id_at(i)
                    if self._resume_at > 1.0:
                        self._resume_id = self._current_id
                    # The restored track's title/artist/art show immediately
                    # from the playlist itself, independent of the engine -
                    # but its progress bar does not work the same way.
                    # duration/position/seek are all backed directly by the
                    # decoder, and the engine was otherwise left completely
                    # untouched here, so until the first real Play press
                    # there was no file loaded into it at all: duration
                    # read 0 (nothing to report), position read 0
                    # (regardless of what was actually saved), and seeking
                    # silently did nothing. Loading it paused at the saved
                    # position shows the track exactly as if Play had been
                    # pressed once and then paused, without the audio
                    # device ever starting.
                    try:
                        self._engine.play(track.path, self._resume_at,
                                          paused=True)
                    except PlaybackError:
                        log.warning("could not preload %s to resume",
                                   track.path, exc_info=True)
                    # Queued now regardless of whether the engine load
                    # above succeeded. Without this it sat on its filename
                    # until it was played again or scrolled into view,
                    # since only _do_play_id scanned the current track.
                    # _scan_one only submits to the background queue, so
                    # startup still opens no files beyond the one line
                    # above.
                    self._scan_one(self._current_id)
                    break
        self._bump()

        # Re-register saved roots so the library is browsable straight away.
        # No scan is started here: opening the app should not go and read a
        # share, and the index already on disk answers every query.
        for root in self._settings.get("library_roots", []):
            try:
                self._library.add_root(root)
            except Exception:
                log.warning("could not restore library root %s", root,
                            exc_info=True)
        self._refresh_library_summary()

        # Prime all four library views unconditionally at startup, not
        # only once the user visits the Library tab, and not only the
        # Albums view - whichever tab is clicked first, its listing has
        # already been computing since the app launched. This also
        # feeds the background cover fill (_do_library_browser_ready's
        # side effect for the unfiltered Albums view specifically), so
        # the 4 art workers have something to chew on from the moment
        # the app opens too. Reads the local SQLite index only - no
        # network I/O, no folder walk - so this is safe even with a
        # multi-thousand-track library on a slow share. Each view's
        # result is cached independently (self._library_browser_cache)
        # and can be read instantly via library_get_prewarmed(view) the
        # moment a tab is actually opened, whether or not that query has
        # finished yet.
        self._do_library_prewarm_all()

    def _save_session(self) -> None:
        track = self._playlist.by_id(self._current_id)
        self._settings.update({
            "volume": self._premute_volume if self._muted
                      else self._engine.volume,
            "shuffle": self._shuffle,
            "repeat": self._repeat,
            "playlist": [t.path for t in self._playlist.tracks],
            "last_path": track.path if track else "",
            "last_position": self._engine.position if self._engine.active else 0.0,
        })
        settings_store.save(self._settings)

    #: Queued commands whose effects the user expects to survive exit,
    #: applied by _flush_persisted before the session is saved.
    #: restore_session is here so a close moments after launch can never save
    #: an empty playlist over the previous session. library_play_context
    #: replaces the whole playlist exactly like clear_playlist, remove and
    #: reorder, and costs no file I/O to apply here, since add_paths only
    #: compares strings. save_m3u is an explicit
    #: user action; silently discarding a save the user believes happened is
    #: worse than a slow exit. library_note_view is here for the same reason:
    #: it is a pure, fast settings write with no thread of its own, posted on
    #: nearly every ordinary tab switch (whenever the frontend's own cache
    #: already had the answer), so closing a moment after switching tabs
    #: should not silently leave the library on whatever tab an earlier
    #: session left it on. library_browser is deliberately absent even
    #: though it is what records the same "current view" when the cache
    #: was not warm: it only starts a background query and returns, and
    #: that query's own result - the thing that would actually write the
    #: setting - arrives later on a thread nothing is left listening to
    #: once the window is gone, so flushing it here would not accomplish
    #: anything. load_m3u, ingest and open_paths are deliberately
    #: absent: applying them here would stat or read files, possibly over a
    #: dead network share, with the window already gone, and their loss costs
    #: nothing that reopening the app cannot redo. Anything else still queued
    #: at exit is transport, and running it on the way out would only start
    #: work nobody is waiting for.
    #: Underscored because pywebview walks every public attribute of this
    #: object when it builds the JS API.
    _PERSISTED_COMMANDS = frozenset({
        "library_add_root", "library_remove_root",
        "restore_session", "remove", "reorder", "add_batch",
        "set_volume", "toggle_shuffle", "cycle_repeat", "set_theme_color",
        "save_m3u", "library_note_view", "playlists_note_open",
        "playlists_note_folder",
        "clear_playlist", "library_play_context",
    })

    def _shutdown(self) -> None:
        if self._closing:
            return
        self._closing = True
        if self._worker.is_alive():
            self._worker.join(timeout=0.8)
        self._flush_persisted()
        try:
            self._drain_scanner()
        except Exception:
            log.exception("could not apply the last tag results")
        self._save_session()
        self._library.stop_finding()
        self._scanner.shutdown()
        self._engine.close()

    def _flush_persisted(self) -> None:
        """Apply queued changes the worker never got to.

        Setting the closing flag stops the worker loop on its next pass, so a
        reorder or a removal made a moment before closing was still sitting in
        the queue and the session was then saved without it.

        Only called from _shutdown, and only for commands that affect what is
        saved.
        """
        while True:
            try:
                cmd = self._cmd.get_nowait()
            except queue.Empty:
                return
            if cmd[0] not in self._PERSISTED_COMMANDS:
                continue
            try:
                self._dispatch(cmd)
            except Exception:
                log.exception("could not apply %r while closing", cmd[0])


    # ---- entry points used by the host, kept off the JS bridge ----------
    # Every public attribute of this object is walked by pywebview when it
    # builds window.pywebview.api, and it recurses into non-callables. A
    # public reference to the Window made it descend into window.dom.document,
    # which blocks until the page has loaded, so the API object was never
    # created and every call from JavaScript failed.

    #: Everything JavaScript is allowed to call. Anything public and not in
    #: this set or HOST_PUBLIC is a mistake. See _assert_bridge_surface.
    JS_BRIDGE = frozenset({
        "get_tick", "get_full", "get_meta", "get_peaks", "visualizer_frame",
        "request_scan", "request_ahead", "request_prefetch",
        "drop_prefetch", "reset_scan_queue",
        "add_files", "add_folder", "load_m3u", "save_m3u",
        "clear_playlist",
        "remove", "reorder",
        "play_id", "toggle_play", "stop", "next_track", "previous",
        "seek", "nudge", "set_volume", "toggle_shuffle", "cycle_repeat",
        "toggle_mute", "set_theme_color",
        "win_minimise", "win_maximise", "win_close",
        "win_resize_to", "win_geometry",
        "library_add_folder", "library_remove_root", "library_rescan",
        "library_cancel_scan", "library_request_browser", "library_note_view",
        "library_request_detail", "library_get_state",
        "library_get_browser", "library_get_prewarmed", "library_get_detail",
        "library_enqueue", "library_play_context",
        "library_request_art", "library_visible_art", "library_get_art",
        "library_open_editor", "library_close_editor",
        "library_save_editor", "library_get_editor_state",
        "paste_image_from_clipboard", "copy_image_to_clipboard",
        "playlists_list", "playlists_open", "playlists_save",
        "playlists_create", "playlists_rename", "playlists_delete",
        "playlists_add", "playlists_note_open", "playlists_browse",
        "playlists_make_folder", "playlists_default_folder",
        "js_log",
    })

    #: Public for the host process only, never called from JavaScript, but
    #: necessarily unprefixed. The two set names are here because pywebview
    #: sees them as public attributes of this object too.
    HOST_PUBLIC = frozenset({
        "attach", "boot", "ingest", "open_paths", "close", "set_maximized",
        "initial_theme_color",
        "JS_BRIDGE", "HOST_PUBLIC",
    })

    def _assert_bridge_surface(self) -> None:
        """Fail loudly if a public attribute has crept onto this object.

        pywebview builds window.pywebview.api by walking public attributes and
        recursing into non-callables. A public reference to the window once
        made it descend into window.dom.document, which blocks until the page
        loads, so the API object was never created and every call from the
        frontend silently failed. This turns that class of mistake into an
        error at startup instead of a dead interface.
        """
        allowed = self.JS_BRIDGE | self.HOST_PUBLIC
        extra = {n for n in dir(self) if not n.startswith("_")} - allowed
        if extra:
            raise RuntimeError(
                "Api exposes unexpected public attributes to pywebview: "
                + ", ".join(sorted(extra))
                + ". Prefix them with an underscore, or add them to "
                  "Api.JS_BRIDGE (JavaScript may call them) or "
                  "Api.HOST_PUBLIC (host-side only).")
        methods = (self.JS_BRIDGE
                   | (self.HOST_PUBLIC - {"JS_BRIDGE", "HOST_PUBLIC"}))
        dud = sorted(n for n in methods
                     if not callable(getattr(self, n, None)))
        if dud:
            raise RuntimeError(
                "Api bridge sets list names that are not callable methods: "
                + ", ".join(dud)
                + ". A constant or attribute has taken a method's place.")

    def attach(self, window) -> None:
        self._window = window

    def set_maximized(self, flag: bool) -> None:
        """Called from pywebview's own window events, so the toggle stays
        correct when the user maximises by some other means."""
        # No _bump here: `maximized` rides on every tick, and bumping the
        # revision would make the frontend refetch the whole track list for a
        # window resize.
        self._maximized = bool(flag)

    def boot(self) -> None:
        # Enqueued, not called: the worker is already running its maintenance
        # loop by now, and restoring mutated the playlist from the host's
        # bind thread while _rebuild_snapshot was iterating it. The queue is
        # FIFO, so restore still lands before any open_paths posted after it.
        self._post("restore_session")
        # Like the other tabs, the Playlists tab is brought up to date at
        # startup rather than on first visit. Its own threads, and only a
        # few file checks unless the library has never been searched.
        self._playlists_background()

    def initial_theme_color(self) -> str:
        """The saved theme color, read directly rather than through a
        queued command: called from host.run(), before the window (and
        so the worker loop's usual caller) exists at all, to bake this
        into the page HTML itself - see host._index_path. Never called
        from JavaScript, which gets this same value the ordinary way,
        on the first tick, once the window is up.
        """
        return self._theme_color

    def ingest(self, paths) -> int:
        return self._add_paths(paths)

    def close(self) -> None:
        self._shutdown()

    def open_paths(self, paths) -> int:
        """Queue these files to be added, and the FIRST one played.

        Explorer open used to need the id back synchronously so the host
        could call play_id, which meant playlist mutation on the host thread.
        The worker now owns the whole add-and-play step; it plays the file you
        opened whether or not it was already in the playlist. Returns 1 if
        anything was queued, 0 otherwise.
        """
        paths = [str(p) for p in (paths or []) if p]
        if not paths:
            return 0
        self._post("open_paths", paths)
        return 1

    def _do_open_paths(self, paths) -> None:
        audio, folders = self._split_paths(paths)
        for folder in folders:
            self._ingest_folder_async(folder)
        if not audio:
            if not folders:
                self._set_status("No audio files found")
            return
        self._do_add_audio_paths(audio)
        with self._lock:
            index = self._playlist.index_of_path(audio[0])
            target = self._playlist.id_at(index) if index >= 0 else -1
        if target >= 0:
            self._do_play_id(target)
