"""Picture sizes from the real decoder types. No PS5 or native library needed."""
import io
import sys
import threading
import unittest
from pathlib import Path

import av
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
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


if __name__ == "__main__":
    unittest.main()
