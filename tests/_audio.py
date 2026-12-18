"""Tiny, valid audio files for the tests, built from scratch.

No encoder is needed and nothing binary is checked in: each builder writes
just enough of its container for mutagen to read, tag and save it. None of
them holds real audio, so they are not for playback or waveform tests.
"""
import struct
import wave


def make_wav(path, seconds=0.1):
    with wave.open(str(path), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(8000)
        w.writeframes(b"\x00\x00" * int(8000 * seconds))
    return path


def make_mp3(path, frames=40):
    """MPEG-1 Layer III, 128 kbps, 44.1 kHz, joint stereo: 417-byte frames
    of silence (all-zero side info and main data)."""
    header = bytes([0xFF, 0xFB, 0x90, 0x44])
    frame = header + b"\x00" * (417 - len(header))
    with open(path, "wb") as fh:
        fh.write(frame * frames)
    return path


def make_flac(path, samples=44100):
    """A STREAMINFO block and no audio frames, which mutagen accepts."""
    rate, channels, bits = 44100, 2, 16
    info = struct.pack(">HH", 4096, 4096)            # min/max block size
    info += b"\x00\x00\x00" + b"\x00\x00\x00"        # min/max frame size
    packed = (rate << 44) | ((channels - 1) << 41) | ((bits - 1) << 36) | samples
    info += packed.to_bytes(8, "big")
    info += b"\x00" * 16                             # MD5 of the audio
    assert len(info) == 34
    block_header = bytes([0x80 | 0]) + len(info).to_bytes(3, "big")  # last block
    with open(path, "wb") as fh:
        fh.write(b"fLaC" + block_header + info)
    return path


def make_ogg_vorbis(path, samples=44100):
    """Identification, comment and setup headers, then one empty audio
    page whose granule position sets the length."""
    from mutagen.ogg import OggPage

    ident = (b"\x01vorbis" + struct.pack("<IBIiii", 0, 2, 44100, 0, 128000, 0)
             + bytes([0xB8, 0x01]))
    vendor = b"tests"
    comment = (b"\x03vorbis" + struct.pack("<I", len(vendor)) + vendor
               + struct.pack("<I", 0) + b"\x01")
    setup = b"\x05vorbis" + b"\x00" * 32

    serial = 0x454C5953
    first = OggPage()
    first.serial, first.sequence, first.position = serial, 0, 0
    first.first = True
    first.packets = [ident]

    headers = OggPage()
    headers.serial, headers.sequence, headers.position = serial, 1, 0
    headers.packets = [comment, setup]

    audio = OggPage()
    audio.serial, audio.sequence, audio.position = serial, 2, samples
    audio.last = True
    audio.packets = [b"\x00"]

    with open(path, "wb") as fh:
        for page in (first, headers, audio):
            fh.write(page.write())
    return path


#: Stand-in cover art. The tag writer stores the bytes it is given without
#: decoding them, so this only needs to look like a JPEG and be recognisable
#: when read back.
FAKE_JPEG = b"\xff\xd8\xff\xe0" + b"elysian-test-cover" + b"\xff\xd9"
