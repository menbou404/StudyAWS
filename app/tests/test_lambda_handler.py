import json

from pytest import MonkeyPatch

from statuspage import lambda_handler
from statuspage.checker import CheckResult


def _http_v2_event(method: str, path: str, headers: dict[str, str] | None = None) -> dict:
    """API Gateway (HTTP API v2.0) が Lambda へ渡すイベントの最小形を作る。"""
    return {
        "version": "2.0",
        "routeKey": "$default",
        "rawPath": path,
        "rawQueryString": "",
        "headers": headers or {},
        "requestContext": {
            "http": {
                "method": method,
                "path": path,
                "protocol": "HTTP/1.1",
                "sourceIp": "203.0.113.10",
                "userAgent": "pytest",
            }
        },
        "isBase64Encoded": False,
    }


def test_api_handler_serves_healthz_and_initializes_db_once(monkeypatch: MonkeyPatch) -> None:
    init_calls = 0

    def fake_init_db() -> None:
        nonlocal init_calls
        init_calls += 1

    monkeypatch.setattr(lambda_handler, "_db_initialized", False)
    monkeypatch.setattr(lambda_handler, "init_db", fake_init_db)

    first = lambda_handler.api_handler(_http_v2_event("GET", "/healthz"), None)
    second = lambda_handler.api_handler(_http_v2_event("GET", "/healthz"), None)

    assert first["statusCode"] == 200
    assert json.loads(first["body"])["status"] == "ok"
    assert second["statusCode"] == 200
    # コールドスタートで1回だけ初期化され、2回目以降は使い回される
    assert init_calls == 1


def test_worker_handler_runs_once_and_returns_count(client, monkeypatch: MonkeyPatch) -> None:
    client.post("/api/targets", json={"name": "Example", "url": "https://example.com"})
    monkeypatch.setattr(
        "statuspage.worker.check_url",
        lambda url, timeout: CheckResult(ok=True, status_code=200, response_ms=42, error=None),
    )

    result = lambda_handler.worker_handler({"source": "aws.events"}, None)
    assert result == {"checked": 1}

    targets = client.get("/api/targets").json()
    assert targets[0]["latest"]["ok"] is True
    assert targets[0]["latest"]["status_code"] == 200
