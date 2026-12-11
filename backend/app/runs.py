"""Runs on disk: one folder per generation, holding its images and a meta.json.

Disk instead of a database keeps every experiment inspectable and diffable after the fact,
which is the point of an evaluation log.
"""

import base64
import io
import json
import re
import threading
import uuid
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from PIL import Image

MAX_MP = 1.0
DIM_MULTIPLE = 32

_ID_RE = re.compile(r"^[0-9a-f]{12}$")
_FILE_RE = re.compile(r"^[a-z0-9_]+\.(png|jpg|jpeg|webp)$")


def decode_data_url(data: str) -> bytes:
    if data.startswith("data:"):
        data = data.split(",", 1)[1]
    return base64.b64decode(data, validate=False)


def normalize_image(
    data: bytes, size: tuple[int, int] | None = None, *, upscale: bool = True
) -> tuple[bytes, int, int]:
    """Scale to ~1 MP with sides on a multiple of 32, flattened onto white; returns PNG bytes.

    FLUX bills per megapixel and wants dimensions on a multiple of 16/32, so the capture is
    resized here once, and the same size is used for the request and the evaluation. Small
    captures (a cropped aspect frame) are scaled up, so every output size is the same ~1 MP.
    """
    img = Image.open(io.BytesIO(data))
    if img.mode != "RGB":
        rgba = img.convert("RGBA")
        bg = Image.new("RGBA", rgba.size, (255, 255, 255, 255))
        img = Image.alpha_composite(bg, rgba).convert("RGB")
    if size is None:
        scale = (MAX_MP * 1_000_000 / (img.width * img.height)) ** 0.5
        if not upscale:
            scale = min(scale, 1.0)
        w = max(DIM_MULTIPLE, int(img.width * scale) // DIM_MULTIPLE * DIM_MULTIPLE)
        h = max(DIM_MULTIPLE, int(img.height * scale) // DIM_MULTIPLE * DIM_MULTIPLE)
        size = (w, h)
    img = img.resize(size, Image.Resampling.LANCZOS)
    buf = io.BytesIO()
    img.save(buf, format="PNG", optimize=True)
    return buf.getvalue(), size[0], size[1]


class RunStore:
    def __init__(self, root: Path):
        self.root = root
        self.root.mkdir(parents=True, exist_ok=True)
        self._lock = threading.Lock()

    def new_id(self) -> str:
        return uuid.uuid4().hex[:12]

    def dir(self, run_id: str) -> Path:
        if not _ID_RE.match(run_id):
            raise KeyError(run_id)
        return self.root / run_id

    def create(self, meta: dict[str, Any]) -> dict[str, Any]:
        d = self.dir(meta["id"])
        d.mkdir(parents=True, exist_ok=False)
        meta.setdefault("created_at", datetime.now(UTC).isoformat())
        meta.setdefault("files", {})
        self._write(meta)
        return meta

    def write_file(self, run_id: str, name: str, data: bytes) -> str:
        if not _FILE_RE.match(name):
            raise ValueError(f"bad file name {name}")
        (self.dir(run_id) / name).write_bytes(data)
        return name

    def read_file(self, run_id: str, name: str) -> bytes:
        if not _FILE_RE.match(name):
            raise KeyError(name)
        path = self.dir(run_id) / name
        if not path.is_file():
            raise KeyError(name)
        return path.read_bytes()

    def get(self, run_id: str) -> dict[str, Any]:
        path = self.dir(run_id) / "meta.json"
        if not path.is_file():
            raise KeyError(run_id)
        return json.loads(path.read_text(encoding="utf-8"))

    def update(self, run_id: str, **changes: Any) -> dict[str, Any]:
        with self._lock:
            meta = self.get(run_id)
            for k, v in changes.items():
                if k == "files":
                    meta["files"].update(v)
                else:
                    meta[k] = v
            self._write(meta)
            return meta

    def list(self) -> list[dict[str, Any]]:
        metas = []
        for d in self.root.iterdir():
            if (d / "meta.json").is_file():
                metas.append(json.loads((d / "meta.json").read_text(encoding="utf-8")))
        return sorted(metas, key=lambda m: m["created_at"], reverse=True)

    def _write(self, meta: dict[str, Any]) -> None:
        path = self.dir(meta["id"]) / "meta.json"
        tmp = path.with_suffix(".tmp")
        tmp.write_text(json.dumps(meta, indent=2), encoding="utf-8")
        tmp.replace(path)
