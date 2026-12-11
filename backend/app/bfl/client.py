"""Async client for the Black Forest Labs API: submit, poll, download, with timings.

Every failure surfaces as a BflError subclass with a stable `code`, so the API layer and the
UI can tell the user what happened (out of credits, moderated, rate limited, timed out, ...).
"""

import asyncio
import random
import time
from dataclasses import dataclass, field
from typing import Any

import httpx

PENDING_STATES = {"Pending", "Reasoning", "Generating"}
MODERATED_STATES = {"Request Moderated", "Content Moderated"}
# "Failed" is not in the documented enum, but BFL's own samples check for it.
FAILED_STATES = {"Error", "Failed", "Task not found", "No Card Generated"}
RETRYABLE_HTTP = {429, 500, 502, 503, 504}


class BflError(Exception):
    code = "bfl_error"
    retryable = False

    def __init__(self, message: str, *, status: int | None = None, details: Any = None):
        super().__init__(message)
        self.status = status
        self.details = details


class InsufficientCredits(BflError):
    code = "insufficient_credits"


class Forbidden(BflError):
    code = "forbidden"


class InvalidRequest(BflError):
    code = "invalid_request"


class RateLimited(BflError):
    code = "rate_limited"
    retryable = True


class ServiceUnavailable(BflError):
    code = "service_unavailable"
    retryable = True


class Moderated(BflError):
    code = "moderated"


class GenerationFailed(BflError):
    code = "generation_failed"


class GenerationTimeout(BflError):
    code = "timeout"


@dataclass
class Timings:
    """Milliseconds per phase, each accurate to one poll interval.

    queue_ms is only known when the API reports a Reasoning/Generating status before Ready;
    otherwise the whole wait is counted as wait_ms with queue_ms left as None.
    """

    submit_ms: float = 0
    wait_ms: float = 0
    queue_ms: float | None = None
    download_ms: float = 0
    total_ms: float = 0
    submit_attempts: int = 0
    polls: int = 0
    statuses: list[tuple[float, str]] = field(default_factory=list)


@dataclass
class GenerationResult:
    task_id: str
    image: bytes
    content_type: str
    sample_url: str
    cost: float | None
    timings: Timings
    raw_result: dict[str, Any]


def _error_for(resp: httpx.Response) -> BflError:
    try:
        details: Any = resp.json()
    except ValueError:
        details = resp.text[:500]
    msg = f"BFL API returned HTTP {resp.status_code}"
    if isinstance(details, dict) and "detail" in details:
        msg += f": {details['detail']}"
    cls = {
        400: InvalidRequest,
        402: InsufficientCredits,
        403: Forbidden,
        422: InvalidRequest,
        429: RateLimited,
    }.get(resp.status_code)
    if cls is None:
        cls = ServiceUnavailable if resp.status_code >= 500 else BflError
    return cls(msg, status=resp.status_code, details=details)


class BflClient:
    def __init__(
        self,
        api_key: str,
        *,
        base_url: str = "https://api.bfl.ai",
        transport: httpx.AsyncBaseTransport | None = None,
        poll_interval_s: float = 0.5,
        timeout_s: float = 180.0,
        max_submit_retries: int = 4,
        backoff_base_s: float = 1.0,
    ):
        self._http = httpx.AsyncClient(
            base_url=base_url,
            headers={"x-key": api_key, "accept": "application/json"},
            timeout=httpx.Timeout(30.0, connect=10.0),
            transport=transport,
        )
        # Results come from delivery.*.bfl.ai; that host must not receive the API key.
        self._download = httpx.AsyncClient(timeout=httpx.Timeout(60.0), transport=transport)
        self.poll_interval_s = poll_interval_s
        self.timeout_s = timeout_s
        self.max_submit_retries = max_submit_retries
        self.backoff_base_s = backoff_base_s

    async def aclose(self) -> None:
        await self._http.aclose()
        await self._download.aclose()

    async def credits(self) -> float | None:
        resp = await self._http.get("/v1/credits")
        if resp.status_code != 200:
            raise _error_for(resp)
        return resp.json().get("credits")

    async def generate(self, endpoint: str, payload: dict[str, Any]) -> GenerationResult:
        t = Timings()
        start = time.perf_counter()

        submitted = await self._submit(endpoint, payload, t)
        t.submit_ms = (time.perf_counter() - start) * 1000

        result = await self._poll(submitted["polling_url"], t, start)
        sample_url = result["result"]["sample"]

        dl_start = time.perf_counter()
        # The signed sample URL lives ~10 minutes and has no CORS: fetch it server-side now.
        image_resp = await self._download.get(sample_url)
        if image_resp.status_code != 200:
            raise GenerationFailed(
                f"Downloading the result failed with HTTP {image_resp.status_code}",
                status=image_resp.status_code,
            )
        t.download_ms = (time.perf_counter() - dl_start) * 1000
        t.total_ms = (time.perf_counter() - start) * 1000

        return GenerationResult(
            task_id=submitted["id"],
            image=image_resp.content,
            content_type=image_resp.headers.get("content-type", "image/jpeg"),
            sample_url=sample_url,
            cost=result.get("cost", submitted.get("cost")),
            timings=t,
            raw_result={k: v for k, v in result.items() if k != "preview"},
        )

    async def _submit(self, endpoint: str, payload: dict[str, Any], t: Timings) -> dict[str, Any]:
        for attempt in range(self.max_submit_retries + 1):
            t.submit_attempts = attempt + 1
            try:
                resp = await self._http.post(endpoint, json=payload)
            except httpx.TransportError as e:
                err: BflError = ServiceUnavailable(f"Could not reach the BFL API: {e}")
            else:
                if resp.status_code == 200:
                    return resp.json()
                err = _error_for(resp)
            if not err.retryable or attempt == self.max_submit_retries:
                raise err
            # Exponential backoff with jitter, as BFL recommends for 429 and 503.
            await asyncio.sleep(self.backoff_base_s * 2**attempt * (0.5 + random.random()))
        raise AssertionError("unreachable")

    async def _poll(self, polling_url: str, t: Timings, start: float) -> dict[str, Any]:
        poll_start = time.perf_counter()
        generating_at: float | None = None
        last_status = None
        while True:
            elapsed = time.perf_counter() - start
            if elapsed > self.timeout_s:
                raise GenerationTimeout(
                    f"No result after {self.timeout_s:.0f}s (last status: {last_status})"
                )
            await asyncio.sleep(self.poll_interval_s)
            try:
                resp = await self._http.get(polling_url)
            except httpx.TransportError:
                continue
            t.polls += 1
            if resp.status_code in RETRYABLE_HTTP:
                continue
            if resp.status_code != 200:
                raise _error_for(resp)

            data = resp.json()
            status = data.get("status")
            now = time.perf_counter()
            if status != last_status:
                t.statuses.append((round((now - start) * 1000), status))
                last_status = status
            if status in ("Reasoning", "Generating") and generating_at is None:
                generating_at = now

            if status == "Ready":
                t.wait_ms = (now - poll_start) * 1000
                if generating_at is not None:
                    t.queue_ms = (generating_at - poll_start) * 1000
                return data
            if status in MODERATED_STATES:
                reasons = (data.get("details") or {}).get("Moderation Reasons")
                raise Moderated(
                    f"{status}: {', '.join(reasons or ['no reason given'])}",
                    details=data.get("details"),
                )
            if status in FAILED_STATES:
                raise GenerationFailed(
                    f"Generation ended with status '{status}'", details=data.get("details")
                )
            if status not in PENDING_STATES:
                raise GenerationFailed(f"Unexpected status '{status}'", details=data)
