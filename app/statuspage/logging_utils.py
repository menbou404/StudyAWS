"""1行 1JSON の構造化ログ出力（Phase 9）。

CloudWatch Logs Insights での検索・集計や、メトリクスフィルターでの JSON パターン抽出を
安定させるため、アプリのログを JSON 形式で標準出力へ書き出す。
"""

import json
import logging
import sys
from datetime import datetime, timezone
from typing import TextIO

# logging.LogRecord が標準で持つ属性。これ以外の extra 項目を JSON のトップレベルへ展開する。
_STANDARD_ATTRS = frozenset(logging.LogRecord("", 0, "", 0, "", (), None).__dict__.keys()) | {
    "message",
    "asctime",
    "taskName",
}


class JsonFormatter(logging.Formatter):
    """ログレコードを 1行の JSON 文字列へ整形するフォーマッタ。"""

    def format(self, record: logging.LogRecord) -> str:
        payload: dict[str, object] = {
            "timestamp": datetime.fromtimestamp(record.created, tz=timezone.utc).isoformat(),
            "level": record.levelname,
            "logger": record.name,
            "message": record.getMessage(),
        }
        for key, value in record.__dict__.items():
            if key not in _STANDARD_ATTRS and not key.startswith("_"):
                payload[key] = value
        if record.exc_info:
            payload["exception"] = self.formatException(record.exc_info)
        return json.dumps(payload, ensure_ascii=False, default=str)


def configure_logging(stream: TextIO | None = None) -> logging.Logger:
    """statuspage 配下のロガーを 1行 1JSON 出力へ初期化する。

    Lambda のルートロガーには `[INFO]\\t...` を前置する既定ハンドラが付いているため、
    statuspage ロガーに専用ハンドラを付けて propagate を止め、純粋な JSON 行として送る。
    """
    app_logger = logging.getLogger("statuspage")
    app_logger.setLevel(logging.INFO)
    app_logger.propagate = False

    handler = logging.StreamHandler(stream or sys.stdout)
    handler.setFormatter(JsonFormatter())
    app_logger.handlers.clear()
    app_logger.addHandler(handler)

    logging.getLogger("httpx").setLevel(logging.WARNING)
    return app_logger
