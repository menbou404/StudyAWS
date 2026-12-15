import logging
import os
import tempfile
from pathlib import Path

# statuspage を import する前に、テスト専用の SQLite を指定しておく
_tmp_dir = Path(tempfile.mkdtemp())
os.environ["DATABASE_URL"] = f"sqlite:///{(_tmp_dir / 'test.db').as_posix()}"

import pytest  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

from statuspage import lambda_handler  # noqa: E402
from statuspage.api import app  # noqa: E402
from statuspage.db import Base, engine  # noqa: E402


@pytest.fixture(autouse=True)
def fresh_db():
    """テストごとにテーブルとロガー状態を初期化する（テスト同士が影響し合わないように）。"""
    Base.metadata.drop_all(engine)
    Base.metadata.create_all(engine)
    app_logger = logging.getLogger("statuspage")
    orig_handlers = list(app_logger.handlers)
    orig_propagate = app_logger.propagate
    orig_level = app_logger.level
    orig_logging_configured = lambda_handler._logging_configured
    try:
        yield
    finally:
        app_logger.handlers = orig_handlers
        app_logger.propagate = orig_propagate
        app_logger.setLevel(orig_level)
        lambda_handler._logging_configured = orig_logging_configured


@pytest.fixture
def client():
    with TestClient(app) as c:
        yield c
