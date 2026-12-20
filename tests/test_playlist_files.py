"""Playlist files in the library folders: reading, writing and discovery."""
import os
import shutil
import tempfile
import unittest
from pathlib import Path

from elysian.services import playlists as pf
from elysian.services.library import LibraryService


class PlaylistFileTest(unittest.TestCase):
    def setUp(self):
        self.dir = Path(tempfile.mkdtemp())
        self.music = self.dir / "Music"
        (self.music / "Alb").mkdir(parents=True)
        for name in ("one.mp3", "two.mp3", "caf\u00e9.mp3"):
            (self.music / "Alb" / name).write_bytes(b"")

    def tearDown(self):
        shutil.rmtree(self.dir, ignore_errors=True)

    def test_read_keeps_missing_duplicate_and_stream_entries(self):
        path = self.music / "mix.m3u8"
        path.write_text("#EXTM3U\n#EXTINF:61,Band - One\nAlb/one.mp3\n"
                        "Alb/one.mp3\ngone.mp3\nhttp://radio.example/live\n",
                        encoding="utf-8")
        entries, encoding = pf.read(path)
        self.assertEqual(encoding, "utf-8")
        self.assertEqual(len(entries), 4)
        self.assertEqual(entries[0]["title"], "Band - One")
        self.assertEqual(entries[0]["duration"], 61.0)
        self.assertEqual(entries[0]["path"], entries[1]["path"])
        self.assertTrue(entries[2]["missing"])
        self.assertTrue(entries[3]["stream"])
        self.assertEqual(entries[3]["path"], "http://radio.example/live")

    def test_code_page_playlist_round_trips(self):
        path = self.music / "old.m3u"
        path.write_bytes("Alb\\caf\u00e9.mp3\r\nAlb\\two.mp3\r\n".encode("cp1252"))
        entries, encoding = pf.read(path)
        self.assertEqual(encoding, "cp1252")
        self.assertFalse(entries[0]["missing"])
        pf.write(path, list(reversed(entries)), encoding)
        self.assertIn("caf\u00e9".encode("cp1252"), path.read_bytes())
        again, _ = pf.read(path)
        self.assertEqual([e["path"] for e in again],
                         [e["path"] for e in reversed(entries)])

    def test_write_is_relative_to_the_playlist_folder(self):
        folder = self.music / "Playlists"
        folder.mkdir()
        path = folder / "new.m3u8"
        target = str(self.music / "Alb" / "one.mp3")
        pf.write(path, [{"path": target, "title": "One", "duration": 3.4}])
        lines = path.read_text(encoding="utf-8").splitlines()
        self.assertEqual(lines, ["#EXTM3U", "#EXTINF:3,One", "../Alb/one.mp3"])

    def test_names(self):
        self.assertEqual(pf.clean_name('a:b/c?. '), "a b c")
        self.assertEqual(pf.clean_name("..."), "")
        first = pf.unique_path(str(self.music), "List")
        Path(first).write_text("")
        self.assertTrue(pf.unique_path(str(self.music), "List").endswith("List (2).m3u8"))

    def test_library_finds_and_forgets_playlists(self):
        (self.music / "a.m3u").write_text("Alb/one.mp3\n")
        (self.music / "Alb" / "b.m3u8").write_text("one.mp3\n")
        lib = LibraryService(self.dir / "lib.db")
        lib.add_root(str(self.music))
        self.assertFalse(lib.playlists_searched())
        self.assertEqual(lib.find_playlists(), 2)
        self.assertTrue(lib.playlists_searched())
        os.remove(self.music / "a.m3u")
        lib.scan_root(str(self.music))
        self.assertEqual([Path(p).name for p in lib.playlist_paths()], ["b.m3u8"])
        lib.remove_root(str(self.music))
        self.assertEqual(lib.playlist_paths(), [])


    def test_missing_is_checked_by_folder_listing_ignoring_case(self):
        entries = [{"path": str(self.music / "Alb" / "ONE.mp3"), "stream": False},
                   {"path": str(self.music / "Alb" / "nope.mp3"), "stream": False},
                   {"path": str(self.music / "Gone" / "x.mp3"), "stream": False},
                   {"path": "http://radio.example/live", "stream": True}]
        pf.mark_missing(entries)
        self.assertEqual([e.get("missing") for e in entries],
                         [False, True, True, None])

    def test_scan_records_counts_so_listing_reads_no_files(self):
        (self.music / "a.m3u").write_text("Alb/one.mp3\nAlb/two.mp3\n")
        lib = LibraryService(self.dir / "lib.db")
        lib.add_root(str(self.music))
        lib.rescan_all()
        rows = lib.playlist_rows()
        self.assertEqual([(Path(r["path"]).name, r["entries"]) for r in rows],
                         [("a.m3u", 2)])
        self.assertEqual(rows[0]["size"], (self.music / "a.m3u").stat().st_size)
        # A complete rescan counts as having searched for playlists.
        self.assertTrue(lib.playlists_searched())

    def test_search_keeps_playlists_of_an_unreachable_folder(self):
        (self.music / "a.m3u").write_text("Alb/one.mp3\n")
        lib = LibraryService(self.dir / "lib.db")
        lib.add_root(str(self.music))
        lib.find_playlists()
        moved = self.dir / "Elsewhere"
        self.music.rename(moved)
        lib.find_playlists()
        self.assertEqual(len(lib.playlist_paths()), 1)
        self.music = moved


if __name__ == "__main__":
    unittest.main()
