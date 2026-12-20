"""Audio playback on miniaudio, fed from memory.

Each track is read into memory in full before it plays, and decoded from
there a little at a time as the sound device asks for it. Nothing touches
the disk or the network while a track is playing, so a slow read on a
network share can no longer starve the audio and make it stall.

The next track can be handed over ahead of time with set_next(). It is
read and opened in the background, and when the current track's audio
runs out the next one's audio follows in the same device callback, with
no gap. That needs both tracks at the same sample rate; when they differ
(or the next one is not ready yet) the current one simply ends, and the
caller starts the next one itself, as before.

Position is estimated from what has been handed to the device, less what
is still waiting in its buffer, so the progress bar and visualizer follow
what is heard rather than what was decoded.
"""

import os
import threading
import time

from ..logs import get as _get_logger

log = _get_logger("playback")

# The device asks for audio this often, and keeps this many of those
# chunks queued. The callback runs Python, so it needs the interpreter
# lock in time; a larger queue rides out other threads holding it for a
# while, at the cost of a little latency, which pause and seek avoid by
# restarting the device.
PERIOD_MS = 60
PERIODS = 4
LATENCY_S = PERIOD_MS * PERIODS / 1000.0

CHANNELS = 2
FRAME_BYTES = 2 * CHANNELS          # 16-bit stereo


class PlaybackError(RuntimeError):
    pass


class _Track:
    """One file in memory and an open decoder over it."""

    def __init__(self, ma, path: str, data: bytes, token=None):
        self.path = path
        self.token = token
        self.data = data            # the decoder reads from this; keep it
        ffi, lib = ma.ffi, ma.lib
        self._ffi, self._lib = ffi, lib
        self.decoder = ffi.new("ma_decoder *")
        cfg = lib.ma_decoder_config_init(lib.ma_format_s16, CHANNELS, 0)
        result = lib.ma_decoder_init_memory(
            data, len(data), ffi.addressof(cfg), self.decoder)
        if result != lib.MA_SUCCESS:
            self.decoder = None
            raise PlaybackError(f"cannot decode this file (error {result})")
        self.rate = int(self.decoder.outputSampleRate)
        self.pos = 0                # frames read from the decoder so far
        self.total = _frame_count(ma, path, data)
        self._buf = None
        self._buf_frames = 0
        self._count = ffi.new("ma_uint64 *")

    def read(self, frames: int) -> bytes:
        if self.decoder is None or frames <= 0:
            return b""
        if frames > self._buf_frames:
            self._buf = self._ffi.new("int16_t[]", frames * CHANNELS)
            self._buf_frames = frames
        self._count[0] = 0
        self._lib.ma_decoder_read_pcm_frames(
            self.decoder, self._buf, frames, self._count)
        got = int(self._count[0])
        self.pos += got
        return bytes(self._ffi.buffer(self._buf, got * FRAME_BYTES))

    def seek(self, frame: int) -> None:
        if self.decoder is None:
            return
        frame = max(0, int(frame))
        if self.total:
            frame = min(frame, self.total)
        if self._lib.ma_decoder_seek_to_pcm_frame(self.decoder, frame) == self._lib.MA_SUCCESS:
            self.pos = frame

    def close(self) -> None:
        if self.decoder is not None:
            self._lib.ma_decoder_uninit(self.decoder)
            self.decoder = None


def _frame_count(ma, path: str, data: bytes) -> int:
    """Length in frames at the file's own rate, or 0 if unknown."""
    ext = os.path.splitext(path)[1].lower()
    readers = {
        ".mp3": ma.mp3_get_info, ".flac": ma.flac_get_info,
        ".ogg": ma.vorbis_get_info, ".wav": ma.wav_get_info,
    }
    order = [readers[ext]] if ext in readers else []
    order += [r for r in readers.values() if r not in order]
    for reader in order:
        try:
            return int(reader(data).num_frames)
        except Exception:
            continue
    return 0


def _read_file(path: str) -> bytes:
    # Python's open() handles any Windows path, including non-ASCII names
    # that C fopen() gets wrong, and one sequential read is the kindest
    # access pattern for a network share.
    with open(path, "rb") as fh:
        return fh.read()


class PlaybackEngine:
    def __init__(self):
        self._ma = None
        self._device = None
        self._device_rate = 0
        self._lock = threading.RLock()
        self._cur: _Track | None = None
        self._next: _Track | None = None
        self._next_path: str | None = None
        self._next_token = None
        self._next_gen = 0
        self._state = "stopped"         # stopped | playing | paused
        self._ended = False             # decoder ran out with nothing after
        self._volume = 0.8
        # Timing of the last chunk handed to the device: when it was
        # handed over and the current track's frame position at its end.
        self._cb_time = 0.0
        self._cb_end = 0
        # A gapless switch the caller has not picked up yet: the token of
        # the track that took over, when its first frame is heard, and
        # the frame the previous track ended on (for its position until
        # then).
        self._switch = None
        self._switches = []
        self.available = False
        self.error: str | None = None
        try:
            import miniaudio

            self._ma = miniaudio
            # Opening a device once proves there is one to play on.
            probe = miniaudio.PlaybackDevice(
                nchannels=CHANNELS, sample_rate=44100,
                buffersize_msec=PERIOD_MS, callback_periods=PERIODS,
                app_name="Elysian Player")
            probe.close()
            self.available = True
        except Exception as exc:
            self.error = f"{type(exc).__name__}: {exc}"

    # ---- state --------------------------------------------------------

    @property
    def path(self) -> str | None:
        with self._lock:
            if self._switch and time.perf_counter() < self._switch["heard_at"]:
                return self._switch["prev_path"]
            return self._cur.path if self._cur else None

    @property
    def playing(self) -> bool:
        return self._state == "playing" and not self.finished()

    @property
    def paused(self) -> bool:
        return self._state == "paused"

    @property
    def active(self) -> bool:
        """True while a track is loaded and has not been heard to its end."""
        with self._lock:
            if self._cur is None or self._state == "stopped":
                return False
            return not self._heard_to_end()

    @property
    def position(self) -> float:
        with self._lock:
            if self._cur is None or self._state == "stopped":
                return 0.0
            frames = self._heard_frames()
            rate = self._switch["prev_rate"] if self._in_switch() else self._cur.rate
            return max(0.0, frames / float(rate or 44100))

    @property
    def duration(self) -> float:
        with self._lock:
            if self._in_switch():
                sw = self._switch
                return sw["prev_total"] / float(sw["prev_rate"] or 44100)
            if self._cur is None or not self._cur.total:
                return 0.0
            return self._cur.total / float(self._cur.rate or 44100)

    @property
    def volume(self) -> float:
        return self._volume

    # ---- timing helpers (call with _lock held) --------------------------

    def _in_switch(self) -> bool:
        return bool(self._switch) and time.perf_counter() < self._switch["heard_at"]

    def _heard_frames(self) -> float:
        """Frames of the current track (or, mid-switch, the previous one)
        that have actually come out of the speakers by now."""
        if self._state != "playing":
            return self._cur.pos
        now = time.perf_counter()
        if self._in_switch():
            sw = self._switch
            return sw["prev_end"] - (sw["heard_at"] - now) * sw["prev_rate"]
        rate = self._cur.rate
        heard = self._cb_end - (self._cb_time + LATENCY_S - now) * rate
        return max(0.0, min(float(self._cb_end), heard))

    def _heard_to_end(self) -> bool:
        if not self._ended:
            return False
        if self._state != "playing":
            return True
        return time.perf_counter() >= self._cb_time + LATENCY_S

    # ---- device ---------------------------------------------------------

    def _generator(self):
        frames = yield b""
        while True:
            frames = yield self._fill(frames)

    def _fill(self, frames: int) -> bytes:
        silence_bytes = frames * FRAME_BYTES
        try:
            with self._lock:
                cur = self._cur
                if cur is None or self._state != "playing" or self._ended:
                    return bytes(silence_bytes)
                out = cur.read(frames)
                while len(out) < silence_bytes:
                    nxt = self._next
                    if nxt is not None and nxt.rate == self._device_rate:
                        # Gapless: the next track's audio carries straight on.
                        now = time.perf_counter()
                        offset = len(out) // FRAME_BYTES
                        self._switch = {
                            "token": nxt.token,
                            "prev_path": cur.path,
                            "prev_end": cur.pos,
                            "prev_rate": cur.rate,
                            "prev_total": cur.total or cur.pos,
                            "heard_at": now + LATENCY_S + offset / float(cur.rate),
                        }
                        self._switches.append(self._switch)
                        old = cur
                        self._cur = cur = nxt
                        self._next = None
                        self._next_path = None
                        self._next_token = None
                        old.close()
                        cur.seek(0)
                        out += cur.read((silence_bytes - len(out)) // FRAME_BYTES)
                        continue
                    self._ended = True
                    out += bytes(silence_bytes - len(out))
                    break
                self._cb_time = time.perf_counter()
                self._cb_end = cur.pos
                return out
        except Exception:
            log.exception("audio callback failed")
            return bytes(silence_bytes)

    def _ensure_device(self, rate: int) -> None:
        if self._device is not None and self._device_rate == rate:
            return
        self._close_device()
        self._device = self._ma.PlaybackDevice(
            output_format=self._ma.SampleFormat.SIGNED16,
            nchannels=CHANNELS, sample_rate=rate,
            buffersize_msec=PERIOD_MS, callback_periods=PERIODS,
            app_name="Elysian Player")
        self._device_rate = rate
        self._apply_volume()

    def _close_device(self) -> None:
        dev, self._device = self._device, None
        self._device_rate = 0
        if dev is not None:
            try:
                dev.close()
            except Exception:
                log.debug("closing the audio device raised", exc_info=True)

    def _start_device(self) -> None:
        dev = self._device
        if dev is None:
            return
        gen = self._generator()
        next(gen)
        dev.start(gen)

    def _stop_device(self) -> None:
        # Never with _lock held: stopping waits for the audio thread, which
        # may be inside _fill waiting for that same lock.
        dev = self._device
        if dev is not None:
            try:
                dev.stop()
            except Exception:
                log.debug("stopping the audio device raised", exc_info=True)

    def _apply_volume(self) -> None:
        dev = self._device
        if dev is None or dev._device is None:
            return
        # miniaudio applies this factor to everything it plays. The Python
        # binding does not wrap the setter, so write the float directly.
        ffi = self._ma.ffi
        ffi.cast("float *", ffi.addressof(dev._device, "masterVolumeFactor"))[0] = self._volume

    # ---- transport ----------------------------------------------------

    def _open(self, path: str, token=None) -> _Track:
        with self._lock:
            nxt = self._next
            if nxt is not None and nxt.path == path:
                # Already read and opened ahead of time: start instantly.
                self._next = None
                self._next_path = None
                self._next_token = None
                nxt.seek(0)
                return nxt
        try:
            data = _read_file(path)
        except OSError as exc:
            raise PlaybackError(str(exc)) from exc
        return _Track(self._ma, path, data, token)

    def load(self, path: str) -> None:
        self.play(path, paused=True)

    def play(self, path: str, start: float = 0.0, paused: bool = False) -> None:
        if not self.available:
            raise PlaybackError(self.error or "no audio device")
        track = self._open(path)
        self._stop_device()
        with self._lock:
            old = self._cur
            self._cur = track
            self._ended = False
            self._switch = None
            self._switches = []
            self._state = "paused" if paused else "playing"
            if start > 0:
                track.seek(start * track.rate)
            self._cb_time = time.perf_counter() - LATENCY_S
            self._cb_end = track.pos
        if old is not None and old is not track:
            old.close()
        try:
            self._ensure_device(track.rate)
            if not paused:
                self._start_device()
        except Exception as exc:
            with self._lock:
                self._state = "stopped"
            raise PlaybackError(str(exc)) from exc

    def pause(self) -> None:
        with self._lock:
            if self._state != "playing" or self._cur is None:
                return
            # Resume from what was heard, not from what was decoded ahead.
            heard = self._heard_frames()
            if self._in_switch():
                heard = 0
            self._switch = None
            self._state = "paused"
        self._stop_device()
        with self._lock:
            if self._cur is not None and not self._ended:
                self._cur.seek(heard)

    def resume(self) -> None:
        with self._lock:
            if self._state != "paused" or self._cur is None:
                return
            self._state = "playing"
            self._cb_time = time.perf_counter() - LATENCY_S
            self._cb_end = self._cur.pos
            rate = self._cur.rate
        self._ensure_device(rate)
        self._start_device()

    def toggle(self) -> None:
        if self.paused:
            self.resume()
        elif self.playing:
            self.pause()

    def stop(self) -> None:
        self._stop_device()
        with self._lock:
            old = self._cur
            self._cur = None
            self._state = "stopped"
            self._ended = False
            self._switch = None
            self._switches = []
        if old is not None:
            old.close()

    def release_file(self) -> None:
        """Stop and drop the current track.

        Tracks are held in memory, so no file is ever kept open; this only
        stops playback, which the tag editor relies on before it rewrites
        the playing file and plays it again from the same spot.
        """
        self.stop()

    def seek(self, seconds: float) -> None:
        with self._lock:
            cur = self._cur
            if cur is None or self._state == "stopped":
                return
            playing = self._state == "playing"
            rate = cur.rate
            limit = cur.total - int(0.05 * rate) if cur.total else None
        target = max(0.0, float(seconds)) * rate
        if limit is not None:
            target = min(target, max(0, limit))
        if playing:
            self._stop_device()
        with self._lock:
            if self._cur is not cur:
                return
            self._switch = None
            self._ended = False
            cur.seek(target)
            self._cb_time = time.perf_counter() - LATENCY_S
            self._cb_end = cur.pos
        if playing:
            self._start_device()

    def nudge(self, delta: float) -> None:
        if self.active:
            self.seek(self.position + delta)

    def set_volume(self, value: float) -> None:
        self._volume = max(0.0, min(1.0, float(value)))
        self._apply_volume()

    def finished(self) -> bool:
        """True once a loaded track has been heard to its end."""
        with self._lock:
            return self._cur is not None and self._state != "stopped" and self._heard_to_end()

    # ---- gapless -------------------------------------------------------

    def set_next(self, path: str | None, token=None) -> None:
        """What should follow the current track without a gap.

        Reading and opening happen on a background thread. Calling again
        with the same path is cheap; a different path (or None) replaces
        whatever was queued.
        """
        with self._lock:
            if path == self._next_path and token == self._next_token:
                return
            dropped = self._next
            self._next = None
            self._next_path = path
            self._next_token = token
            self._next_gen += 1
            gen = self._next_gen
        if dropped is not None:
            dropped.close()
        if not path:
            return

        def work():
            try:
                track = _Track(self._ma, path, _read_file(path), token)
            except Exception:
                log.warning("could not read ahead %s", path, exc_info=True)
                return
            with self._lock:
                if gen == self._next_gen:
                    self._next = track
                    return
            track.close()

        threading.Thread(target=work, name="elysian-readahead", daemon=True).start()

    def switch_pending(self) -> bool:
        """True between a gapless switch and its first frame being heard.
        The caller still thinks the previous track is playing then, so it
        should leave the read-ahead alone until it has caught up."""
        with self._lock:
            return bool(self._switches)

    def next_ready(self) -> bool:
        with self._lock:
            return self._next is not None

    def pop_switches(self) -> list:
        """Tokens of tracks that took over gaplessly and are now being
        heard, oldest first, each reported once."""
        with self._lock:
            now = time.perf_counter()
            done = [s for s in self._switches if now >= s["heard_at"]]
            self._switches = [s for s in self._switches if now < s["heard_at"]]
            if self._switch is not None and now >= self._switch["heard_at"]:
                self._switch = None
            return [s["token"] for s in done]

    def close(self) -> None:
        self.stop()
        self.set_next(None)
        self._close_device()
