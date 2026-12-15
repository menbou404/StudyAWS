import io
import json
import logging

from pytest import MonkeyPatch

from statuspage import lambda_handler
from statuspage.checker import CheckResult
from statuspage.logging_utils import JsonFormatter, configure_logging


def _restore_statuspage_logger(orig_handlers, orig_propagate, orig_level) -> None:
    app_logger = logging.getLogger("statuspage")
    app_logger.handlers = orig_handlers
    app_logger.propagate = orig_propagate
    app_logger.setLevel(orig_level)


def test_json_formatter_outputs_single_line_json_with_extra() -> None:
    formatter = JsonFormatter()
    record = logging.LogRecord(
        name="statuspage.worker",
        level=logging.INFO,
        pathname=__file__,
        lineno=1,
        msg="UP %s",
        args=("https://example.com/",),
        exc_info=None,
    )
    record.event = "check_result"
    record.url = "https://example.com/"
    record.ok = True
    record.status_code = 200
    record.response_ms = 45
    record.error = None

    line = formatter.format(record)
    assert "\n" not in line
    data = json.loads(line)
    assert data["level"] == "INFO"
    assert data["logger"] == "statuspage.worker"
    assert data["message"] == "UP https://example.com/"
    assert data["event"] == "check_result"
    assert data["url"] == "https://example.com/"
    assert data["ok"] is True
    assert data["status_code"] == 200
    assert data["response_ms"] == 45
    assert data["error"] is None
    assert "timestamp" in data


def test_worker_handler_emits_structured_json_for_metric_filters(
    client, monkeypatch: MonkeyPatch
) -> None:
    client.post("/api/targets", json={"name": "Up", "url": "https://up.example/"})
    client.post("/api/targets", json={"name": "Down", "url": "https://down.example/"})

    def fake_check_url(url: str, timeout: float) -> CheckResult:
        if "down" in url:
            return CheckResult(ok=False, status_code=None, response_ms=None, error="ConnectError")
        return CheckResult(ok=True, status_code=200, response_ms=30, error=None)

    monkeypatch.setattr("statuspage.worker.check_url", fake_check_url)

    app_logger = logging.getLogger("statuspage")
    orig_handlers = list(app_logger.handlers)
    orig_propagate = app_logger.propagate
    orig_level = app_logger.level

    buf = io.StringIO()
    try:
        configure_logging(stream=buf)
        monkeypatch.setattr(lambda_handler, "_logging_configured", True)
        result = lambda_handler.worker_handler({"source": "aws.events"}, None)
    finally:
        _restore_statuspage_logger(orig_handlers, orig_propagate, orig_level)

    assert result == {"checked": 2}
    lines = [json.loads(line) for line in buf.getvalue().splitlines() if line.strip()]
    results = [entry for entry in lines if entry.get("event") == "check_result"]
    summaries = [entry for entry in lines if entry.get("event") == "check_summary"]

    assert len(results) == 2
    assert any(entry["url"] == "https://up.example/" and entry["ok"] is True for entry in results)
    assert any(
        entry["url"] == "https://down.example/"
        and entry["ok"] is False
        and entry["error"] == "ConnectError"
        for entry in results
    )
    assert summaries == [
        {
            **summaries[0],
            "event": "check_summary",
            "checked": 2,
        }
    ]
