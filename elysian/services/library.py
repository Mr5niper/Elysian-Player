"""Persistent library index.

Reading tags off a share is slow, which is why the playlist goes to such
lengths to fetch only what is on screen. Once the tags are in a local
database that problem mostly goes away: an album's worth of metadata comes
back from an indexed query in microseconds, from any part of the library,
whether or not the share is even reachable.

So this is not only a new way to browse. It is the cache that makes the
expensive part of the existing design unnecessary for anything it has
already seen; see `lookup()`, which the playlist scan consults first.

Three things here are deliberate rather than incidental:

* Writes are batched. A connection and a commit per track measured about
  180 times slower than executemany over a shared connection, and a
  library scan is exactly the case where that difference is felt.
* Path prefixes are matched with a trailing separator and an ESCAPE
  clause. "C:\\Music" as a plain LIKE prefix also matches "C:\\Music2",
  and `_` is a single-character wildcard in LIKE, so "C:\\My_Music" also
  matches "C:\\MyXMusic". Since a scan deletes rows under its root that
  it did not see, getting this wrong deletes another root's tracks.
* Identity goes through paths.key(), the same comparison the playlist
  uses, so the same file reached by a different spelling is one row.
"""
import os
import re
import sqlite3
import threading
from concurrent.futures import ThreadPoolExecutor, wait, FIRST_COMPLETED
import time
from pathlib import Path

from .. import config
from .. import paths as pathutil
from ..logs import get as _get_logger
from .scanner import read_metadata, EDITABLE_TRACK_FIELDS
from . import playlists as playlist_files

log = _get_logger("library")

#: Rows per executemany. Large enough that the per-commit cost disappears,
#: small enough that a scan interrupted partway has still saved most of
#: its work.
BATCH_SIZE = 400

#: Concurrent tag reads during a scan, and (see _scan_directory) concurrent
#: modification-time checks too. These threads spend nearly all their time
#: blocked on a network round trip, which releases the GIL - the same
#: reasoning the library's own art workers were bumped to 12 for, and the
#: playlist's own MetadataScanner.WORKERS was set to 8 for: more of them
#: does not compete for a CPU core the way genuinely CPU-bound work would,
#: it just means a slow share is waiting on SCAN_WORKERS round trips at
#: once instead of one, and a rescan of the whole library (every schema
#: migration that adds a column forces exactly this) clears proportionally
#: faster.
SCAN_WORKERS = 8

#: Folders listed at once while searching for playlist files. Each listing
#: is one network round trip spent waiting, so more of them in flight is
#: what makes the search quick on a share.
FIND_WORKERS = 16

_COLUMNS = ("path", "key", "title", "artist", "album", "album_artist",
            "genre", "duration", "track_number", "disc_number", "year",
            "compilation", "dir", "track_total", "disc_total",
            "modified_at", "added_at",
            "title_sort", "artist_sort", "album_sort", "album_artist_sort")

_UPSERT = f"""
    INSERT INTO tracks ({','.join(_COLUMNS)})
    VALUES ({','.join('?' * len(_COLUMNS))})
    ON CONFLICT(key) DO UPDATE SET
        path=excluded.path, title=excluded.title, artist=excluded.artist,
        album=excluded.album, album_artist=excluded.album_artist,
        genre=excluded.genre, duration=excluded.duration,
        track_number=excluded.track_number, disc_number=excluded.disc_number,
        year=excluded.year, compilation=excluded.compilation,
        dir=excluded.dir, track_total=excluded.track_total,
        disc_total=excluded.disc_total, modified_at=excluded.modified_at,
        title_sort=excluded.title_sort, artist_sort=excluded.artist_sort,
        album_sort=excluded.album_sort,
        album_artist_sort=excluded.album_artist_sort
"""

#: Falls back through album artist, then track artist, then a placeholder,
#: so a track missing the album-artist tag still groups with its album.
_EFFECTIVE_ARTIST = ("COALESCE(NULLIF(album_artist,''), NULLIF(artist,''), "
                     "'Unknown Artist')")
_EFFECTIVE_ALBUM = "COALESCE(NULLIF(album,''), 'Unknown Album')"

#: Ordering within an album. A missing disc tag means the first disc, not
#: disc zero: a rip where only some files carry TPOS would otherwise put
#: every untagged track ahead of every tagged one, which reads as the file
#: format deciding the order when it is really the tag. A missing track
#: number has no such natural value, so those sort to the end by title.
_TRACK_ORDER = ("CASE WHEN disc_number <= 0 THEN 1 ELSE disc_number END, "
                "CASE WHEN track_number <= 0 THEN 1 ELSE 0 END, "
                "track_number, title COLLATE NOCASE")


#: What a track counts as belonging to for album grouping. A track that
#: says it is part of a compilation, or is tagged with a conventional
#: "Various Artists" style album artist, is grouped by that regardless of
#: its own artist; anything else groups strictly by its own artist. That
#: second half matters: without it, any two unrelated single-artist albums
#: that happen to share a title - "Greatest Hits" is common - would look
#: like a multi-artist match and get merged into one card with their
#: tracks interleaved.
_GROUP_ARTIST = (
    "CASE WHEN compilation = 1 "
    f"OR LOWER(COALESCE(NULLIF(album_artist,''), NULLIF(artist,''), 'Unknown Artist')) IN ('various artists','various','va') "
    "THEN 'Various Artists' "
    f"ELSE COALESCE(NULLIF(album_artist,''), NULLIF(artist,''), 'Unknown Artist') END"
)

_LEADING_JUNK = re.compile(r"^[^0-9a-z]+", re.IGNORECASE)


def sort_key(name) -> str:
    """How a name should file alphabetically.

    Leading punctuation is ignored, so '"Weird Al" Yankovic' files under W
    rather than ahead of everything, and case is ignored, so it does not
    matter how a tagger capitalised it. If a name is nothing but
    punctuation the original is used, which at least sorts consistently.
    """
    text = (name or "").strip()
    stripped = _LEADING_JUNK.sub("", text)
    return (stripped or text).casefold()


def _effective_sort(sort_tag, display_name) -> str:
    """How a name should file, preferring an explicit sort tag - what
    iTunes calls Sort Name/Sort Artist/Sort Album/Sort Album Artist -
    over sort_key()'s own guess at the display name.

    This is the actual fix for "The Beatles" filing under B or "The
    White Album" filing under W: sort_key() only strips leading
    punctuation, never an article, because stripping "The" (or "A"/"An")
    unconditionally would be wrong exactly as often as it is right - "A
    Tribe Called Quest" is conventionally filed under A, not T. A sort
    tag settles it explicitly, per artist or per album, the same way
    iTunes has always relied on the tag rather than guessing.

    A sort tag being written to reorder something ("Beatles, The") is a
    separate fact from it having already been normalised for leading
    punctuation, and is not always both at once: plenty of taggers
    populate the sort field as a plain, untouched copy of the display
    name whenever nothing has been manually reordered, symbols and all -
    and a name like '"Weird Al" Yankovic' or a leading quote mark on an
    album title used to still file correctly through sort_key() alone,
    before this field existed to short-circuit that path. Running the
    tag through the exact same leading-junk strip as the plain fallback
    below keeps that working in both cases: it does nothing to "Beatles,
    The" (nothing junk-like leads it), and correctly drops a leading
    quote or symbol from a tag that is really just the display name
    copied over unedited.
    """
    tag = (sort_tag or "").strip()
    return sort_key(tag) if tag else sort_key(display_name)


#: Whichever sort tag corresponds to the artist name _EFFECTIVE_ARTIST (and
#: _GROUP_ARTIST's non-compilation case) actually resolved to: album_artist's
#: own sort tag when album_artist itself was the one used, otherwise plain
#: artist's. Kept in exact lockstep with _EFFECTIVE_ARTIST's own fallback
#: order so the sort tag used is always the one belonging to the name
#: actually shown, never the other track-level field's.
_ARTIST_SORT_TAG = ("CASE WHEN NULLIF(album_artist,'') IS NOT NULL "
                    "THEN NULLIF(album_artist_sort,'') "
                    "ELSE NULLIF(artist_sort,'') END")

#: Which of EDITABLE_TRACK_FIELDS are text rather than numeric - decides
#: whether a field with no value (or mixed values across a batch of
#: files) defaults to "" or 0 in the tag editor's payload. Every field
#: not listed here is numeric. Defined once, rather than as two separate
#: hardcoded tuples in edit_payload, so they cannot quietly drift apart.
_TEXT_EDIT_FIELDS = ("title", "artist", "album", "album_artist", "genre",
                    "title_sort", "artist_sort", "album_sort",
                    "album_artist_sort")


def _escape_like(needle: str) -> str:
    return (needle.replace("\\", "\\\\")
                  .replace("%", "\\%").replace("_", "\\_"))


def _like_prefix(root: str) -> str:
    """A LIKE pattern matching only paths inside this folder."""
    stem = pathutil.key(root).rstrip("\\/") + os.sep
    for ch in ("\\", "%", "_"):
        stem = stem.replace(ch, "\\" + ch)
    return stem + "%"


def _stat_job(path):
    """One file's modification time. Never raises, so one bad file (gone,
    permission denied, a network share timing out) cannot stop a scan -
    same reasoning _read_job already applies to reading tags.
    """
    try:
        return path, os.path.getmtime(path)
    except OSError:
        return path, None


def _read_job(job):
    """Read one file's tags. Never raises, so one bad file cannot stop a scan."""
    path, key, mtime = job
    try:
        meta = read_metadata(path)
    except Exception:
        log.exception("library scan recovered from %s", path)
        meta = {}
    return path, key, mtime, meta


class LibraryService:
    def __init__(self, db_path=None):
        self._path = str(db_path or config.LIBRARY_DB_FILE)
        self._lock = threading.RLock()
        self._cancel = threading.Event()
        # Its own flag, so closing the app stops a playlist search without
        # touching a library scan's, and a search never clears one.
        self._find_stop = threading.Event()
        self._init_schema()

    # ---- connection ----------------------------------------------------

    def _connect(self):
        con = sqlite3.connect(self._path, timeout=15.0)
        con.row_factory = sqlite3.Row
        # Concurrent readers while a scan writes, and a scan that is not
        # paying a disk sync per batch.
        con.execute("PRAGMA journal_mode=WAL")
        con.execute("PRAGMA synchronous=NORMAL")
        return con

    def _init_schema(self) -> None:
        with self._lock:
            con = self._connect()
            try:
                con.executescript("""
                    CREATE TABLE IF NOT EXISTS roots (
                        key  TEXT PRIMARY KEY,
                        path TEXT NOT NULL
                    );
                    CREATE TABLE IF NOT EXISTS tracks (
                        id            INTEGER PRIMARY KEY,
                        key           TEXT NOT NULL UNIQUE,
                        path          TEXT NOT NULL,
                        title         TEXT    DEFAULT '',
                        artist        TEXT    DEFAULT '',
                        album         TEXT    DEFAULT '',
                        album_artist  TEXT    DEFAULT '',
                        genre         TEXT    DEFAULT '',
                        duration      REAL    DEFAULT 0,
                        track_number  INTEGER DEFAULT 0,
                        disc_number   INTEGER DEFAULT 0,
                        year          INTEGER DEFAULT 0,
                        compilation   INTEGER DEFAULT 0,
                        dir           TEXT    DEFAULT '',
                        track_total   INTEGER DEFAULT 0,
                        disc_total    INTEGER DEFAULT 0,
                        modified_at   REAL    DEFAULT 0,
                        added_at      REAL    DEFAULT 0
                    );
                    CREATE INDEX IF NOT EXISTS idx_artist ON tracks(artist);
                    CREATE INDEX IF NOT EXISTS idx_album  ON tracks(album);
                    CREATE INDEX IF NOT EXISTS idx_genre  ON tracks(genre);
                    CREATE INDEX IF NOT EXISTS idx_album_group
                        ON tracks(album_artist, album, disc_number, track_number);
                    CREATE INDEX IF NOT EXISTS idx_key ON tracks(key);
                    CREATE TABLE IF NOT EXISTS art_cache (
                        key           TEXT PRIMARY KEY,
                        source_path   TEXT NOT NULL,
                        source_mtime  REAL NOT NULL,
                        thumb_file    TEXT NOT NULL
                    );
                    CREATE TABLE IF NOT EXISTS playlists (
                        key  TEXT PRIMARY KEY,
                        path TEXT NOT NULL
                    );
                    CREATE TABLE IF NOT EXISTS meta (
                        name  TEXT PRIMARY KEY,
                        value TEXT
                    );
                """)
                # Older databases predate the compilation column. Add it,
                # and clear modified_at so the next scan actually re-reads
                # the files: without that every track looks unchanged and
                # the new column would stay empty forever.
                have = {r["name"] for r in con.execute("PRAGMA table_info(tracks)")}
                if "dir" not in have:
                    con.execute("ALTER TABLE tracks ADD COLUMN dir TEXT DEFAULT ''")
                    con.execute("UPDATE tracks SET modified_at = 0")
                    log.info("library upgraded; a rescan will fill in the "
                             "folder column")
                if "compilation" not in have:
                    con.execute("ALTER TABLE tracks "
                                "ADD COLUMN compilation INTEGER DEFAULT 0")
                    con.execute("UPDATE tracks SET modified_at = 0")
                    log.info("library upgraded; a rescan will fill in the "
                             "compilation flag")
                if "track_total" not in have:
                    con.execute("ALTER TABLE tracks "
                                "ADD COLUMN track_total INTEGER DEFAULT 0")
                    con.execute("ALTER TABLE tracks "
                                "ADD COLUMN disc_total INTEGER DEFAULT 0")
                    con.execute("UPDATE tracks SET modified_at = 0")
                    log.info("library upgraded; a rescan will fill in the "
                             "track and disc totals")
                if "title_sort" not in have:
                    con.execute("ALTER TABLE tracks "
                                "ADD COLUMN title_sort TEXT DEFAULT ''")
                    con.execute("ALTER TABLE tracks "
                                "ADD COLUMN artist_sort TEXT DEFAULT ''")
                    con.execute("ALTER TABLE tracks "
                                "ADD COLUMN album_sort TEXT DEFAULT ''")
                    con.execute("ALTER TABLE tracks "
                                "ADD COLUMN album_artist_sort TEXT DEFAULT ''")
                    con.execute("UPDATE tracks SET modified_at = 0")
                    log.info("library upgraded; a rescan will fill in "
                             "sort-name tags")
                # Not tied to a column, since this fix (an MP3 whose real
                # length was misread from a missing/wrong VBR header -
                # see scanner.py's read_metadata) only changes what value
                # gets computed for the existing duration column, not the
                # schema itself. A file already indexed with an unchanged
                # mtime is otherwise never re-read at all (see
                # _scan_directory below), so without this a rescan would
                # never touch, let alone fix, a library that predates the
                # fix - confirmed directly: the exact bug report that led
                # to this migration. PRAGMA user_version is SQLite's own
                # built-in slot for exactly this, a version marker
                # independent of the schema, since there is no column
                # whose presence could be checked instead.
                if con.execute("PRAGMA user_version").fetchone()[0] < 1:
                    con.execute("UPDATE tracks SET modified_at = 0")
                    con.execute("PRAGMA user_version = 1")
                    log.info("library upgraded; a rescan will correct any "
                             "MP3 whose length was misread from a "
                             "missing/wrong VBR header")
                # Indexes are created after the column checks above, not in
                # the schema script: on an existing table the CREATE TABLE is
                # skipped, so an index naming a newly added column would fail
                # and abort the whole script before the migration ran.
                con.execute("CREATE INDEX IF NOT EXISTS idx_dir ON tracks(dir)")
                # art_cache predates source_key. Backfilled in Python since
                # pathutil.key() (normcase + abspath) isn't expressible in
                # SQL, and there are only ever as many rows as albums, not
                # tracks.
                have_art = {r["name"] for r in
                            con.execute("PRAGMA table_info(art_cache)")}
                if "source_key" not in have_art:
                    con.execute(
                        "ALTER TABLE art_cache ADD COLUMN source_key "
                        "TEXT DEFAULT ''")
                    rows = list(con.execute(
                        "SELECT key, source_path FROM art_cache"))
                    for row in rows:
                        try:
                            skey = pathutil.key(row["source_path"])
                        except Exception:
                            skey = ""
                        con.execute(
                            "UPDATE art_cache SET source_key = ? "
                            "WHERE key = ?", (skey, row["key"]))
                    log.info("art cache upgraded; backfilled source_key "
                             "for %d existing entries", len(rows))
                con.execute("CREATE INDEX IF NOT EXISTS idx_art_cache_source_key "
                            "ON art_cache(source_key)")
                # What the Playlists tab shows comes from here, so it never
                # has to open a playlist file over the network to draw the
                # list. -1 means not known yet.
                have_pl = {r["name"] for r in
                           con.execute("PRAGMA table_info(playlists)")}
                for col, decl in (("mtime", "REAL DEFAULT 0"),
                                  ("size", "INTEGER DEFAULT -1"),
                                  ("entries", "INTEGER DEFAULT -1")):
                    if col not in have_pl:
                        con.execute(f"ALTER TABLE playlists ADD COLUMN {col} {decl}")
                con.commit()
            except Exception:
                log.exception("could not open the library database")
            finally:
                con.close()

    # ---- roots ---------------------------------------------------------

    def get_roots(self) -> list:
        with self._lock:
            con = self._connect()
            try:
                return [r["path"] for r in con.execute(
                    "SELECT path FROM roots ORDER BY path COLLATE NOCASE")]
            finally:
                con.close()

    def add_root(self, path) -> bool:
        folder = pathutil.absolute(path)
        with self._lock:
            con = self._connect()
            try:
                con.execute("INSERT OR REPLACE INTO roots(key, path) VALUES (?,?)",
                            (pathutil.key(folder), folder))
                con.commit()
                return True
            except Exception:
                log.exception("could not add library root %s", folder)
                return False
            finally:
                con.close()

    def remove_root(self, path) -> int:
        """Forget a root and every track underneath it."""
        folder = pathutil.absolute(path)
        with self._lock:
            con = self._connect()
            try:
                con.execute("DELETE FROM roots WHERE key = ?",
                            (pathutil.key(folder),))
                cur = con.execute(
                    "DELETE FROM tracks WHERE key LIKE ? ESCAPE '\\'",
                    (_like_prefix(folder),))
                con.execute(
                    "DELETE FROM playlists WHERE key LIKE ? ESCAPE '\\'",
                    (_like_prefix(folder),))
                # Cached covers whose source file lived under this root
                # are now pointing at nothing this library still indexes.
                # Best-effort: a thumbnail file that fails to delete just
                # becomes an orphan on disk, which is harmless, so this
                # never blocks the root/track removal that must succeed.
                try:
                    pattern = _like_prefix(folder)
                    stale = con.execute(
                        "SELECT thumb_file FROM art_cache "
                        "WHERE source_key LIKE ? ESCAPE '\\'",
                        (pattern,)).fetchall()
                    con.execute(
                        "DELETE FROM art_cache WHERE source_key LIKE ? "
                        "ESCAPE '\\'", (pattern,))
                    for row in stale:
                        try:
                            (config.ART_CACHE_DIR / row["thumb_file"]).unlink()
                        except OSError:
                            pass
                except Exception:
                    log.exception("could not purge cached art for root %s",
                                  folder)
                con.commit()
                return cur.rowcount or 0
            except Exception:
                log.exception("could not remove library root %s", folder)
                return 0
            finally:
                con.close()

    # ---- scanning ------------------------------------------------------

    def cancel(self) -> None:
        self._cancel.set()

    def _walk_dirs(self, root: str):
        """Yield one folder at a time as (folder, audio files, playlists).

        A folder at a time rather than the whole tree first: a large
        collection can take minutes to walk, and nothing should have to
        wait for the end of that before it appears. Playlist files are
        picked up on the same pass, since the folder has already been
        listed.
        """
        stack = [root]
        while stack:
            if self._cancel.is_set():
                return
            folder = stack.pop()
            try:
                entries = sorted(os.scandir(folder), key=lambda e: e.name.lower())
            except OSError:
                continue
            subdirs, files, lists = [], [], []
            for entry in entries:
                try:
                    if entry.is_dir(follow_symlinks=False):
                        subdirs.append(entry.path)
                        continue
                    ext = os.path.splitext(entry.name)[1].lower()
                    if ext in config.AUDIO_EXTENSIONS:
                        files.append(pathutil.absolute(entry.path))
                    elif ext in playlist_files.EXTENSIONS:
                        # Free on Windows: the folder listing already
                        # carries each file's size and date.
                        st = entry.stat(follow_symlinks=False)
                        lists.append((pathutil.absolute(entry.path),
                                      st.st_mtime, st.st_size))
                except OSError:
                    continue
            stack.extend(reversed(subdirs))
            if files or lists:
                yield pathutil.absolute(folder), files, lists

    def _scan_directory(self, folder, files, pool) -> dict:
        """Index one folder and commit it, so its albums appear right away.

        The database lock is taken only for the reads and writes, never
        across the tag reading: holding it for a whole scan blocked every
        query behind it, which on a large collection meant a library that
        looked frozen for minutes.
        """
        dkey = pathutil.key(folder)
        with self._lock:
            con = self._connect()
            try:
                known = {r["key"]: float(r["modified_at"] or 0.0)
                         for r in con.execute(
                             "SELECT key, modified_at FROM tracks WHERE dir = ?",
                             (dkey,))}
            finally:
                con.close()

        keys_by_path = {path: pathutil.key(path) for path in files}
        seen = set(keys_by_path.values())

        todo = []
        for path, mtime in pool.map(_stat_job, files):
            if self._cancel.is_set():
                break
            if mtime is None:
                continue
            key = keys_by_path[path]
            if key in known and abs(known[key] - mtime) < 1e-4:
                continue
            todo.append((path, key, mtime))

        rows = []
        if todo and not self._cancel.is_set():
            now = time.time()
            for path, key, mtime, meta in pool.map(_read_job, todo):
                if self._cancel.is_set():
                    break
                rows.append((
                    path, key,
                    meta.get("title", "") or Path(path).stem,
                    meta.get("artist", ""), meta.get("album", ""),
                    meta.get("album_artist", "") or meta.get("artist", ""),
                    meta.get("genre", ""),
                    float(meta.get("length", 0.0) or 0.0),
                    int(meta.get("track_number", 0) or 0),
                    int(meta.get("disc_number", 0) or 0),
                    int(meta.get("year", 0) or 0),
                    int(meta.get("compilation", 0) or 0),
                    dkey, int(meta.get("track_total", 0) or 0),
                    int(meta.get("disc_total", 0) or 0),
                    float(mtime or 0.0), now,
                    meta.get("title_sort", ""), meta.get("artist_sort", ""),
                    meta.get("album_sort", ""), meta.get("album_artist_sort", ""),
                ))

        stale = [k for k in known if k not in seen]
        if rows or stale:
            with self._lock:
                con = self._connect()
                try:
                    for i in range(0, len(rows), BATCH_SIZE):
                        con.executemany(_UPSERT, rows[i:i + BATCH_SIZE])
                    if stale:
                        con.executemany("DELETE FROM tracks WHERE key = ?",
                                        [(k,) for k in stale])
                    con.commit()
                except Exception:
                    log.exception("could not write folder %s", folder)
                finally:
                    con.close()
        return {"folder": folder, "scanned": len(files),
                "updated": len(rows), "removed": len(stale), "dir_key": dkey}

    def _prune_missing_dirs(self, root: str, visited: set) -> int:
        """Drop rows for folders under this root that no longer exist.

        Returns the number of tracks dropped, not folders: it is added to
        the removed count the status line reports, and reporting folders
        there made a vanished album look like one lost track.
        """
        with self._lock:
            con = self._connect()
            try:
                have = [r["dir"] for r in con.execute(
                    "SELECT DISTINCT dir FROM tracks WHERE key LIKE ? ESCAPE '\\'",
                    (_like_prefix(root),))]
                gone = [d for d in have if d and d not in visited]
                if not gone:
                    return 0
                dropped = 0
                for d in gone:
                    cur = con.execute("DELETE FROM tracks WHERE dir = ?", (d,))
                    dropped += cur.rowcount or 0
                con.commit()
                return dropped
            except Exception:
                log.exception("could not prune folders under %s", root)
                return 0
            finally:
                con.close()

    def scan_root(self, root, progress=None) -> dict:
        """Index one folder tree, committing each folder as it finishes.

        Nothing is held back until the end: a folder's tracks are queryable
        as soon as that folder is written, so albums appear steadily rather
        than all at once after a long wait.
        """
        folder = pathutil.absolute(root)
        self._cancel.clear()
        totals = {"root": folder, "scanned": 0, "updated": 0, "removed": 0,
                  "folders": 0, "cancelled": False}
        visited = set()
        lists_seen = set()

        with ThreadPoolExecutor(max_workers=SCAN_WORKERS,
                                thread_name_prefix="elysian-library") as pool:
            for directory, files, lists in self._walk_dirs(folder):
                if self._cancel.is_set():
                    break
                if lists:
                    self._note_playlists(lists)
                    lists_seen.update(pathutil.key(p) for p, _, _ in lists)
                if not files:
                    continue
                result = self._scan_directory(directory, files, pool)
                visited.add(result["dir_key"])
                totals["scanned"] += result["scanned"]
                totals["updated"] += result["updated"]
                totals["removed"] += result["removed"]
                totals["folders"] += 1
                if progress:
                    progress(dict(totals), directory)

        if not self._cancel.is_set():
            totals["removed"] += self._prune_missing_dirs(folder, visited)
            self._prune_playlists(folder, lists_seen)
        totals["cancelled"] = self._cancel.is_set()
        return totals

    def rescan_all(self, progress=None) -> dict:
        total = {"roots": 0, "scanned": 0, "updated": 0, "removed": 0,
                 "cancelled": False}
        for root in self.get_roots():
            result = self.scan_root(root, progress)
            total["roots"] += 1
            for field in ("scanned", "updated", "removed"):
                total[field] += result[field]
            if result["cancelled"]:
                total["cancelled"] = True
                break
        if not total["cancelled"]:
            # Every folder was walked, so every playlist has been seen.
            self._mark_playlists_searched()
        return total

    # ---- playlist files ------------------------------------------------

    def _playlist_known(self) -> dict:
        """key -> (mtime, size, entries) for every recorded playlist."""
        rows = self._rows("SELECT key, mtime, size, entries FROM playlists")
        return {r["key"]: (float(r["mtime"] or 0), int(r["size"] if r["size"] is not None else -1),
                           int(r["entries"] if r["entries"] is not None else -1))
                for r in rows}

    @staticmethod
    def _entry_count(path, mtime, size, known) -> int:
        """How many entries a playlist has, reading the file only when its
        size or date differ from what was recorded."""
        had = known.get(pathutil.key(path))
        if had and had[2] >= 0 and had[1] == size and abs(had[0] - mtime) < 1e-4:
            return had[2]
        try:
            return playlist_files.count(path)
        except OSError:
            return -1

    def _note_playlists(self, items, known=None) -> None:
        """Record playlists as (path, mtime, size), counting the ones that
        are new or changed."""
        known = self._playlist_known() if known is None else known
        rows = [(pathutil.key(p), pathutil.absolute(p), float(m), int(z),
                 self._entry_count(p, m, z, known)) for p, m, z in items]
        self._write_playlist_rows(rows)

    def _write_playlist_rows(self, rows) -> None:
        with self._lock:
            con = self._connect()
            try:
                con.executemany(
                    "INSERT OR REPLACE INTO playlists(key, path, mtime, size, entries) "
                    "VALUES (?,?,?,?,?)", rows)
                con.commit()
            except Exception:
                log.exception("could not record playlists")
            finally:
                con.close()

    def set_playlist_info(self, path, mtime, size, entries) -> None:
        """Record a playlist the app has just written, whose count it knows."""
        self._write_playlist_rows([(pathutil.key(path), pathutil.absolute(path),
                                    float(mtime), int(size), int(entries))])

    def _prune_playlists(self, root: str, seen: set) -> None:
        """Forget playlists under this root that the walk did not find."""
        with self._lock:
            con = self._connect()
            try:
                have = [r["key"] for r in con.execute(
                    "SELECT key FROM playlists WHERE key LIKE ? ESCAPE '\\'",
                    (_like_prefix(root),))]
                gone = [k for k in have if k not in seen]
                if gone:
                    con.executemany("DELETE FROM playlists WHERE key = ?",
                                    [(k,) for k in gone])
                    con.commit()
            except Exception:
                log.exception("could not prune playlists under %s", root)
            finally:
                con.close()

    def playlist_rows(self) -> list:
        """Every recorded playlist with its size, date and entry count.

        A local query only: this is what the Playlists tab draws from.
        """
        try:
            return self._rows("SELECT path, mtime, size, entries FROM playlists")
        except Exception:
            log.exception("could not list playlists")
            return []

    def playlist_paths(self) -> list:
        return [r["path"] for r in self.playlist_rows()]

    def forget_playlist(self, path) -> None:
        with self._lock:
            con = self._connect()
            try:
                con.execute("DELETE FROM playlists WHERE key = ?",
                            (pathutil.key(path),))
                con.commit()
            except Exception:
                log.exception("could not forget playlist %s", path)
            finally:
                con.close()

    def playlists_searched(self) -> bool:
        """Whether the library folders have ever been searched for playlists.

        A library indexed before playlists were picked up has none recorded,
        and nothing would find them short of a full rescan.
        """
        try:
            rows = self._rows("SELECT value FROM meta WHERE name = 'playlists'")
        except Exception:
            return False
        return bool(rows) and rows[0]["value"] == "1"

    def _mark_playlists_searched(self) -> None:
        with self._lock:
            con = self._connect()
            try:
                con.execute("INSERT OR REPLACE INTO meta(name, value) "
                            "VALUES ('playlists', '1')")
                con.commit()
            except Exception:
                log.exception("could not record the playlist search")
            finally:
                con.close()

    def stop_finding(self) -> None:
        self._find_stop.set()

    @staticmethod
    def _list_for_playlists(folder):
        """One folder's subfolders and playlist files, or None if it could
        not be listed."""
        subdirs, lists = [], []
        try:
            with os.scandir(folder) as it:
                for entry in it:
                    try:
                        if entry.is_dir(follow_symlinks=False):
                            subdirs.append(entry.path)
                        elif playlist_files.is_playlist(entry.name):
                            st = entry.stat(follow_symlinks=False)
                            lists.append((pathutil.absolute(entry.path),
                                          st.st_mtime, st.st_size))
                    except OSError:
                        continue
        except OSError:
            return None
        return subdirs, lists

    def find_playlists(self, progress=None) -> int:
        """Walk every library folder for playlist files only.

        Used once, for a library indexed before playlists were recorded.
        Reads no tags and lists FIND_WORKERS folders at a time, since on a
        share almost all of a walk is waiting on round trips. Playlists are
        recorded as they turn up, and progress() is called each time some
        are, so they can be shown before the walk ends.
        """
        found = 0
        complete = True
        known = self._playlist_known()
        pool = ThreadPoolExecutor(max_workers=FIND_WORKERS,
                                  thread_name_prefix="elysian-find")
        try:
            for root in self.get_roots():
                root = pathutil.absolute(root)
                seen = set()
                reachable = True
                first = pool.submit(self._list_for_playlists, root)
                pending = {first}
                while pending and not self._find_stop.is_set():
                    done, pending = wait(pending, timeout=0.5,
                                         return_when=FIRST_COMPLETED)
                    for fut in done:
                        listed = fut.result()
                        if listed is None:
                            if fut is first:
                                reachable = False
                            continue
                        subdirs, lists = listed
                        pending.update(pool.submit(self._list_for_playlists, d)
                                       for d in subdirs)
                        if lists:
                            self._note_playlists(lists, known)
                            seen.update(pathutil.key(p) for p, _, _ in lists)
                            found += len(lists)
                            if progress:
                                progress()
                if self._find_stop.is_set():
                    return found
                # A library folder that could not be reached at all (a share
                # that is offline) says nothing about what it holds, so its
                # playlists are kept rather than forgotten.
                if reachable:
                    self._prune_playlists(root, seen)
                else:
                    complete = False
        finally:
            pool.shutdown(wait=False, cancel_futures=True)
        if complete:
            self._mark_playlists_searched()
        return found

    # ---- queries -------------------------------------------------------

    def _rows(self, sql, args=()) -> list:
        # No self._lock: this only ever opens its own fresh connection,
        # never one shared across threads, and WAL mode (see _connect)
        # exists specifically so reads can run alongside each other and
        # alongside an active write. Serializing every read through one
        # Python-level lock defeated that - four concurrent startup
        # queries (albums/artists/genres/songs) were forced to run one
        # at a time regardless, so whichever one happened to be
        # scheduled last paid for the other three's combined time before
        # it could even start, which is what made an individually fast
        # query (genres) sometimes feel slow.
        con = self._connect()
        try:
            return [dict(r) for r in con.execute(sql, args)]
        except Exception:
            log.exception("library query failed")
            return []
        finally:
            con.close()

    def summary(self) -> dict:
        rows = self._rows(f"""
            SELECT COUNT(*) AS tracks,
                   COUNT(DISTINCT {_EFFECTIVE_ARTIST}) AS artists,
                   COUNT(DISTINCT {_EFFECTIVE_ALBUM} || char(31) || ({_GROUP_ARTIST})) AS albums,
                   COUNT(DISTINCT NULLIF(genre,'')) AS genres,
                   COALESCE(SUM(duration),0) AS duration
            FROM tracks
        """)
        data = rows[0] if rows else {"tracks": 0, "artists": 0, "albums": 0,
                                     "genres": 0, "duration": 0.0}
        data["roots"] = self.get_roots()
        return data

    def _match(self, needle, fields):
        """SQL fragment and arguments restricting rows to a search.

        Each view searches its own subject: the albums tab matches album
        and artist names, and songs match titles. Matching titles in the
        album tab meant a search for a song silently changed what the album
        grid meant.
        """
        text = (needle or "").strip()
        if not text:
            return "", []
        like = "%" + _escape_like(text) + "%"
        clause = "(" + " OR ".join(
            f"{f} LIKE ? ESCAPE '\\'" for f in fields) + ")"
        return clause, [like] * len(fields)

    def albums(self, needle="") -> list:
        """One row per album, whatever its tracks say about the artist.

        The album is the unit here; the artist view already separates by
        band. Grouping by band as well split a compilation into one card
        per contributing artist whenever the album artist tag was missing.

        A compilation is grouped by _GROUP_ARTIST rather than by counting
        how many artists share a title: two unrelated single-artist albums
        that happen to be called "Greatest Hits" are not the same release,
        and merging them on title alone put their tracks in one card,
        interleaved.

        Grouping is case insensitive, or a tagger that wrote NEVERMIND on
        one track and Nevermind on the rest would produce two albums.
        Ordering is done in Python rather than SQL so it can ignore leading
        punctuation, or prefer an explicit sort tag over the display name
        entirely; see sort_key and _effective_sort.
        """
        clause, args = self._match(needle, ("album", "album_artist", "artist"))
        where = f"WHERE {clause}" if clause else ""
        rows = self._rows(f"""
            SELECT MIN({_EFFECTIVE_ALBUM}) AS album,
                   {_GROUP_ARTIST} AS album_artist,
                   MIN(NULLIF(album_sort,'')) AS album_sort_tag,
                   MIN({_ARTIST_SORT_TAG}) AS artist_sort_tag,
                   MIN(NULLIF(year,0)) AS year,
                   COUNT(*)      AS tracks,
                   COALESCE(SUM(duration),0) AS duration
            FROM tracks
            {where}
            GROUP BY {_EFFECTIVE_ALBUM} COLLATE NOCASE, {_GROUP_ARTIST} COLLATE NOCASE
        """, tuple(args))
        for row in rows:
            row["compilation"] = row["album_artist"] == "Various Artists"

        # Bands first, alphabetically then by year, with compilations after
        # them. An album with no year sorts to the end of its band's run.
        # A "Various Artists" compilation has no artist sort tag of its own
        # to fall back to - it is a synthetic placeholder, not a real
        # tagged name - so it keeps the plain "" it always has, which is
        # fine: compilations are already ordered by the primary key above,
        # not by this one.
        #
        # The year keys are forced to a constant for a compilation rather
        # than left to apply as they do for a band: year makes sense for
        # ordering one band's own discography chronologically, but a shelf
        # of unrelated Various Artists compilations has no such thing as
        # "chronological order" between one release and the next, and
        # sorting them by year first meant two compilations with adjacent
        # years landed nowhere near each other alphabetically - forcing
        # both to tie here is what actually makes the album name (the
        # last key) the real differentiator, rather than only a tiebreaker
        # for whichever compilations happened to share a year.
        rows.sort(key=lambda r: (
            1 if r["compilation"] else 0,
            "" if r["compilation"] else
                _effective_sort(r["artist_sort_tag"], r["album_artist"]),
            0 if r["compilation"] else (1 if not r["year"] else 0),
            0 if r["compilation"] else (r["year"] or 0),
            _effective_sort(r["album_sort_tag"], r["album"]),
        ))
        for row in rows:
            row.pop("album_sort_tag", None)
            row.pop("artist_sort_tag", None)
        return rows

    def artists(self, needle="") -> list:
        clause, args = self._match(needle, ("album_artist", "artist"))
        where = f"WHERE {clause}" if clause else ""
        rows = self._rows(f"""
            SELECT MIN(COALESCE(NULLIF(album_artist,''), NULLIF(artist,''), 'Unknown Artist')) AS artist,
                   MIN({_ARTIST_SORT_TAG}) AS artist_sort_tag,
                   COUNT(*)  AS tracks,
                   COUNT(DISTINCT COALESCE(NULLIF(album,''), 'Unknown Album')
                                  COLLATE NOCASE) AS albums,
                   COALESCE(SUM(duration),0) AS duration
            FROM tracks
            {where}
            GROUP BY COALESCE(NULLIF(album_artist,''), NULLIF(artist,''), 'Unknown Artist') COLLATE NOCASE
        """, tuple(args))
        rows.sort(key=lambda r: _effective_sort(r["artist_sort_tag"], r["artist"]))
        for row in rows:
            row.pop("artist_sort_tag", None)
        return rows

    def genres(self, needle="") -> list:
        clause, args = self._match(needle, ("genre",))
        where = "AND " + clause if clause else ""
        rows = self._rows(f"""
            SELECT MIN(genre) AS genre, COUNT(*) AS tracks,
                   COALESCE(SUM(duration),0) AS duration
            FROM tracks
            WHERE COALESCE(genre,'') <> '' {where}
            GROUP BY genre COLLATE NOCASE
        """, tuple(args))
        rows.sort(key=lambda r: sort_key(r["genre"]))
        return rows

    def songs(self, needle="", limit=50000) -> list:
        """Individual tracks, grouped by album the way artists and genres are.

        Songs is the only browse surface that can run into many thousands
        of visible rows. While filtering, returning a sensible slice
        quickly matters more than proving how many matches exist, since
        each settled keystroke rebuilds the frontend list from scratch -
        unfiltered Songs keeps the large backstop, filtered Songs uses a
        much smaller working cap.
        """
        # Titles only. Matching the album name as well returned every track
        # on an album whose title happened to contain the search, which is
        # what the albums tab is for; here the rows are songs, so the
        # search should be too.
        text = (needle or "").strip()
        clause, args = self._match(text, ("title",))
        where = f"WHERE {clause}" if clause else ""
        effective_limit = 1500 if text else int(limit)
        rows = self._rows(f"""
            SELECT path, title, artist, album, album_artist, genre,
                   duration, track_number, disc_number, year,
                   title_sort, album_sort, {_ARTIST_SORT_TAG} AS artist_sort_tag
            FROM tracks
            {where}
            ORDER BY CASE WHEN COALESCE(album,'') = '' THEN 1 ELSE 0 END,
                     COALESCE(NULLIF(album_artist,''), NULLIF(artist,''), 'Unknown Artist') COLLATE NOCASE,
                     year, album COLLATE NOCASE, {_TRACK_ORDER}
            LIMIT ?
        """, tuple(args) + (effective_limit + 1,))
        truncated = len(rows) > effective_limit
        if truncated:
            rows = rows[:effective_limit]
        # Re-sorted here so leading punctuation is ignored, which SQL
        # collation cannot do, and so an explicit sort tag can override the
        # display name entirely, same as albums()/artists(); within an
        # album the SQL order is kept. Tracks with no album tag collect at
        # the very end rather than after each artist's records, where they
        # were scattered down the length of the list. Everything else
        # keeps album order.
        rows.sort(key=lambda r: (
            1 if not (r["album"] or "").strip() else 0,
            _effective_sort(r["artist_sort_tag"], r["album_artist"] or r["artist"]),
            r["year"] or 0,
            _effective_sort(r["album_sort"], r["album"]),
            max(r["disc_number"] or 1, 1),
            r["track_number"] or 0,
            _effective_sort(r["title_sort"], r["title"]),
        ))
        for row in rows:
            row["truncated"] = truncated
            row.pop("artist_sort_tag", None)
        return rows

    def album_key_for_path(self, path: str):
        """The (album, album_artist) grouping for one indexed file.

        Uses the exact same _EFFECTIVE_ALBUM/_GROUP_ARTIST expressions as
        album_paths and the grid's own album grouping, so a track looked up
        this way lands on the identical cache key as its album's card -
        never a per-file or per-folder key. Returns None for a path the
        library has not indexed (e.g. a file played from outside any
        library root), so callers can fall back to a direct per-file read.
        """
        sql = (f"SELECT {_EFFECTIVE_ALBUM} AS album, {_GROUP_ARTIST} AS album_artist "
               "FROM tracks WHERE key = ? LIMIT 1")
        rows = self._rows(sql, (pathutil.key(path),))
        if not rows:
            return None
        return rows[0]["album"], rows[0]["album_artist"]

    def get_art_cache_entry(self, key: str):
        """The persisted cache row for one album, or None.

        Returns a dict with source_path, source_mtime, thumb_file, so a
        caller can stat source_path and decide whether the cached
        thumbnail is still valid without touching the audio file itself.
        """
        rows = self._rows(
            "SELECT source_path, source_mtime, thumb_file "
            "FROM art_cache WHERE key = ?", (key,))
        return dict(rows[0]) if rows else None

    def set_art_cache_entry(self, key: str, source_path: str,
                             source_mtime: float, thumb_file: str) -> None:
        """Persist which file supplied an album's cover, and when.

        source_path is whichever file actually supplied the image - the
        audio file itself if the art was embedded, or the specific cover
        image file if it came from the folder - never just "the folder",
        so a re-tagged track or a swapped cover image is each detected by
        checking the one file that actually matters for that album.
        """
        try:
            with self._lock:
                con = self._connect()
                try:
                    con.execute(
                        "INSERT INTO art_cache (key, source_path, "
                        "source_mtime, thumb_file, source_key) "
                        "VALUES (?, ?, ?, ?, ?) "
                        "ON CONFLICT(key) DO UPDATE SET "
                        "source_path=excluded.source_path, "
                        "source_mtime=excluded.source_mtime, "
                        "thumb_file=excluded.thumb_file, "
                        "source_key=excluded.source_key",
                        (key, source_path, source_mtime, thumb_file,
                         pathutil.key(source_path)))
                    con.commit()
                finally:
                    con.close()
        except Exception:
            log.exception("could not persist art cache entry for %s", key)

    def album_paths(self, album: str, album_artist: str = "") -> list:
        """Candidate files for an album's cover, best first.

        Ordered by disc and track so the first one tried is the opening
        track, which is the most likely to carry the artwork. Filtered
        the same way album_tracks is, so a cover lookup for one card
        cannot pull an image from a different, same-titled album.
        """
        sql = ("SELECT path FROM tracks WHERE "
               f"{_EFFECTIVE_ALBUM} = ? COLLATE NOCASE")
        args = [album or "Unknown Album"]
        if album_artist:
            sql += f" AND ({_GROUP_ARTIST}) = ? COLLATE NOCASE"
            args.append(album_artist)
        sql += f" ORDER BY {_TRACK_ORDER} LIMIT 25"
        return [r["path"] for r in self._rows(sql, tuple(args))]

    def album_tracks(self, album: str, album_artist: str = "") -> list:
        """Every track on the card identified by (album, album_artist).

        The filter matches _GROUP_ARTIST, not the raw album_artist
        column: a plain equality check would miss a compilation's
        tracks, most of which do not literally say "Various Artists",
        and would pull a different same-titled artist's album into this
        one otherwise. album_artist is optional only for callers that
        genuinely want every track under a title regardless of card;
        every caller in this codebase supplies it, since it always has
        the value albums() produced.
        """
        sql = f"""
            SELECT path, title, artist, album, album_artist, genre,
                   duration, track_number, disc_number, year
            FROM tracks
            WHERE {_EFFECTIVE_ALBUM} = ? COLLATE NOCASE
        """
        args = [album or "Unknown Album"]
        if album_artist:
            sql += f" AND ({_GROUP_ARTIST}) = ? COLLATE NOCASE"
            args.append(album_artist)
        sql += f" ORDER BY {_TRACK_ORDER}"
        return self._rows(sql, tuple(args))

    def artist_tracks(self, artist: str) -> list:
        # Tracks with no album tag sort last rather than first. Their year
        # is usually 0 too, so plain "ORDER BY year, album" would put the
        # loose files above the actual records.
        return self._rows(f"""
            SELECT path, title, artist, album, album_artist, genre,
                   duration, track_number, disc_number, year
            FROM tracks
            WHERE {_EFFECTIVE_ARTIST} = ? COLLATE NOCASE
            ORDER BY CASE WHEN COALESCE(album,'') = '' THEN 1 ELSE 0 END,
                     year, album COLLATE NOCASE, {_TRACK_ORDER}
        """, (artist,))

    def genre_tracks(self, genre: str) -> list:
        # Grouped by artist then album, with untagged files last within each
        # artist, so the view reads as records rather than a loose pile.
        return self._rows(f"""
            SELECT path, title, artist, album, album_artist, genre,
                   duration, track_number, disc_number, year
            FROM tracks
            WHERE genre = ? COLLATE NOCASE
            ORDER BY {_EFFECTIVE_ARTIST} COLLATE NOCASE,
                     CASE WHEN COALESCE(album,'') = '' THEN 1 ELSE 0 END,
                     year, album COLLATE NOCASE, {_TRACK_ORDER}
        """, (genre,))

    def search(self, needle: str, limit: int = 500) -> list:
        like = "%" + needle.replace("\\", "\\\\").replace("%", "\\%") \
                          .replace("_", "\\_") + "%"
        return self._rows(f"""
            SELECT path, title, artist, album, album_artist, genre,
                   duration, track_number, disc_number, year
            FROM tracks
            WHERE title LIKE ? ESCAPE '\\' OR artist LIKE ? ESCAPE '\\'
               OR album LIKE ? ESCAPE '\\' OR album_artist LIKE ? ESCAPE '\\'
            ORDER BY artist COLLATE NOCASE, album COLLATE NOCASE,
                     {_TRACK_ORDER}
            LIMIT ?
        """, (like, like, like, like, int(limit)))

    # ---- the part the playlist uses -------------------------------------

    def lookup_one(self, path):
        """Tags for one file, or None if the library has not seen it.

        Called from the playlist scanner's own threads, so it must stay
        cheap and must never raise.
        """
        try:
            found = self.lookup([path])
        except Exception:
            return None
        return found.get(path)

    def lookup(self, paths) -> dict:
        """Tags for files already indexed, keyed by the path asked for.

        This is why the library pays for itself beyond browsing: a track the
        library has seen needs no tag read at all, however slow the share it
        lives on, and however far it is from what is on screen.
        """
        wanted = {pathutil.key(p): p for p in paths if p}
        if not wanted:
            return {}
        found = {}
        keys = list(wanted)
        with self._lock:
            con = self._connect()
            try:
                for i in range(0, len(keys), 400):
                    chunk = keys[i:i + 400]
                    sql = ("SELECT key, title, artist, album, album_artist, "
                           "genre, duration, track_number, disc_number, year "
                           "FROM tracks WHERE key IN (%s)"
                           % ",".join("?" * len(chunk)))
                    for row in con.execute(sql, chunk):
                        found[wanted[row["key"]]] = {
                            "title": row["title"] or "",
                            "artist": row["artist"] or "",
                            "album": row["album"] or "",
                            "album_artist": row["album_artist"] or "",
                            "genre": row["genre"] or "",
                            "length": float(row["duration"] or 0.0),
                            "track_number": int(row["track_number"] or 0),
                            "disc_number": int(row["disc_number"] or 0),
                            "year": int(row["year"] or 0),
                        }
            except Exception:
                log.exception("library lookup failed")
            finally:
                con.close()
        return found

    # ---- the tag editor uses these --------------------------------------

    #: The fields the editor can show or change. Defined once in
    #: scanner.py and shared with tag_editor.py, so the editor payload,
    #: the mixed-value aggregation, and the writer's idea of "what is
    #: editable" cannot quietly drift apart from each other.
    EDITABLE_FIELDS = EDITABLE_TRACK_FIELDS

    def tracks_by_paths(self, paths) -> list:
        """Current indexed rows for exact files, in the order asked for.

        Missing from the index entirely (should not happen: every path this
        is called with came from something the library itself rendered) is
        simply absent from the result rather than an error.
        """
        wanted = [p for p in dict.fromkeys(paths) if p]
        if not wanted:
            return []
        by_key = {pathutil.key(p): p for p in wanted}
        found = {}
        with self._lock:
            con = self._connect()
            try:
                keys = list(by_key)
                for i in range(0, len(keys), 400):
                    chunk = keys[i:i + 400]
                    sql = ("SELECT key, path, title, artist, album, "
                           "album_artist, genre, duration, track_number, "
                           "track_total, disc_number, disc_total, year, "
                           "compilation FROM tracks WHERE key IN (%s)"
                           % ",".join("?" * len(chunk)))
                    for row in con.execute(sql, chunk):
                        d = dict(row)
                        d["path"] = by_key[row["key"]]
                        d.pop("key", None)
                        found[d["path"]] = d
            except Exception:
                log.exception("library tracks_by_paths failed")
            finally:
                con.close()
        return [found[p] for p in wanted if p in found]

    def _read_fresh(self, paths) -> dict:
        """Read exact files once. Returns {path: fresh_row_dict}.

        Shared by edit_payload and refresh_paths so a file is only ever
        opened once for either purpose: reading it to populate the editor
        and reading it to reindex after a save are the same operation on
        the same file, and used to happen twice for no reason whenever
        edit_payload called refresh_paths afterward. fresh_row_dict carries
        everything either caller needs - key and dir for the database
        write, the editable fields for the form - so this is the only
        place that has to know both.
        """
        fresh = {}
        for path in paths:
            try:
                meta = read_metadata(path)
                mtime = os.path.getmtime(path)
            except OSError:
                continue
            except Exception:
                log.exception("could not read %s", path)
                continue
            fresh[path] = {
                "path": path, "key": pathutil.key(path),
                "dir": pathutil.key(os.path.dirname(path)),
                "modified_at": float(mtime or 0.0),
                "title": meta.get("title", "") or Path(path).stem,
                "artist": meta.get("artist", ""), "album": meta.get("album", ""),
                "album_artist": (meta.get("album_artist", "")
                                or meta.get("artist", "")),
                "genre": meta.get("genre", ""),
                "duration": float(meta.get("length", 0.0) or 0.0),
                "track_number": int(meta.get("track_number", 0) or 0),
                "track_total": int(meta.get("track_total", 0) or 0),
                "disc_number": int(meta.get("disc_number", 0) or 0),
                "disc_total": int(meta.get("disc_total", 0) or 0),
                "year": int(meta.get("year", 0) or 0),
                "compilation": int(meta.get("compilation", 0) or 0),
                "title_sort": meta.get("title_sort", ""),
                "artist_sort": meta.get("artist_sort", ""),
                "album_sort": meta.get("album_sort", ""),
                "album_artist_sort": meta.get("album_artist_sort", ""),
            }
        return fresh

    def _write_changed(self, fresh_by_path) -> int:
        """Upsert already-read rows, skipping any that already match.

        Takes rows _read_fresh already produced rather than reading paths
        itself, so the compare-before-write optimization and the
        single-read guarantee both hold no matter which caller reaches
        this: neither has to read a file to find out whether the other
        already did.
        """
        if not fresh_by_path:
            return 0
        by_key = {row["key"]: path for path, row in fresh_by_path.items()}
        current = {}
        with self._lock:
            con = self._connect()
            try:
                keys = list(by_key)
                for i in range(0, len(keys), 400):
                    chunk = keys[i:i + 400]
                    sql = ("SELECT key, title, artist, album, album_artist, "
                           "genre, duration, track_number, track_total, "
                           "disc_number, disc_total, year, compilation, "
                           "modified_at, title_sort, artist_sort, "
                           "album_sort, album_artist_sort "
                           "FROM tracks WHERE key IN (%s)"
                           % ",".join("?" * len(chunk)))
                    for row in con.execute(sql, chunk):
                        current[by_key[row["key"]]] = dict(row)
            except Exception:
                log.exception("could not read the current rows to compare")
            finally:
                con.close()

        now = time.time()
        rows = []
        for path, fresh in fresh_by_path.items():
            existing = current.get(path)
            if existing is not None:
                same_mtime = abs(float(existing.get("modified_at") or 0.0)
                                 - fresh["modified_at"]) < 1e-4
                same_tags = all(
                    (abs(existing.get(f, 0.0) - fresh[f]) < 1e-3
                     if f == "duration" else existing.get(f) == fresh[f])
                    for f in ("title", "artist", "album", "album_artist",
                             "genre", "duration", "track_number", "track_total",
                             "disc_number", "disc_total", "year", "compilation",
                             "title_sort", "artist_sort", "album_sort",
                             "album_artist_sort"))
                if same_mtime and same_tags:
                    continue   # index already matches the file exactly
            rows.append((
                fresh["path"], fresh["key"], fresh["title"], fresh["artist"],
                fresh["album"], fresh["album_artist"], fresh["genre"],
                fresh["duration"], fresh["track_number"], fresh["disc_number"],
                fresh["year"], fresh["compilation"], fresh["dir"],
                fresh["track_total"], fresh["disc_total"],
                fresh["modified_at"], now,
                fresh["title_sort"], fresh["artist_sort"],
                fresh["album_sort"], fresh["album_artist_sort"],
            ))
        if not rows:
            return 0
        with self._lock:
            con = self._connect()
            try:
                for i in range(0, len(rows), BATCH_SIZE):
                    con.executemany(_UPSERT, rows[i:i + BATCH_SIZE])
                con.commit()
            except Exception:
                log.exception("could not write refreshed tags to the index")
                return 0
            finally:
                con.close()
        return len(rows)

    def edit_payload(self, paths) -> dict:
        """Build the editor's form from the files themselves, not the index.

        The index can be a scan behind on purpose: rescanning is not free,
        so an unchanged file is never reopened until something about it
        actually changes. That is the right trade-off for browsing, but
        wrong for an editor, which has to show what the file actually
        holds right now, not what the last scan happened to see. A schema
        upgrade that resets a field until the next rescan is exactly the
        gap that would otherwise leak into this form.

        Reading here also refreshes the index for these exact paths as a
        side effect, so a file looked at through the editor is no longer
        the stale one anywhere else in the library either, whether or not
        anything about it is actually changed and saved. The read that
        builds the form and the read that would otherwise happen again to
        refresh the index are the same read, done once.
        """
        clean = [str(p) for p in dict.fromkeys(paths) if p]
        if not clean:
            return {"count": 0, "paths": [], "data": {}, "mixed": {}}

        fresh = self._read_fresh(clean)

        try:
            self._write_changed(fresh)
        except Exception:
            log.exception("could not refresh the index after reading for "
                          "the editor")

        rows = list(fresh.values())
        data, mixed = {}, {}
        for field in self.EDITABLE_FIELDS:
            values = {row.get(field) for row in rows}
            if len(values) <= 1:
                data[field] = next(iter(values),
                                   "" if field in _TEXT_EDIT_FIELDS else 0)
            else:
                data[field] = "" if field in _TEXT_EDIT_FIELDS else 0
                mixed[field] = True
        return {
            "count": len(rows),
            "paths": [row["path"] for row in rows],
            "data": data,
            "mixed": mixed,
        }

    def refresh_paths(self, paths) -> int:
        """Re-read exact files from disk, and write back only what changed.

        Used right after a tag write. Reading and the compare-before-write
        skip both live in _read_fresh and _write_changed now, shared with
        edit_payload, so this is just their sequence for a plain path list.
        """
        clean = [str(p) for p in dict.fromkeys(paths) if p]
        if not clean:
            return 0
        return self._write_changed(self._read_fresh(clean))
