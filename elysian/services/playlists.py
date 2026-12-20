"""Playlist files (.m3u and .m3u8) found in the library folders.

The Library's Playlists tab reads and rewrites these files directly. A
playlist is kept as a list of entries rather than a list of paths, because
a playlist can name a file that no longer exists or the same song twice,
and an editor that quietly dropped either would change the file just by
opening and saving it.

Paths are written relative to the playlist's own folder where possible, so
a playlist keeps working when the whole music folder moves or is reached
through a different drive letter.
"""
import os
import re
import tempfile
import threading
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from urllib.parse import unquote, urlparse

from .. import config
from .. import paths as pathutil
from ..logs import get as _get_logger

log = _get_logger("playlists")

EXTENSIONS = (".m3u", ".m3u8")

#: Where a new playlist goes, inside the first library folder.
FOLDER_NAME = "Playlists"

_EXTINF = re.compile(r"^#EXTINF:\s*(-?[\d.]+)\s*(?:[^,]*)?,(.*)$", re.IGNORECASE)
_BAD_NAME = re.compile(r'[<>:"/\\|?*\x00-\x1f]')

#: Folders listed at once when checking which entries still exist.
CHECK_WORKERS = 16

#: One writer at a time per process. Two quick edits from the page arrive
#: on separate bridge threads, and the second must not interleave with the
#: first's temporary file.
_write_lock = threading.Lock()


def is_playlist(name) -> bool:
    return os.path.splitext(str(name))[1].lower() in EXTENSIONS


def display_name(path) -> str:
    return os.path.splitext(os.path.basename(str(path)))[0]


def clean_name(name) -> str:
    """A name that is safe as a Windows file name, or "" if nothing is left."""
    s = _BAD_NAME.sub(" ", str(name or ""))
    s = re.sub(r"\s+", " ", s).strip().rstrip(". ")
    return s[:150]


def _decode(raw: bytes):
    """Text and the encoding it was read in.

    .m3u8 is UTF-8 by definition. A plain .m3u written by an older program
    is often in the Windows code page instead; decoding that as UTF-8 and
    ignoring errors silently dropped accented letters and turned the path
    into one that does not exist.
    """
    try:
        return raw.decode("utf-8-sig"), "utf-8"
    except UnicodeDecodeError:
        return raw.decode("cp1252", errors="replace"), "cp1252"


def _is_stream(s: str) -> bool:
    low = s.lower()
    return "://" in low and not low.startswith("file://")


def _from_file_url(s: str) -> str:
    parsed = urlparse(s)
    path = unquote(parsed.path or "")
    if parsed.netloc and parsed.netloc.lower() != "localhost":
        return "\\\\" + parsed.netloc + path.replace("/", "\\")
    if re.match(r"^/[A-Za-z]:", path):
        path = path[1:]
    return path


def read(path):
    """Parse a playlist file.

    Returns (entries, encoding). Each entry is a dict with path, title and
    duration from its #EXTINF line if there was one, missing, and stream
    for a web address, which is kept exactly as written.
    """
    raw = Path(path).read_bytes()
    text, encoding = _decode(raw)
    base = os.path.dirname(pathutil.absolute(path))
    entries = []
    info = None
    for line in text.splitlines():
        s = line.strip()
        if not s:
            continue
        if s.startswith("#"):
            m = _EXTINF.match(s)
            if m:
                try:
                    seconds = float(m.group(1))
                except ValueError:
                    seconds = 0.0
                info = (m.group(2).strip(), max(0.0, seconds))
            continue
        title, seconds = info if info else ("", 0.0)
        info = None
        if _is_stream(s):
            entries.append({"path": s, "title": title, "duration": seconds,
                            "missing": False, "stream": True})
            continue
        if s.lower().startswith("file://"):
            s = _from_file_url(s)
        s = s.replace("/", os.sep) if os.sep == "\\" else s
        full = s if os.path.isabs(s) else os.path.join(base, s)
        full = pathutil.absolute(full)
        entries.append({"path": full, "title": title, "duration": seconds,
                        "missing": False, "stream": False})
    mark_missing(entries)
    return entries, encoding


def _names_in(folder):
    try:
        with os.scandir(folder) as it:
            return {os.path.normcase(e.name) for e in it}
    except OSError:
        return None


def mark_missing(entries) -> None:
    """Set missing on every entry whose file does not exist.

    One folder listing per folder, several at once, rather than a check per
    entry: a playlist is mostly whole albums, so a few hundred songs sit in
    a few dozen folders, and on a share each check is a round trip. A folder
    that cannot be listed falls back to checking its entries one by one.
    """
    by_dir = {}
    for e in entries:
        if not e.get("stream"):
            by_dir.setdefault(os.path.dirname(e["path"]), []).append(e)
    if not by_dir:
        return
    folders = list(by_dir)
    workers = max(1, min(CHECK_WORKERS, len(folders)))
    with ThreadPoolExecutor(max_workers=workers,
                            thread_name_prefix="elysian-plcheck") as pool:
        listed = dict(zip(folders, pool.map(_names_in, folders)))
    for folder, group in by_dir.items():
        names = listed[folder]
        for e in group:
            if names is None:
                e["missing"] = not os.path.isfile(e["path"])
            else:
                e["missing"] = os.path.normcase(os.path.basename(e["path"])) not in names


def count(path) -> int:
    """How many entries a playlist names, without checking any of them.

    The list of playlists shows a count for each, and stat-ing every entry
    of every playlist over a network share just to draw that list would be
    far slower than reading the files themselves.
    """
    text, _ = _decode(Path(path).read_bytes())
    return sum(1 for line in text.splitlines()
               if line.strip() and not line.strip().startswith("#"))


def _entry_line(target: str, base: str) -> str:
    try:
        rel = os.path.relpath(target, base)
    except ValueError:
        # A different drive letter or share has no relative form.
        return target
    return rel.replace("\\", "/")


def write(path, entries, encoding="utf-8") -> None:
    """Replace a playlist file's contents with these entries.

    Written to a temporary file in the same folder and moved over the old
    one, so a failure part way never leaves a half-written playlist. A
    .m3u that was in the Windows code page stays in it when every name
    still fits; anything else is written as UTF-8.
    """
    path = pathutil.absolute(path)
    base = os.path.dirname(path)
    lines = ["#EXTM3U"]
    for e in entries:
        target = str(e.get("path") or "")
        if not target:
            continue
        title = str(e.get("title") or "").replace("\r", " ").replace("\n", " ")
        try:
            seconds = int(round(float(e.get("duration") or 0)))
        except (TypeError, ValueError):
            seconds = 0
        if title or seconds:
            lines.append(f"#EXTINF:{seconds if seconds > 0 else -1},{title}")
        lines.append(target if e.get("stream") else _entry_line(target, base))
    text = "\r\n".join(lines) + "\r\n"
    if path.lower().endswith(".m3u8") or encoding != "cp1252":
        data = text.encode("utf-8")
    else:
        try:
            data = text.encode("cp1252")
        except UnicodeEncodeError:
            data = text.encode("utf-8")
    with _write_lock:
        fd, tmp = tempfile.mkstemp(prefix=".elysian-", suffix=".tmp", dir=base)
        try:
            with os.fdopen(fd, "wb") as fh:
                fh.write(data)
            os.replace(tmp, path)
        except BaseException:
            try:
                os.unlink(tmp)
            except OSError:
                pass
            raise


def unique_path(folder, name, ext=".m3u8") -> str:
    """A path in folder for name that does not exist yet."""
    stem = clean_name(name) or "New Playlist"
    candidate = os.path.join(folder, stem + ext)
    n = 2
    while os.path.exists(candidate):
        candidate = os.path.join(folder, f"{stem} ({n}){ext}")
        n += 1
    return pathutil.absolute(candidate)


def trash(path) -> None:
    """Move a playlist file to the Recycle Bin, so a delete can be undone.

    A file on a network share has no Recycle Bin, and Windows deletes it
    outright there; the page asks before calling this either way.
    """
    path = pathutil.absolute(path)
    if os.name != "nt":
        os.remove(path)
        return
    import ctypes
    from ctypes import wintypes

    class SHFILEOPSTRUCTW(ctypes.Structure):
        _fields_ = [("hwnd", wintypes.HWND), ("wFunc", wintypes.UINT),
                    ("pFrom", wintypes.LPCWSTR), ("pTo", wintypes.LPCWSTR),
                    ("fFlags", ctypes.c_ushort), ("fAnyOperationsAborted", wintypes.BOOL),
                    ("hNameMappings", ctypes.c_void_p),
                    ("lpszProgressTitle", wintypes.LPCWSTR)]

    FO_DELETE = 3
    FOF_SILENT, FOF_NOCONFIRMATION, FOF_ALLOWUNDO, FOF_NOERRORUI = 0x4, 0x10, 0x40, 0x400
    op = SHFILEOPSTRUCTW()
    op.wFunc = FO_DELETE
    # The list of files ends with a second NUL, which a plain str cannot
    # carry through ctypes, so it goes in a buffer of its own.
    names = ctypes.create_unicode_buffer(path + "\0\0", len(path) + 2)
    op.pFrom = ctypes.cast(names, wintypes.LPCWSTR)
    op.fFlags = FOF_SILENT | FOF_NOCONFIRMATION | FOF_ALLOWUNDO | FOF_NOERRORUI
    result = ctypes.windll.shell32.SHFileOperationW(ctypes.byref(op))
    if result != 0 or op.fAnyOperationsAborted:
        raise OSError(f"could not delete {path} (code {result})")


def is_audio_path(path) -> bool:
    return os.path.splitext(str(path))[1].lower() in config.AUDIO_EXTENSIONS
