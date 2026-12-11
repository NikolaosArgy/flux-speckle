import base64
import time

import pytest
from fastapi.testclient import TestClient

from app.config import Settings
from app.main import create_app


@pytest.fixture
def client(tmp_path):
    settings = Settings(bfl_api_key=None, runs_dir=tmp_path, poll_interval_s=0.05)
    with TestClient(create_app(settings)) as c:
        c.app.state.s.client._http._transport.time_scale = 0.05
        yield c


def wait(client: TestClient, run_id: str, timeout: float = 10) -> dict:
    end = time.time() + timeout
    while time.time() < end:
        run = client.get(f"/api/runs/{run_id}").json()
        if run["status"] in ("succeeded", "failed"):
            return run
        time.sleep(0.05)
    raise AssertionError("run did not finish")


def data_url(png: bytes) -> str:
    return "data:image/png;base64," + base64.b64encode(png).decode()


def test_run_lifecycle_and_iteration(client, building_png, lines_png):
    assert client.get("/api/health").json()["mode"] == "mock"
    resp = client.post(
        "/api/runs",
        json={
            "prompt": "photoreal daylight render",
            "viewport_png": data_url(building_png),
            "lines_png": data_url(lines_png),
            "camera": {"position": [1, 2, 3], "target": [0, 0, 0]},
            "reference_images": [data_url(lines_png)],
        },
    )
    assert resp.status_code == 202
    run = wait(client, resp.json()["id"])
    assert run["status"] == "succeeded", run.get("error")
    assert run["scores"]["reference"] == "lines"
    assert run["timings"]["total_ms"] > 0
    assert (run["width"] % 32, run["height"] % 32) == (0, 0)
    # The 640x480 fixture is scaled up to ~1 MP at 4:3.
    assert (run["width"], run["height"]) == (1152, 864)
    assert run["files"]["references"] == ["reference_1.png"]
    assert client.get(f"/api/runs/{run['id']}/files/{run['files']['overlay']}").status_code == 200

    child = client.post("/api/runs", json={"prompt": "now at dusk", "parent_run_id": run["id"]})
    child_run = wait(client, child.json()["id"])
    assert child_run["status"] == "succeeded"
    assert child_run["camera"] == run["camera"]

    rated = client.patch(f"/api/runs/{run['id']}", json={"rating": 4, "notes": "good"}).json()
    assert rated["rating"] == 4
    assert len(client.get("/api/runs").json()) == 2


def test_failed_run_records_error(client, building_png):
    resp = client.post(
        "/api/runs", json={"prompt": "x [mock:402]", "viewport_png": data_url(building_png)}
    )
    run = wait(client, resp.json()["id"])
    assert run["status"] == "failed"
    assert run["error"]["code"] == "insufficient_credits"


def test_validation(client, building_png):
    assert client.post("/api/runs", json={"prompt": "x"}).status_code == 422
    assert (
        client.post(
            "/api/runs",
            json={"prompt": "x", "model": "nope", "viewport_png": data_url(building_png)},
        ).status_code
        == 422
    )
    assert client.get("/api/runs/../../etc/files/x.png").status_code == 404


def mapping(color: str, desc: str, photo: str | None = None) -> dict:
    hexes = {"red": "#e6194b", "green": "#3cb44b"}
    return {
        "name": f"Revit {color}",
        "color_name": color,
        "color_hex": hexes[color],
        "description": desc,
        "photo": photo,
    }


def test_material_mapping_run(client, building_png, lines_png):
    resp = client.post(
        "/api/runs",
        json={
            "prompt": "photoreal render",
            "viewport_png": data_url(building_png),
            "material_map_png": data_url(lines_png),
            "materials": [
                mapping("red", "weathered copper panels", data_url(building_png)),
                mapping("green", "board-formed concrete"),
            ],
            "reference_images": [data_url(lines_png)],
        },
    )
    assert resp.status_code == 202, resp.text
    run = wait(client, resp.json()["id"])
    assert run["status"] == "succeeded"
    assert run["files"]["material_map"] == "material_map.png"
    assert run["materials"][0]["photo"] == "material_photo_1.png"
    assert "photo" not in run["materials"][1] or run["materials"][1]["photo"] is None
    sent = run["prompt_sent"]
    assert sent.startswith("photoreal render Image 2 is a colour-coded material map")
    assert "red surfaces → weathered copper panels (match the material in image 3)" in sent
    assert "green surfaces → board-formed concrete;" not in sent  # last entry ends the list
    assert run["prompt"] == "photoreal render"


def test_material_mapping_validation(client, building_png):
    no_map = client.post(
        "/api/runs",
        json={
            "prompt": "x",
            "viewport_png": data_url(building_png),
            "materials": [mapping("red", "copper")],
        },
    )
    assert no_map.status_code == 422
    too_many = client.post(
        "/api/runs",
        json={
            "prompt": "x",
            "model": "flux-kontext-pro",
            "viewport_png": data_url(building_png),
            "material_map_png": data_url(building_png),
            "materials": [mapping("red", "copper", data_url(building_png))],
            "reference_images": [data_url(building_png)] * 2,
        },
    )
    assert too_many.status_code == 422
    assert "at most 4 images" in too_many.json()["detail"]
