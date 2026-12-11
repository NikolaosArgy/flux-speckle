"""An in-process fake of the BFL API, mounted as an httpx transport.

It answers the same submit / poll / download sequence as the real API, so mock mode runs the
real client code. Its "generation" restyles the input image and shifts it slightly, so the
geometry metrics have something non-trivial to measure.

Prompt tags trigger the API's failure modes for demos and tests:
  [mock:402] out of credits   [mock:429] rate limited once   [mock:422] invalid request
  [mock:moderated] output moderated   [mock:error] generation error   [mock:slow] slow task
"""

import base64
import io
import json
import time
import uuid
from dataclasses import dataclass, field

import httpx
from PIL import Image, ImageDraw, ImageEnhance, ImageFilter, ImageOps

MOCK_DELIVERY = "https://delivery.mock.bfl.ai"


@dataclass
class _Task:
    prompt: str
    image: bytes | None
    width: int
    height: int
    seed: int
    created: float = field(default_factory=time.monotonic)


class MockBflTransport(httpx.AsyncBaseTransport):
    def __init__(self, base_url: str = "https://api.bfl.ai", time_scale: float = 1.0):
        self.base_url = base_url.rstrip("/")
        self.time_scale = time_scale
        self.tasks: dict[str, _Task] = {}
        self._rate_limited_once: set[str] = set()

    async def handle_async_request(self, request: httpx.Request) -> httpx.Response:
        url = request.url
        if url.host.startswith("delivery."):
            return self._deliver(url.path.strip("/").split(".")[0])
        if request.method == "GET" and url.path == "/v1/credits":
            return httpx.Response(200, json={"credits": 1234.5})
        if request.method == "GET" and url.path == "/v1/get_result":
            return self._result(url.params.get("id", ""))
        if request.method == "POST" and url.path.startswith("/v1/"):
            if not request.headers.get("x-key"):
                return httpx.Response(403, json={"detail": "Missing x-key header"})
            return self._submit(json.loads(request.content))
        return httpx.Response(404, json={"detail": "Not found"})

    def _submit(self, body: dict) -> httpx.Response:
        prompt = body.get("prompt", "")
        if "[mock:402]" in prompt:
            return httpx.Response(402, json={"detail": "Insufficient credits"})
        if "[mock:422]" in prompt:
            return httpx.Response(
                422, json={"detail": [{"loc": ["body", "prompt"], "msg": "mock", "type": "value"}]}
            )
        if "[mock:429]" in prompt and prompt not in self._rate_limited_once:
            self._rate_limited_once.add(prompt)
            return httpx.Response(429, json={"detail": "Too many active tasks"})

        images = body.get("images") or body.get("input_image")
        first = images[0] if isinstance(images, list) else images
        task_id = str(uuid.uuid4())
        self.tasks[task_id] = _Task(
            prompt=prompt,
            image=base64.b64decode(first) if first else None,
            width=body.get("width") or 1024,
            height=body.get("height") or 768,
            seed=body.get("seed") or 0,
        )
        return httpx.Response(
            200,
            json={
                "id": task_id,
                "polling_url": f"{self.base_url}/v1/get_result?id={task_id}",
                "cost": 3.0,
                "input_mp": 1.0,
                "output_mp": 1.0,
            },
        )

    def _result(self, task_id: str) -> httpx.Response:
        task = self.tasks.get(task_id)
        if task is None:
            return httpx.Response(200, json={"id": task_id, "status": "Task not found"})
        age = (time.monotonic() - task.created) / self.time_scale
        slow = 4.0 if "[mock:slow]" in task.prompt else 1.0
        if age < 0.6 * slow:
            return httpx.Response(200, json={"id": task_id, "status": "Pending"})
        if age < 2.0 * slow:
            return httpx.Response(200, json={"id": task_id, "status": "Generating"})
        if "[mock:moderated]" in task.prompt:
            return httpx.Response(
                200,
                json={
                    "id": task_id,
                    "status": "Content Moderated",
                    "result": None,
                    "details": {"Moderation Reasons": ["Mock moderation"]},
                },
            )
        if "[mock:error]" in task.prompt:
            return httpx.Response(200, json={"id": task_id, "status": "Error", "result": None})
        return httpx.Response(
            200,
            json={
                "id": task_id,
                "status": "Ready",
                "result": {"sample": f"{MOCK_DELIVERY}/{task_id}.jpg", "prompt": task.prompt},
                "cost": 3.0,
            },
        )

    def _deliver(self, task_id: str) -> httpx.Response:
        task = self.tasks.get(task_id)
        if task is None:
            return httpx.Response(404)
        buf = io.BytesIO()
        render_mock(task).save(buf, format="JPEG", quality=90)
        return httpx.Response(200, content=buf.getvalue(), headers={"content-type": "image/jpeg"})


def render_mock(task: _Task) -> Image.Image:
    if task.image:
        src = Image.open(io.BytesIO(task.image)).convert("RGB")
    else:
        src = Image.new("RGB", (task.width, task.height), (200, 200, 200))
    w, h = src.size
    gray = ImageOps.grayscale(src.filter(ImageFilter.GaussianBlur(1.2)))
    # Warm "golden hour" grade, so the output is visibly different from the input.
    styled = ImageOps.colorize(gray, black=(30, 34, 52), mid=(176, 140, 110), white=(255, 236, 205))
    styled = ImageEnhance.Contrast(styled).enhance(1.15)
    # A slight seed-dependent zoom: imperfect geometry preservation, as a real model may show.
    z = 1.0 + 0.004 * (1 + task.seed % 5)
    cw, ch = w / z, h / z
    box = ((w - cw) / 2, (h - ch) / 2, (w + cw) / 2, (h + ch) / 2)
    styled = styled.resize((w, h), Image.Resampling.BICUBIC, box=box)
    d = ImageDraw.Draw(styled)
    d.rectangle([8, 8, 132, 30], fill=(0, 0, 0))
    d.text((14, 12), "MOCK FLUX OUTPUT", fill=(255, 255, 255))
    return styled
