"""Tag writing, checked by reading back through the app's own reader."""
import base64
import os
import shutil
import tempfile
import unittest
from pathlib import Path

from elysian.services import tag_editor
from elysian.services.scanner import read_metadata

from tests import _audio

FORMATS = {
    "mp3": _audio.make_mp3,
    "wav": _audio.make_wav,
    "flac": _audio.make_flac,
    "ogg": _audio.make_ogg_vorbis,
}

ALL_FIELDS = {
    "title": "Song Title", "artist": "Some Artist", "album": "An Album",
    "album_artist": "Album Artist", "genre": "Rock",
    "track_number": 3, "track_total": 12, "disc_number": 1, "disc_total": 2,
    "year": 1994, "compilation": 1,
    "title_sort": "Title, Song", "artist_sort": "Artist, Some",
    "album_sort": "Album, An", "album_artist_sort": "Artist, Album",
}


class TagEditorTest(unittest.TestCase):
    def setUp(self):
        self.dir = Path(tempfile.mkdtemp(prefix="elysian-tests-"))
        self._real_backup_dir = tag_editor.BACKUP_DIR
        tag_editor.BACKUP_DIR = self.dir / "backups"

    def tearDown(self):
        tag_editor.BACKUP_DIR = self._real_backup_dir
        shutil.rmtree(self.dir, ignore_errors=True)

    def make(self, ext, name="track"):
        path = self.dir / f"{name}.{ext}"
        FORMATS[ext](path)
        return str(path)

    def write(self, path, changes):
        result = tag_editor.write_many([path], changes)
        self.assertEqual(result["failed"], 0, result)
        return read_metadata(path)

    def backups_left(self):
        d = tag_editor.BACKUP_DIR
        return sorted(os.listdir(d)) if d.exists() else []

    # ---- every field, every format -----------------------------------

    def test_every_field_round_trips(self):
        for ext in FORMATS:
            with self.subTest(ext=ext):
                meta = self.write(self.make(ext), ALL_FIELDS)
                for field, want in ALL_FIELDS.items():
                    self.assertEqual(meta[field], want, f"{ext} {field}")

    def test_untouched_fields_are_left_alone(self):
        for ext in FORMATS:
            with self.subTest(ext=ext):
                path = self.make(ext)
                self.write(path, ALL_FIELDS)
                meta = self.write(path, {"title": "New Title"})
                self.assertEqual(meta["title"], "New Title")
                for field, want in ALL_FIELDS.items():
                    if field != "title":
                        self.assertEqual(meta[field], want, f"{ext} {field}")

    def test_changing_only_the_number_keeps_the_total(self):
        for ext in FORMATS:
            with self.subTest(ext=ext):
                path = self.make(ext)
                self.write(path, {"track_number": 3, "track_total": 12})
                meta = self.write(path, {"track_number": 5})
                self.assertEqual((meta["track_number"], meta["track_total"]),
                                 (5, 12))

    def test_blank_clears_a_tag(self):
        for ext in FORMATS:
            with self.subTest(ext=ext):
                path = self.make(ext)
                self.write(path, {"genre": "Rock", "year": 1994})
                meta = self.write(path, {"genre": "", "year": 0})
                self.assertEqual((meta["genre"], meta["year"]), ("", 0))

    def test_cover_art_round_trips(self):
        for ext in FORMATS:
            with self.subTest(ext=ext):
                path = self.make(ext)
                result = tag_editor.write_art_many([path], _audio.FAKE_JPEG)
                self.assertEqual(result["failed"], 0, result)
                # Twice, so a stale first cover would show up as a second one.
                tag_editor.write_art_many([path], _audio.FAKE_JPEG)
                self.assertEqual(_covers(path), [_audio.FAKE_JPEG])

    # ---- ID3 version --------------------------------------------------

    def test_new_id3_tags_are_v23(self):
        for ext in ("mp3", "wav"):
            with self.subTest(ext=ext):
                path = self.make(ext)
                self.write(path, ALL_FIELDS)
                self.assertEqual(_id3_version(path), (2, 3, 0))

    def test_v23_file_stays_v23_and_keeps_its_sort_names(self):
        path = self.make("mp3")
        self.write(path, ALL_FIELDS)
        meta = self.write(path, {"title": "Changed"})
        self.assertEqual(_id3_version(path), (2, 3, 0))
        for field in ("title_sort", "artist_sort", "album_sort",
                      "album_artist_sort"):
            self.assertEqual(meta[field], ALL_FIELDS[field], field)

    def test_v24_file_stays_v24(self):
        from mutagen.id3 import TIT2, TPE1
        from mutagen.mp3 import MP3

        path = self.make("mp3")
        audio = MP3(path)
        audio.add_tags()
        # Two artists as two values: a v2.3 save would join them with "/".
        audio.tags.add(TPE1(encoding=3, text=["One", "Two"]))
        audio.tags.add(TIT2(encoding=3, text=["Before"]))
        audio.save(v2_version=4)

        self.write(path, {"title": "After"})
        self.assertEqual(_id3_version(path), (2, 4, 0))
        self.assertEqual(MP3(path).tags["TPE1"].text, ["One", "Two"])

    def test_art_write_keeps_the_id3_version(self):
        path = self.make("mp3")
        self.write(path, {"title": "x"})
        tag_editor.write_art_many([path], _audio.FAKE_JPEG)
        self.assertEqual(_id3_version(path), (2, 3, 0))

    # ---- the safety copy ------------------------------------------------

    def test_success_leaves_no_backup(self):
        path = self.make("mp3")
        self.write(path, ALL_FIELDS)
        tag_editor.write_art_many([path], _audio.FAKE_JPEG)
        self.assertEqual(self.backups_left(), [])

    def test_failed_write_restores_the_original(self):
        path = self.make("flac")
        self.write(path, ALL_FIELDS)
        before = Path(path).read_bytes()

        def half_written(p, changes):
            with open(p, "r+b") as fh:       # damage the file, then fail
                fh.truncate(10)
            raise OSError("simulated: network share dropped")

        real = tag_editor._write_vorbis
        tag_editor._write_vorbis = half_written
        try:
            result = tag_editor.write_many([path], {"title": "x"})
        finally:
            tag_editor._write_vorbis = real
        self.assertEqual(result["failed"], 1)
        self.assertEqual(Path(path).read_bytes(), before)
        self.assertEqual(self.backups_left(), [])

    def test_unreadable_result_is_rolled_back(self):
        path = self.make("mp3")
        self.write(path, {"title": "Kept"})
        before = Path(path).read_bytes()

        def garbage(p, changes):
            Path(p).write_bytes(b"not audio at all")

        real = tag_editor._write_id3_file
        tag_editor._write_id3_file = garbage
        try:
            result = tag_editor.write_many([path], {"title": "x"})
        finally:
            tag_editor._write_id3_file = real
        self.assertEqual(result["failed"], 1)
        self.assertEqual(Path(path).read_bytes(), before)
        self.assertEqual(read_metadata(path)["title"], "Kept")

    def test_no_backup_possible_still_writes(self):
        path = self.make("mp3")
        blocker = self.dir / "not-a-folder"
        blocker.write_text("a file where the backup folder should go")
        tag_editor.BACKUP_DIR = blocker
        meta = self.write(path, {"title": "Written anyway"})
        self.assertEqual(meta["title"], "Written anyway")


def _id3_version(path):
    from mutagen.id3 import ID3

    if path.endswith(".wav"):
        from mutagen.wave import WAVE

        return WAVE(path).tags.version
    return ID3(path).version


def _covers(path):
    if path.endswith(".flac"):
        from mutagen.flac import FLAC

        return [p.data for p in FLAC(path).pictures]
    if path.endswith(".ogg"):
        from mutagen.flac import Picture
        from mutagen.oggvorbis import OggVorbis

        return [Picture(base64.b64decode(v)).data
                for v in OggVorbis(path).get("metadata_block_picture", [])]
    if path.endswith(".wav"):
        from mutagen.wave import WAVE

        return [f.data for f in WAVE(path).tags.getall("APIC")]
    from mutagen.id3 import ID3

    return [f.data for f in ID3(path).getall("APIC")]


if __name__ == "__main__":
    unittest.main()
