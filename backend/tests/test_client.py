import base64

import httpx
import pytest

from app.bfl.client import (
    BflClient,
    GenerationFailed,
    GenerationTimeout,
    InsufficientCredits,
    InvalidRequest,
    Moderated,
    RateLimited,
)
from app.bfl.mock import MockBflTransport


def make_client(transport: httpx.AsyncBaseTransport, **kw) -> BflClient:
    kw.setdefault("poll_interval_s", 0.01)
    kw.setdefault("backoff_base_s", 0.001)
    return BflClient("test-key", transport=transport, **kw)


@pytest.fixture
def mock() -> MockBflTransport:
    return MockBflTransport(time_scale=0.02)


def body(png: bytes, prompt: str = "photoreal render") -> dict:
    return {"prompt": prompt, "input_image": base64.b64encode(png).decode(), "seed": 1}


async def test_generate_happy_path(building_png):
    # Slower than the shared fixture: Windows timers tick at ~15 ms.
    client = make_client(MockBflTransport(time_scale=0.1))
    result = await client.generate("/v1/flux-2-pro", body(building_png))
    assert result.image[:2] == b"\xff\xd8"  # JPEG
    assert result.cost == 3.0
    statuses = [s for _, s in result.timings.statuses]
    assert statuses == ["Pending", "Generating", "Ready"]
    assert result.timings.queue_ms is not None
    assert result.timings.total_ms >= result.timings.wait_ms
    await client.aclose()


async def test_rate_limit_is_retried(mock, building_png):
    client = make_client(mock)
    result = await client.generate("/v1/flux-2-pro", body(building_png, "x [mock:429]"))
    assert result.timings.submit_attempts == 2
    await client.aclose()


async def test_rate_limit_gives_up_after_retries(building_png):
    transport = httpx.MockTransport(lambda r: httpx.Response(429, json={"detail": "slow down"}))
    client = make_client(transport, max_submit_retries=2)
    with pytest.raises(RateLimited):
        await client.generate("/v1/flux-2-pro", body(building_png))
    await client.aclose()


@pytest.mark.parametrize(
    ("tag", "error"),
    [
        ("[mock:402]", InsufficientCredits),
        ("[mock:422]", InvalidRequest),
        ("[mock:moderated]", Moderated),
        ("[mock:error]", GenerationFailed),
    ],
)
async def test_failures_map_to_typed_errors(mock, building_png, tag, error):
    client = make_client(mock)
    with pytest.raises(error) as exc:
        await client.generate("/v1/flux-2-pro", body(building_png, f"x {tag}"))
    assert exc.value.code
    await client.aclose()


async def test_moderation_reasons_are_reported(mock, building_png):
    client = make_client(mock)
    with pytest.raises(Moderated, match="Mock moderation"):
        await client.generate("/v1/flux-2-pro", body(building_png, "x [mock:moderated]"))
    await client.aclose()


async def test_timeout(mock, building_png):
    client = make_client(mock, timeout_s=0.01)
    with pytest.raises(GenerationTimeout):
        await client.generate("/v1/flux-2-pro", body(building_png, "x [mock:slow]"))
    await client.aclose()


async def test_api_key_is_not_sent_to_delivery_host(building_png):
    inner = MockBflTransport(time_scale=0.02)
    seen: dict[str, str | None] = {}

    class Spy(httpx.AsyncBaseTransport):
        async def handle_async_request(self, request):
            seen[request.url.host] = request.headers.get("x-key")
            return await inner.handle_async_request(request)

    client = make_client(Spy())
    await client.generate("/v1/flux-2-pro", body(building_png))
    assert seen["api.bfl.ai"] == "test-key"
    assert seen["delivery.mock.bfl.ai"] is None
    await client.aclose()
