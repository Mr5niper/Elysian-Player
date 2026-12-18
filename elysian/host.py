"""Window host.

Creates the frameless pywebview window, wires the DOM drop event (which is how
real file paths reach Python, since the browser alone exposes only
filenames), and
handles a path passed on the command line so double-clicking an audio file in
Explorer opens it here.
"""
import os
import re
import sys
import json

import webview
from webview.dom import DOMEventHandler

from pathlib import Path

from . import config, single_instance
from . import paths as pathutil
from .api import Api

from .logs import get as _get_logger

log = _get_logger("host")


WEB_DIR = "elysian/web"

# Matches exactly what index.html's own inline script expects to find and
# replace - see its /*ELYSIAN_THEME_COLOR*/ comment markers.
_THEME_TOKEN_START = "/*ELYSIAN_THEME_COLOR*/"
_THEME_TOKEN_END = "/*END_ELYSIAN_THEME_COLOR*/"


def _static_index_path() -> Path:
    base = getattr(sys, "_MEIPASS", None)
    if base:
        candidate = Path(base) / WEB_DIR / "index.html"
        if candidate.is_file():
            return candidate
    return Path(__file__).resolve().parent / "web" / "index.html"


def _index_path(theme_color: str | None = None) -> str:
    """Where to point the window's url at.

    Ordinarily just the plain static file. But that file opens in
    style.css's own hardcoded default accent color for an instant before
    JavaScript, running only once the window and the bridge to Python
    both exist, gets a chance to apply the color actually saved - a
    visible flash of the wrong color on every single launch. index.html
    carries its own early inline script that applies the real color
    before anything paints, specifically to avoid that, but it needs
    that color baked into the page text itself to do it - there is no
    bridge call it could make that would be fast enough, since the
    entire point is running before the window (and so the bridge) is
    even up.
    A sibling copy with that color spliced in is written fresh next to
    the original on every launch - cheap, and always exactly matches
    whatever Api.initial_theme_color() currently returns. Writing next
    to the original, rather than to some other directory, is what keeps
    index.html's own relative references to style.css and js/
    working unchanged.
    """
    original = _static_index_path()
    if not theme_color or not re.fullmatch(r"#[0-9a-fA-F]{6}", theme_color):
        return str(original)
    try:
        html = original.read_text(encoding="utf-8")
        start = html.index(_THEME_TOKEN_START)
        end = html.index(_THEME_TOKEN_END, start) + len(_THEME_TOKEN_END)
        html = (html[:start] + _THEME_TOKEN_START
                + json.dumps(theme_color) + _THEME_TOKEN_END
                + html[end:])
        boot_path = original.with_name("index.boot.html")
        boot_path.write_text(html, encoding="utf-8")
        return str(boot_path)
    except Exception:
        log.warning("could not bake the saved theme color into the boot "
                    "page; opening with the default color for this one "
                    "launch instead", exc_info=True)
        return str(original)


def _argv_paths() -> list[str]:
    """Audio files handed to us by Explorer via file association."""
    found = []
    for arg in sys.argv[1:]:
        if arg.startswith("-"):
            continue
        candidate = Path(arg)
        if candidate.suffix.lower() in config.AUDIO_EXTENSIONS \
                and candidate.is_file():
            # absolute, not resolved: keep the case the user sees, and do not
            # follow symlinks over a share
            found.append(pathutil.absolute(candidate))
    return found


def _raise_to_front(window) -> None:
    """Bring the player forward, not just flash its taskbar button.

    restore() and show() ask politely, and Windows refuses when the calling
    process does not own the foreground: the button flashes and the window
    stays where it was. Briefly attaching to the foreground window's input
    queue makes this thread count as part of it, which is what lets
    SetForegroundWindow succeed. The launching copy has already released
    the foreground; see single_instance._allow_foreground.
    """
    try:
        window.restore()
        window.show()
    except Exception:
        log.debug("could not restore the window", exc_info=True)
    if sys.platform != "win32":
        return
    try:
        import ctypes
        from ctypes import wintypes

        u = ctypes.WinDLL("user32", use_last_error=True)
        k = ctypes.WinDLL("kernel32", use_last_error=True)
        u.FindWindowW.argtypes = [wintypes.LPCWSTR, wintypes.LPCWSTR]
        u.FindWindowW.restype = wintypes.HWND
        u.GetForegroundWindow.restype = wintypes.HWND
        u.GetWindowThreadProcessId.argtypes = [wintypes.HWND,
                                               ctypes.POINTER(wintypes.DWORD)]
        u.GetWindowThreadProcessId.restype = wintypes.DWORD
        u.AttachThreadInput.argtypes = [wintypes.DWORD, wintypes.DWORD,
                                        wintypes.BOOL]
        u.AttachThreadInput.restype = wintypes.BOOL
        u.SetForegroundWindow.argtypes = [wintypes.HWND]
        u.SetForegroundWindow.restype = wintypes.BOOL
        u.BringWindowToTop.argtypes = [wintypes.HWND]
        u.BringWindowToTop.restype = wintypes.BOOL
        u.ShowWindow.argtypes = [wintypes.HWND, ctypes.c_int]
        u.ShowWindow.restype = wintypes.BOOL
        u.IsIconic.argtypes = [wintypes.HWND]
        u.IsIconic.restype = wintypes.BOOL
        k.GetCurrentThreadId.restype = wintypes.DWORD

        SW_RESTORE = 9
        hwnd = u.FindWindowW(None, config.APP_NAME)
        if not hwnd:
            return
        if u.IsIconic(hwnd):
            u.ShowWindow(hwnd, SW_RESTORE)
        fg = u.GetForegroundWindow()
        target = u.GetWindowThreadProcessId(fg, None) if fg else 0
        mine = k.GetCurrentThreadId()
        attached = bool(target and target != mine
                        and u.AttachThreadInput(target, mine, True))
        try:
            u.BringWindowToTop(hwnd)
            u.SetForegroundWindow(hwnd)
        finally:
            if attached:
                u.AttachThreadInput(target, mine, False)
    except Exception:
        log.debug("could not bring the window forward", exc_info=True)


def run() -> int:
    log.info("Elysian Player %s starting", config.APP_VERSION)
    # If a copy is already running, hand it the file and exit rather than
    # opening a second player.
    lock = single_instance.try_acquire()
    if lock is None:
        # A copy is already running: hand it whatever was opened, or
        # nothing at all, and let it raise its own window. Launching the
        # exe again should bring that one forward, never open a second.
        if single_instance.hand_off(_argv_paths()):
            return 0
        log.warning("another copy is running but would not answer; "
                    "starting anyway")

    api = Api()
    api._assert_bridge_surface()

    webview.settings["ALLOW_DOWNLOADS"] = False
    webview.settings["OPEN_EXTERNAL_LINKS_IN_BROWSER"] = True
    webview.settings["OPEN_DEVTOOLS_IN_DEBUG"] = False

    window = webview.create_window(
        title=config.APP_NAME,
        url=_index_path(api.initial_theme_color()),
        js_api=api,
        width=config.WINDOW_WIDTH,
        height=config.WINDOW_HEIGHT,
        min_size=(config.MIN_WIDTH, config.MIN_HEIGHT),
        frameless=True,
        easy_drag=False,
        background_color="#131316",
        text_select=False,
        confirm_close=False,
    )
    api.attach(window)

    def on_drop(event):
        """pywebview attaches pywebviewFullPath to each dropped file.

        Only the drop is handled here. Highlighting during the drag is done
        entirely in JavaScript. Routing every dragover across the bridge to
        toggle a CSS class made the overlay strobe.

        On WebView2 the event arriving here is not pywebview's serialized
        DragEvent: js/dragdrop.js stops the drop before pywebview's own listener and
        posts only the file names (plus the File objects for the paths),
        because serializing the event copied the whole DOM and stalled drops
        for seconds while a track played. files[].name and
        pywebviewFullPath are all this reads, and both are still there.
        """
        try:
            files = (event.get("dataTransfer") or {}).get("files") or []
            paths = [f.get("pywebviewFullPath") for f in files]
            paths = [p for p in paths if p]
            if paths:
                api.ingest(paths)
        except Exception:
            log.exception("file drop failed")

    def bind(win):
        try:
            doc = win.dom.document
            doc.events.drop += DOMEventHandler(on_drop, False, False)
        except Exception:
            log.error("could not bind the drop handler; dragging files onto "
                      "the window will not work", exc_info=True)

        if lock is not None:
            def incoming(paths):
                # Api owns add-and-play on its worker thread; no id comes
                # back and none is needed.
                api.open_paths(paths)
                # Launching with no file should still surface the window
                # rather than appear to do nothing.
                _raise_to_front(win)
            single_instance.serve(lock, incoming)

        api.boot()
        opened = _argv_paths()
        if opened:
            # Queued behind the restore_session command boot just posted, so
            # the session is in place before the opened file plays.
            api.open_paths(opened)

    # Keep the toggle honest when the window is maximised by other means:
    # Win+Up, a title bar double-click, or the OS restoring the session.
    window.events.maximized += lambda: api.set_maximized(True)
    window.events.restored += lambda: api.set_maximized(False)
    window.events.closing += lambda: api.close()

    icon = config.resource_path("icon.ico")
    start_kwargs = {"func": bind, "args": window}
    if Path(icon).is_file():
        start_kwargs["icon"] = icon

    def _start(kwargs):
        webview.start(**kwargs)

    if os.environ.get("ELYSIAN_DEBUG"):
        start_kwargs["debug"] = True
        webview.settings["OPEN_DEVTOOLS_IN_DEBUG"] = True

    try:
        _start(start_kwargs)
    except Exception:
        # Never let a decorative failure such as an icon the platform cannot
        # load stop the player from opening.
        log.warning("startup failed; retrying without the window icon",
                    exc_info=True)
        start_kwargs.pop("icon", None)
        _start(start_kwargs)
    api.close()
    return 0
