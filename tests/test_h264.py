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


class StreamTests(unittest.TestCase):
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
