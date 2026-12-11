import io

import pytest
from PIL import Image, ImageFilter

from app.bfl.models import MODELS, GenerationParams, build_payload
from app.evaluation import evaluate


def _jpeg(img: Image.Image) -> bytes:
    buf = io.BytesIO()
    img.convert("RGB").save(buf, format="JPEG", quality=90)
    return buf.getvalue()


def test_identical_image_scores_high(building_png, lines_png):
    scores, overlay = evaluate(building_png, building_png, lines_png)
    assert scores.reference == "lines"
    assert scores.edge_recall > 0.9
    assert scores.ssim > 0.95
    assert overlay[:4] == b"\x89PNG"


def test_restyled_image_keeps_geometry_but_shifted_loses_it(building_png):
    src = Image.open(io.BytesIO(building_png))
    restyled = _jpeg(src.convert("L").filter(ImageFilter.GaussianBlur(1)))
    moved = _jpeg(src.transform(src.size, Image.Transform.AFFINE, (1, 0, -40, 0, 1, -30)))
    kept, _ = evaluate(building_png, restyled)
    lost, _ = evaluate(building_png, moved)
    assert kept.reference == "viewport"
    assert kept.edge_f1 > 0.8
    assert lost.edge_f1 < kept.edge_f1 - 0.3


def test_blank_output_has_zero_recall(building_png, lines_png):
    blank = _jpeg(Image.new("RGB", (640, 480), (128, 128, 128)))
    scores, _ = evaluate(building_png, blank, lines_png)
    assert scores.edge_recall == 0


def params(n_images: int) -> GenerationParams:
    return GenerationParams(
        prompt="p",
        images_b64=["a"] * n_images,
        width=1024,
        height=768,
        seed=7,
        guidance=3.5,
        steps=30,
    )


def test_flux3_payload_uses_images_list():
    b = build_payload(MODELS["flux-3.1-image"], params(3))
    assert b["images"] == ["a", "a", "a"]
    assert b["aspect_ratio"] == "match_first_image"
    assert "input_image" not in b


def test_flux2_payload_numbers_extra_images_and_sizes_output():
    b = build_payload(MODELS["flux-2-pro"], params(3))
    assert {"input_image", "input_image_2", "input_image_3"} <= b.keys()
    assert (b["width"], b["height"]) == (1024, 768)
    assert b["disable_pup"] is True
    assert "guidance" not in b


def test_flex_passes_guidance_and_steps():
    b = build_payload(MODELS["flux-2-flex"], params(1))
    assert b["guidance"] == 3.5 and b["steps"] == 30


def test_kontext_keeps_input_size():
    b = build_payload(MODELS["flux-kontext-pro"], params(1))
    assert "aspect_ratio" not in b and "width" not in b


def test_too_many_images_rejected():
    with pytest.raises(ValueError):
        build_payload(MODELS["flux-kontext-pro"], params(5))
