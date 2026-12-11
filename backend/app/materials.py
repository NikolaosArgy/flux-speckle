"""Material mapping: how a Revit material → new material table reaches FLUX.

FLUX cannot see which surface uses which Revit material, so the client renders a colour map
(each mapped material one flat named colour, the rest light gray) that travels as an extra image,
and this module writes the legend that ties those colours to the requested materials.
"""

from pydantic import BaseModel, Field

MAX_MAPPINGS = 10


class MaterialMapping(BaseModel):
    name: str = Field(min_length=1, max_length=200)
    color_name: str = Field(min_length=1, max_length=30)
    color_hex: str = Field(pattern=r"^#[0-9a-fA-F]{6}$")
    description: str = Field(min_length=1, max_length=500)
    photo: str | None = None


def material_prompt(
    mappings: list[MaterialMapping], map_image: int, photo_images: dict[int, int]
) -> str:
    """Legend appended to the user's prompt.

    `map_image` is the 1-based position of the colour map among the request's images;
    `photo_images` maps a mapping's index to the 1-based position of its photo.
    """
    parts = []
    for i, m in enumerate(mappings):
        part = f"{m.color_name} surfaces → {m.description}"
        if i in photo_images:
            part += f" (match the material in image {photo_images[i]})"
        parts.append(part)
    return (
        f" Image {map_image} is a colour-coded material map of image 1, from the same camera:"
        " each flat colour marks every surface made of one material. Apply these materials to"
        " the matching surfaces of image 1: " + "; ".join(parts) + "."
        " Surfaces shown light gray keep a material consistent with the rest of the design."
        " The colour coding itself must not appear in the result."
    )
