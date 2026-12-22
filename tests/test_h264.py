"""The video sent to the browser, checked with real encoders. No PS5 needed."""
import sys
import unittest
from fractions import Fraction
from pathlib import Path

import av

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import h264

LINE = b"\x00\x00\x00\x01"


def encode(count=4, **options):
    encoder = av.CodecContext.create("libx264", "w")
    encoder.width, encoder.height, encoder.pix_fmt = 320, 180, "yuv420p"
    encoder.time_base = Fraction(1, 60)
    encoder.options = {"preset": "ultrafast", "tune": "zerolatency", "g": "600", **options}
    return [bytes(p) for _ in range(count) for p in encoder.encode(av.VideoFrame(320, 180, "yuv420p"))]


def units(sample):
    marks = list(h264.START.finditer(sample))
    ends = [m.start() for m in marks[1:]] + [len(sample)]
    return [sample[m.end():e] for m, e in zip(marks, ends)]


def pictures(samples):
    decoder = av.CodecContext.create("h264", "r")
    return [frame for sample in samples for frame in decoder.decode(av.Packet(sample))] + decoder.decode(None)


def without_vui(sps):
    """An SPS which promises nothing, the case that makes decoders hold pictures back."""
    real, found = h264._skip_vui, []
    h264._skip_vui = lambda r: found.append(r.at) or real(r)
    try:
        h264.in_order(sps)
    finally:
        h264._skip_vui = real
    bits = h264.Bits(sps[1:]).bits[:found[0] - 1] + "01"
    bits += "0" * (-len(bits) % 8)
    return sps[:1] + bytes(int(bits[i:i + 8], 2) for i in range(0, len(bits), 8))


class StreamTests(unittest.TestCase):
    def test_adds_the_promise_only_when_it_is_missing_and_still_decodes(self):
        for profile in ("baseline", "high"):
            with self.subTest(profile=profile):
                samples = encode(profile=profile)
                key = units(samples[0])
                sps = next(u for u in key if u[0] & 31 == h264.SPS)
                self.assertEqual(h264.in_order(sps), sps)  # x264 already promises it.
                bare = without_vui(sps)
                fixed = h264.in_order(bare)
                self.assertNotEqual(fixed, bare)
                self.assertEqual(h264.in_order(fixed), fixed)
                rebuilt = b"".join(LINE + (fixed if u == sps else u) for u in key)
                self.assertEqual(len(pictures([rebuilt, *samples[1:]])), 4)

    def test_keeps_the_rest_of_a_vui_it_extends(self):
        sps = next(u for u in units(encode()[0]) if u[0] & 31 == h264.SPS)
        # Same SPS with only a colour description in the VUI and no promise.
        bare = h264.Bits(without_vui(sps)[1:]).bits.rstrip("0")[:-2]
        colour = "1" + "00" + "1" + "101" + "0" + "1" + "00000001" * 3 + "0" * 5
        bits = bare + colour + "0" + "1"
        bits += "0" * (-len(bits) % 8)
        told = sps[:1] + bytes(int(bits[i:i + 8], 2) for i in range(0, len(bits), 8))
        fixed = h264.in_order(told)
        self.assertTrue(h264.Bits(fixed[1:]).bits.startswith(bare + colour + "1"))
        self.assertEqual(h264.in_order(fixed), fixed)

    def test_unreadable_header_is_left_alone(self):
        for sps in (b"\x67", b"\x67\x64\x00", b"\x67\x64\x00\x28\x00\x00"):
            self.assertEqual(h264.in_order(sps), sps)

    def test_headers_sent_apart_are_put_in_front_of_each_key_picture(self):
        samples = encode()
        key = units(samples[0])
        headers = b"".join(LINE + u for u in key if u[0] & 31 in (h264.SPS, h264.PPS))
        picture = b"".join(LINE + u for u in key if u[0] & 31 == h264.KEY)
        stream = h264.Stream()
        self.assertIsNone(stream.prepare(picture))  # Not decodable yet.
        self.assertIsNone(stream.prepare(headers))
        for _ in range(2):
            is_key, data = stream.prepare(picture)
            self.assertTrue(is_key)
            self.assertEqual([u[0] & 31 for u in units(data)][:3], [h264.SPS, h264.PPS, h264.KEY])
        self.assertEqual(stream.prepare(samples[1]), (False, samples[1]))
        self.assertEqual(len(pictures([data, *samples[1:]])), 4)

    def test_picture_behind_a_delimiter_is_found(self):
        samples = encode(**{"x264-params": "aud=1"})
        stream = h264.Stream()
        self.assertTrue(stream.prepare(samples[0])[0])
        self.assertEqual(stream.prepare(samples[1]), (False, samples[1]))


if __name__ == "__main__":
    unittest.main()
