"""AWS Lambda 用のエントリーポイント（Phase 8・9）。

api と worker は同じコンテナイメージを使い、Lambda のコマンド上書きで呼び分ける。
- api   : statuspage.lambda_handler.api_handler
- worker: statuspage.lambda_handler.worker_handler
"""

import logging
from typing import Any

from mangum import Mangum

from statuspage import worker
from statuspage.api import app
from statuspage.db import init_db
from statuspage.logging_utils import configure_logging

logger = logging.getLogger("statuspage.lambda")

# コールドスタート時に1回だけテーブル初期化・ロガー設定を行い、ウォームスタートでは使い回す。
_db_initialized = False
_logging_configured = False

# Mangum が API Gateway (HTTP API) のイベントを ASGI (FastAPI) へ変換する。
# lifespan は Lambda のリクエストごとに走らせず、_ensure_db で初回だけ初期化する。
_mangum_handler = Mangum(app, lifespan="off")


def _ensure_logging() -> None:
    global _logging_configured
    if not _logging_configured:
        configure_logging()
        _logging_configured = True


def _ensure_db() -> None:
    global _db_initialized
    if not _db_initialized:
        init_db()
        _db_initialized = True


def api_handler(event: dict[str, Any], context: Any) -> dict[str, Any]:
    """API Gateway (HTTP API) からのリクエストを FastAPI へ渡す。"""
    _ensure_logging()
    _ensure_db()
    return _mangum_handler(event, context)


def worker_handler(event: dict[str, Any], context: Any) -> dict[str, int]:
    """EventBridge の1分スケジュールから呼ばれ、全ターゲットを1回だけ監視する。"""
    _ensure_logging()
    _ensure_db()
    count = worker.run_once()
    logger.info(
        "checked %d target(s)",
        count,
        extra={"event": "check_summary", "checked": count},
    )
    return {"checked": count}
