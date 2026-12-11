import asyncio
import base64
import logging
import time
from contextlib import asynccontextmanager
from typing import Any, Literal

from fastapi import FastAPI, HTTPException, Response
from pydantic import BaseModel, Field

from .bfl.client import BflClient, BflError
from .bfl.mock import MockBflTransport
from .bfl.models import DEFAULT_MODEL, MODELS, GenerationParams, build_payload
from .config import Settings, get_settings
from .evaluation import evaluate
from .materials import MAX_MAPPINGS, MaterialMapping, material_prompt
from .runs import RunStore, decode_data_url, normalize_image

log = logging.getLogger("flux_speckle")


class Camera(BaseModel):
    position: tuple[float, float, float]
    target: tuple[float, float, float]
    projection: Literal["perspective", "orthographic"] = "perspective"


class CreateRun(BaseModel):
    prompt: str = Field(min_length=1, max_length=4000)
    model: str = DEFAULT_MODEL
    seed: int | None = None
    guidance: float | None = Field(default=None, ge=1.5, le=10)
    steps: int | None = Field(default=None, ge=1, le=50)
    prompt_upsampling: bool = False
    # Either a fresh viewport capture, or iterate on an earlier run's output.
    viewport_png: str | None = None
    lines_png: str | None = None
    parent_run_id: str | None = None
    reference_images: list[str] = Field(default_factory=list, max_length=9)
    camera: Camera | None = None
    view_mode: str | None = None
    model_url: str | None = None
    preset: str | None = None
    # Revit material mapping: a colour map from the same camera plus its legend.
    material_map_png: str | None = None
    materials: list[MaterialMapping] = Field(default_factory=list, max_length=MAX_MAPPINGS)


class UpdateRun(BaseModel):
    rating: int | None = Field(default=None, ge=0, le=5)
    notes: str | None = Field(default=None, max_length=4000)


RunStatus = Literal["queued", "running", "succeeded", "failed"]


class AppState:
    def __init__(self, settings: Settings):
        self.settings = settings
        self.store = RunStore(settings.runs_dir)
        transport = MockBflTransport(settings.bfl_base_url) if settings.mock else None
        self.client = BflClient(
            settings.bfl_api_key or "mock",
            base_url=settings.bfl_base_url,
            transport=transport,
            poll_interval_s=settings.poll_interval_s,
            timeout_s=settings.generation_timeout_s,
            max_submit_retries=settings.max_submit_retries,
        )
        self.slots = asyncio.Semaphore(settings.max_concurrent_jobs)
        self.tasks: set[asyncio.Task] = set()


def create_app(settings: Settings | None = None) -> FastAPI:
    settings = settings or get_settings()

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        app.state.s = AppState(settings)
        mode = "MOCK (no BFL key)" if settings.mock else f"LIVE ({settings.bfl_base_url})"
        log.warning("FLUX x Speckle backend running in %s mode", mode)
        yield
        for t in list(app.state.s.tasks):
            t.cancel()
        await app.state.s.client.aclose()

    app = FastAPI(title="FLUX x Speckle", lifespan=lifespan)

    def st() -> AppState:
        return app.state.s

    @app.get("/api/health")
    async def health() -> dict[str, Any]:
        return {"ok": True, "mode": "mock" if settings.mock else "live"}

    @app.get("/api/credits")
    async def credits() -> dict[str, Any]:
        try:
            return {"credits": await st().client.credits()}
        except BflError as e:
            raise HTTPException(502, {"code": e.code, "message": str(e)}) from e

    @app.get("/api/models")
    async def models() -> list[dict[str, Any]]:
        return [
            {
                "id": m.id,
                "label": m.label,
                "family": m.family,
                "max_images": m.max_images,
                "supports_guidance": m.supports_guidance,
                "notes": m.notes,
                "default": m.id == DEFAULT_MODEL,
            }
            for m in MODELS.values()
        ]

    @app.get("/api/runs")
    async def list_runs() -> list[dict[str, Any]]:
        return st().store.list()

    @app.get("/api/runs/{run_id}")
    async def get_run(run_id: str) -> dict[str, Any]:
        try:
            return st().store.get(run_id)
        except KeyError as e:
            raise HTTPException(404, "Run not found") from e

    @app.patch("/api/runs/{run_id}")
    async def update_run(run_id: str, body: UpdateRun) -> dict[str, Any]:
        try:
            return st().store.update(run_id, **body.model_dump(exclude_none=True))
        except KeyError as e:
            raise HTTPException(404, "Run not found") from e

    @app.get("/api/runs/{run_id}/files/{name}")
    async def run_file(run_id: str, name: str) -> Response:
        try:
            data = st().store.read_file(run_id, name)
        except KeyError as e:
            raise HTTPException(404, "File not found") from e
        ext = name.rsplit(".", 1)[1]
        media = {"jpg": "image/jpeg", "jpeg": "image/jpeg"}.get(ext, f"image/{ext}")
        return Response(data, media_type=media, headers={"cache-control": "max-age=31536000"})

    @app.post("/api/runs", status_code=202)
    async def create_run(body: CreateRun) -> dict[str, Any]:
        s = st()
        model = MODELS.get(body.model)
        if model is None:
            raise HTTPException(422, f"Unknown model '{body.model}'")
        if body.materials and not body.material_map_png:
            raise HTTPException(422, "Material mappings need the material_map_png colour map")
        if body.materials and body.parent_run_id:
            raise HTTPException(422, "Material mapping works on a viewport capture, not iterations")
        photos = [m for m in body.materials if m.photo]
        n_images = 1 + bool(body.materials) + len(photos) + len(body.reference_images)
        if n_images > model.max_images:
            raise HTTPException(
                422,
                f"{model.label} takes at most {model.max_images} images; this run has {n_images}"
                " (capture, material map, material photos and references)",
            )

        run_id = s.store.new_id()
        files: dict[str, Any] = {}
        meta: dict[str, Any] = {
            "id": run_id,
            "status": "queued",
            "model": model.id,
            "prompt": body.prompt,
            "preset": body.preset,
            "seed": body.seed,
            "params": body.model_dump(
                include={"guidance", "steps", "prompt_upsampling"}, exclude_none=True
            ),
            "parent_run_id": body.parent_run_id,
            "camera": body.camera.model_dump() if body.camera else None,
            "view_mode": body.view_mode,
            "model_url": body.model_url,
        }

        try:
            if body.parent_run_id:
                parent = s.store.get(body.parent_run_id)
                if parent.get("status") != "succeeded":
                    raise HTTPException(422, "The parent run has no output to iterate on")
                src = s.store.read_file(parent["id"], parent["files"]["output"])
                viewport, w, h = normalize_image(src)
                # Geometry is still judged against the original model capture, not the parent.
                root_viewport = s.store.read_file(parent["id"], parent["files"]["viewport"])
                lines_name = parent["files"].get("lines")
                lines = s.store.read_file(parent["id"], lines_name) if lines_name else None
                meta["camera"] = meta["camera"] or parent.get("camera")
                meta["model_url"] = meta["model_url"] or parent.get("model_url")
            elif body.viewport_png:
                viewport, w, h = normalize_image(decode_data_url(body.viewport_png))
                root_viewport = viewport
                lines = (
                    normalize_image(decode_data_url(body.lines_png), (w, h))[0]
                    if body.lines_png
                    else None
                )
            else:
                raise HTTPException(422, "Send viewport_png or parent_run_id")
            # Reference images are only scaled down: FLUX.2 bills input megapixels too.
            refs = [
                normalize_image(decode_data_url(r), upscale=False)[0] for r in body.reference_images
            ]
            material_map = (
                normalize_image(decode_data_url(body.material_map_png), (w, h))[0]
                if body.materials
                else None
            )
            photo_pngs = [
                normalize_image(decode_data_url(m.photo), upscale=False)[0] for m in photos
            ]
        except HTTPException:
            raise
        except KeyError as e:
            raise HTTPException(404, "Parent run not found") from e
        except Exception as e:
            raise HTTPException(422, f"Could not read an image: {e}") from e

        meta["width"], meta["height"] = w, h
        s.store.create(meta)
        files["input"] = s.store.write_file(run_id, "input.png", viewport)
        files["viewport"] = s.store.write_file(run_id, "viewport.png", root_viewport)
        if lines:
            files["lines"] = s.store.write_file(run_id, "lines.png", lines)
        files["references"] = [
            s.store.write_file(run_id, f"reference_{i + 1}.png", r) for i, r in enumerate(refs)
        ]

        # Image order sent to FLUX: capture, material map, material photos, references.
        images = [viewport]
        prompt = body.prompt
        if material_map:
            files["material_map"] = s.store.write_file(run_id, "material_map.png", material_map)
            images.append(material_map)
            photo_at: dict[int, int] = {}
            stored = []
            photo_iter = iter(photo_pngs)
            for i, m in enumerate(body.materials):
                entry = m.model_dump(exclude={"photo"})
                if m.photo:
                    png = next(photo_iter)
                    images.append(png)
                    photo_at[i] = len(images)
                    entry["photo"] = s.store.write_file(run_id, f"material_photo_{i + 1}.png", png)
                stored.append(entry)
            prompt += material_prompt(body.materials, map_image=2, photo_images=photo_at)
            meta["materials"] = stored
        images += refs
        meta["prompt_sent"] = prompt
        s.store.update(run_id, materials=meta.get("materials"), prompt_sent=prompt)
        meta = s.store.update(run_id, files=files)

        params = GenerationParams(
            prompt=prompt,
            images_b64=[base64.b64encode(i).decode() for i in images],
            width=w,
            height=h,
            seed=body.seed,
            guidance=body.guidance,
            steps=body.steps,
            prompt_upsampling=body.prompt_upsampling,
        )
        task = asyncio.create_task(
            _execute(s, run_id, model.endpoint, build_payload(model, params))
        )
        s.tasks.add(task)
        task.add_done_callback(s.tasks.discard)
        return meta

    return app


async def _execute(s: AppState, run_id: str, endpoint: str, payload: dict[str, Any]) -> None:
    async with s.slots:
        s.store.update(run_id, status="running")
        start = time.perf_counter()
        try:
            result = await s.client.generate(endpoint, payload)
        except BflError as e:
            s.store.update(
                run_id,
                status="failed",
                error={
                    "code": e.code,
                    "message": str(e),
                    "http_status": e.status,
                    "details": e.details,
                },
                timings={"total_ms": round((time.perf_counter() - start) * 1000)},
            )
            return
        except Exception as e:  # noqa: BLE001 - a run must always end in a final state
            log.exception("run %s crashed", run_id)
            s.store.update(run_id, status="failed", error={"code": "internal", "message": repr(e)})
            return

        ext = (
            "png"
            if "png" in result.content_type
            else "webp"
            if "webp" in result.content_type
            else "jpg"
        )
        output = s.store.write_file(run_id, f"output.{ext}", result.image)
        files: dict[str, Any] = {"output": output}
        meta = s.store.get(run_id)
        scores = None
        try:
            lines = s.store.read_file(run_id, "lines.png") if meta["files"].get("lines") else None
            scores, overlay = evaluate(
                s.store.read_file(run_id, "viewport.png"), result.image, lines
            )
            files["overlay"] = s.store.write_file(run_id, "overlay.png", overlay)
        except Exception:  # noqa: BLE001 - a failed metric must not lose the image
            log.exception("evaluation failed for run %s", run_id)

        t = result.timings
        s.store.update(
            run_id,
            status="succeeded",
            task_id=result.task_id,
            cost=result.cost,
            files=files,
            scores=scores.as_dict() if scores else None,
            timings={
                "submit_ms": round(t.submit_ms),
                "queue_ms": round(t.queue_ms) if t.queue_ms is not None else None,
                "wait_ms": round(t.wait_ms),
                "download_ms": round(t.download_ms),
                "total_ms": round(t.total_ms),
                "submit_attempts": t.submit_attempts,
                "polls": t.polls,
                "statuses": t.statuses,
            },
        )


app = create_app()
