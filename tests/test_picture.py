"""Picture sizes from the real decoder types. No PS5 or native library needed."""
import io
import sys
import threading
import unittest
from fractions import Fraction
from pathlib import Path
from unittest.mock import MagicMock, patch

import av
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import ps5native
from ps5native import NativeSession


class PictureTests(unittest.TestCase):
    def setUp(self):
        # Red left half, blue right half, as the PS5's 720p video format.
        image = Image.new("RGB", (1280, 720), (200, 0, 0))
        image.paste((0, 0, 200), (640, 0, 1280, 720))
        self.session = NativeSession.__new__(NativeSession)
        self.session._frame_lock = threading.Lock()
        self.session._frame = av.VideoFrame.from_image(image).reformat(format="yuv420p")

    def picture(self, *args, **kw):
        return Image.open(io.BytesIO(self.session.jpeg(*args, **kw))).convert("RGB")

    def test_shrinks_the_whole_picture_and_never_enlarges_it(self):
        for width, size in ((960, (960, 540)), (1280, (1280, 720)), (1920, (1280, 720))):
            with self.subTest(width=width):
                image = self.picture(width)
                self.assertEqual(image.size, size)
                self.assertGreater(image.getpixel((size[0] // 4, 270))[0], 150)
                self.assertGreater(image.getpixel((size[0] * 3 // 4, 270))[2], 150)

    def test_zoom_crops_first_then_fills_the_width(self):
        image = self.picture(960, crop=(0.5, 0, 0.5, 0.5))
        self.assertEqual(image.size, (960, 540))
        self.assertGreater(image.getpixel((20, 270))[2], 150)


class DelayTests(unittest.TestCase):
    def test_every_picture_is_ready_before_the_next_one_arrives(self):
        encoder = av.CodecContext.create("libx264", "w")
        encoder.width, encoder.height, encoder.pix_fmt = 320, 180, "yuv420p"
        encoder.time_base = Fraction(1, 60)
        encoder.options = {"preset": "ultrafast", "tune": "zerolatency"}
        packets = [bytes(p) for _ in range(5) for p in encoder.encode(av.VideoFrame(320, 180, "yuv420p"))]
        for target, new in ((ps5native, {"dll": MagicMock()}), (ps5native.time, {"time": lambda: 100.0})):
            patcher = patch.multiple(target, **new)
            patcher.start()
            self.addCleanup(patcher.stop)
        session = NativeSession("", b"", b"", b"")
        self.addCleanup(session.stop)
        decoded = threading.Semaphore(0)
        session.on_frame = decoded.release
        times = []
        for packet in packets:
            session._q.put(packet)
            self.assertTrue(decoded.acquire(timeout=5), "the decoder held a picture back")
            times.append(session.frame_time)
        self.assertEqual(set(times), {100.0})  # A time in the future would count as stale.


if __name__ == "__main__":
    unittest.main()
