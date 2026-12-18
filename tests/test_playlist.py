"""The playlist model and drag-to-reorder."""
import unittest

from elysian.api import Api
from elysian.models.playlist import Playlist

NAMES = "ABCDE"


def build():
    pl = Playlist()
    pl.add_paths([f"C:/music/{n}.mp3" for n in NAMES])
    return pl


def order(pl):
    by_id = {pl.id_at(i): pl.by_id(pl.id_at(i)).path for i in range(len(pl))}
    return "".join(by_id[i].rsplit("/", 1)[1][0] for i in pl.ids)


def ids(pl):
    return {NAMES[i]: pl.id_at(i) for i in range(len(NAMES))}


class PlaylistTest(unittest.TestCase):
    def test_add_skips_paths_already_present(self):
        pl = build()
        added = pl.add_paths(["C:/music/A.mp3", "C:/music/F.mp3"])
        self.assertEqual(len(added), 1)
        self.assertEqual(len(pl), 6)

    def test_add_treats_path_spelling_as_the_same_file(self):
        pl = build()
        added = pl.add_paths(["c:\\MUSIC\\a.mp3"])
        self.assertEqual(added, [])

    def test_ids_survive_a_move(self):
        pl = build()
        before = ids(pl)
        pl.move(before["A"], None)
        for name, tid in before.items():
            self.assertEqual(pl.by_id(tid).path, f"C:/music/{name}.mp3")

    def test_move_before(self):
        cases = [("A", "E", "BCDAE"), ("E", "A", "EABCD"), ("B", "D", "ACBDE"),
                 ("D", "B", "ADBCE"), ("C", "C", "ABCDE")]
        for drag, target, want in cases:
            with self.subTest(drag=drag, target=target):
                pl = build()
                i = ids(pl)
                pl.move(i[drag], i[target])
                self.assertEqual(order(pl), want)

    def test_move_to_end(self):
        pl = build()
        pl.move(ids(pl)["B"], None)
        self.assertEqual(order(pl), "ACDEB")


class _ApiStub:
    """Just what Api._do_reorder touches."""

    def __init__(self):
        self._playlist = build()
        self._play_context = None

    def _bump(self):
        pass


class ReorderTest(unittest.TestCase):
    def reorder(self, drag, target, after):
        stub = _ApiStub()
        i = ids(stub._playlist)
        Api._do_reorder(stub, i[drag], i[target], after)
        return order(stub._playlist)

    def test_drop_on_a_row_lands_above_it(self):
        self.assertEqual(self.reorder("A", "E", False), "BCDAE")
        self.assertEqual(self.reorder("E", "A", False), "EABCD")

    def test_drop_after_the_last_row_reaches_the_end(self):
        self.assertEqual(self.reorder("A", "E", True), "BCDEA")
        self.assertEqual(self.reorder("C", "E", True), "ABDEC")

    def test_drop_the_last_row_after_itself_changes_nothing(self):
        self.assertEqual(self.reorder("E", "E", True), "ABCDE")

    def test_drop_after_a_middle_row(self):
        self.assertEqual(self.reorder("A", "C", True), "BCADE")


if __name__ == "__main__":
    unittest.main()
