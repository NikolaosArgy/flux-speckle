import io

import pytest
from PIL import Image, ImageDraw


def _png(img: Image.Image) -> bytes:
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


@pytest.fixture
def building_png() -> bytes:
    """A crude elevation: a box with a row of windows, shaded like a viewport capture."""
    img = Image.new("RGB", (640, 480), (235, 235, 235))
    d = ImageDraw.Draw(img)
    d.rectangle([120, 120, 520, 420], fill=(180, 180, 185), outline=(60, 60, 60), width=3)
    for x in range(150, 500, 70):
        d.rectangle([x, 170, x + 40, 240], fill=(90, 110, 140), outline=(40, 40, 40), width=2)
        d.rectangle([x, 290, x + 40, 360], fill=(90, 110, 140), outline=(40, 40, 40), width=2)
    return _png(img)


@pytest.fixture
def lines_png() -> bytes:
    img = Image.new("RGB", (640, 480), (255, 255, 255))
    d = ImageDraw.Draw(img)
    d.rectangle([120, 120, 520, 420], outline=(0, 0, 0), width=2)
    for x in range(150, 500, 70):
        d.rectangle([x, 170, x + 40, 240], outline=(0, 0, 0), width=2)
        d.rectangle([x, 290, x + 40, 360], outline=(0, 0, 0), width=2)
    return _png(img)
