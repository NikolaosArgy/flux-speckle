"""The FLUX endpoints this demo can call, and how each one wants its request body.

The three families take images differently: FLUX 3.1 takes an `images` list, FLUX.2 and
Kontext take `input_image`, `input_image_2`, ... Field names follow https://api.bfl.ai/openapi.json.
"""

from dataclasses import dataclass, field
from enum import StrEnum
from math import gcd
from typing import Any


class Family(StrEnum):
    FLUX3 = "flux3"
    FLUX2 = "flux2"
    KONTEXT = "kontext"


@dataclass(frozen=True)
class FluxModel:
    id: str
    label: str
    family: Family
    max_images: int
    notes: str
    supports_guidance: bool = False
    extra: dict[str, Any] = field(default_factory=dict)

    @property
    def endpoint(self) -> str:
        return f"/v1/{self.id}"


MODELS: dict[str, FluxModel] = {
    m.id: m
    for m in [
        FluxModel(
            "flux-3.1-image",
            "FLUX 3.1",
            Family.FLUX3,
            max_images=10,
            notes="Newest image model: editing with up to 10 images, output matches image 1.",
        ),
        FluxModel(
            "flux-2-pro",
            "FLUX.2 [pro]",
            Family.FLUX2,
            max_images=8,
            notes="Pinned FLUX.2 pro: fast, consistent edits, prompt upsampling on by default.",
        ),
        FluxModel(
            "flux-2-max",
            "FLUX.2 [max]",
            Family.FLUX2,
            max_images=8,
            notes="Highest-quality FLUX.2, strongest editing consistency.",
        ),
        FluxModel(
            "flux-2-flex",
            "FLUX.2 [flex]",
            Family.FLUX2,
            max_images=8,
            notes="Exposes guidance and steps: useful for the adherence vs. fidelity sweep.",
            supports_guidance=True,
        ),
        FluxModel(
            "flux-kontext-pro",
            "FLUX.1 Kontext [pro]",
            Family.KONTEXT,
            max_images=4,
            notes="Legacy in-context editor; baseline for comparison. Refs 2-4 are experimental.",
        ),
        FluxModel(
            "flux-kontext-max",
            "FLUX.1 Kontext [max]",
            Family.KONTEXT,
            max_images=4,
            notes="Legacy, higher quality Kontext. BFL caps it at 6 concurrent tasks.",
        ),
    ]
}

DEFAULT_MODEL = "flux-2-pro"


@dataclass
class GenerationParams:
    prompt: str
    images_b64: list[str]
    width: int
    height: int
    seed: int | None = None
    guidance: float | None = None
    steps: int | None = None
    prompt_upsampling: bool = False
    safety_tolerance: int = 2
    output_format: str = "jpeg"


def aspect_ratio(width: int, height: int) -> str:
    d = gcd(width, height)
    return f"{width // d}:{height // d}"


def build_payload(model: FluxModel, p: GenerationParams) -> dict[str, Any]:
    if len(p.images_b64) > model.max_images:
        raise ValueError(f"{model.label} accepts at most {model.max_images} images")

    body: dict[str, Any] = {
        "prompt": p.prompt,
        "safety_tolerance": p.safety_tolerance,
        "output_format": p.output_format,
    }
    if p.seed is not None:
        body["seed"] = p.seed

    if model.family is Family.FLUX3:
        if p.images_b64:
            body["images"] = p.images_b64
            body["aspect_ratio"] = "match_first_image"
        body["resolution"] = "1MP"
        body["mode"] = "quality"
        return body

    for i, img in enumerate(p.images_b64):
        body["input_image" if i == 0 else f"input_image_{i + 1}"] = img

    if model.family is Family.FLUX2:
        body["width"], body["height"] = p.width, p.height
        if model.id in ("flux-2-pro", "flux-2-max"):
            body["disable_pup"] = not p.prompt_upsampling
        else:
            body["prompt_upsampling"] = p.prompt_upsampling
        if model.supports_guidance:
            if p.guidance is not None:
                body["guidance"] = p.guidance
            if p.steps is not None:
                body["steps"] = p.steps
        return body

    # Kontext keeps the input's dimensions when aspect_ratio is omitted.
    if not p.images_b64:
        body["aspect_ratio"] = aspect_ratio(p.width, p.height)
    body["prompt_upsampling"] = p.prompt_upsampling
    return body
