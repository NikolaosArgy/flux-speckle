"""Geometry-preservation metrics between a viewport capture and a generated render.

The reference is the viewer's PEN-mode capture (model edges only) when the client sends one,
else edges detected in the shaded capture. Edge recall answers "did the model's lines survive?";
edge precision drops when FLUX adds edges the model lacks, either through invented geometry or
through legitimate texture such as brick joints, so read it alongside the images.
"""

import io
from dataclasses import asdict, dataclass

import numpy as np
from PIL import Image, ImageFilter, ImageOps

EVAL_SIZE = 512  # long side, px
TOLERANCE_PX = 3


@dataclass
class GeometryScores:
    edge_recall: float
    edge_precision: float
    edge_f1: float
    ssim: float
    reference: str  # "lines" (PEN capture) or "viewport" (edges of shaded capture)
    tolerance_px: int = TOLERANCE_PX

    def as_dict(self) -> dict:
        return asdict(self)


def _load(data: bytes, size: tuple[int, int] | None = None) -> Image.Image:
    img = Image.open(io.BytesIO(data))
    if img.mode in ("RGBA", "LA", "P"):
        # Viewer captures are transparent where there is no geometry: flatten onto white.
        img = img.convert("RGBA")
        bg = Image.new("RGBA", img.size, (255, 255, 255, 255))
        img = Image.alpha_composite(bg, img)
    img = img.convert("RGB")
    if size is None:
        scale = EVAL_SIZE / max(img.size)
        size = (max(1, round(img.width * scale)), max(1, round(img.height * scale)))
    return img.resize(size, Image.Resampling.LANCZOS)


def _gray(img: Image.Image) -> np.ndarray:
    return np.asarray(ImageOps.grayscale(img), dtype=np.float64) / 255.0


def sobel_edges(img: Image.Image, keep: float = 0.10) -> np.ndarray:
    """Binary edge map: the strongest `keep` fraction of Sobel gradients, ignoring flat images."""
    g = _gray(img.filter(ImageFilter.GaussianBlur(1.0)))
    p = np.pad(g, 1, mode="edge")
    gx = (p[:-2, 2:] + 2 * p[1:-1, 2:] + p[2:, 2:]) - (p[:-2, :-2] + 2 * p[1:-1, :-2] + p[2:, :-2])
    gy = (p[2:, :-2] + 2 * p[2:, 1:-1] + p[2:, 2:]) - (p[:-2, :-2] + 2 * p[:-2, 1:-1] + p[:-2, 2:])
    mag = np.hypot(gx, gy)
    thresh = max(np.quantile(mag, 1 - keep), 0.15)
    return mag >= thresh


def line_edges(img: Image.Image) -> np.ndarray:
    """Edges from a PEN-mode capture: the viewer draws mid-gray strokes on white."""
    return _gray(img) < 0.85


def _crop_border(mask: np.ndarray, px: int = 4) -> np.ndarray:
    """Image borders produce frame edges in many outputs that say nothing about the model."""
    out = mask.copy()
    out[:px, :] = out[-px:, :] = False
    out[:, :px] = out[:, -px:] = False
    return out


def dilate(mask: np.ndarray, radius: int) -> np.ndarray:
    im = Image.fromarray(mask.astype(np.uint8) * 255)
    return np.asarray(im.filter(ImageFilter.MaxFilter(2 * radius + 1))) > 0


def _box(x: np.ndarray, r: int) -> np.ndarray:
    k = 2 * r + 1
    p = np.pad(x, r, mode="reflect")
    c = p.cumsum(0).cumsum(1)
    c = np.pad(c, ((1, 0), (1, 0)))
    return (c[k:, k:] - c[:-k, k:] - c[k:, :-k] + c[:-k, :-k]) / (k * k)


def ssim(a: np.ndarray, b: np.ndarray, r: int = 3) -> float:
    c1, c2 = 0.01**2, 0.03**2
    mu_a, mu_b = _box(a, r), _box(b, r)
    va = _box(a * a, r) - mu_a**2
    vb = _box(b * b, r) - mu_b**2
    cov = _box(a * b, r) - mu_a * mu_b
    s = ((2 * mu_a * mu_b + c1) * (2 * cov + c2)) / ((mu_a**2 + mu_b**2 + c1) * (va + vb + c2))
    return float(s.mean())


def evaluate(
    viewport_png: bytes, output: bytes, lines_png: bytes | None = None
) -> tuple[GeometryScores, bytes]:
    """Score the output against the capture; returns the scores and an overlay PNG."""
    viewport = _load(viewport_png)
    size = viewport.size
    out = _load(output, size)

    if lines_png:
        ref = line_edges(_load(lines_png, size))
        reference = "lines"
    else:
        ref = sobel_edges(viewport)
        reference = "viewport"
    ref = _crop_border(ref)
    gen = _crop_border(sobel_edges(out))

    ref_hit = ref & dilate(gen, TOLERANCE_PX)
    gen_hit = gen & dilate(ref, TOLERANCE_PX)
    recall = ref_hit.sum() / max(ref.sum(), 1)
    precision = gen_hit.sum() / max(gen.sum(), 1)
    f1 = 2 * precision * recall / max(precision + recall, 1e-9)

    scores = GeometryScores(
        edge_recall=round(float(recall), 4),
        edge_precision=round(float(precision), 4),
        edge_f1=round(float(f1), 4),
        ssim=round(ssim(_gray(viewport), _gray(out)), 4),
        reference=reference,
    )
    return scores, _overlay(out, ref, ref_hit, gen & ~gen_hit)


def _overlay(out: Image.Image, ref: np.ndarray, ref_hit: np.ndarray, extra: np.ndarray) -> bytes:
    """Kept model edges green, lost model edges red, edges FLUX added amber, over the output."""
    base = np.asarray(ImageOps.grayscale(out).convert("RGB"), dtype=np.float64) * 0.35
    base[extra] = (255, 176, 0)
    base[ref & ~ref_hit] = (255, 48, 72)
    base[ref_hit] = (40, 220, 120)
    buf = io.BytesIO()
    Image.fromarray(base.astype(np.uint8)).save(buf, format="PNG")
    return buf.getvalue()
