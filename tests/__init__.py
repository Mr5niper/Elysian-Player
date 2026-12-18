"""Tests for Elysian Player. Run from the repo root:

    .venv\\Scripts\\python.exe -m unittest discover -s tests -t .

Imported before any test module, so this runs before anything in elysian
sets up logging: the app logs to ~/.elysian_player/player.log, and the
tests that simulate failed tag writes would otherwise fill the real log
with failures that never happened.
"""
import logging

from elysian import logs

logs._configured = True
_root = logging.getLogger("elysian")
_root.propagate = False
_root.addHandler(logging.NullHandler())
