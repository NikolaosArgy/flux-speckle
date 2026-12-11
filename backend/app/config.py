from functools import lru_cache
from pathlib import Path

from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", env_file_encoding="utf-8", extra="ignore")

    bfl_api_key: str | None = None
    # The global endpoint fails over between clusters; polling_url must then be used as returned.
    bfl_base_url: str = "https://api.bfl.ai"
    # Mock mode serves a fake BFL API in-process, so the app runs without a key or credits.
    bfl_mock: bool = False

    poll_interval_s: float = 0.5
    generation_timeout_s: float = 180.0
    max_submit_retries: int = 4
    # BFL allows 24 concurrent tasks on most endpoints (6 on kontext-max); stay well under it.
    max_concurrent_jobs: int = 4

    runs_dir: Path = Path(__file__).resolve().parent.parent / "runs"

    @property
    def mock(self) -> bool:
        return self.bfl_mock or not self.bfl_api_key


@lru_cache
def get_settings() -> Settings:
    return Settings()
