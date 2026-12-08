import socket

from fastapi.testclient import TestClient
from pytest import MonkeyPatch, mark

from statuspage import config


@mark.parametrize(("path", "status_code"), [("/healthz", 200), ("/missing", 404)])
def test_served_by_header(client: TestClient, path: str, status_code: int) -> None:
    response = client.get(path)
    assert response.status_code == status_code
    assert response.headers["X-Served-By"] == socket.gethostname()


def test_healthz(client: TestClient) -> None:
    response = client.get("/healthz")
    assert response.status_code == 200
    assert response.json() == {"status": "ok", "version": config.APP_VERSION}


def test_healthz_returns_app_version_without_db(client: TestClient, monkeypatch: MonkeyPatch) -> None:
    def unexpected_session() -> None:
        raise AssertionError("浅いヘルスチェックでは DB に接続しない")

    monkeypatch.setattr(config, "APP_VERSION", "0123456789abcdef0123456789abcdef01234567")
    monkeypatch.setattr("statuspage.api.SessionLocal", unexpected_session)
    response = client.get("/healthz")
    assert response.status_code == 200
    assert response.json() == {
        "status": "ok",
        "version": "0123456789abcdef0123456789abcdef01234567",
    }


def test_create_and_list_targets(client):
    response = client.post("/api/targets", json={"name": "Example", "url": "https://example.com"})
    assert response.status_code == 201
    created = response.json()
    assert created["name"] == "Example"
    assert created["latest"] is None  # まだ一度もチェックしていない

    targets = client.get("/api/targets").json()
    assert [t["id"] for t in targets] == [created["id"]]


def test_rejects_invalid_url(client):
    response = client.post("/api/targets", json={"name": "Bad", "url": "not-a-url"})
    assert response.status_code == 422


def test_delete_target(client):
    target_id = client.post("/api/targets", json={"name": "A", "url": "https://a.example"}).json()["id"]

    assert client.delete(f"/api/targets/{target_id}").status_code == 204
    assert client.get("/api/targets").json() == []
    assert client.delete(f"/api/targets/{target_id}").status_code == 404


def test_status_page_renders(client):
    client.post("/api/targets", json={"name": "Example", "url": "https://example.com"})
    response = client.get("/")
    assert response.status_code == 200
    assert "Example" in response.text
    assert "未チェック" in response.text


def test_origin_verify_token_blocks_direct_access(
    client: TestClient, monkeypatch: MonkeyPatch
) -> None:
    monkeypatch.setattr(config, "ORIGIN_VERIFY_TOKEN", "expected-secret-token")

    # ヘッダーなし・不一致は 403 で拒否される
    assert client.get("/healthz").status_code == 403
    assert client.get("/healthz", headers={"X-Origin-Verify": "wrong"}).status_code == 403
    assert client.get("/api/targets").status_code == 403

    # CloudFront が付けるヘッダーと一致すれば通る
    ok = client.get("/healthz", headers={"X-Origin-Verify": "expected-secret-token"})
    assert ok.status_code == 200
    assert ok.json()["status"] == "ok"
